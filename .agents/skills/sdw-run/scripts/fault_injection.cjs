'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const HELP = `fault_injection.cjs - fault injection gate: prove tests can fail for the right reason

Usage:
  node fault_injection.cjs --root <dir> --faults <catalog.json> [--json]

Options:
  --root <dir>        Project root containing the fault targets (default: current directory)
  --faults <file>     Fault catalog JSON: { "faults": [...] } or a bare array (default: <root>/.sdw/faults.json)
  --json              Emit a JSON report to stdout
  --timeout-ms <ms>   Per-fault test command timeout in milliseconds (default: 300000)
  --help              Show this help

Each fault names: id, file (project-relative), anchor (exact literal),
replacement, testCommand, and optionally expectTest / timeoutMs.
Faults are applied only in an isolated copy of --root; the original
working tree is never mutated, including dirty or untracked files.
The isolated copy excludes .git, node_modules, and .sdw/state /
.sdw/sandbox, so a test command that loads an installed dependency
fails to load in the copy. A module-resolution failure (Cannot find
module / ERR_MODULE_NOT_FOUND / MODULE_NOT_FOUND), at load or inside a
test body, is undetected, never detected. Any other file-level
failure that names the test file, not a test (SyntaxError,
ERR_REQUIRE_ESM, ERR_UNSUPPORTED_DIR_IMPORT, a top-level
ReferenceError, a generic throw, or a process exit), is also
undetected, never detected.

Exit codes:
  0  all faults detected
  1  at least one fault undetected
  2  invalid fault or isolation failure (fail closed, no mutations)
`;

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function failClosed(message) {
  return new Error(message);
}

function parseArgs(argv) {
  const opts = { json: false, root: null, faults: null, timeoutMs: null, help: false };
  const errors = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    let inlineValue = null;
    let name = arg;
    if (arg.startsWith('--') && arg.includes('=')) {
      const eq = arg.indexOf('=');
      name = arg.slice(0, eq);
      inlineValue = arg.slice(eq + 1);
    }
    if (name === '--help' || name === '-h') {
      opts.help = true;
    } else if (name === '--json') {
      if (inlineValue !== null) errors.push(`option --json does not take a value: ${arg}`);
      else opts.json = true;
    } else if (name === '--root' || name === '--faults' || name === '--timeout-ms') {
      let value = inlineValue;
      if (value === null || value === '') {
        const next = argv[i + 1];
        if (!next || next.startsWith('-')) {
          errors.push(`option ${name} requires a value`);
          continue;
        }
        value = next;
        i += 1;
      }
      if (name === '--root') opts.root = value;
      else if (name === '--faults') opts.faults = value;
      else {
        const n = Number(value);
        if (!Number.isFinite(n) || n <= 0) errors.push(`option --timeout-ms requires a positive number: ${value}`);
        else opts.timeoutMs = n;
      }
    } else if (arg.startsWith('-')) {
      errors.push(`unknown option ${arg}: malformed option rejected (fail closed, no mutations)`);
    } else {
      errors.push(`unknown argument ${arg}: malformed option rejected (fail closed, no mutations)`);
    }
  }
  return { opts, errors };
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    count += 1;
    idx = haystack.indexOf(needle, idx + 1);
  }
  return count;
}

function extractFailingTests(output) {
  const names = [];
  const seen = new Set();
  const push = (raw) => {
    const name = String(raw || '').trim().replace(/\s+\(\d+(?:\.\d+)?\s*m?s\)\s*$/, '').trim();
    if (name && !seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  };
  for (const line of String(output || '').split(/\r?\n/)) {
    const tap = line.match(/^\s*not ok\s+\d+\s*-\s*(.+)$/i) || line.match(/^\s*not ok\s+(.+)$/i);
    if (tap) { push(tap[1]); continue; }
    const spec = line.match(/^\s*[✖✗×]\s+(.+)$/);
    if (spec) push(spec[1]);
  }
  return names;
}

function isFilePathTestName(name) {
  const value = String(name || '').trim();
  if (!value) return false;
  // Node's TAP reporter names a file that fails to load by its path
  // (e.g. "lib.test.cjs" or an absolute path), not by a test name.
  if (/[\\/]/.test(value)) return /\.[^\\/\s]+$/.test(value);
  return /\.(?:[cm]?js|[cm]?ts)$/i.test(value);
}

function pickFirstDefined(...values) {
  for (const value of values) {
    if (value !== undefined) return value;
  }
  return null;
}

function normalizeFault(raw) {
  const f = raw && typeof raw === 'object' ? raw : {};
  return {
    raw: f,
    id: pickFirstDefined(f.id, f.name),
    file: pickFirstDefined(f.file, f.path, f.target),
    anchor: pickFirstDefined(f.anchor, f.match, f.search),
    replacement: pickFirstDefined(f.replacement, f.replace, f.mutation),
    testCommand: pickFirstDefined(f.testCommand, f.test_command, f.command, f.test),
    expectTest: pickFirstDefined(f.expectTest, f.expect_test, f.expectedTest),
    requirement: pickFirstDefined(f.requirement),
    timeoutMs: pickFirstDefined(f.timeoutMs, f.timeout_ms)
  };
}

function structuralError(fault) {
  const label = typeof fault.id === 'string' && fault.id ? fault.id : '(missing id)';
  if (typeof fault.id !== 'string' || !fault.id.trim()) return `invalid fault "${label}": missing required field "id" (must be a non-empty string)`;
  if (typeof fault.file !== 'string' || !fault.file.trim()) return `invalid fault "${fault.id}": missing required field "file"`;
  if (path.isAbsolute(fault.file) || fault.file.split(/[\\/]/).includes('..')) {
    return `invalid fault "${fault.id}": field "file" must be a project-relative path without "..": ${fault.file}`;
  }
  if (typeof fault.anchor !== 'string' || !fault.anchor) return `invalid fault "${fault.id}": missing required field "anchor"`;
  if (typeof fault.replacement !== 'string') return `invalid fault "${fault.id}": missing required field "replacement"`;
  if (typeof fault.testCommand !== 'string' || !fault.testCommand.trim()) return `invalid fault "${fault.id}": missing required field "testCommand"`;
  if (fault.expectTest !== null && (typeof fault.expectTest !== 'string' || !fault.expectTest.trim())) return `invalid fault "${fault.id}": field "expectTest" must be a non-empty string`;
  if (fault.requirement !== null && (typeof fault.requirement !== 'string' || !fault.requirement.trim())) return `invalid fault "${fault.id}": field "requirement" must be a non-empty string`;
  if (fault.timeoutMs !== null && (typeof fault.timeoutMs !== 'number' || !Number.isFinite(fault.timeoutMs) || fault.timeoutMs <= 0)) return `invalid fault "${fault.id}": field "timeoutMs" must be a positive number`;
  return null;
}

function hashFileIfPresent(root, relFile) {
  if (!relFile || typeof relFile !== 'string') return null;
  if (path.isAbsolute(relFile) || relFile.split(/[\\/]/).includes('..')) return null;
  try {
    const abs = path.join(root, ...String(relFile).split('/'));
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
    return sha256(fs.readFileSync(abs));
  } catch (_) {
    return null;
  }
}

function copyRoot(root, workDir) {
  const skippedTop = new Set(['.git', 'node_modules']);
  fs.cpSync(root, workDir, {
    recursive: true,
    dereference: true,
    filter: (src) => {
      const rel = path.relative(root, src);
      if (!rel) return true;
      const parts = rel.split(path.sep);
      if (parts.includes('.git') || parts.includes('node_modules')) return false;
      if (parts[0] === '.sdw' && (parts[1] === 'state' || parts[1] === 'sandbox')) return false;
      void skippedTop;
      return true;
    }
  });
}

function removeTree(dir) {
  if (!dir) return;
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
}

function runOneFault(root, fault, defaultTimeoutMs, options = {}) {
  const started = Date.now();
  const base = {
    id: fault.id,
    file: fault.file,
    anchor: fault.anchor,
    replacement: fault.replacement,
    testCommand: fault.testCommand,
    exitCode: null,
    failingTests: [],
    detected: false,
    restored: false,
    durationMs: 0
  };
  if (fault.requirement) base.requirement = fault.requirement;
  if (fault.expectTest) base.expectTest = fault.expectTest;

  let structural = structuralError(fault);
  if (!structural && options && options.duplicateId) {
    structural = `invalid fault "${fault.id}": duplicate fault id "${fault.id}" in catalog (fail closed, no mutations)`;
  }
  const originalHash = hashFileIfPresent(root, fault.file);
  if (originalHash) {
    base.hash = originalHash;
    base.preFaultHash = originalHash;
    base.restoredHash = originalHash;
  }
  if (structural) {
    base.status = 'invalid';
    base.invalid = true;
    base.unverified = true;
    base.error = structural;
    // Nothing was applied; the target file (if any) is unchanged.
    base.restored = true;
    if (!originalHash) { base.hash = null; base.preFaultHash = null; base.restoredHash = null; }
    base.durationMs = Date.now() - started;
    return base;
  }

  let isoBase = null;
  try {
    isoBase = fs.mkdtempSync(path.join(os.tmpdir(), 'sdw-fault-injection-'));
    const workDir = path.join(isoBase, 'work');
    try {
      copyRoot(root, workDir);
    } catch (err) {
      throw failClosed(`invalid fault "${fault.id}": isolation failure copying root: ${err && err.message ? err.message : err}`);
    }
    const targetRel = String(fault.file).split('/');
    const isoTarget = path.join(workDir, ...targetRel);
    if (!fs.existsSync(isoTarget) || !fs.statSync(isoTarget).isFile()) {
      base.status = 'invalid';
      base.invalid = true;
      base.unverified = true;
      base.error = `invalid fault "${fault.id}": anchor target file not found in isolated copy: ${fault.file} (fail closed, no mutations)`;
      base.restored = true;
      base.durationMs = Date.now() - started;
      return base;
    }

    const originalBytes = fs.readFileSync(isoTarget);
    const preHash = sha256(originalBytes);
    base.hash = preHash;
    base.preFaultHash = preHash;
    base.originalHash = originalHash;
    const content = originalBytes.toString('utf8');
    const occurrences = countOccurrences(content, fault.anchor);
    if (occurrences !== 1) {
      base.status = 'invalid';
      base.invalid = true;
      base.unverified = true;
      base.error = `invalid fault "${fault.id}": anchor occurs ${occurrences} times in ${fault.file} (expected exactly 1): ${fault.anchor} (fail closed, no mutations)`;
      base.restoredHash = preHash;
      base.restored = true;
      base.durationMs = Date.now() - started;
      void isoTarget;
      return base;
    }

    const mutated = content.replace(fault.anchor, () => fault.replacement);
    fs.writeFileSync(isoTarget, mutated, 'utf8');

    const timeoutMs = typeof fault.timeoutMs === 'number' ? fault.timeoutMs : defaultTimeoutMs;
    // Strip the outer test-runner marker: an inherited NODE_TEST_CONTEXT makes a
    // nested `node --test` believe it is already a runner child and skip execution.
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    const proc = spawnSync(fault.testCommand, [], {
      shell: true,
      cwd: workDir,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
      env: childEnv
    });
    const output = `${proc.stdout || ''}\n${proc.stderr || ''}`;
    const exitCode = typeof proc.status === 'number' ? proc.status : null;
    const failingTests = extractFailingTests(output);
    base.exitCode = exitCode;
    base.failingTests = failingTests;

    // Detection rests on named test failures only. A module-resolution
    // failure is never a named test failure, at file load or inside a
    // test body: any such output forces undetected for this fault, even
    // when a named test records the failure (e.g. a test requiring an
    // excluded node_modules dependency inside its body). A file-level
    // TAP failure (failing name is a file path) means the test file
    // failed to load or run to completion, for any error class
    // (SyntaxError, top-level ReferenceError, ERR_REQUIRE_ESM,
    // ERR_UNSUPPORTED_DIR_IMPORT, generic throw, process exit): it never
    // counts itself, but a genuine named failure in another test still
    // counts. A genuine named test failure (real test name, not a path)
    // is what counts as detected.
    const moduleResolutionFailure = /Cannot find module|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND/.test(output);
    const fileLevelFailures = failingTests.filter(isFilePathTestName);
    const namedFailures = failingTests.filter((n) => !isFilePathTestName(n));
    const loadTimeFailure = fileLevelFailures.length > 0;
    const effectiveFailingTests = moduleResolutionFailure ? [] : namedFailures;
    let detected = exitCode !== null && exitCode !== 0 && effectiveFailingTests.length > 0;
    if (detected && fault.expectTest) {
      detected = effectiveFailingTests.some((n) => n.includes(fault.expectTest));
    }
    if (!detected && moduleResolutionFailure) {
      base.error = `undetected fault "${fault.id}": module-resolution failure is not a named test failure (file ${fault.file})`;
    } else if (!detected && loadTimeFailure && namedFailures.length === 0) {
      base.error = `undetected fault "${fault.id}": load-time failure is not a named test failure (file ${fault.file})`;
    }
    if (proc.error && exitCode === null) {
      // Timeout / spawn failure: no named test failure can be proven.
      detected = false;
      base.error = `test command did not complete for fault "${fault.id}": ${proc.error.message}`;
    }
    base.detected = detected;
    base.status = detected ? 'detected' : 'undetected';
    base.unverified = !detected;
    if (!detected && !base.error) {
      base.error = `undetected fault "${fault.id}": requirement unverified (file ${fault.file})`;
    }

    // Restore the isolated file and verify byte-identical restoration.
    try {
      fs.writeFileSync(isoTarget, originalBytes);
      const restoredHash = sha256(fs.readFileSync(isoTarget));
      base.restoredHash = restoredHash;
      base.restored = restoredHash === preHash;
    } catch (_) {
      base.restored = false;
    }
    // The original working tree was never written to; verify that too.
    if (originalHash) {
      const afterHash = hashFileIfPresent(root, fault.file);
      if (afterHash !== originalHash) base.restored = false;
    }
    base.durationMs = Date.now() - started;
    return base;
  } catch (err) {
    base.status = 'invalid';
    base.invalid = true;
    base.unverified = true;
    base.error = err && err.message ? err.message : String(err);
    if (!base.error.includes('fail closed')) base.error = `${base.error} (fail closed, no mutations)`;
    base.restored = originalHash === null ? false : hashFileIfPresent(root, fault.file) === originalHash;
    if (originalHash) { base.hash = base.hash || originalHash; base.preFaultHash = base.preFaultHash || originalHash; base.restoredHash = base.restoredHash || originalHash; }
    base.durationMs = Date.now() - started;
    return base;
  } finally {
    removeTree(isoBase);
  }
}

function loadCatalog(catalogPath, root) {
  let text;
  try {
    text = fs.readFileSync(catalogPath, 'utf8');
  } catch (err) {
    throw failClosed(`invalid fault catalog: cannot read --faults ${catalogPath}: ${err.message} (fail closed, no mutations)`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw failClosed(`invalid fault catalog: cannot parse --faults ${catalogPath}: ${err.message} (fail closed, no mutations)`);
  }
  let faultsRaw = null;
  if (Array.isArray(parsed)) faultsRaw = parsed;
  else if (parsed && typeof parsed === 'object') {
    if ('faults' in parsed) {
      if (Array.isArray(parsed.faults)) faultsRaw = parsed.faults;
    } else if (parsed.id || parsed.file || parsed.anchor) faultsRaw = [parsed];
  }
  if (!faultsRaw) {
    throw failClosed(`invalid fault catalog: --faults ${catalogPath} must carry a "faults" array (fail closed, no mutations)`);
  }
  void root;
  return faultsRaw;
}

function resolveFaultsPath(root, faultsArg) {
  if (!faultsArg) return path.join(root, '.sdw', 'faults.json');
  if (path.isAbsolute(faultsArg)) return faultsArg;
  const fromRoot = path.resolve(root, faultsArg);
  if (fs.existsSync(fromRoot)) return fromRoot;
  return path.resolve(process.cwd(), faultsArg);
}

function emitReport(report, json, exitCode) {
  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    for (const entry of report.faults || []) {
      if (entry.status === 'invalid') {
        process.stdout.write(`invalid: ${entry.id} - ${entry.error || 'invalid fault (fail closed, no mutations)'}\n`);
      } else if (entry.detected) {
        process.stdout.write(`detected: ${entry.id} (${entry.file}) restored=${entry.restored}\n`);
      } else {
        const subject = entry.requirement || entry.id;
        process.stdout.write(`undetected: ${entry.id} (${entry.file}) - UNVERIFIED: requirement unverified: ${subject}\n`);
      }
    }
    if (report.error) process.stdout.write(`error: ${report.error}\n`);
    const s = report.summary || {};
    process.stdout.write(`summary: detected=${s.detected || 0} undetected=${s.undetected || 0} invalid=${s.invalid || 0}\n`);
  }
  process.exit(exitCode);
}

function main() {
  const { opts, errors } = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(HELP);
    process.exit(0);
  }
  const defaultTimeoutMs = opts.timeoutMs || 300000;

  const preError = (message) => {
    const report = {
      faults: [],
      summary: { detected: 0, undetected: 0, invalid: 0, total: 0 },
      error: message
    };
    if (opts.json) {
      process.stderr.write(`error: ${message}\n`);
      emitReport(report, true, 2);
    } else {
      emitReport(report, false, 2);
    }
  };

  if (errors.length > 0) {
    preError(errors.join('; '));
    return;
  }

  const rootArg = opts.root || process.cwd();
  const root = path.resolve(rootArg);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    preError(`invalid root --root ${rootArg}: isolation failure, root is not a directory (fail closed, no mutations)`);
    return;
  }

  const catalogPath = resolveFaultsPath(root, opts.faults);
  let faultsRaw;
  try {
    faultsRaw = loadCatalog(catalogPath, root);
  } catch (err) {
    preError(err.message);
    return;
  }
  if (!Array.isArray(faultsRaw) || faultsRaw.length === 0) {
    preError(`invalid fault catalog: no faults defined in ${catalogPath} (fail closed, no mutations)`);
    return;
  }

  const faults = faultsRaw.map((raw) => normalizeFault(raw));
  const idCounts = new Map();
  for (const fault of faults) {
    if (typeof fault.id === 'string' && fault.id.trim()) {
      idCounts.set(fault.id, (idCounts.get(fault.id) || 0) + 1);
    }
  }

  const entries = [];
  for (const fault of faults) {
    const duplicateId = typeof fault.id === 'string' && (idCounts.get(fault.id) || 0) > 1;
    entries.push(runOneFault(root, fault, defaultTimeoutMs, { duplicateId }));
  }

  const summary = { detected: 0, undetected: 0, invalid: 0, total: entries.length };
  for (const entry of entries) {
    if (entry.status === 'invalid') summary.invalid += 1;
    else if (entry.detected) summary.detected += 1;
    else summary.undetected += 1;
  }

  const report = { faults: entries, summary };
  // Human-readable diagnostics belong on stderr in --json mode so stdout stays pure JSON.
  if (opts.json) {
    for (const entry of entries) {
      if (entry.status === 'invalid') process.stderr.write(`invalid: ${entry.id} - ${entry.error || 'invalid fault'}\n`);
      else if (!entry.detected) process.stderr.write(`undetected: ${entry.id} (${entry.file}) - UNVERIFIED: requirement unverified: ${entry.requirement || entry.id}\n`);
    }
  }

  let exitCode = 0;
  if (summary.invalid > 0) exitCode = 2;
  else if (summary.undetected > 0) exitCode = 1;
  else exitCode = 0;

  emitReport(report, opts.json, exitCode);
}

if (require.main === module) {
  main();
}

module.exports = {
  HELP,
  parseArgs,
  countOccurrences,
  extractFailingTests,
  normalizeFault,
  structuralError,
  runOneFault
};

'use strict';

// Spec 00178: durable, fail-closed test-gate record keyed by a content tree
// hash. The record is a plain JSON file under the configured state directory
// so sdw-run Step 8, delegated sdw-ship-pr, and standalone sdw-ship-pr can all
// consume the same Step 4 verdict without rerunning an unchanged tree.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');
const stateManager = require('./state_manager.cjs');

const GATE_RECORD_VERSION = 1;
const EXCLUDED_PREFIXES = ['.sdw/state', '.sdw/worktrees', '.sdw/sandbox', '.git'];

function normalizeRel(rel) {
  return String(rel).replace(/\\/g, '/').replace(/^\.\//, '');
}

function isExcluded(rel) {
  const n = normalizeRel(rel);
  return EXCLUDED_PREFIXES.some(prefix => n === prefix || n.startsWith(`${prefix}/`));
}

function safeSlug(specSlug) {
  return String(specSlug || 'unnamed')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'unnamed';
}

function readHead(root) {
  try {
    const out = execSync('git rev-parse HEAD', {
      cwd: path.resolve(root || process.cwd()),
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8'
    }).trim();
    return out || '<no-git>';
  } catch (e) {
    return '<no-git>';
  }
}

function isGitRepo(root) {
  try {
    execSync('git rev-parse --is-inside-work-tree', {
      cwd: root,
      stdio: 'ignore',
      encoding: 'utf8'
    });
    return true;
  } catch (e) {
    return false;
  }
}

function gitPaths(root, exclude) {
  const out = execSync('git ls-files -z && git ls-files --others --exclude-standard -z', {
    cwd: root,
    stdio: ['ignore', 'pipe', 'ignore'],
    encoding: 'buffer',
    shell: true
  });
  const set = new Set();
  for (const raw of out.toString('utf8').split('\0')) {
    if (!raw) continue;
    const rel = normalizeRel(raw);
    if (rel && !exclude(rel)) set.add(rel);
  }
  return [...set].sort();
}

function walkPaths(root, dir, acc, exclude) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const ent of entries) {
    const abs = path.join(dir, ent.name);
    const rel = normalizeRel(path.relative(root, abs));
    if (exclude(rel)) continue;
    if (ent.isDirectory()) {
      walkPaths(root, abs, acc, exclude);
    } else if (ent.isFile() || ent.isSymbolicLink()) {
      acc.push(rel);
    }
  }
}

/**
 * Deterministic SHA-256 over HEAD plus every working-tree path that exists
 * under the project root (tracked, staged, and untracked non-ignored files).
 * Excludes run state, worktrees, sandbox, and .git. Uses file bytes, never
 * mtimes, so a revert restores the previous hash. Returns null only when the
 * root cannot be inspected.
 */
function computeTreeHash(root) {
  const absRoot = path.resolve(root || process.cwd());
  try {
    const stat = fs.statSync(absRoot);
    if (!stat.isDirectory()) return null;
  } catch (e) {
    return null;
  }

  // The configured state directory holds the gate record itself; including it
  // would make every write invalidate the hash that names it.
  let stateRel = null;
  try {
    stateRel = normalizeRel(path.relative(absRoot, stateManager.resolveStateDir(absRoot)));
  } catch (e) {}
  const exclude = rel => isExcluded(rel)
    || (stateRel && stateRel !== '..' && !stateRel.startsWith('../')
      && (rel === stateRel || rel.startsWith(`${stateRel}/`)));

  let head = '<no-git>';
  let paths = null;
  if (isGitRepo(absRoot)) {
    try {
      head = readHead(absRoot);
      paths = gitPaths(absRoot, exclude);
    } catch (e) {
      paths = null;
    }
  }
  if (paths === null) {
    try {
      paths = [];
      walkPaths(absRoot, absRoot, paths, exclude);
      paths = [...new Set(paths)].sort();
    } catch (e) {
      return null;
    }
  }

  const hash = crypto.createHash('sha256');
  hash.update('head\0').update(head).update('\0');
  for (const rel of paths) {
    hash.update(rel).update('\0');
    const abs = path.join(absRoot, rel);
    let bytes = null;
    try {
      if (!fs.existsSync(abs)) {
        bytes = Buffer.from('<deleted>');
      } else if (!fs.statSync(abs).isFile()) {
        bytes = Buffer.from('<dir>');
      } else {
        bytes = fs.readFileSync(abs);
      }
    } catch (e) {
      bytes = Buffer.from('<error>');
    }
    hash.update(bytes).update('\0');
  }
  return hash.digest('hex');
}

function gateRecordPath(root, specSlug) {
  const stateDir = stateManager.resolveStateDir(root);
  return path.join(stateDir, `${safeSlug(specSlug)}.gate-record.json`);
}

/** Atomically writes a versioned record; returns the absolute file path. */
function writeGateRecord(root, specSlug, record) {
  const file = gateRecordPath(root, specSlug);
  const payload = {
    version: GATE_RECORD_VERSION,
    gate: 'test',
    ...(record && typeof record === 'object' ? record : {}),
    specSlug: specSlug,
    generatedAt: (record && record.generatedAt) || new Date().toISOString()
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

/** Returns { ok, record, reason }; never throws. */
function readGateRecord(root, specSlug) {
  let file;
  try {
    file = gateRecordPath(root, specSlug);
  } catch (e) {
    return { ok: false, record: null, reason: `state-dir-error: ${e.message}` };
  }
  if (!fs.existsSync(file)) return { ok: false, record: null, reason: 'missing-record' };
  let record;
  try {
    record = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return { ok: false, record: null, reason: 'unreadable-record' };
  }
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { ok: false, record: null, reason: 'malformed-record' };
  }
  if (record.version !== GATE_RECORD_VERSION) {
    return { ok: false, record, reason: 'unsupported-version' };
  }
  if (record.gate !== 'test') {
    return { ok: false, record, reason: 'wrong-gate' };
  }
  if (specSlug && normalizeRel(record.specSlug) !== normalizeRel(specSlug)) {
    return { ok: false, record, reason: 'spec-slug-mismatch' };
  }
  if (typeof record.treeHash !== 'string' || !record.treeHash) {
    return { ok: false, record, reason: 'missing-tree-hash' };
  }
  return { ok: true, record, reason: null };
}

/**
 * Fail-closed decision: reuse only when the record is a passing test gate for
 * this spec and its recorded hash equals a successfully computed current hash.
 */
function shouldReuseTestGate(record, currentHash, specSlug) {
  const no = reason => ({ reuse: false, reason });
  if (!record || typeof record !== 'object' || Array.isArray(record)) return no('missing-record');
  if (record.version !== GATE_RECORD_VERSION) return no('unsupported-version');
  if (record.gate !== 'test') return no('wrong-gate');
  if (specSlug && normalizeRel(record.specSlug) !== normalizeRel(specSlug)) return no('spec-slug-mismatch');
  if (record.status !== 'passed') return no('gate-not-passed');
  if (typeof record.treeHash !== 'string' || !record.treeHash) return no('missing-recorded-hash');
  if (typeof currentHash !== 'string' || !currentHash) return no('missing-current-hash');
  if (record.treeHash !== currentHash) return no('tree-hash-mismatch');
  return { reuse: true, reason: null };
}

module.exports = {
  GATE_RECORD_VERSION,
  readHead,
  computeTreeHash,
  gateRecordPath,
  writeGateRecord,
  readGateRecord,
  shouldReuseTestGate
};

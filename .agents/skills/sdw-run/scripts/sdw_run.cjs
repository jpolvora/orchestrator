#!/usr/bin/env node
'use strict';

const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const { execSync, spawnSync } = require('child_process');

const stateManager = require('./state_manager.cjs');
const specDerivation = require('./spec_derivation.cjs');
const specGrilling = require('./spec_grilling.cjs');
const dagPlanner = require('./dag_planner.cjs');
const scoreEvaluator = require('./score_evaluator.cjs');
const artifactWriter = require('./artifact_writer.cjs');
const implementationRunner = require('./implementation_runner.cjs');
const evidenceValidator = require('./evidence_validator.cjs');
const sandbox = require('./sandbox.cjs');
const testSelection = require('./test_selection.cjs');
const gateRecord = require('./gate_record.cjs');
const reviewEvaluator = require('./review_evaluator.cjs');
const harnessAdapters = require('./harness_adapters.cjs');
const { assertNodeVersion } = require('./node_version_check.cjs');

function resolveSkillScript(targetRoot, skillName, scriptRelPath, options = {}) {
  try {
    const sdwConfig = require('../../sdw-config/scripts/sdw_config.cjs');
    if (sdwConfig && typeof sdwConfig.resolveSkillsRoot === 'function') {
      const info = sdwConfig.resolveSkillsRoot({
        root: targetRoot,
        callerDir: options.callerDir !== undefined ? options.callerDir : __dirname,
        homeDir: options.homeDir,
        ignoreCaller: options.ignoreCaller,
        skillsRoot: options.skillsRoot
      });
      if (info && info.exists && info.skillsRoot) {
        const candidate = path.join(info.skillsRoot, skillName, scriptRelPath);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  } catch (e) {}
  // An explicit or configured root that failed validation must fail closed
  // instead of silently resolving scripts from a co-located installation (AC9).
  if (options.skillsRoot) return null;
  if (!options.ignoreCaller) {
    const fallback = path.resolve(__dirname, '../../', skillName, scriptRelPath);
    return fs.existsSync(fallback) ? fallback : null;
  }
  return null;
}

function getSpecIndexHelper(targetRoot, options = {}) {
  try {
    const scriptPath = resolveSkillScript(targetRoot, 'sdw-spec', path.join('scripts', 'spec_index.cjs'), options);
    if (scriptPath) {
      return require(scriptPath);
    }
  } catch (e) {}
  try {
    return require('../../sdw-spec/scripts/spec_index.cjs');
  } catch (e) {
    return null;
  }
}

function getScmProviderContract(targetRoot, options = {}) {
  try {
    const scriptPath = resolveSkillScript(targetRoot, 'sdw-spec', path.join('scripts', 'scm_provider_contract.cjs'), options);
    if (scriptPath) {
      return require(scriptPath);
    }
  } catch (e) {}
  try {
    return require('../../sdw-spec/scripts/scm_provider_contract.cjs');
  } catch (e) {
    return null;
  }
}

function getSdwConfigHelper(targetRoot, options = {}) {
  try {
    const sdwConfigScript = resolveSkillScript(targetRoot, 'sdw-config', path.join('scripts', 'sdw_config.cjs'), options);
    if (sdwConfigScript) {
      return require(sdwConfigScript);
    }
  } catch (e) {}
  try {
    return require('../../sdw-config/scripts/sdw_config.cjs');
  } catch (e) {
    return null;
  }
}

function parseTurboSnapshotLimit(value, flag) {
  const text = value === undefined || value === null ? '' : String(value).trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`Invalid ${flag} value "${value === undefined ? '' : value}": expected a non-negative integer.`);
  }
  return Number(text);
}

function parseArgs(args) {
  const result = {
    subcommand: null,
    specPath: null,
    spec: null,
    specPaths: [],
    dryRun: false,
    runId: null,
    runIds: [],
    root: null,
    minScore: undefined,
    skipReview: false,
    skipPr: false,
    turbo: false,
    turboForced: false,
    turboAuto: false,
    turboAcLimit: undefined,
    turboFileLimit: undefined,
    fullTests: false,
    pollPr: undefined,
    push: false,
    abortOnGaps: false,
    simulateFailure: false,
    force: false,
    allowArchived: false,
    step: null,
    json: false,
    latest: false,
    unattended: false,
    interactive: false,
    skipSecurity: false,
    sandbox: false,
    noWorktrees: false,
    worktrees: false,
    noTaskCheckpoint: false,
    noFeatureBranch: false,
    featureBranch: false,
    taskId: null,
    evidencePath: null,
    verdictPath: null,
    reportPath: null,
    reviewMaxIterations: undefined,
    reason: null,
    skillsRoot: null,
    implementationMode: null,
    refineMode: false,
    newRun: false,
    batchDelegated: false,
    ackPrepare: undefined,
    harnessReload: null
  };

  const positional = [];
  const addRunId = (value) => {
    const id = String(value || '').trim();
    if (!id) return;
    result.runIds.push(id);
    result.runId = id;
  };
  const addRunIds = (value) => {
    for (const id of String(value || '').split(',')) addRunId(id);
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--json') result.json = true;
    else if (arg === '--unattended') { result.unattended = true; result.interactive = false; }
    else if (arg === '--interactive') { result.unattended = false; result.interactive = true; }
    else if (arg === '--skip-security') result.skipSecurity = true;
    else if (arg === '--no-worktrees') result.noWorktrees = true;
    else if (arg === '--worktrees') result.worktrees = true;
    else if (arg === '--no-task-checkpoint') result.noTaskCheckpoint = true;
    else if (arg === '--no-feature-branch') result.noFeatureBranch = true;
    else if (arg === '--feature-branch') result.featureBranch = true;
    else if (arg === '--skip-review') result.skipReview = true;
    else if (arg === '--skip-pr') result.skipPr = true;
    else if (arg === '--turbo') result.turbo = true;
    else if (arg === '--turbo-forced') result.turboForced = true;
    else if (arg === '--turbo-auto') result.turboAuto = true;
    else if (arg === '--turbo-ac-limit') result.turboAcLimit = parseTurboSnapshotLimit(args[++i], '--turbo-ac-limit');
    else if (arg.startsWith('--turbo-ac-limit=')) result.turboAcLimit = parseTurboSnapshotLimit(arg.slice('--turbo-ac-limit='.length), '--turbo-ac-limit');
    else if (arg === '--turbo-file-limit') result.turboFileLimit = parseTurboSnapshotLimit(args[++i], '--turbo-file-limit');
    else if (arg.startsWith('--turbo-file-limit=')) result.turboFileLimit = parseTurboSnapshotLimit(arg.slice('--turbo-file-limit='.length), '--turbo-file-limit');
    else if (arg === '--full-tests') result.fullTests = true;
    else if (arg === '--poll-pr') result.pollPr = true;
    else if (arg === '--push') result.push = true;
    else if (arg === '--abort-on-gaps') result.abortOnGaps = true;
    else if (arg === '--simulate-failure') result.simulateFailure = true;
    else if (arg === '--force') result.force = true;
    else if (arg === '--allow-archived') result.allowArchived = true;
    else if (arg === '--second-pass' || arg === '--refine') result.refineMode = true;
    else if (arg === '--batch-delegated' || arg === '--batch') result.batchDelegated = true;
    else if (arg === '--new-run') result.newRun = true;
    else if (arg === '--latest') result.latest = true;
    else if (arg === '--dry-run') result.dryRun = true;
    else if (arg === '--sandbox') result.sandbox = true;
    else if (arg === '--segregate-tests') result.segregateTests = true;
    else if (arg === '--no-segregate-tests') result.segregateTests = false;
    else if (arg === '--root') result.root = args[++i];
    else if (arg.startsWith('--root=')) result.root = arg.slice(7);
    else if (arg === '--skills-root') result.skillsRoot = args[++i];
    else if (arg.startsWith('--skills-root=')) result.skillsRoot = arg.slice(14);
    else if (arg === '--run-ids') addRunIds(args[++i]);
    else if (arg.startsWith('--run-ids=')) addRunIds(arg.slice(10));
    else if (arg === '--run-id') addRunId(args[++i]);
    else if (arg.startsWith('--run-id=')) addRunId(arg.slice(9));
    else if (arg === '--task' || arg === '--task-id') result.taskId = args[++i];
    else if (arg.startsWith('--task=')) result.taskId = arg.slice(7);
    else if (arg.startsWith('--task-id=')) result.taskId = arg.slice(10);
    else if (arg === '--evidence' || arg === '--evidence-path') result.evidencePath = args[++i];
    else if (arg.startsWith('--evidence=')) result.evidencePath = arg.slice(11);
    else if (arg.startsWith('--evidence-path=')) result.evidencePath = arg.slice(16);
    else if (arg === '--mode') result.implementationMode = args[++i];
    else if (arg.startsWith('--mode=')) result.implementationMode = arg.slice(7);
    else if (arg === '--verdict') result.verdictPath = args[++i];
    else if (arg.startsWith('--verdict=')) result.verdictPath = arg.slice(10);
    else if (arg === '--report' || arg === '--report-path') result.reportPath = args[++i];
    else if (arg.startsWith('--report=')) result.reportPath = arg.slice(9);
    else if (arg.startsWith('--report-path=')) result.reportPath = arg.slice(14);
    else if (arg === '--review-max-iterations') result.reviewMaxIterations = parseInt(args[++i], 10);
    else if (arg.startsWith('--review-max-iterations=')) result.reviewMaxIterations = parseInt(arg.slice(24), 10);
    else if (arg === '--reason') result.reason = args[++i];
    else if (arg.startsWith('--reason=')) result.reason = arg.slice(9);
    else if (arg === '--ack-prepare') result.ackPrepare = args[++i] || '';
    else if (arg.startsWith('--ack-prepare=')) result.ackPrepare = arg.slice(14);
    else if (arg === '--harness-reload') result.harnessReload = args[++i];
    else if (arg.startsWith('--harness-reload=')) result.harnessReload = arg.slice(17);
    else if (arg === '--spec') result.spec = args[++i];
    else if (arg.startsWith('--spec=')) result.spec = arg.slice(7);
    else if (arg === '--step') result.step = parseInt(args[++i], 10);
    else if (arg.startsWith('--step=')) result.step = parseInt(arg.slice(7), 10);
    else if (arg === '--min-score') result.minScore = parseInt(args[++i], 10);
    else if (arg.startsWith('--min-score=')) result.minScore = parseInt(arg.slice(12), 10);
    else if (!arg.startsWith('-')) positional.push(arg);
  }

  const COMBINED = {
    'task finish': 'task-finish',
    'task next': 'task-next',
    'task abandon': 'task-abandon',
    'score submit': 'score-submit',
    'review submit': 'review-submit',
    'review fix-finish': 'review-fix-finish',
    'dag preview': 'dag-preview'
  };
  const combinedMatch = COMBINED[positional.slice(0, 2).join(' ')];
  if (combinedMatch) {
    result.subcommand = combinedMatch;
    const rest = positional.slice(2);
    result.specPaths = [];
    result.specPath = null;
    if (combinedMatch !== 'dag-preview' && !result.taskId && rest[0]) result.taskId = rest[0];
    if (combinedMatch === 'dag-preview') result.specPath = result.spec || rest[0] || null;
    if (combinedMatch === 'task-finish' && !result.evidencePath && rest[1]) result.evidencePath = rest[1];
    if (combinedMatch === 'task-abandon' && !result.reason && rest[1]) result.reason = rest[1];
    if (combinedMatch === 'review-submit' && !result.reportPath && rest[0]) result.reportPath = rest[0];
    if (combinedMatch === 'review-fix-finish' && !result.evidencePath && rest[0]) result.evidencePath = rest[0];
  } else if (['task-finish', 'task-next', 'task-abandon', 'score-submit', 'review-submit', 'review-fix-finish', 'dag-preview'].includes(positional[0])) {
    result.subcommand = positional[0];
    const rest = positional.slice(1);
    result.specPaths = [];
    result.specPath = null;
    if (result.subcommand === 'dag-preview') result.specPath = result.spec || rest[0] || null;
    else if (!result.taskId && rest[0]) result.taskId = rest[0];
    if (result.subcommand === 'task-finish' && !result.evidencePath && rest[1]) result.evidencePath = rest[1];
    if (result.subcommand === 'task-abandon' && !result.reason && rest[1]) result.reason = rest[1];
    if (result.subcommand === 'review-submit' && !result.reportPath && rest[0]) result.reportPath = rest[0];
    if (result.subcommand === 'review-fix-finish' && !result.evidencePath && rest[0]) result.evidencePath = rest[0];
  } else {
    result.subcommand = positional[0] || null;
    result.specPaths = positional.slice(1);
    result.specPath = positional[1] || null;
  }

  return result;
}

// --ack-prepare is optional; when present it must carry a non-empty note
// (spec 00100 AC1). Absent (undefined/null) forwards nothing at Step 8.
function ackPrepareError(options) {
  if (!options || options.ackPrepare === undefined || options.ackPrepare === null) return null;
  if (typeof options.ackPrepare !== 'string' || !options.ackPrepare.trim()) {
    return '--ack-prepare requires a non-empty note value (missing or empty note)';
  }
  return null;
}

function getBaseCommit(projectRoot) {
  try {
    return execSync('git rev-parse HEAD', { cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch (e) {
    return null;
  }
}

function parseSpecFrontmatter(content) {
  const match = String(content || '').match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/);
  if (!match) return {};
  const values = {};
  for (const line of match[1].split(/\r?\n/)) {
    const item = line.match(/^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/);
    if (!item) continue;
    let value = item[2].trim().replace(/^['"]|['"]$/g, '');
    if (value === 'null' || value === '~') value = null;
    values[item[1]] = value;
  }
  return values;
}

function readRunSpecFrontmatter(targetRoot, specsDir, run) {
  const candidates = [];
  if (run && run.specPath) {
    candidates.push(path.isAbsolute(run.specPath) ? run.specPath : path.resolve(targetRoot, run.specPath));
  }
  if (run && run.specSlug) {
    candidates.push(path.resolve(specsDir, `${run.specSlug}.md`));
  }
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return parseSpecFrontmatter(fs.readFileSync(candidate, 'utf8'));
    } catch (e) {}
  }
  return null;
}

function listCompletedDeliveries(targetRoot) {
  const root = path.resolve(targetRoot);
  let stateDir = path.join(root, '.sdw', 'state');
  let specsDir = path.join(root, '.sdw', 'specs');
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(root, '.sdw', 'config.json'), 'utf8'));
    if (raw && typeof raw.stateDir === 'string' && raw.stateDir.trim()) {
      stateDir = path.resolve(raw.stateDir.replace(/\{projectRoot\}/g, root));
    }
    if (raw && typeof raw.specsDir === 'string' && raw.specsDir.trim()) {
      specsDir = path.resolve(raw.specsDir.replace(/\{projectRoot\}/g, root));
    }
  } catch (e) {}
  if (!fs.existsSync(stateDir)) return { deliveries: [], specsDir };
  const deliveries = fs.readdirSync(stateDir)
    .filter(name => name.endsWith('.state.json'))
    .map(name => {
      try {
        return JSON.parse(fs.readFileSync(path.join(stateDir, name), 'utf8'));
      } catch (e) {
        return null;
      }
    })
    .filter(run => run && run.status === 'completed' && run.deliveryCommit)
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return { deliveries, specsDir };
}

// Structured prior-delivery record: same slug, or same frontmatter id+source.
function findPriorDelivery(targetRoot, specSlug, options = {}) {
  try {
    const root = path.resolve(targetRoot);
    const { deliveries, specsDir } = listCompletedDeliveries(root);
    if (deliveries.length === 0) return null;
    const bySlug = deliveries.find(run => run.specSlug === specSlug);
    if (bySlug) {
      return {
        specSlug: bySlug.specSlug || specSlug,
        runId: bySlug.runId || null,
        deliveryCommit: bySlug.deliveryCommit || null
      };
    }
    const current = options.frontmatter || (options.specContent ? parseSpecFrontmatter(options.specContent) : null);
    const currentId = current && current.id !== undefined && current.id !== null ? String(current.id).trim() : '';
    const currentSource = current && current.source !== undefined && current.source !== null ? String(current.source).trim() : '';
    if (currentId && currentSource) {
      for (const run of deliveries) {
        const fm = readRunSpecFrontmatter(root, specsDir, run);
        if (!fm) continue;
        const id = fm.id !== undefined && fm.id !== null ? String(fm.id).trim() : '';
        const source = fm.source !== undefined && fm.source !== null ? String(fm.source).trim() : '';
        if (id && source && id === currentId && source === currentSource) {
          return {
            specSlug: run.specSlug || specSlug,
            runId: run.runId || null,
            deliveryCommit: run.deliveryCommit || null
          };
        }
      }
    }
    return null;
  } catch (e) {
    return null;
  }
}

// Latest delivery commit recorded for a completed run of this specification.
// A second pass uses it as the base so scoring and review see the delivered
// implementation, not only the refinement delta.
function findPriorDeliveryCommit(targetRoot, specSlug) {
  const prior = findPriorDelivery(targetRoot, specSlug);
  return prior ? prior.deliveryCommit : null;
}

function isGitRepo(projectRoot) {
  try {
    const res = spawnSync('git', ['rev-parse', '--git-dir'], { cwd: projectRoot, stdio: 'ignore' });
    return res.status === 0;
  } catch (e) {
    return false;
  }
}

function assertSafeSlug(specSlug) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(String(specSlug))) {
    throw new Error(
      `Invalid specification slug "${specSlug}". Expected lowercase letters, digits, and hyphens (^[a-z0-9][a-z0-9-]*$).`
    );
  }
}

function git(targetRoot, args, options = {}) {
  const result = spawnSync('git', args, { cwd: targetRoot, encoding: 'utf8', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const stderr = result.stderr ? String(result.stderr).trim() : '';
    throw new Error(stderr || `git ${args.join(' ')} failed (exit ${result.status})`);
  }
  return result.stdout;
}

// Spec 00063 AC1: the branch a checkpoint commit would land on. A detached HEAD
// has no branch name, so it is reported as such instead of as a match.
function readCheckedOutBranch(targetRoot) {
  try {
    const name = String(git(targetRoot, ['rev-parse', '--abbrev-ref', 'HEAD'], { stdio: ['ignore', 'pipe', 'ignore'] }) || '').trim();
    if (!name || name === 'HEAD') return { branch: null, detached: true };
    return { branch: name, detached: false };
  } catch (e) {
    return { branch: null, detached: false };
  }
}

function normalizeRel(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function normalizePath(p) {
  return String(p || '').replace(/\\/g, '/');
}

// Emitted commands must work under any install topology (spec 026 AC10): resolve
// this CLI from its own location instead of assuming {projectRoot}/skills exists.
function followUpRootFlag(root) {
  return harnessAdapters.followUpRootFlag(root);
}

function runCommandPath() {
  return __filename.replace(/\\/g, '/');
}

function sandboxFenceOptionsFor(targetRoot, options = {}) {
  try {
    const marker = sandbox.readMarker(targetRoot);
    const meta = (options && options._sandbox) || null;
    const fenceRoot = meta && (meta.absoluteRoot || meta.root)
      ? (path.isAbsolute(meta.absoluteRoot || '') ? meta.absoluteRoot : path.resolve(targetRoot, meta.root))
      : (marker ? path.resolve(targetRoot) : null);
    if (!fenceRoot) return {};
    return {
      sandboxRoot: normalizePath(fenceRoot),
      fenceRoot: normalizePath(fenceRoot),
      sourceRoot: (marker && marker.sourceRoot) || (meta && meta.sourceRoot) || null
    };
  } catch (e) {
    return {};
  }
}

// Spec 00037 AC15 / spec 00045 AC1-AC3: a successful delivery records the exact
// retro command. `retro.enabled` decides whether sdw-run also runs it.
function retroScriptPath(targetRoot) {
  return resolveSkillScript(targetRoot, 'sdw-retro', path.join('scripts', 'retro.cjs'))
    || path.resolve(__dirname, '../../sdw-retro/scripts/retro.cjs');
}

function retroCommandFor(targetRoot, runId) {
  return `node "${normalizePath(retroScriptPath(targetRoot))}" run --run-id ${runId} --root "${normalizePath(targetRoot)}"`;
}

// Runs sdw-retro for a completed run and normalizes the outcome into the shape
// recorded on state.retro (AC1). A non-zero exit, a missing report, or an
// unparsable payload is a recorded failure (AC2); it never throws.
function runRetroForCompletedRun(targetRoot, state) {
  const retro = {
    status: 'failed',
    reportMd: null,
    reportJson: null,
    error: null,
    ranAt: new Date().toISOString()
  };
  const result = spawnSync(process.execPath, [
    retroScriptPath(targetRoot),
    'run',
    '--run-id', state.runId,
    '--root', targetRoot,
    '--json'
  ], { cwd: targetRoot, encoding: 'utf8' });
  if (result.error) {
    retro.error = result.error.message;
    return retro;
  }
  if (result.status !== 0) {
    retro.error = String(result.stderr || '').trim() || `sdw-retro exited with code ${result.status}`;
    return retro;
  }
  let report;
  try {
    report = JSON.parse(result.stdout || '');
  } catch (parseError) {
    retro.error = `sdw-retro returned unparsable JSON: ${parseError.message}`;
    return retro;
  }
  const outputs = report && report.outputs;
  if (!outputs || typeof outputs.markdown !== 'string' || typeof outputs.json !== 'string') {
    retro.error = 'sdw-retro did not declare report output paths';
    return retro;
  }
  retro.status = 'passed';
  retro.reportMd = normalizePath(outputs.markdown);
  retro.reportJson = normalizePath(outputs.json);
  return retro;
}

// Spec 00045 AC4: a specification with a run that never reached a terminal
// status must be resumed, not restarted. Returns the open runs, newest first.
// The guard is read-only: a missing state directory means no run exists.
function findOpenRunsForSpec(stateDir, specSlug) {
  if (!fs.existsSync(stateDir)) return [];
  const open = [];
  for (const name of fs.readdirSync(stateDir)) {
    if (!name.endsWith('.state.json')) continue;
    let run = null;
    try {
      run = JSON.parse(fs.readFileSync(path.join(stateDir, name), 'utf8'));
    } catch (e) {
      continue;
    }
    if (!run || run.specSlug !== specSlug) continue;
    if (run.status === 'completed' || run.status === 'failed') continue;
    open.push({
      runId: run.runId || name.replace(/\.state\.json$/, ''),
      status: run.status || 'unknown',
      createdAt: run.createdAt || ''
    });
  }
  open.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return open;
}

function isScopedExcluded(rel) {
  const n = normalizeRel(rel);
  return n.startsWith('.sdw/state/') || n === '.sdw/state'
    || n.startsWith('.sdw/worktrees/') || n === '.sdw/worktrees'
    || n.startsWith('.sdw/sandbox/') || n === '.sdw/sandbox'
    || n.startsWith('.git/');
}

function getStatusFiles(targetRoot, options = {}) {
  try {
    const out = execSync('git status --porcelain', { cwd: targetRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!out) return [];
    return out.split('\n')
      .map(l => l.trim().replace(/^[A-Z?]{1,2}\s+/, '').trim().replace(/^"(.*)"$/, '$1'))
      .filter(Boolean)
      .map(normalizeRel)
      .filter(f => !isScopedExcluded(f));
  } catch (e) {
    // Fail-closed opt-in: test-scope delta discovery (Step 4 gate) must
    // propagate git failures so the caller widens to the full suite with a
    // selector-error fallback instead of silently proceeding on an empty
    // delta. Snapshot/fence callers keep the forgiving default explicitly.
    if (options && options.throwOnError) throw e;
    return [];
  }
}

function statSignature(targetRoot, rel) {
  try {
    const abs = path.join(targetRoot, rel);
    if (!fs.existsSync(abs)) return '<deleted>';
    const st = fs.statSync(abs);
    if (!st.isFile()) return '<dir>';
    return `${st.mtimeMs}:${st.size}`;
  } catch (e) {
    return '<error>';
  }
}

function snapshotStats(targetRoot) {
  const m = new Map();
  for (const f of getStatusFiles(targetRoot)) {
    m.set(f, statSignature(targetRoot, f));
  }
  return m;
}

function diffSinceSnapshot(targetRoot, beforeStats) {
  const afterFiles = getStatusFiles(targetRoot);
  const delta = [];
  for (const f of afterFiles) {
    const before = beforeStats ? beforeStats.get(f) : undefined;
    const now = statSignature(targetRoot, f);
    if (before === undefined || before !== now) delta.push(f);
  }
  return delta;
}

function isGitTracked(targetRoot, rel) {
  const r = spawnSync('git', ['ls-files', '--error-unmatch', rel], { cwd: targetRoot, encoding: 'utf8', stdio: 'ignore' });
  return r.status === 0;
}

function stageAndCommitOnly(targetRoot, files, message) {
  if (!isGitRepo(targetRoot)) {
    return { committed: false, commitSha: null, files: [] };
  }
  const clean = [...new Set((files || []).map(normalizeRel))]
    .filter(f => f && !f.includes('..') && !path.isAbsolute(f) && !/^[a-zA-Z]:/.test(f) && !isScopedExcluded(f));
  const stageable = [];
  for (const f of clean) {
    const abs = path.join(targetRoot, f);
    if (fs.existsSync(abs)) {
      stageable.push(f);
    } else if (isGitTracked(targetRoot, f)) {
      stageable.push(f);
    }
  }
  if (stageable.length === 0) {
    return { committed: false, commitSha: getBaseCommit(targetRoot), files: [] };
  }
  git(targetRoot, ['add', '--', ...stageable], { stdio: 'ignore' });
  let staged = '';
  try {
    staged = execSync('git diff --cached --name-only', { cwd: targetRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch (e) {
    staged = '';
  }
  if (!staged) {
    return { committed: false, commitSha: getBaseCommit(targetRoot), files: stageable };
  }
  git(targetRoot, ['commit', '-m', message], { stdio: 'ignore' });
  return { committed: true, commitSha: getBaseCommit(targetRoot), files: stageable };
}

// Spec 00044 AC3: an accepted task is checkpointed immediately, not only at the
// Step 6 delivery commit. One scoped commit plus one tag per task keeps the work
// recoverable across a crash between tasks; the Step 6 exclusions apply.
function checkpointRefName(runId, taskId) {
  const part = value => String(value || '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[-.]+|[-.]+$/g, '') || 'task';
  return `sdw-checkpoint-${part(runId)}-${part(taskId)}`;
}

function checkpointTask(targetRoot, { specSlug, runId, taskId, files = [], commitSha = null }) {
  let sha = commitSha;
  if (!sha) {
    const res = stageAndCommitOnly(targetRoot, files, `task(${specSlug}): ${taskId}`);
    if (!res.committed) return { commitSha: res.commitSha, tag: null, tagError: null };
    sha = res.commitSha;
  }
  const tag = checkpointRefName(runId, taskId);
  try {
    git(targetRoot, ['tag', '-f', tag, sha], { stdio: 'ignore' });
  } catch (tagErr) {
    // PR #34 review finding: the commit (or the integrated cherry-pick) is already
    // durable, and committed work can never be re-corroborated on retry. A tag that
    // cannot be written is reported, not raised, so the task is still accepted.
    return { commitSha: sha, tag: null, tagError: tagErr.message };
  }
  return { commitSha: sha, tag, tagError: null };
}

function isAutonomousDelivery(config) {
  const automation = config && config.automation;
  if (!automation || typeof automation !== 'object') return false;
  return automation.autoShip === true && automation.autoMerge === true;
}

// Spec 00120 (issue #171, RETRO-102): a run whose steps all resolved can
// still have undelivered Step 8 work. Producers record the pending facts at
// top level and in steps[8].output (sdw-run Step 8 re-applies prPayload at
// top level after updateStepState; sdw-ship-pr writes both in one save):
// shipStatus review_pending/awaiting_merge, or a merge recorded ok:false
// (attempted/refused or accepted but never observed MERGED; the shape
// sdw-batch awaiting-merge reconciliation also reads via state.merge.ok).
// merge.ok === null with requested true is a merge that never applied
// (review convergence disabled, no pull request, SCM provider disabled,
// dry-run, or delivery never reached the merge step): producers re-record
// that exact shape on every re-drive, so treating it as pending would
// re-drive Step 8 forever. ok therefore decides, not requested/attempted.
// Legacy records predating both markers carry no proven pending delivery.
// Mirror divergence: an observed merge (shipStatus delivered and
// merge.ok === true in either mirror) settles the run before the ok:false
// check. A direct sdw-ship-pr invocation predating top-level merge
// mirroring wrote the observed merge only to steps[8].output.merge, leaving
// top-level merge.ok stale false; re-driving would attack an already-merged
// PR. An explicit review_pending/awaiting_merge shipStatus in either mirror
// still re-drives: that marker, not the merge record, is the pending fact.
function hasPendingShipDelivery(state) {
  if (!state || typeof state !== 'object') return false;
  const sources = [state, state.steps && state.steps[8] && state.steps[8].output]
    .filter((source) => source && typeof source === 'object');
  if (sources.some((source) => source.shipStatus === 'review_pending' || source.shipStatus === 'awaiting_merge')) return true;
  if (sources.some((source) => source.shipStatus === 'delivered'
    && source.merge && typeof source.merge === 'object' && source.merge.ok === true)) return false;
  return sources.some((source) => source.merge && typeof source.merge === 'object' && source.merge.ok === false);
}

// Spec 00071 AC4: fail closed. When any delivery gate fails, the orchestrator
// must not attempt ship or merge and must record which gate blocked delivery
// in the run state (state.blockedGate), a field the parent can read back.
// Every gate-failure return path below records the gate before returning, and
// all of those paths return before Step 8, so no ship or merge is attempted.
const TURBO_DISCLOSURE = 'Turbo delivery: judge scoring (Step 5) and local code review (Step 7) were skipped by explicit user choice; review is delegated to CI. A Step 8 loop converging with zero review threads is not a passed review.';

function runModeOf(state) {
  return state && state.mode === 'turbo' ? 'turbo' : 'full';
}

function isTurboRun(state) {
  return runModeOf(state) === 'turbo';
}

// Spec 00153: state.verification snapshots the resolved test scope, the
// affectedTestCommand presence, and the --full-tests override at creation
// (the state.mode turbo-lock precedent). Legacy states without the snapshot
// read as affected with no override. The scope resolution below mirrors
// testSelection.resolveTestScope without invoking the selector, so the
// enableTestingFeatures:false path never touches selection surfaces.
function recordedVerificationOf(state) {
  const recorded = state && state.verification && typeof state.verification === 'object' ? state.verification : {};
  return {
    testScope: recorded.testScope === 'affected' || recorded.testScope === undefined || recorded.testScope === null
      ? 'affected'
      : 'full',
    affectedTestCommandPresent: Boolean(recorded.affectedTestCommandPresent),
    fullTests: Boolean(recorded.fullTests)
  };
}

// Spec 00162 AC5: state.dag snapshots the resolved DAG thresholds at
// creation (the state.mode / state.verification precedent). Resume reads
// the persisted snapshot instead of the live config, so a mid-run config
// edit applies to the next run. Legacy states without state.dag read the
// exact 5 / 5 / 3 defaults through the planner resolver.
function recordedDagOf(state) {
  return dagPlanner.resolveDagThresholds({ dag: state && state.dag });
}

function resolveVerificationTestScope(verification) {
  if (!verification || verification.testScope === 'affected' || verification.testScope === undefined || verification.testScope === null) {
    return 'affected';
  }
  return 'full';
}

function verificationSnapshotFor(config, options) {
  const verification = (config && config.verification && typeof config.verification === 'object') ? config.verification : {};
  return {
    testScope: resolveVerificationTestScope(verification),
    affectedTestCommandPresent: typeof verification.affectedTestCommand === 'string' && verification.affectedTestCommand.trim().length > 0,
    fullTests: Boolean(options && options.fullTests)
  };
}

function verificationSummaryFor(config, options, recordedFullTests) {
  const verification = (config && config.verification && typeof config.verification === 'object') ? config.verification : {};
  const configuredTestScope = resolveVerificationTestScope(verification);
  const fullTests = recordedFullTests !== undefined ? Boolean(recordedFullTests) : Boolean(options && options.fullTests);
  const testScope = fullTests ? 'full' : configuredTestScope;
  const affectedTestCommandPresent = typeof verification.affectedTestCommand === 'string' && verification.affectedTestCommand.trim().length > 0;
  const fallbackReason = fullTests
    ? 'full-mode'
    : (testScope === 'affected' && !affectedTestCommandPresent ? 'no-affected-command' : null);
  return {
    testScope,
    configuredTestScope,
    testScopeAbsent: Boolean(config && config.testScopeAbsent) || verification.testScope === undefined || verification.testScope === null,
    affectedTestCommandPresent,
    fullTests,
    fallbackReason
  };
}

function formatVerificationSummary(summary) {
  // Spec 00153 AC1: an absent verification.testScope always announces its
  // resolution to the configured scope (affected), even when --full-tests
  // overrides the effective scope to full for this run.
  const scopeText = summary.testScopeAbsent
    ? `testScope resolved to ${summary.configuredTestScope || summary.testScope} (absent verification.testScope)`
    : `testScope: ${summary.testScope}`;
  return `Verification: ${scopeText}; --full-tests: ${summary.fullTests}${summary.fallbackReason ? `; fallbackReason: ${summary.fallbackReason}` : ''}`;
}

// Spec 00170: turbo guardrail limits come from the one shared resolver in
// sdw-config; no second default literal lives here. Resolves a config object
// (flat turboGuardrailMaxAcs / turboGuardrailMaxTargetFiles keys) or nothing
// (defaults) to the resolved limits object ({ acLimit, targetFileLimit }).
function turboGuardrailLimitsOf(config, targetRoot, options) {
  let helper = null;
  try {
    helper = targetRoot ? getSdwConfigHelper(targetRoot, options || {}) : require('../../sdw-config/scripts/sdw_config.cjs');
  } catch (e) {
    if (e && /turboGuardrail/.test(String(e.message || ''))) throw e;
  }
  if (helper && typeof helper.resolveTurboGuardrailLimits === 'function') {
    return helper.resolveTurboGuardrailLimits(config || {});
  }
  throw new Error('sdw-config resolveTurboGuardrailLimits is unavailable; cannot resolve turbo guardrail limits');
}

// Spec 00171: a batch-delegated run carries the manifest's snapshotted limits
// over the CLI; when present they outrank live config. A missing half falls
// back to the shared resolver defaults, never to live config edits.
function turboRunGuardrailLimitsOf(config, targetRoot, options) {
  const acPresent = Boolean(options) && typeof options.turboAcLimit === 'number' && Number.isFinite(options.turboAcLimit);
  const filePresent = Boolean(options) && typeof options.turboFileLimit === 'number' && Number.isFinite(options.turboFileLimit);
  if (!acPresent && !filePresent) return turboGuardrailLimitsOf(config, targetRoot, options);
  const defaults = turboGuardrailLimitsOf({}, targetRoot, options);
  return {
    acLimit: acPresent ? options.turboAcLimit : defaults.acLimit,
    targetFileLimit: filePresent ? options.turboFileLimit : defaults.targetFileLimit
  };
}

function turboGuardrailVerdict(acCount, targetFileCount, limits) {
  const pass = acCount <= limits.acLimit && targetFileCount <= limits.targetFileLimit;
  return { pass, acCount, targetFileCount, acLimit: limits.acLimit, targetFileLimit: limits.targetFileLimit };
}

/**
 * Spec 00183 AC1/AC2: the test files a Turbo specification declares in its
 * ordered steps or Exact files. Acceptance-criteria prose and Validation-
 * section command mentions are deliberately not parsed, so a specification
 * naming no new test file keeps today's dispatch and evidence behavior (AC3).
 */
function declaredRegressionTestFiles(specContent, options = {}) {
  const text = String(specContent || '');
  if (!text) return [];
  const testPatterns = (Array.isArray(options.testPatterns) && options.testPatterns.length > 0)
    ? options.testPatterns
    : undefined;
  const seen = new Set();
  const files = [];
  const add = (raw) => {
    const file = String(raw || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
    if (!file || seen.has(file)) return;
    if (!evidenceValidator.isTestFile(file, testPatterns)) return;
    seen.add(file);
    files.push(file);
  };
  for (const file of dagPlanner.extractExactFiles(text, { targetRoot: options.targetRoot || '.' })) add(file);
  for (const step of dagPlanner.parseOrderedSteps(text)) {
    const info = dagPlanner.extractOrderedStepFiles(step, { targetRoot: options.targetRoot || '.' });
    for (const file of info.targetFiles) add(file);
  }
  return files;
}

function failedDeliveryGates(gates) {
  return Object.keys(gates || {}).filter(g => !gates[g] || (gates[g].status !== 'passed' && gates[g].status !== 'skipped'));
}

function recordBlockedGate(targetRoot, state, gate, detail) {
  if (!gate || typeof gate !== 'string' || !gate.trim()) {
    throw new Error('recordBlockedGate requires a non-empty gate name (e.g. "tests", "build", "security", "review", "conformance", "convergence").');
  }
  // Reload-free by design: callers pass the freshest state object (the return
  // value of updateStepState, or of recordError where one was just recorded)
  // so no in-memory mutation (score, gates, status) is ever lost.
  state.blockedGate = {
    gate: gate.trim(),
    step: detail && detail.step !== undefined && detail.step !== null ? detail.step : null,
    detail: detail && detail.detail !== undefined ? detail.detail : null,
    at: new Date().toISOString()
  };
  stateManager.saveRunState(targetRoot, state);
  return state;
}

// Spec 00071 AC4: blockedGate describes the CURRENT run state, not its history.
// A run that was blocked and later delivered must not keep reporting a blocking
// gate, so the marker is cleared on the success path.
function clearBlockedGate(targetRoot, state) {
  if (!state || state.blockedGate === undefined) return state;
  delete state.blockedGate;
  stateManager.saveRunState(targetRoot, state);
  return state;
}

// Spec 00071 AC1: write the specification header status `implemented` before
// the delivery commit, reusing the sdw-spec status machinery (never hand-
// editing YAML). Runs the sibling sdw-spec CLI in-process via spawn so the
// transition rules stay authoritative. Returns true when the header now reads
// `implemented`. A refused transition is retried once with --force because a
// delivered specification is implemented regardless of its prior authoring
// state; a missing file or CLI is reported, never thrown.
function syncSpecHeaderImplemented(targetRoot, specSlug, options = {}) {
  const root = path.resolve(targetRoot);
  try {
    const scriptPath = resolveSkillScript(root, 'sdw-spec', path.join('scripts', 'sdw_spec.cjs'), options);
    const cli = scriptPath && fs.existsSync(scriptPath)
      ? scriptPath
      : path.resolve(__dirname, '../../sdw-spec/scripts/sdw_spec.cjs');
    if (!fs.existsSync(cli)) return false;
    const run = (extra) => spawnSync(process.execPath, [
      cli, 'status', specSlug, 'implemented', '--root', root, ...extra
    ], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    let proc = run([]);
    if (proc.status !== 0) proc = run(['--force']);
    return proc.status === 0;
  } catch (e) {
    return false;
  }
}

function collectDeliveryFiles(targetRoot, specSlug, state) {
  const files = new Set();
  const tasks = (state && state.steps && state.steps[4] && state.steps[4].tasks) || {};
  for (const t of Object.values(tasks)) {
    if (t && t.status === 'completed' && Array.isArray(t.filesChanged)) {
      for (const f of t.filesChanged) {
        const n = normalizeRel(String(f || '').trim());
        if (n && !n.includes('..') && !path.isAbsolute(n) && !/^[a-zA-Z]:/.test(n) && !isScopedExcluded(n)) {
          files.add(n);
        }
      }
    }
    if (t && t.status === 'completed' && Array.isArray(t.acIds) && t.filesChanged === undefined && Array.isArray(t.files)) {
      for (const f of t.files) {
        const n = normalizeRel(String(f || '').trim());
        if (n && !n.includes('..') && !path.isAbsolute(n) && !isScopedExcluded(n)) files.add(n);
      }
    }
  }
  try {
    const cfg = loadProjectConfig(targetRoot);
    const specsDirAbs = cfg && cfg.specsDir ? path.resolve(cfg.specsDir) : path.join(path.resolve(targetRoot), '.sdw', 'specs');
    const idxAbs = path.join(specsDirAbs, 'index.specs.md');
    if (fs.existsSync(idxAbs)) {
      const rel = normalizeRel(path.relative(path.resolve(targetRoot), idxAbs));
      if (rel && !rel.includes('..') && !isScopedExcluded(rel)) files.add(rel);
    }
  } catch (e) {}
  const fallbackIdx = '.sdw/specs/index.specs.md';
  try {
    if (fs.existsSync(path.join(path.resolve(targetRoot), fallbackIdx))) files.add(fallbackIdx);
  } catch (e) {}
  if (state && state.specPath) {
    try {
      const relSpec = normalizeRel(path.relative(path.resolve(targetRoot), path.resolve(state.specPath)));
      if (relSpec && !relSpec.includes('..') && !isScopedExcluded(relSpec) && fs.existsSync(path.resolve(targetRoot, relSpec))) {
        files.add(relSpec);
      }
    } catch (e) {}
  }
  return [...files].sort();
}

function runSecurityGate(targetRoot, options = {}) {
  try {
    const scriptPath = resolveSkillScript(targetRoot, 'sdw-security-checks', path.join('scripts', 'sdw_security_checks.cjs'), options);
    const secScanner = scriptPath ? require(scriptPath) : require('../../sdw-security-checks/scripts/sdw_security_checks.cjs');
    if (secScanner && typeof secScanner.scan === 'function') {
      return secScanner.scan({ root: targetRoot, staged: options.staged !== false });
    }
  } catch (e) {
    return {
      exitCode: 2,
      severityCounts: { high: 0, medium: 0, advisory: 0 },
      findings: [],
      error: `Security scanner failed to load: ${e.message}`
    };
  }
  return {
    exitCode: 2,
    severityCounts: { high: 0, medium: 0, advisory: 0 },
    findings: [],
    error: 'Security scanner module unavailable'
  };
}

function quotePath(value) {
  const str = String(value);
  if (process.platform === 'win32') {
    if (/["\r\n]/.test(str)) throw new Error(`Unsafe path for command substitution: ${str}`);
    return `"${str}"`;
  }
  return `'${str.replace(/'/g, "'\\''")}'`;
}

/**
 * Deterministic fingerprint of the current worktree's tracked files. Read-only:
 * hashes each tracked path's working-tree bytes, so an uncommitted edit to a
 * tracked file changes the digest while the worktree and git status stay
 * untouched. Returns null on any git/read failure or an empty tracked set so
 * gate-reuse consumers treat the evidence as absent (fail-closed).
 */
function computeTreeFingerprint(targetRoot) {
  let raw;
  try {
    raw = execSync('git ls-files -z', { cwd: targetRoot, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'buffer' });
  } catch (e) {
    return null;
  }
  const tracked = raw.toString('utf8').split('\0').filter(Boolean).sort();
  if (tracked.length === 0) return null;
  const hash = crypto.createHash('sha256');
  for (const rel of tracked) {
    try {
      hash.update(rel).update('\0');
      hash.update(fs.readFileSync(path.join(targetRoot, rel)));
      hash.update('\0');
    } catch (e) {
      return null;
    }
  }
  return hash.digest('hex');
}

/**
 * Builds the Step 5 gate-reuse descriptor passed to the judge prompt and
 * envelope. Fail-closed: reuse is claimed only when the Step 4 test gate
 * passed and its recorded tree fingerprint is present and equals the
 * fingerprint recomputed from the current tree at capture time. Every other
 * shape carries a concrete fallback reason and never claims tests passed.
 */
function buildGateReuseDescriptor(gateRecord, currentFingerprint) {
  const gateSummary = (gate) => ({
    status: gate.status === undefined || gate.status === null ? null : gate.status,
    scope: gate.scope === undefined || gate.scope === null ? null : gate.scope,
    fallbackReason: gate.fallbackReason === undefined || gate.fallbackReason === null ? null : gate.fallbackReason,
    selected: gate.selected,
    total: gate.total === undefined || gate.total === null ? null : gate.total,
    durationMs: gate.durationMs === undefined || gate.durationMs === null ? null : gate.durationMs
  });
  if (!gateRecord || typeof gateRecord !== 'object') {
    return { reusable: false, reason: 'missing-gate', gate: null };
  }
  if (gateRecord.status !== 'passed') {
    return { reusable: false, reason: 'gate-not-passed', gate: gateSummary(gateRecord) };
  }
  const recordedFingerprint = gateRecord.treeFingerprint;
  if (!recordedFingerprint || !currentFingerprint) {
    return { reusable: false, reason: 'missing-fingerprint', gate: gateSummary(gateRecord) };
  }
  if (recordedFingerprint !== currentFingerprint) {
    return { reusable: false, reason: 'fingerprint-mismatch', gate: gateSummary(gateRecord) };
  }
  return { reusable: true, reason: null, gate: gateSummary(gateRecord) };
}

function runVerificationGates(targetRoot, config, options = {}) {
  assertNodeVersion();
  const gates = {};
  let passed = true;
  const specSlug = options.slug || options.specSlug || (options.runId ? options.runId.replace(/^run-\d+-/, '') : 'feature');
  const runId = options.runId;

  const verificationConfig = (config && config.verification) || {};
  const gateTimeoutMs = Number(verificationConfig.timeoutMs) > 0
    ? Number(verificationConfig.timeoutMs)
    : 600000;
  const reqBuild = options.requiredBuild !== undefined
    ? options.requiredBuild
    : Boolean(config.requiredBuild || (verificationConfig.buildCommand && typeof verificationConfig.buildCommand === 'string'));
  const reqTests = options.runAllTests !== undefined
    ? options.runAllTests
    : Boolean(config.runAllTests || (verificationConfig.testCommand && typeof verificationConfig.testCommand === 'string'));
  const enableTestingFeatures = config && config.enableTestingFeatures !== undefined
    ? Boolean(config.enableTestingFeatures)
    : false;

  if (reqBuild) {
    const buildCmd = (config.verification && config.verification.buildCommand) || 'npm run build';
    console.log(`[Step 4: Verification Gate] Executing build command: "${buildCmd}"...`);
    const start = Date.now();
    let buildPassed = false;
    let buildAttempts = 0;
    const maxFixAttempts = (typeof options.buildFixer === 'function') ? 3 : 0;
    let lastErr = null;

    while (!buildPassed && buildAttempts <= maxFixAttempts) {
      try {
        execSync(buildCmd, { cwd: targetRoot, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: gateTimeoutMs, maxBuffer: 64 * 1024 * 1024 });
        buildPassed = true;
        const durationMs = Date.now() - start;
        gates.build = { status: 'passed', exitCode: 0, durationMs };
        console.log(`[Step 4: Verification Gate] Build passed (${durationMs}ms).`);
      } catch (err) {
        lastErr = err;
        buildAttempts++;
        if (buildAttempts > maxFixAttempts) {
          const durationMs = Date.now() - start;
          const errMsg = maxFixAttempts > 0
            ? `Build verification failed after ${maxFixAttempts} attempt(s): ${err.message}`
            : `Build verification failed: ${err.message}`;
          gates.build = { status: 'failed', exitCode: err.status || 1, durationMs, error: errMsg };
          console.error(`[Step 4: Verification Gate] ${errMsg}`);
          if (runId) {
            stateManager.recordError(targetRoot, runId, 4, errMsg);
          }
          passed = false;
          break;
        }

        console.log(`[Step 4: Verification Gate] Build failed. Attempting automated surgical fix (attempt ${buildAttempts}/${maxFixAttempts})...`);
        const fixBefore = snapshotStats(targetRoot);
        if (typeof options.buildFixer === 'function') {
          options.buildFixer(targetRoot, buildAttempts);
        }
        const fixDelta = diffSinceSnapshot(targetRoot, fixBefore);
        if (fixDelta.length > 0) {
          if (Boolean(config.securityChecksEnabled) && !options.skipSecurity) {
            const sec = runSecurityGate(targetRoot, { staged: false });
            if (sec.exitCode !== 0) {
              console.error(`[Step 4: Verification Gate] Fix commit rejected: secret leak detected.`);
              if (runId) {
                stateManager.recordError(targetRoot, runId, 4, 'Fix commit rejected: secret leak detected');
              }
              passed = false;
              gates.build = { status: 'failed', exitCode: 1, durationMs: Date.now() - start, error: 'Fix commit rejected: secret leak detected' };
              break;
            }
          }
          stageAndCommitOnly(targetRoot, fixDelta, `fix(${specSlug}): resolve build failure (attempt ${buildAttempts})`);
        }
      }
    }
  }

  if (!enableTestingFeatures) {
    gates.test = { status: 'skipped', reason: 'enableTestingFeatures is false' };
    console.log('[Step 4: Verification Gate] Test execution skipped (enableTestingFeatures: false).');
  } else if (reqTests && passed) {
    const testCmd = (config.verification && config.verification.testCommand) || 'npm test';
    const configuredScope = testSelection.resolveTestScope(verificationConfig);
    let recordedFullTests = false;
    if (runId) {
      try {
        recordedFullTests = recordedVerificationOf(stateManager.loadRunState(targetRoot, runId)).fullTests;
      } catch (e) {}
    }
    const fullTestsForced = Boolean(options.fullTests) || recordedFullTests;
    const resolvedScope = fullTestsForced ? 'full' : configuredScope;
    if ((config && config.testScopeAbsent) || verificationConfig.testScope === undefined || verificationConfig.testScope === null) {
      // Spec 00153 AC1: absent config resolves to affected; --full-tests only
      // overrides the effective scope for this run, never the resolution.
      console.log(`[Step 4: Verification Gate] verification.testScope absent, resolved to affected; --full-tests: ${fullTestsForced}${fullTestsForced ? ' (full override forced)' : ''}.`);
    } else if (fullTestsForced) {
      console.log('[Step 4: Verification Gate] --full-tests override forces full scope (testScope: full).');
    }
    const affectedTestCmd = typeof verificationConfig.affectedTestCommand === 'string' && verificationConfig.affectedTestCommand.trim().length > 0
      ? verificationConfig.affectedTestCommand
      : null;
    const cumulativeChanged = new Set();
    let cumulativeInitialized = false;
    let runBaseCommit = (options && (options.baseCommit || options.base)) || null;
    if (!runBaseCommit && runId) {
      try {
        const loaded = stateManager.loadRunState(targetRoot, runId);
        if (loaded && typeof loaded.baseCommit === 'string' && loaded.baseCommit.trim()) {
          runBaseCommit = loaded.baseCommit.trim();
        }
      } catch (e) {}
    }
    if (typeof runBaseCommit === 'string') runBaseCommit = runBaseCommit.trim() || null;
    console.log(`[Step 4: Verification Gate] Executing test command (scope: ${resolvedScope}): "${resolvedScope === 'affected' && affectedTestCmd ? affectedTestCmd : testCmd}"...`);
    const start = Date.now();
    let testPassed = false;
    let testAttempts = 0;
    const maxFixAttempts = (typeof options.testFixer === 'function') ? 3 : 0;
    let lastErr = null;

    while (!testPassed && testAttempts <= maxFixAttempts) {
      let attemptCmd = testCmd;
      let attemptFallbackReason = null;
      let attemptSelected = [];
      let attemptTotal = 0;
      let attemptSelectorMs = 0;
      if (resolvedScope === 'full') {
        attemptFallbackReason = 'full-mode';
      } else if (!affectedTestCmd) {
        attemptFallbackReason = 'no-affected-command';
      } else {
        const selectorStart = Date.now();
        try {
          // Delta discovery is fail-closed: any git failure marks the
          // attempt selector-error so the gate runs the full testCmd below
          // instead of an affected command over an incomplete (possibly
          // empty) delta. getStatusFiles propagates via throwOnError; the
          // outer catch still guards selectAffectedTests itself.
          let deltaDiscoveryFailed = false;
          if (!cumulativeInitialized) {
            try {
              for (const f of testSelection.computeChangedFiles(targetRoot, runBaseCommit ? { baseCommit: runBaseCommit } : undefined)) cumulativeChanged.add(f);
            } catch (e) {
              deltaDiscoveryFailed = true;
            }
            cumulativeInitialized = true;
          }
          if (!deltaDiscoveryFailed) {
            try {
              for (const f of getStatusFiles(targetRoot, { throwOnError: true })) cumulativeChanged.add(f);
            } catch (e) {
              deltaDiscoveryFailed = true;
            }
          }
          if (deltaDiscoveryFailed) {
            attemptFallbackReason = 'selector-error';
          } else {
            const selection = testSelection.selectAffectedTests({
              root: targetRoot,
              changed: [...cumulativeChanged],
              baseCommit: runBaseCommit,
              testPatterns: config.implementation && config.implementation.testPatterns,
              maxImportDepth: 1
            });
            attemptSelected = Array.isArray(selection.selected) ? selection.selected : [];
            attemptTotal = typeof selection.total === 'number' ? selection.total : 0;
            if (selection.mode === 'affected' && !(attemptSelected.length === 0 && cumulativeChanged.size > 0)) {
              attemptCmd = affectedTestCmd.replace(/\{files\}/g, attemptSelected.map(s => quotePath(s.file)).join(' '));
            } else if (selection.mode === 'affected') {
              // An empty selection over a non-empty delta widens to full;
              // a genuinely empty delta keeps the legacy affected path (an
              // empty {files} list) — only git failures fail closed above.
              attemptFallbackReason = 'empty-selection';
            } else {
              attemptFallbackReason = selection.fallbackReason || 'selector-error';
            }
          }
        } catch (e) {
          attemptFallbackReason = 'selector-error';
          attemptSelected = [];
          attemptTotal = 0;
        }
        attemptSelectorMs = Date.now() - selectorStart;
      }
      if (attemptFallbackReason) {
        console.log(`[Step 4: Verification Gate] Test scope fallback: ${attemptFallbackReason}.`);
      }
      try {
        execSync(attemptCmd, { cwd: targetRoot, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: gateTimeoutMs, maxBuffer: 64 * 1024 * 1024 });
        testPassed = true;
        const durationMs = Date.now() - start;
        gates.test = { status: 'passed', exitCode: 0, durationMs, scope: resolvedScope, fallbackReason: attemptFallbackReason, selected: attemptSelected, total: attemptTotal, selectorMs: attemptSelectorMs, treeFingerprint: computeTreeFingerprint(targetRoot) };
        console.log(`[Step 4: Verification Gate] Tests passed (${durationMs}ms).`);
      } catch (err) {
        lastErr = err;
        testAttempts++;
        if (testAttempts > maxFixAttempts) {
          const durationMs = Date.now() - start;
          const errMsg = maxFixAttempts > 0
            ? `Test verification failed after ${maxFixAttempts} attempt(s): ${err.message}`
            : `Test verification failed: ${err.message}`;
          gates.test = { status: 'failed', exitCode: err.status || 1, durationMs, error: errMsg, scope: resolvedScope, fallbackReason: attemptFallbackReason, selected: attemptSelected, total: attemptTotal, selectorMs: attemptSelectorMs, treeFingerprint: computeTreeFingerprint(targetRoot) };
          console.error(`[Step 4: Verification Gate] ${errMsg}`);
          if (runId) {
            stateManager.recordError(targetRoot, runId, 4, errMsg);
          }
          passed = false;
          break;
        }

        console.log(`[Step 4: Verification Gate] Tests failed. Attempting automated surgical fix (attempt ${testAttempts}/${maxFixAttempts})...`);
        const testFixBefore = snapshotStats(targetRoot);
        if (typeof options.testFixer === 'function') {
          options.testFixer(targetRoot, testAttempts);
        }
        const testFixDelta = diffSinceSnapshot(targetRoot, testFixBefore);
        for (const f of testFixDelta) cumulativeChanged.add(f);
        if (testFixDelta.length > 0) {
          if (Boolean(config.securityChecksEnabled) && !options.skipSecurity) {
            const sec = runSecurityGate(targetRoot, { staged: false });
            if (sec.exitCode !== 0) {
              console.error(`[Step 4: Verification Gate] Fix commit rejected: secret leak detected.`);
              if (runId) {
                stateManager.recordError(targetRoot, runId, 4, 'Fix commit rejected: secret leak detected');
              }
              passed = false;
              gates.test = { status: 'failed', exitCode: 1, durationMs: Date.now() - start, error: 'Fix commit rejected: secret leak detected', scope: resolvedScope, fallbackReason: attemptFallbackReason, selected: attemptSelected, total: attemptTotal, selectorMs: attemptSelectorMs, treeFingerprint: computeTreeFingerprint(targetRoot) };
              break;
            }
          }
          stageAndCommitOnly(targetRoot, testFixDelta, `fix(${specSlug}): resolve test failure (attempt ${testAttempts})`);
        }
      }
    }
  }

  // Spec 00178 AC1/AC2: persist the final Step 4 test-gate outcome keyed by
  // the tree it finished on (after any fix attempts). `.sdw/state` is excluded
  // from the hash, so writing the record cannot invalidate itself.
  if (gates.test && gates.test.status && runId && specSlug) {
    try {
      const treeHash = gateRecord.computeTreeHash(targetRoot);
      const head = gateRecord.readHead(targetRoot);
      const recordedAt = new Date().toISOString();
      const recordFile = gateRecord.gateRecordPath(targetRoot, specSlug);
      gates.test.treeHash = treeHash || null;
      gates.test.head = head;
      gates.test.recordedAt = recordedAt;
      gates.test.gateRecordFile = path.relative(targetRoot, recordFile).split(path.sep).join('/');
      gateRecord.writeGateRecord(targetRoot, specSlug, {
        gate: 'test',
        status: gates.test.status,
        runId,
        specSlug,
        treeHash,
        head,
        generatedAt: recordedAt,
        evidence: {
          scope: gates.test.scope === undefined ? null : gates.test.scope,
          fallbackReason: gates.test.fallbackReason === undefined ? null : gates.test.fallbackReason,
          selected: gates.test.selected,
          total: gates.test.total === undefined ? null : gates.test.total,
          durationMs: gates.test.durationMs === undefined ? null : gates.test.durationMs,
          selectorMs: gates.test.selectorMs === undefined ? null : gates.test.selectorMs
        }
      });
      console.log(`[Step 4: Verification Gate] Recorded test gate "${gates.test.status}" in ${gates.test.gateRecordFile} (tree hash ${treeHash || 'unavailable'}).`);
    } catch (e) {
      console.warn(`[Step 4: Verification Gate] Could not record test gate (${e.message}); later gates fail closed and rerun.`);
    }
  }

  return { passed, gates };
}

function loadProjectConfig(targetRoot, options = {}) {
  const root = targetRoot ? path.resolve(targetRoot) : process.cwd();
  let config = null;

  try {
    const scriptPath = resolveSkillScript(root, 'sdw-config', path.join('scripts', 'sdw_config.cjs'), options);
    const sdwConfig = scriptPath ? require(scriptPath) : require('../../sdw-config/scripts/sdw_config.cjs');
    if (sdwConfig && typeof sdwConfig.loadConfig === 'function') {
      config = sdwConfig.loadConfig(root, options);
    }
  } catch (e) {}

  if (!config) {
    const configFile = path.join(root, '.sdw', 'config.json');
    let raw = null;
    if (fs.existsSync(configFile)) {
      try { raw = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch (e) {}
    }
    const normRoot = root.replace(/\\/g, '/');
    const resolved = {};
    for (const [k, v] of Object.entries(raw || {})) {
      resolved[k] = typeof v === 'string' ? v.replace(/\{projectRoot\}/g, normRoot) : v;
    }
    config = {
      specsDir: path.join(root, '.sdw', 'specs').replace(/\\/g, '/'),
      enableTestingFeatures: false,
      scoreMin: 9,
      scmCodeReviewEnabled: false,
      pushDelivery: false,
      stateDir: path.join(root, '.sdw', 'state').replace(/\\/g, '/'),
      autoResolveGaps: false,
      securityChecksEnabled: false,
      useWorktrees: false,
      enableParallelDAG: false,
      parallelDagMinAcs: 6,
      useFeatureBranches: false,
      scmProvider: 'none',
      ...resolved,
      implementation: {
        mode: 'subagent',
        command: null,
        timeoutMs: 1800000,
        segregateTests: true,
        testPatterns: ['tests/**', '**/*.test.*', '**/*.spec.*'],
        envAllowlist: ['PATH', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'LANG', 'LC_ALL'],
        ...((resolved && resolved.implementation) || {})
      },
      verification: {
        testScope: 'affected',
        affectedTestCommand: null,
        ...((resolved && resolved.verification) || {})
      },
      dag: {
        maxUnits: 5,
        maxAcsPerUnit: 5,
        maxFilesPerUnit: 3,
        ...((resolved && resolved.dag && typeof resolved.dag === 'object' && !Array.isArray(resolved.dag)) ? resolved.dag : {})
      }
    };
  }

  // Every subcommand that reads configuration from a sandbox clone must inherit
  // the isolation, not only cmdRun. The marker is the single source of truth.
  const marker = sandbox.readMarker(root);
  if (marker) {
    applySandboxIsolation(config, options, {
      runId: marker.runId,
      root,
      branch: marker.branch,
      sourceRoot: marker.sourceRoot
    });
    options._effectiveRoot = root;
  }
  // Spec 00153 AC1: loadConfig merges DEFAULT_CONFIG.verification.testScope
  // ('affected'), so the merged value can never signal absence. Preserve the
  // raw-file absence here so the banner, dry-run, and gate producers can
  // announce that an absent verification.testScope resolved to affected.
  try {
    const rawText = fs.readFileSync(path.join(root, '.sdw', 'config.json'), 'utf8');
    const rawCfg = JSON.parse(rawText);
    const rawVerification = rawCfg && rawCfg.verification && typeof rawCfg.verification === 'object' ? rawCfg.verification : null;
    config.testScopeAbsent = !rawVerification || rawVerification.testScope === undefined || rawVerification.testScope === null;
  } catch (e) {
    config.testScopeAbsent = true;
  }
  return config;
}

// Spec 00184: resolve the model-related config from .sdw/config.json as it reads
// at dispatch start. A mid-session edit to a role's llmConfig applies from the
// next dispatch of that role. Only llmConfig and availableModels are refreshed;
// every other key keeps the entry-time object so the turbo policy snapshot,
// branching, and paths never drift mid-run (AC3). Each call returns a fresh
// object, so an envelope already built for an in-flight dispatch keeps its
// resolved model and effort (AC2), and the fresh availableModels drives the
// existing unavailable-model fallback in the envelope resolvers (AC4).
function resolveDispatchConfig(targetRoot, options = {}, baseConfig = null) {
  const fresh = loadProjectConfig(targetRoot, options);
  const base = baseConfig || fresh;
  return {
    ...base,
    llmConfig: fresh.llmConfig,
    availableModels: fresh.availableModels
  };
}

function resolveSpecPath(specInput, targetRoot, config) {
  if (!specInput) return null;
  const root = targetRoot ? path.resolve(targetRoot) : process.cwd();

  // Try direct path first
  const directPath = path.isAbsolute(specInput) ? specInput : path.resolve(root, specInput);
  if (fs.existsSync(directPath)) {
    return directPath;
  }

  // Try inside configured specsDir
  if (config && config.specsDir) {
    const insideSpecsDir = path.resolve(config.specsDir, specInput);
    if (fs.existsSync(insideSpecsDir)) return insideSpecsDir;
    if (fs.existsSync(`${insideSpecsDir}.md`)) return `${insideSpecsDir}.md`;
    if (fs.existsSync(`${insideSpecsDir}.spec.md`)) return `${insideSpecsDir}.spec.md`;
  }

  // Try inside default .sdw/specs
  const insideDefault = path.resolve(root, '.sdw', 'specs', specInput);
  if (fs.existsSync(insideDefault)) return insideDefault;
  if (fs.existsSync(`${insideDefault}.md`)) return `${insideDefault}.md`;

  return directPath;
}

function resolveSandboxDir(config, root) {
  const value = config && typeof config.sandboxDir === 'string' ? config.sandboxDir : '';
  return sandbox.sandboxParent(root, value);
}

function applySandboxIsolation(config, options, meta) {
  options._sandbox = meta;
  options.push = false;
  config.pushDelivery = false;
  config.scmProvider = 'none';
  config.scmCodeReviewEnabled = false;
  config.useFeatureBranches = false;
  config.useWorktrees = false;
  return config;
}

function buildBranchPlan(branching, specSlug) {
  const integrationBranch = typeof branching.integrationBranch === 'string' && branching.integrationBranch.trim()
    ? branching.integrationBranch.trim()
    : 'auto (origin/HEAD)';
  const workBranch = typeof branching.workBranch === 'string' && branching.workBranch.trim()
    ? branching.workBranch.trim()
    : null;
  // AC10: a null work lane, or one equal to the integration lane, starts from
  // the checked-out branch and needs no pre-start update.
  const workLaneSet = Boolean(workBranch);
  const distinctWorkLane = workLaneSet && workBranch !== branching.integrationBranch;
  const startLane = workLaneSet ? workBranch : 'current branch';
  const afterMerge = branching.syncWorkBranchAfterMerge
    ? (distinctWorkLane
      ? `fast-forward ${workBranch} to ${integrationBranch}${branching.pushSyncedWorkBranch ? `, then push ${workBranch} to origin` : ''}`
      : `fetch origin and fast-forward ${workBranch || 'the work branch'} to origin/${integrationBranch}`)
    : 'none';
  return {
    strategy: branching.strategy,
    source: branching.source,
    startLane,
    update: workLaneSet && Boolean(branching.updateWorkBranch),
    featureBranch: `${branching.featurePrefix}${specSlug}`,
    pullRequestTarget: integrationBranch,
    afterMerge
  };
}

function printRunDryRunPlan(context) {
  const { targetRoot, resolvedSpec, specSlug, config, options, branching: resolvedBranching } = context;
  let branching = resolvedBranching;
  if (!branching) {
    try {
      const sdwConfig = require('../../sdw-config/scripts/sdw_config.cjs');
      branching = sdwConfig.resolveBranching(config);
    } catch (e) {
      branching = { strategy: 'trunk', source: 'default', featurePrefix: 'feature/', workBranch: null, integrationBranch: null, updateWorkBranch: false, syncWorkBranchAfterMerge: false, pushSyncedWorkBranch: false };
    }
  }
  // AC15: the branch plan is resolved from configuration plus a read-only
  // origin/HEAD lookup; no pipeline step, state, branch, or mutation runs.
  const branchPlan = buildBranchPlan(branching, specSlug);
  let validation = null;
  let validatorFailure = null;
  try {
    const validatorPath = resolveSkillScript(targetRoot, 'sdw-spec', path.join('scripts', 'validate_spec.cjs'), options);
    const validator = validatorPath ? require(validatorPath) : require('../../sdw-spec/scripts/validate_spec.cjs');
    validation = validator.validateFile(resolvedSpec, { mode: 'authoring' });
  } catch (e) {
    // Fail closed: an unvalidated specification must never look like a passing plan.
    validatorFailure = e;
  }

  const validationErrors = validation && Array.isArray(validation.errors) ? validation.errors : [];
  const errors = validatorFailure
    ? [{ message: `Validator unavailable: ${validatorFailure.message}` }]
    : validationErrors;
  const valid = Boolean(validation && validation.ok);
  const turbo = Boolean(options.turbo);
  let turboAcCount = null;
  if (turbo) {
    try {
      turboAcCount = dagPlanner.parseAcceptanceCriteria(fs.readFileSync(resolvedSpec, 'utf8')).length;
    } catch (e) {
      turboAcCount = null;
    }
  }
  const turboLimits = turbo ? turboRunGuardrailLimitsOf(config, targetRoot, options) : null;
  const turboPlan = turbo ? {
    mode: 'turbo',
    acCount: turboAcCount,
    acLimit: turboLimits.acLimit,
    targetFileLimit: turboLimits.targetFileLimit,
    preliminaryGuardrail: turboAcCount !== null && turboAcCount > turboLimits.acLimit ? 'refuse' : 'pass',
    preliminaryBasis: 'acceptance-criterion count only; the target-file count is evaluated at Step 3 after Step 2 resolution'
  } : null;
  const steps = turbo ? [
    '1 derivation',
    '2 refinement (lite: gaps auto-resolved unless --interactive)',
    '3 dag_generation (skipped: turbo)',
    '4 implementation (1 synthetic task)',
    '5 scoring (skipped: turbo)',
    '6 delivery_commit',
    '7 code_review (skipped: turbo)',
    '8 pr_preparation (retained: gates, PR, fix/converge loop)'
  ] : [
    '1 derivation',
    '2 refinement',
    '3 dag_generation',
    '4 implementation',
    '5 scoring',
    '6 delivery_commit',
    '7 code_review',
    '8 pr_preparation'
  ];
  const settings = {
    scoreMin: config.scoreMin !== undefined ? config.scoreMin : 9,
    pushDelivery: Boolean(config.pushDelivery),
    scmProvider: config.scmProvider || 'none',
    useFeatureBranches: Boolean(config.useFeatureBranches),
    useWorktrees: Boolean(config.useWorktrees),
    branching: branchPlan.strategy,
    mode: turbo ? 'turbo' : 'full'
  };

  const verificationSummary = verificationSummaryFor(config, options);
  const parallelFallbackReason = resolveRunParallelFallbackReason({ targetRoot, resolvedSpec, config, options });

  if (options.json) {
    console.log(JSON.stringify({
      mode: 'dry-run',
      executed: false,
      valid,
      specSlug,
      specPath: normalizePath(path.relative(targetRoot, resolvedSpec)),
      root: normalizePath(targetRoot),
      settings,
      verification: verificationSummary,
      branchPlan,
      steps,
      ...(turboPlan ? { turbo: turboPlan } : {}),
      errors
    }, null, 2));
    return valid ? 0 : 1;
  }

  if (!valid) {
    console.error(`[sdw-run dry-run] Specification validation failed: ${normalizePath(path.relative(targetRoot, resolvedSpec))}`);
    for (const error of errors) {
      console.error(`  ${error.ac ? `${error.ac}: ` : ''}${error.message}`);
    }
    console.error('  Non-canonical specification: rewrite the spec using the dual-layer spec format.');
    return 1;
  }

  console.log(`[sdw-run dry-run] Specification: ${normalizePath(path.relative(targetRoot, resolvedSpec))} (${specSlug})`);
  console.log(`[sdw-run dry-run] Target root: ${normalizePath(targetRoot)}`);
  console.log(`[sdw-run dry-run] Settings: scoreMin=${settings.scoreMin}, pushDelivery=${settings.pushDelivery}, scmProvider=${settings.scmProvider}, useFeatureBranches=${settings.useFeatureBranches}, useWorktrees=${settings.useWorktrees}, branching=${settings.branching}`);
  console.log(`[sdw-run dry-run] ${formatVerificationSummary(verificationSummary)}.`);
  console.log(`[sdw-run dry-run] Strategy: ${branchPlan.strategy}`);
  console.log(`[sdw-run dry-run] Start lane: ${branchPlan.startLane} (update: ${branchPlan.update ? 'yes' : 'no'})`);
  console.log(`[sdw-run dry-run] Feature branch: ${branchPlan.featureBranch}`);
  console.log(`[sdw-run dry-run] Pull request target: ${branchPlan.pullRequestTarget}`);
  console.log(`[sdw-run dry-run] After merge: ${branchPlan.afterMerge}`);
  console.log(`[sdw-run dry-run] Steps: ${steps.join(' -> ')}`);
  if (parallelFallbackReason) {
    console.log(`[sdw-run dry-run] Parallel DAG fallback: execMode=sequential reason=${parallelFallbackReason}`);
  }
  if (turboPlan) {
    console.log('[sdw-run dry-run] Mode: turbo (Steps 3, 5, and 7 skipped; Step 8 retained).');
    console.log(`[sdw-run dry-run] Turbo guardrail (preliminary): ${turboPlan.acCount} acceptance criteria (limit ${turboPlan.acLimit}) -> ${turboPlan.preliminaryGuardrail}; target-file count evaluated at Step 3.`);
  }
  console.log('[sdw-run dry-run] No steps executed (--dry-run).');
  return 0;
}

/**
 * Spec 00069: a refused plan is a failed Step 3, never a dispatched task. The
 * refusal names the bucket rule or the declaration the specification must add.
 */
function refuseDagPlan(targetRoot, state, plan, options) {
  const isCapRefusal = plan.reason === 'cap-exceeded';
  const isExactCoverageRefusal = plan.reason === 'exact-files-uncovered';
  const isUnmappedOrderedStepRefusal = plan.reason === 'unmapped-ordered-step';
  const unmappedStepNumber = plan.stepNumber !== undefined ? plan.stepNumber
    : (plan.step !== undefined ? plan.step : (plan.orderedStep && plan.orderedStep.number));
  const unmappedDeliverable = plan.deliverable
    || (plan.orderedStep && plan.orderedStep.text)
    || plan.error || '';
  const detail = plan.reason === 'missing-target-file'
    ? `fallback rule "${plan.fallbackRule}" names files the repository lacks: ${plan.missingFiles.join(', ')}`
    : (isUnmappedOrderedStepRefusal
      ? `ordered step ${unmappedStepNumber} deliverable cannot be assigned to a DAG task unit: ${unmappedDeliverable}`
      : (isExactCoverageRefusal
        ? `Exact files in no task write set: ${(plan.missingExactFiles || []).join(', ')}; ${plan.declaration || 'assign each Exact path to a task write set or split the specification'}`
        : `the specification names no implementation file and declares no new file; ${plan.declaration}`));
  const message = isCapRefusal
    ? (plan.error || `split-required tasks-needed=${plan.tasksNeeded} cap=5`)
    : `DAG plan refused (${plan.reason}): ${detail}.`;
  console.error(`[Step 3: DAG Generation] ${message}`);
  if (isCapRefusal) {
    for (const entry of plan.splitProposal || []) {
      console.error(`[Step 3: DAG Generation] splitProposal: ${entry.slug} acIds=${(entry.acIds || []).join(',')} files=${(entry.targetFiles || []).join(',')}`);
    }
  }
  const step3Artifact = (plan.exactFileCoverage
    || (Array.isArray(plan.orderedStepCoverage) && plan.orderedStepCoverage.length > 0))
    ? artifactWriter.writeStep3Artifact({
      targetRoot,
      specSlug: plan.specSlug || state.specSlug,
      runId: state.runId,
      dagPlan: plan,
      artifactsDir: state.artifactsDir
    })
    : null;
  let next = stateManager.updateStepState(
    targetRoot,
    state.runId,
    3,
    'failed',
    { ...plan, refused: plan.reason, error: message, tasks: plan.tasks || [] },
    null,
    step3Artifact ? { artifact: step3Artifact } : undefined
  );
  if (plan.exactFileCoverage) {
    next.exactFileCoverage = plan.exactFileCoverage;
  }
  if (plan.orderedStepCoverage) {
    next.orderedStepCoverage = plan.orderedStepCoverage;
  }
  next.status = 'failed';
  stateManager.saveRunState(targetRoot, next);
  options._runResult = { runId: state.runId, status: 'failed', error: message };
  return next;
}

function cmdRun(options) {
  const ackError = ackPrepareError(options);
  if (ackError) {
    console.error(`[sdw-run] Error: ${ackError}`);
    options._runResult = { error: ackError };
    return 1;
  }
  // Spec 00113 AC3: sdw-batch hands the reload record over as a JSON CLI
  // argument (fresh delegations) or an object (programmatic callers).
  let harnessReload = options.harnessReload || null;
  if (typeof harnessReload === 'string') {
    try { harnessReload = JSON.parse(harnessReload); } catch (e) { harnessReload = null; }
  }
  if (!harnessReload || typeof harnessReload !== 'object' || Array.isArray(harnessReload)) harnessReload = null;
  let targetRoot = options.root ? path.resolve(options.root) : process.cwd();
  const sourceRoot = targetRoot;
  let sandboxMeta = null;

  if (options.dryRun && options.sandbox) {
    console.error('[sdw-run] Error: --dry-run and --sandbox are mutually exclusive: --dry-run prints a plan only, --sandbox executes the pipeline in an isolated clone.');
    options._runResult = { error: '--dry-run and --sandbox are mutually exclusive' };
    return 1;
  }
  if (options.sandbox && options.push) {
    console.error('[sdw-run] Error: --sandbox and --push are mutually exclusive: a sandbox run never pushes.');
    options._runResult = { error: '--sandbox and --push are mutually exclusive' };
    return 1;
  }
  if (options.turbo && options.refineMode) {
    console.error('[sdw-run] Error: --turbo and --second-pass are mutually exclusive: turbo implements a specification, second pass refines one already delivered.');
    options._runResult = { error: '--turbo and --second-pass are mutually exclusive' };
    return 1;
  }

  let sdwConfig = null;
  try {
    const sdwConfigScript = resolveSkillScript(targetRoot, 'sdw-config', path.join('scripts', 'sdw_config.cjs'), options);
    sdwConfig = sdwConfigScript ? require(sdwConfigScript) : require('../../sdw-config/scripts/sdw_config.cjs');
  } catch (e) {}
  let config = loadProjectConfig(targetRoot, options);
  // AC9/AC10: fail closed, but resolve configuration first so a configured
  // skillsRoot (or {skillsRoot} token) is honored instead of only CLI options.
  const detectedSkillsRoot = config && config.skillsMode && config.skillsMode !== 'unknown'
    ? config.skillsRoot
    : undefined;
  const skillsInfo = sdwConfig && typeof sdwConfig.resolveSkillsRoot === 'function'
    ? sdwConfig.resolveSkillsRoot({ root: targetRoot, callerDir: __dirname, skillsRoot: options.skillsRoot || detectedSkillsRoot })
    : null;
  if (!skillsInfo || !skillsInfo.exists) {
    console.error('Error: No valid skills directory found on disk (checked configured skillsRoot, project-local, and global $HOME/.agents/skills).');
    options._runResult = { error: 'Missing skills directory on disk' };
    return 1;
  }

  // AC10: honor the skills root resolved from .sdw/config.json for dynamic script resolution
  const resolveOptions = (detectedSkillsRoot && !options.skillsRoot)
    ? { ...options, skillsRoot: detectedSkillsRoot }
    : options;
  const effectiveMinScore = options.minScore !== undefined ? options.minScore : (config.scoreMin !== undefined ? config.scoreMin : 9);

  const resolvedSpec = resolveSpecPath(options.specPath, targetRoot, config);
  if (!resolvedSpec || !fs.existsSync(resolvedSpec)) {
    console.error(`Error: Specification file not found: "${options.specPath}"`);
    options._runResult = { error: `Specification file not found: "${options.specPath}"` };
    return 1;
  }

  const rawSpecContent = fs.readFileSync(resolvedSpec, 'utf8');
  const specBasename = path.basename(resolvedSpec, path.extname(resolvedSpec));
  const slugMatch = rawSpecContent.match(/slug:\s*([^\r\n]+)/);
  const specSlug = slugMatch ? slugMatch[1].trim() : specBasename.replace(/^step-\d+-/, '');

  try {
    assertSafeSlug(specSlug);
  } catch (slugErr) {
    console.error(`[sdw-run] ${slugErr.message}`);
    options._runResult = { error: slugErr.message };
    return 1;
  }

  // AC9, AC14, AC15: resolve the branch lanes once so branch activation, run
  // state, and the dry-run plan share the same names and flags.
  let branching;
  try {
    if (!sdwConfig || typeof sdwConfig.resolveBranching !== 'function') {
      throw new Error('sdw-config resolveBranching is unavailable.');
    }
    branching = sdwConfig.resolveBranching(config);
  } catch (branchConfigErr) {
    console.error(`[sdw-run] ${branchConfigErr.message}`);
    options._runResult = { error: branchConfigErr.message };
    return 1;
  }
  const featureBranchName = `${branching.featurePrefix}${specSlug}`;

  // Plan-only dry run: validate the specification and print the plan without
  // touching run state, artifacts, branches, worktrees, or clones (spec 029 AC1-AC3).
  if (options.dryRun) {
    // AC15: resolve an `auto` lane read-only from origin/HEAD so the plan shows
    // the same start lane, update step, and PR target the real run will use.
    try {
      if (!branching.integrationBranch || !String(branching.integrationBranch).trim()) {
        const head = String(execSync('git symbolic-ref --short refs/remotes/origin/HEAD', {
          cwd: targetRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
        }) || '').trim();
        const resolved = head.replace(/^origin\//, '');
        if (resolved) {
          branching.integrationBranch = resolved;
          if (branching.mirrorWorkToIntegration && (!branching.workBranch || !String(branching.workBranch).trim())) {
            branching.workBranch = resolved;
          }
        }
      }
    } catch (autoErr) {
      // No remote default branch: keep the configuration-only lanes.
    }
    return printRunDryRunPlan({ targetRoot, resolvedSpec, specSlug, config, options, branching });
  }

  // Spec 00045 AC4: refuse to start a second run while another run for the same
  // specification is still open. Reusing an explicit --run-id restores that run
  // instead of creating a new one; --new-run is the intentional override.
  const stateDir = path.resolve((config && config.stateDir) || path.join(targetRoot, '.sdw', 'state'));
  const restoresExplicitRun = Boolean(options.runId
    && fs.existsSync(path.join(stateDir, `${options.runId}.state.json`)));
  if (!options.newRun && !restoresExplicitRun) {
    const openRuns = findOpenRunsForSpec(stateDir, specSlug);
    if (openRuns.length > 0) {
      const existing = openRuns[0];
      const message = `Specification "${specSlug}" already has an open run "${existing.runId}" (status: ${existing.status}). Continue it with: node "${normalizePath(runCommandPath())}" resume --run-id ${existing.runId}. Pass --new-run to start a new run intentionally.`;
      console.error(`[sdw-run] Blocked: ${message}`);
      options._runResult = { error: message };
      return 1;
    }
  }

  const startStep = options.startStep || (options.step ? options.step : 1);

  // Spec 00166 AC8 + CR-004: a non-canonical specification must not create
  // a sandbox clone as a side effect before failing. Perform the
  // canonical-format check before sandbox creation for sandbox runs only;
  // non-sandbox runs keep the gate at its original position after the
  // preflight refusals (archived, 00168 staleness/batch-delegated exit 6,
  // second-pass), whose contracts precede the format gate there.
  if (options.sandbox && startStep <= 3) {
    const canonicalFormatError = specDerivation.canonicalFormatError(rawSpecContent);
    if (canonicalFormatError) {
      console.error(`[sdw-run] Error: ${canonicalFormatError}`);
      options._runResult = { error: canonicalFormatError };
      return 1;
    }
  }

  // Sandbox execution: run the whole pipeline against an isolated local clone
  // of the committed HEAD (spec 029 AC6-AC18).
  if (options.sandbox) {
    const runId = options.runId || stateManager.generateRunId(specSlug);
    let requestedSandboxDir;
    try {
      requestedSandboxDir = resolveSandboxDir(config, sourceRoot);
    } catch (dirErr) {
      console.error(`[sdw-run] ${dirErr.message}`);
      options._runResult = { error: dirErr.message };
      return 1;
    }
    try {
      sandboxMeta = sandbox.createSandbox({
        sourceRoot,
        runId,
        slug: specSlug,
        specPath: resolvedSpec,
        sandboxDir: requestedSandboxDir
      });
    } catch (sandboxErr) {
      console.error(`[sdw-run] Sandbox creation failed: ${sandboxErr.message}`);
      options._runResult = { error: sandboxErr.message };
      return 1;
    }
    targetRoot = sandboxMeta.absoluteRoot;
    options.runId = runId;
    options._effectiveRoot = targetRoot;
    config = loadProjectConfig(targetRoot, options);
    options._config = config;
    console.log(`[sandbox] Clone created at ${sandboxMeta.root} (branch ${sandboxMeta.branch}, origin removed).`);
    if (sandboxMeta.baselineDirty) {
      console.warn('[sandbox] Warning: working tree is dirty; uncommitted changes are not part of the sandbox baseline.');
    }
    if (sandboxMeta.specCopied) {
      console.log('[sandbox] Specification file was copied into the clone because it is not committed.');
    }
  }

  // Quality check: inspect index.specs.md status if available
  const specIndex = getSpecIndexHelper(targetRoot, resolveOptions);
  let registryStatus = null;
  let forceOverrideRecord = null;
  if (specIndex) {
    try {
      const idxData = specIndex.readIndex({ root: targetRoot });
      if (idxData && idxData.exists) {
        const entry = idxData.entries.find(e => e.slug === specSlug || (specSlug && e.slug && e.slug.includes(specSlug)));
        if (entry) {
          registryStatus = entry.status;
          // AC25: While a specification is marked archived, prevent execution unless override flag
          if (entry.status === 'archived' && !options.force && !options.allowArchived) {
            console.error(`[sdw-run] Blocked: Specification "${specSlug}" is marked "archived" in index.specs.md. Execution prohibited unless --force or --allow-archived is provided.`);
            options._runResult = { error: `Specification "${specSlug}" is marked "archived" in index.specs.md` };
            return 1;
          }
          // AC23: Update or verify specification status as pending
          if (entry.status !== 'completed' && entry.status !== 'archived') {
            specIndex.updateSpecStatus(entry.slug, 'pending', { root: targetRoot });
          }
        }
      }
    } catch (err) {}
  }

  // Spec 00168 pre-flight staleness gate: a completed registry row or a prior
  // delivery (same slug or same frontmatter id+source) refuses a normal run
  // before blueprint/state creation; batch-delegated runs get a structured
  // already-implemented outcome, --force proceeds with an auditable reason,
  // and --second-pass / archived semantics stay untouched.
  // An explicit continuation of an existing run state (resume / re-entry of a
  // paused, in-progress, failed, or completed run) keeps its existing
  // delegation/reconciliation contract instead of being refused as new work.
  const resumesExistingRun = Boolean(options.runId
    && fs.existsSync(stateManager.getStateFilePath(targetRoot, options.runId)));
  if (registryStatus !== 'archived' && !options.refineMode && !resumesExistingRun) {
    const currentFrontmatter = parseSpecFrontmatter(rawSpecContent);
    const priorDelivery = findPriorDelivery(targetRoot, specSlug, { frontmatter: currentFrontmatter });
    if (registryStatus === 'completed' || priorDelivery) {
      const delivering = priorDelivery || { specSlug, runId: null, deliveryCommit: null };
      const alreadyImplementedOutcome = {
        type: 'already-implemented',
        status: 'already-implemented',
        specSlug,
        deliveringSpecSlug: delivering.specSlug || specSlug,
        deliveringRunId: delivering.runId || null,
        deliveryCommit: delivering.deliveryCommit || null,
        registryStatus
      };
      const deliveringRef = `"${alreadyImplementedOutcome.deliveringSpecSlug}"${alreadyImplementedOutcome.deliveringRunId ? ` (run ${alreadyImplementedOutcome.deliveringRunId})` : ''}`;
      const reasonText = registryStatus === 'completed'
        ? `Specification "${specSlug}" is already marked "completed" in index.specs.md.`
        : `Specification "${specSlug}" has a prior delivery by ${deliveringRef} while index.specs.md still records it pending.`;
      if (options.force) {
        const reason = options.reason && String(options.reason).trim()
          ? String(options.reason).trim()
          : `forced rerun of already implemented specification "${specSlug}"`;
        forceOverrideRecord = {
          flag: '--force',
          reason,
          specSlug,
          registryStatus,
          deliveringSpecSlug: alreadyImplementedOutcome.deliveringSpecSlug,
          deliveringRunId: alreadyImplementedOutcome.deliveringRunId,
          deliveryCommit: alreadyImplementedOutcome.deliveryCommit,
          at: new Date().toISOString()
        };
        console.log(`[sdw-run] Forced rerun: ${reasonText} Reason: ${reason}`);
      } else if (options.batchDelegated || options.batch) {
        console.log(`[sdw-run] Already implemented: ${reasonText} Delivered by ${deliveringRef}.`);
        options._runResult = {
          ...alreadyImplementedOutcome,
          runId: options.runId || null,
          outcome: 'already-implemented',
          error: null
        };
        return 6;
      } else {
        const message = `${reasonText} Refusing to re-implement it. Use --second-pass to refine the delivered implementation or --force to rerun explicitly.`;
        console.error(`[sdw-run] Blocked: ${message}`);
        options._runResult = { error: message, status: 'refused', alreadyImplemented: alreadyImplementedOutcome };
        return 1;
      }
    }
  }

  // Second pass (refinement): only an already-delivered specification qualifies.
  let refineBaseCommit = null;
  if (options.refineMode) {
    const priorDelivery = findPriorDeliveryCommit(targetRoot, specSlug);
    const implemented = registryStatus === 'completed' || registryStatus === 'archived' || Boolean(priorDelivery);
    if (!implemented) {
      console.error(`[sdw-run] Blocked: --second-pass refines an already implemented specification, but "${specSlug}" is not recorded as completed in index.specs.md and has no completed run.`);
      options._runResult = { error: `Specification "${specSlug}" is not implemented yet; run it without --second-pass first` };
      return 1;
    }
    refineBaseCommit = priorDelivery || null;
    console.log(`[sdw-run] Second pass mode: refining the delivered implementation${refineBaseCommit ? ` (base ${refineBaseCommit})` : ''}.`);
  }

  // Spec 00166 AC8: a non-canonical specification stops before planning or
  // blueprint creation, naming the rewrite instruction. Gate only
  // canonical-format findings when the run is about to enter planning;
  // unrelated validation findings keep existing behavior, and preflight
  // refusals or runs entering past planning keep their contracts. Sandbox
  // runs additionally apply this same check before clone creation (CR-004).
  if (startStep <= 3) {
    const canonicalFormatError = specDerivation.canonicalFormatError(rawSpecContent);
    if (canonicalFormatError) {
      console.error(`[sdw-run] Error: ${canonicalFormatError}`);
      options._runResult = { error: canonicalFormatError };
      return 1;
    }
  }

  // Resolve feature branches and worktrees settings (AC1, AC2, AC21)
  let useFeatureBranches = Boolean(config.useFeatureBranches);
  let featureBranchSource = 'config';
  if (options.noFeatureBranch) {
    useFeatureBranches = false;
    featureBranchSource = 'cli';
  } else if (options.featureBranch) {
    useFeatureBranches = true;
    featureBranchSource = 'cli';
  }

  let useWorktrees = Boolean(config.useWorktrees);
  let worktreesSource = 'config';
  if (options.turbo && !options.worktrees) {
    useWorktrees = false;
    worktreesSource = 'turbo-default';
  }
  if (options.noWorktrees) {
    useWorktrees = false;
    worktreesSource = 'cli';
  } else if (options.worktrees) {
    useWorktrees = true;
    worktreesSource = 'cli';
  }

  const runtimeOverrides = (options.noWorktrees || options.worktrees || options.noFeatureBranch || options.featureBranch || (options.turbo && !options.worktrees))
    ? { useWorktrees, useFeatureBranches, worktreesSource, featureBranchSource }
    : null;

  // Resolve current and base branch
  let currentBranch = 'main';
  let baseBranch = 'main';
  try {
    currentBranch = execSync('git rev-parse --abbrev-ref HEAD', { cwd: targetRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch (e) {}
  try {
    const originHead = execSync('git symbolic-ref --short refs/remotes/origin/HEAD', { cwd: targetRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    baseBranch = originHead.replace(/^origin\//, '');
  } catch (e) {
    baseBranch = currentBranch;
  }

  // AC2, AC3: `auto` integration lanes resolve to the repository default branch,
  // so mirror presets (github, gitlab) get a concrete work lane.
  if (!branching.integrationBranch || !String(branching.integrationBranch).trim()) {
    branching.integrationBranch = baseBranch;
    if (branching.mirrorWorkToIntegration && (!branching.workBranch || !String(branching.workBranch).trim())) {
      branching.workBranch = baseBranch;
    }
  }

  // AC14: the effective branch values recorded in run state.
  const runBranching = {
    strategy: branching.strategy,
    source: branching.source,
    featurePrefix: branching.featurePrefix,
    featureBranch: useFeatureBranches ? featureBranchName : null,
    workBranch: branching.workBranch,
    integrationBranch: branching.integrationBranch,
    updateWorkBranch: Boolean(branching.updateWorkBranch),
    syncWorkBranchAfterMerge: Boolean(branching.syncWorkBranchAfterMerge),
    pushSyncedWorkBranch: Boolean(branching.pushSyncedWorkBranch)
  };

  let activeBranch = currentBranch;
  let branchReused = false;

  // Feature branch activation before step 1 (AC6, AC8)
  // Dirty working trees are allowed: execution proceeds independently of git
  // state and delivery commits stage only tracked spec files (scoped commits).
  if (useFeatureBranches) {
    const targetBranch = featureBranchName;
    if (currentBranch === targetBranch) {
      // Safety: resumes run with uncommitted delivery changes on the feature
      // branch. Reuse it in place; never checkout, fetch, or fast-forward.
      branchReused = true;
      activeBranch = targetBranch;
      console.log(`[Branch Activation] Already on feature branch "${targetBranch}" (reused).`);
    } else {
      const branchCheck = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${targetBranch}`], { cwd: targetRoot });
      if (branchCheck.status === 0) {
        // AC8: Switch to existing branch and record reuse
        try {
          git(targetRoot, ['switch', targetBranch], { stdio: 'ignore' });
          branchReused = true;
          activeBranch = targetBranch;
          console.log(`[Branch Activation] Reused and switched to existing feature branch "${targetBranch}".`);
        } catch (switchErr) {
          console.error(`[Branch Activation] Failed to switch to branch "${targetBranch}": ${switchErr.message}`);
          return 1;
        }
      } else {
        const workBranch = branching.workBranch;
        // AC6, AC7, AC10: start from the work lane only when it is a distinct,
        // non-empty branch; a null work lane or one equal to the integration
        // lane preserves the trunk behavior (start from the checked-out branch).
        // AC7 still applies to the same-lane case (gitflow): the checked-out work
        // lane is updated in place before the feature branch is created.
        const workBranchSet = typeof workBranch === 'string' && workBranch.trim().length > 0;
        // A configured work lane is always the start point, including gitflow
        // where it equals the integration lane. Trunk behavior (checked-out
        // branch) applies only when no work lane is configured.
        const fromWorkLane = workBranchSet;
        const workLaneCheckedOut = workBranchSet && currentBranch === workBranch;
        const treeIsDirty = () => {
          try {
            return String(git(targetRoot, ['status', '--porcelain'], { stdio: ['ignore', 'pipe', 'ignore'] }) || '').trim().length > 0;
          } catch (e) {
            return false;
          }
        };
        if ((fromWorkLane || workLaneCheckedOut) && branching.updateWorkBranch) {
          try {
            if (workLaneCheckedOut) {
              // A checked-out lane is updated in place: git refuses to fetch into it.
              git(targetRoot, ['fetch', 'origin'], { stdio: 'ignore' });
              try {
                git(targetRoot, ['merge', '--ff-only', `origin/${workBranch}`], { stdio: 'ignore' });
              } catch (mergeErr) {
                // Product guarantee: a dirty tree never blocks activation.
                if (!treeIsDirty()) throw mergeErr;
                console.warn(`[Branch Activation] ${branching.strategy}: skipped the update of "${workBranch}" over dirty files; continuing from the current HEAD.`);
              }
            } else {
              // Update the lane ref without checking it out, so a dirty tree never blocks.
              git(targetRoot, ['fetch', 'origin', `${workBranch}:${workBranch}`], { stdio: 'ignore' });
            }
          } catch (updateErr) {
            const message = `Failed to update work branch "${workBranch}": ${updateErr.message}`;
            console.error(`[Branch Activation] ${message}`);
            options._runResult = { error: message };
            return 1;
          }
        }
        // AC6: Create and switch to new feature branch from the work lane.
        if (fromWorkLane) {
          const laneRef = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${workBranch}`], { cwd: targetRoot });
          if (laneRef.status !== 0) {
            const message = `Work branch "${workBranch}" does not exist locally; cannot start the feature branch.`;
            console.error(`[Branch Activation] ${message}`);
            options._runResult = { error: message };
            return 1;
          }
        }
        const createArgs = fromWorkLane
          ? ['switch', '-c', targetBranch, workBranch]
          : ['switch', '-c', targetBranch];
        const announceCreation = (startPoint) => {
          let startSha = '';
          try { startSha = String(git(targetRoot, ['rev-parse', '--short', 'HEAD'], { stdio: ['ignore', 'pipe', 'ignore'] }) || '').trim(); } catch (shaErr) {}
          console.log(`[Branch Activation] ${branching.strategy}: created ${targetBranch} from ${startPoint}${startSha ? ` at ${startSha}` : ''}.`);
        };
        try {
          git(targetRoot, createArgs, { stdio: 'ignore' });
          branchReused = false;
          activeBranch = targetBranch;
          announceCreation(fromWorkLane ? workBranch : currentBranch);
        } catch (createErr) {
          // Product guarantee: a dirty tree never blocks activation. When the work
          // lane checkout would overwrite dirty files, start from the current branch.
          // Any other creation failure (missing ref, invalid state) is a real error.
          if (fromWorkLane && treeIsDirty()) {
            try {
              git(targetRoot, ['switch', '-c', targetBranch], { stdio: 'ignore' });
              branchReused = false;
              activeBranch = targetBranch;
              console.warn(`[Branch Activation] ${branching.strategy}: work lane "${workBranch}" could not be checked out over dirty files; created ${targetBranch} from ${currentBranch}.`);
              announceCreation(currentBranch);
            } catch (fallbackErr) {
              console.error(`[Branch Activation] Failed to create branch "${targetBranch}": ${fallbackErr.message}`);
              return 1;
            }
          } else {
            console.error(`[Branch Activation] Failed to create branch "${targetBranch}": ${createErr.message}`);
            return 1;
          }
        }
      }
    }
  }

  const baseCommit = options.refineMode && refineBaseCommit
    ? refineBaseCommit
    : (options.baseCommit || getBaseCommit(targetRoot));

  const scmProvider = config.scmProvider || 'none';
  const scmState = {
    provider: scmProvider,
    resolvedFrom: 'config',
    cliInstalled: null,
    cliAuthenticated: null,
    skipped: false,
    skipReason: null,
    errors: []
  };

  // Initialize or restore Run State (AC1, AC2, AC9, AC17)
  let state;
  let createdRunState = false;
  if (options.runId && fs.existsSync(stateManager.getStateFilePath(targetRoot, options.runId))) {
    state = stateManager.loadRunState(targetRoot, options.runId);
    if (options.turbo && runModeOf(state) !== 'turbo') {
      const message = `--turbo conflicts with the recorded mode "${runModeOf(state)}" for run "${state.runId}"; modes lock at creation. Start a new turbo run with --new-run instead.`;
      console.error(`[sdw-run] Blocked: ${message}`);
      options._runResult = { error: message };
      return 1;
    }
    if (options.fullTests === true && !recordedVerificationOf(state).fullTests) {
      const message = `--full-tests conflicts with the recorded fullTests override false for run "${state.runId}"; the override locks at creation. Start a new run with --new-run instead.`;
      console.error(`[sdw-run] Blocked: ${message}`);
      options._runResult = { error: message };
      return 1;
    }
    state.branch = activeBranch;
    state.baseBranch = baseBranch;
    state.branchReused = branchReused;
    state.branching = runBranching;
    if (!state.scm) state.scm = scmState;
    if (runtimeOverrides) state.runtimeOverrides = runtimeOverrides;
    state = stateManager.saveRunState(targetRoot, state);
  } else {
    state = stateManager.createRunState({
      root: targetRoot,
      specPath: options.specPath,
      slug: specSlug,
      runId: options.runId,
      baseCommit,
      branch: activeBranch,
      baseBranch,
      branchReused,
      branching: runBranching,
      runtimeOverrides,
      scm: scmState,
      refineMode: Boolean(options.refineMode),
      mode: options.turbo ? 'turbo' : 'full',
      turboForced: Boolean(options.turbo && options.turboForced),
      turboAuto: Boolean(options.turbo && options.turboAuto),
      verification: verificationSnapshotFor(config, options),
      dag: dagPlanner.resolveDagThresholds({ config })
    });
    createdRunState = true;
  }

  // Spec 00161 AC7/AC9: snapshot the parallel setting and record the effective
  // worktree decision at run creation; resume reads these recorded values.
  if (createdRunState) {
    const parallelDagEnabled = Boolean(config && config.enableParallelDAG === true);
    state.enableParallelDAG = parallelDagEnabled;
    state.parallelDag = { enabled: parallelDagEnabled };
    const parallelWorktreeDecision = resolveParallelWorktreeDecision({ targetRoot, config, options, useWorktrees });
    if (parallelWorktreeDecision) state.worktreeDecision = parallelWorktreeDecision;
    state = stateManager.saveRunState(targetRoot, state);
  }

  // Spec 00168 AC3: a --force rerun over an already-implemented specification
  // records an auditable forced reason in run state.
  if (forceOverrideRecord) {
    state.forceOverride = forceOverrideRecord;
    state.forcedReason = forceOverrideRecord.reason;
    state = stateManager.saveRunState(targetRoot, state);
  }

  // Persist and restore the mode so `resume` continues as a second pass.
  const refineMode = Boolean(options.refineMode || state.refineMode);
  if (refineMode && !state.refineMode) {
    state.refineMode = true;
    state = stateManager.saveRunState(targetRoot, state);
  }

  // Turbo mode (spec 00142): recorded at creation, inherited on resume; a
  // batch-auto item that exceeds the guardrail falls back to full at Step 3.
  let turboMode = isTurboRun(state);
  const turboForced = Boolean(state.turboForced || (options.turbo && options.turboForced));
  const turboAuto = Boolean(state.turboAuto || (options.turbo && options.turboAuto));
  if (turboForced !== Boolean(state.turboForced) || turboAuto !== Boolean(state.turboAuto)) {
    state.turboForced = turboForced;
    state.turboAuto = turboAuto;
    state = stateManager.saveRunState(targetRoot, state);
  }

  if (sandboxMeta) {
    state.sandbox = {
      enabled: true,
      sourceRoot: normalizePath(sourceRoot),
      dir: sandboxMeta.sandboxDir,
      path: sandboxMeta.root,
      branch: sandboxMeta.branch
    };
    state = stateManager.saveRunState(targetRoot, state);
  }

  // Spec 00113 AC3: a delegated reload record rides in run state verbatim;
  // a resume without the record preserves the one already stored.
  if (harnessReload && JSON.stringify(state.harnessReload || null) !== JSON.stringify(harnessReload)) {
    state.harnessReload = harnessReload;
    state = stateManager.saveRunState(targetRoot, state);
  }

  console.log(`[sdw-run] Run "${state.runId}" active at step ${startStep}/8.`);
  console.log(`[sdw-run] State file: ${stateManager.getStateFilePath(targetRoot, state.runId)}`);
  if (turboMode) {
    console.log('[sdw-run] Mode: turbo (explicit short path: Steps 3, 5, and 7 skipped; Step 8 retained; review delegated to CI).');
  }
  {
    // Spec 00153 AC1: the banner shares the dry-run producer so an absent
    // verification.testScope announces its resolution to affected here too.
    const recordedVerification = recordedVerificationOf(state);
    console.log(`[sdw-run] ${formatVerificationSummary(verificationSummaryFor(config, options, recordedVerification.fullTests))}.`);
  }

  let effectiveSpecContent = rawSpecContent;

  // Step 1: Spec Ingestion & Derivation (AC3, AC4)
  if (startStep <= 1 && state.steps[1].status !== 'completed' && state.steps[1].status !== 'skipped') {
    state = stateManager.updateStepState(targetRoot, state.runId, 1, 'in_progress');
    let derivationResult;
    try {
      derivationResult = specDerivation.deriveAgentSpec(rawSpecContent, { slug: specSlug });
    } catch (err) {
      // CR-001: a canonical-format spec can still lack EARS criteria or
      // YAML frontmatter, so deriveAgentSpec throws after run state was
      // persisted. Return the same controlled error shape as the
      // canonical-format gate instead of crashing with a stack trace.
      console.error(`[sdw-run] Error: ${err.message}`);
      state = stateManager.updateStepState(targetRoot, state.runId, 1, 'failed', { error: err.message });
      state.status = 'failed';
      stateManager.saveRunState(targetRoot, state);
      options._runResult = { runId: state.runId, status: 'failed', error: err.message };
      return 1;
    }
    if (derivationResult.derivationNeeded) {
      console.log(`[Step 1: Derivation] Spec reformulated for agentic execution.`);
      effectiveSpecContent = derivationResult.specContent;
      state = stateManager.updateStepState(targetRoot, state.runId, 1, 'completed', { derivationNeeded: true });
    } else {
      console.log(`[Step 1: Derivation] Skipped: input spec is already agent-ready.`);
      state = stateManager.updateStepState(targetRoot, state.runId, 1, 'skipped', { derivationNeeded: false });
    }
  }

  // Step 2: Refinement (Grilling + Technical Planning) (AC1, AC2)
  if (refineMode && startStep <= 2 && state.steps[2].status !== 'completed' && state.steps[2].status !== 'skipped') {
    console.log('[Step 2: Refinement] Second pass: skipping decision-gap grilling; the implementation already exists.');
    state = stateManager.updateStepState(targetRoot, state.runId, 2, 'skipped', { mode: 'refine', reason: 'second pass reviews the delivered implementation' });
  } else if (startStep <= 2 && state.steps[2].status !== 'completed' && state.steps[2].status !== 'skipped') {
    state = stateManager.updateStepState(targetRoot, state.runId, 2, 'in_progress');
    const grillingResult = specGrilling.analyzeSpecificationGaps(effectiveSpecContent, { slug: specSlug, config });

    if (grillingResult.hasGaps) {
      console.log(`[Step 2: Refinement] Detected ${grillingResult.gapsCount} specification decision gaps.`);
      for (const gap of grillingResult.gaps) {
        console.log(`  * Gap [${gap.dimension}]: ${gap.question} -> Default: ${gap.defaultChoice}`);
      }

      const turboLite = turboMode && !options.interactive;
      const pauseForGrilling = (turboMode && options.interactive && !options.unattended)
        || (options.abortOnGaps && !options.unattended && !turboLite);
      if (pauseForGrilling) {
        console.log(`[Step 2: Refinement] User cancellation / gate stop triggered (${turboMode && options.interactive && !options.unattended ? '--interactive' : '--abort-on-gaps'}). Halting without dispatch.`);
        state = stateManager.updateStepState(targetRoot, state.runId, 2, 'paused_grilling_gate', grillingResult);
        state.status = 'paused';
        stateManager.saveRunState(targetRoot, state);
        options._runResult = { runId: state.runId, status: 'paused', error: 'User cancellation at grilling gate' };
        return 3;
      }

      if (turboLite) {
        console.log('[Step 2: Refinement] Turbo lite: auto-resolving decision gaps with recommended defaults (recorded in the blueprint).');
      }
      // Auto-resolve using recommended defaults
      for (const gap of grillingResult.gaps) {
        effectiveSpecContent = specGrilling.applyDecision(effectiveSpecContent, gap.dimension, gap.defaultChoice);
      }
    } else {
      console.log(`[Step 2: Refinement] Grilling check clean: all core decision dimensions covered.`);
    }

    const resolvedGaps = grillingResult.gaps.map(g => ({
      dimension: g.dimension,
      question: g.question,
      chosenOption: g.defaultChoice
    }));

    const step2Advisory = computeStep2Advisory(targetRoot, effectiveSpecContent, { specSlug });
    if (step2Advisory) logStep2Advisory(step2Advisory);

    const refinementOutput = {
      hasGaps: grillingResult.hasGaps,
      gaps: grillingResult.gaps,
      gapsResolved: resolvedGaps,
      blueprint: grillingResult.blueprint,
      ...(step2Advisory ? { advisory: step2Advisory } : {})
    };

    console.log(`[Step 2: Refinement] Refinement complete. Blueprint generated for ${grillingResult.blueprint.targetFiles.length} target file(s).`);
    const step2Artifact = artifactWriter.writeStep2Artifact({
      targetRoot,
      specSlug,
      runId: state.runId,
      grillingResult,
      effectiveSpecContent,
      artifactsDir: state.artifactsDir,
      harnessReload: state.harnessReload || harnessReload
    });
    if (step2Advisory) appendStep2AdvisoryArtifact(targetRoot, step2Artifact, step2Advisory);
    state = stateManager.updateStepState(targetRoot, state.runId, 2, 'completed', refinementOutput, null, { artifact: step2Artifact });
    if (step2Advisory) {
      state.step2 = {
        ...(state.step2 && typeof state.step2 === 'object' && !Array.isArray(state.step2) ? state.step2 : {}),
        advisory: step2Advisory
      };
      state = stateManager.saveRunState(targetRoot, state);
    }
  }

  // Step 3: Complexity Analysis & DAG Task Decomposition (AC3, AC7)
  let dagPlan = null;
  const blueprint = (state.steps[2] && state.steps[2].output && state.steps[2].output.blueprint) || null;
  const implConfig = (options.implementation || config.implementation || {});
  const implMode = options.implementationMode || implConfig.mode || 'subagent';
  const configuredSegregate = config && config.implementation && config.implementation.segregateTests !== undefined
    ? Boolean(config.implementation.segregateTests)
    : true;
  const segregateTests = options.segregateTests !== undefined
    ? Boolean(options.segregateTests)
    : (options.implementation && options.implementation.segregateTests !== undefined
        ? Boolean(options.implementation.segregateTests)
        : configuredSegregate);
  // Spec 00143: the locked turbo mode wins over a corrupted completed
  // Step 3 (legacy full-DAG regeneration on re-entry); repair it to the
  // skipped-turbo record instead of ever regenerating from it.
  if (turboMode && state.steps[3].status === 'completed') {
    state = stateManager.updateStepState(targetRoot, state.runId, 3, 'skipped', {
      ...(state.steps[3].output && typeof state.steps[3].output === 'object' ? state.steps[3].output : {}),
      reason: 'turbo',
      mode: 'turbo'
    });
  }
  // Turbo short path (spec 00142): the Step 3 slot evaluates the size
  // guardrail against Step 2-resolved counts before any dispatch. An
  // explicit single run refuses; a batch-auto item falls back to full; a
  // forced batch item records the exceedance as a bypassed warning.
  // Spec 00162 AC6: dag thresholds are intentionally not consulted under
  // locked turbo, because Step 3 is skipped with reason turbo here.
  if (turboMode && startStep <= 3 && state.steps[3].status !== 'completed' && state.steps[3].status !== 'skipped') {
    const turboAcs = dagPlanner.parseAcceptanceCriteria(effectiveSpecContent);
    const turboTargetFiles = dagPlanner.resolveDeclaredTargetFiles(effectiveSpecContent, { slug: specSlug, blueprint, targetRoot });
    const turboTestFiles = declaredRegressionTestFiles(effectiveSpecContent, {
      targetRoot,
      testPatterns: (config.implementation && config.implementation.testPatterns) || undefined
    });
    const turboTestException = turboTestFiles.length > 0
      ? `\n\nScoped regression-test exception (turbo): the implementation non-goal "Does not edit tests" is waived only for these spec-declared regression test files, which this task must create or modify: ${turboTestFiles.join(', ')}. All other test files remain out of scope.`
      : '';
    const turboLimits = turboRunGuardrailLimitsOf(config, targetRoot, options);
    const verdict = turboGuardrailVerdict(turboAcs.length, turboTargetFiles.length, turboLimits);
    if (!verdict.pass && !turboForced && turboAuto) {
      state.mode = 'full';
      state.turboFallback = { acCount: turboAcs.length, targetFileCount: turboTargetFiles.length, acLimit: verdict.acLimit, targetFileLimit: verdict.targetFileLimit, basis: 'auto-fallback', at: new Date().toISOString() };
      state = stateManager.saveRunState(targetRoot, state);
      turboMode = false;
      console.log(`[Step 3: DAG Generation] Turbo batch-auto item exceeds the size guardrail (ACs ${turboAcs.length}/${verdict.acLimit}, target files ${turboTargetFiles.length}/${verdict.targetFileLimit}); falling back to the full path.`);
    } else if (!verdict.pass && !turboForced) {
      const message = `Turbo refused: specification has ${turboAcs.length} acceptance criteria (limit ${verdict.acLimit}) and ${turboTargetFiles.length} resolved target files (limit ${verdict.targetFileLimit}). Remedy: start a new full run without --turbo (--new-run) or split the specification.`;
      console.error(`[Step 3: DAG Generation] ${message}`);
      state = stateManager.updateStepState(targetRoot, state.runId, 3, 'failed', { turboIneligible: true, reason: 'turbo', acCount: turboAcs.length, targetFileCount: turboTargetFiles.length, acLimit: verdict.acLimit, targetFileLimit: verdict.targetFileLimit, targetFiles: turboTargetFiles, error: message });
      state.status = 'failed';
      state = stateManager.saveRunState(targetRoot, state);
      options._runResult = { runId: state.runId, status: 'failed', error: message };
      return 1;
    } else {
      const guardrail = verdict.pass ? 'pass' : 'bypassed';
      if (!verdict.pass) {
        console.log(`[Step 3: DAG Generation] Turbo forced: guardrail exceeded (ACs ${turboAcs.length}/${verdict.acLimit}, target files ${turboTargetFiles.length}/${verdict.targetFileLimit}); counts recorded as a bypassed warning.`);
      }
      const syntheticTask = {
        id: 'task-turbo',
        title: `Turbo: ${specSlug}`,
        description: 'Implement the whole specification in one task (turbo short path: DAG decomposition skipped). Map every acceptance criterion in evidence acEvidence to an existing project-relative file.',
        coveredAcs: turboAcs.map(ac => ac.id),
        dependencies: [],
        status: 'pending',
        level: 0,
        parallelizable: false,
        turbo: true,
        targetFiles: turboTargetFiles,
        ...(turboTestFiles.length > 0 ? { declaredTestFiles: turboTestFiles } : {}),
        contextPrompt: `You are implementing the feature "${specSlug}" in turbo mode. Satisfy every acceptance criterion:\n${turboAcs.map(ac => `- ${ac.id}: ${ac.text}`).join('\n')}${turboTestException}`
      };
      dagPlan = {
        complexity: { level: 'turbo', score: 0, acCount: turboAcs.length },
        execMode: 'sequential',
        taskCount: 1,
        totalTasks: 1,
        levels: [['task-turbo']],
        turbo: { acCount: turboAcs.length, targetFileCount: turboTargetFiles.length, guardrail },
        tasks: [syntheticTask]
      };
      state.dagTasks = dagPlan.tasks;
      state = stateManager.saveRunState(targetRoot, state);
      state = stateManager.updateStepState(targetRoot, state.runId, 3, 'skipped', {
        reason: 'turbo',
        mode: 'turbo',
        acCount: turboAcs.length,
        targetFileCount: turboTargetFiles.length,
        acLimit: verdict.acLimit,
        targetFileLimit: verdict.targetFileLimit,
        targetFiles: turboTargetFiles,
        guardrail,
        ...(turboTestFiles.length > 0 ? { declaredTestFiles: turboTestFiles } : {}),
        ...(guardrail === 'bypassed' ? { bypassedWarning: `forced turbo bypassed the size guardrail (ACs ${turboAcs.length}/${verdict.acLimit}, target files ${turboTargetFiles.length}/${verdict.targetFileLimit})` } : {}),
        tasks: dagPlan.tasks,
        totalTasks: 1
      });
      console.log(`[Step 3: DAG Generation] Turbo: DAG decomposition skipped; one synthetic task covers ${turboAcs.length} acceptance criterion(a) across ${turboTargetFiles.length} target file(s) (guardrail ${guardrail}).`);
    }
  }
  if (dagPlan) {
    // Turbo synthetic plan recorded above; Step 4 consumes it unchanged.
  } else if (refineMode && startStep <= 3 && state.steps[3].status !== 'completed' && state.steps[3].status !== 'skipped') {
    state = stateManager.updateStepState(targetRoot, state.runId, 3, 'in_progress');
    const refineAcIds = dagPlanner.parseAcceptanceCriteria(effectiveSpecContent)
      .map(ac => (typeof ac === 'string' ? ac : ac.id));
    dagPlan = {
      complexity: { level: 'refinement', score: 0 },
      totalTasks: 1,
      tasks: [{
        id: 'task-refine',
        title: `Second pass: ${specSlug}`,
        description: 'Audit the delivered implementation against the specification, implement acceptance criteria that are missing or drifted, then apply clear simplification or quality improvements. Changing nothing is acceptable only when every criterion already holds and no drift remains.',
        coveredAcs: refineAcIds,
        dependencies: [],
        targetFiles: []
      }]
    };
    state.dagTasks = dagPlan.tasks;
    state = stateManager.saveRunState(targetRoot, state);
    console.log('[Step 3: DAG Generation] Second pass: one refinement task.');
    state = stateManager.updateStepState(targetRoot, state.runId, 3, 'completed', dagPlan);
  } else if (refineMode && state.steps[3].output) {
    dagPlan = state.steps[3].output;
  } else if (startStep <= 3 && state.steps[3].status !== 'completed' && !turboMode) {
    state = stateManager.updateStepState(targetRoot, state.runId, 3, 'in_progress');
    const testPatterns = (config.implementation && config.implementation.testPatterns) || undefined;
    dagPlan = dagPlanner.generateDagPlan(effectiveSpecContent, { slug: specSlug, blueprint, targetRoot, segregateTests, testPatterns, config, dag: recordedDagOf(state) });
    if (dagPlan.refused) {
      state = refuseDagPlan(targetRoot, state, dagPlan, options);
      return 1;
    }
    // Spec 00161 AC10/AC11: record the run-level sequential fallback on the
    // Step 3 plan so the console, artifact, status, and dispatch all name it.
    if (config && config.enableParallelDAG === true) {
      const decision = state.worktreeDecision;
      const runFallbackReason = decision && decision.effective === false && decision.fallbackReason
        ? decision.fallbackReason
        : (dagPlan.fallbackReason || null);
      if (runFallbackReason) {
        dagPlan.fallbackReason = runFallbackReason;
        dagPlan.execMode = 'sequential';
        for (const task of dagPlan.tasks || []) task.parallelizable = false;
        state.parallelDag = {
          ...(state.parallelDag && typeof state.parallelDag === 'object' ? state.parallelDag : {}),
          enabled: true,
          execMode: 'sequential',
          fallbackReason: runFallbackReason
        };
        console.log(`[Step 3: DAG Generation] Parallel DAG fallback: execMode=sequential reason=${runFallbackReason}`);
      }
    }
    console.log(`[Step 3: DAG Generation] Complexity: ${dagPlan.complexity.level}. Generated ${dagPlan.totalTasks} task(s).`);
    state.dagTasks = dagPlan.tasks;
    state.exactFileCoverage = dagPlan.exactFileCoverage;
    state.orderedStepCoverage = dagPlan.orderedStepCoverage;
    state = stateManager.saveRunState(targetRoot, state);
    const step3Artifact = artifactWriter.writeStep3Artifact({
      targetRoot,
      specSlug,
      runId: state.runId,
      dagPlan,
      artifactsDir: state.artifactsDir
    });
    state = stateManager.updateStepState(targetRoot, state.runId, 3, 'completed', dagPlan, null, { artifact: step3Artifact });
  } else if (state.steps[3].output) {
    dagPlan = state.steps[3].output;
  } else if (turboMode) {
    // Locked turbo with no recorded Step 3 output: reuse the recorded
    // tasks; never regenerate a full DAG under the turbo lock (00143).
    dagPlan = { tasks: state.dagTasks || [], totalTasks: (state.dagTasks || []).length };
  } else {
    const testPatterns = (config.implementation && config.implementation.testPatterns) || undefined;
    dagPlan = dagPlanner.generateDagPlan(effectiveSpecContent, { slug: specSlug, blueprint, targetRoot, segregateTests, testPatterns, config, dag: recordedDagOf(state) });
    if (dagPlan.refused) {
      state = refuseDagPlan(targetRoot, state, dagPlan, options);
      return 1;
    }
  }

  // Step 4: Implementation execution (Spec 028 subagent dispatch / Spec 015 command mode)
  if (startStep <= 4 && state.steps[4].status !== 'completed') {
    state.steps[4].tasks = state.steps[4].tasks || {};
    state.steps[4].gates = state.steps[4].gates || {};

    if (options.simulateFailure) {
      console.error(`[Step 4: Implementation] Unrecoverable failure occurred during subagent execution (AC16).`);
      state = stateManager.updateStepState(targetRoot, state.runId, 4, 'failed', { error: 'Simulated unrecoverable subagent execution failure' });
      stateManager.recordError(targetRoot, state.runId, 4, 'Simulated unrecoverable subagent execution failure');
      options._runResult = { runId: state.runId, status: 'failed', error: 'Simulated unrecoverable subagent execution failure' };
      return 1;
    }

    if (turboMode && !options.worktrees && useWorktrees) {
      useWorktrees = false;
      state.worktreeSkipReason = 'turbo mode: no per-task worktrees unless --worktrees is explicit';
      state = stateManager.saveRunState(targetRoot, state);
    }
    const planLevel = dagPlan.complexity && (typeof dagPlan.complexity === 'string' ? dagPlan.complexity : dagPlan.complexity.level);
    const planUnitCount = new Set((Array.isArray(dagPlan.tasks) ? dagPlan.tasks : []).map((t) => String(t.id).replace(/-(test|impl)$/, ''))).size;
    if (useWorktrees && (planUnitCount <= 1 || planLevel === 'low' || planLevel === 'simple')) {
      state.worktreeSkipReason = 'single low-complexity task';
      useWorktrees = false;
      state = stateManager.saveRunState(targetRoot, state);
    }

    const specAcs = dagPlanner.parseAcceptanceCriteria(effectiveSpecContent);

    if (implMode !== 'subagent' && implMode !== 'command') {
      // Spec 028 AC3: `handoff` (and anything unknown) is rejected, never silently skipped.
      const remediation = implMode === 'handoff'
        ? ' The "handoff" mode was replaced by "subagent".'
        : '';
      const errMsg = `Unknown implementation mode "${implMode}". Allowed: subagent, command.${remediation}`;
      console.error(`[Step 4: Implementation] ${errMsg}`);
      state = stateManager.updateStepState(targetRoot, state.runId, 4, 'failed', { error: errMsg });
      state.status = 'failed';
      stateManager.saveRunState(targetRoot, state);
      options._runResult = { runId: state.runId, status: 'failed', error: errMsg };
      return 1;
    }

    if (implMode === 'subagent') {
      // AC52: subagent mode runs in the primary tree unless a parallel-dag
      // worktree decision was recorded at run creation (spec 00161 AC9).
      const parallelWorktreeDecision = Boolean(
        state.worktreeDecision
        && state.worktreeDecision.effective === true
        && state.worktreeDecision.source === 'parallel-dag'
      );
      if (useWorktrees && !parallelWorktreeDecision) {
        useWorktrees = false;
        state.worktreeSkipReason = 'subagent mode uses the primary working tree; task worktrees are only created in command mode';
        state = stateManager.saveRunState(targetRoot, state);
        console.log(`[Step 4: Worktree] Worktrees skipped in subagent mode; using the primary working tree.`);
      }

      const dispatch = dispatchNextTask({
        targetRoot,
        state,
        dagPlan,
        specAcs,
        specSlug,
        specPath: state.specPath,
        options
      });
      state = dispatch.state;

      if (!dispatch.ok) {
        console.error(`[Step 4: Dispatch] ${dispatch.reason}`);
        state.steps[4].status = 'failed';
        state.status = 'failed';
        stateManager.saveRunState(targetRoot, state);
        options._runResult = { runId: state.runId, status: 'failed', error: dispatch.reason };
        return 1;
      }

      state.status = 'paused';
      state.steps[4].status = 'awaiting_implementation';
      state = stateManager.saveRunState(targetRoot, state);

      if (Array.isArray(dispatch.envelopes) && dispatch.envelopes.length > 1) {
        for (const envelope of dispatch.envelopes) {
          printDispatchEnvelope(envelope, state, options);
        }
      } else {
        printDispatchEnvelope(dispatch.envelope, state, options);
      }

      options._runResult = {
        runId: state.runId,
        status: 'awaiting_implementation',
        currentStep: 4,
        activeTaskId: dispatch.envelope.taskId,
        sequence: dispatch.envelope.sequence
      };

      // AC29: dispatch pause
      return 4;
    } else if (implMode === 'command') {
      // AC21: execute implementation.command once per DAG task
      console.log(`[Step 4: Implementation] Running in command mode for ${dagPlan.tasks.length} task(s)...`);

      if (useWorktrees) {
        const gitCheck = spawnSync('git', ['--version'], { cwd: targetRoot, encoding: 'utf8' });
        const hasGitDir = fs.existsSync(path.join(targetRoot, '.git'));
        if (gitCheck.status !== 0 || !hasGitDir) {
          console.error('[Step 4: Worktree] Git unavailable or not a git repository for worktree operations.');
          state = stateManager.updateStepState(targetRoot, state.runId, 4, 'worktree_failure', { error: 'Git unavailable' });
          return 1;
        }
      }

      const completedTaskIds = new Set(
        Object.keys(state.steps[4].tasks || {}).filter(k => state.steps[4].tasks[k].status === 'completed')
      );

      for (const task of dagPlan.tasks) {
        if (completedTaskIds.has(task.id)) {
          console.log(`  + [${task.id}] Already completed.`);
          continue;
        }

        // Check DAG dependencies (AC9)
        const depCheck = implementationRunner.checkTaskDependencies(dagPlan, task.id, completedTaskIds);
        if (!depCheck.satisfied) {
          const err = `Task ${task.id} has uncompleted dependencies: ${depCheck.missingDependencies.join(', ')}`;
          console.error(`[Step 4: Implementation] ${err}`);
          state = stateManager.updateStepState(targetRoot, state.runId, 4, 'failed', { error: err });
          return 1;
        }

        let wtInfo = null;
        if (useWorktrees) {
          // AC10: branch from latest integrated commit of primary tree
          try {
            wtInfo = implementationRunner.createTaskWorktree(targetRoot, state.runId, task.id);
          } catch (wtErr) {
            console.error(`[Step 4: Worktree] Error creating worktree: ${wtErr.message}`);
            state = stateManager.updateStepState(targetRoot, state.runId, 4, 'worktree_failure', { error: wtErr.message });
            return 1;
          }
        }

        const rendered = implementationRunner.renderTaskPrompt({
          targetRoot,
          specSlug,
          runId: state.runId,
          stateDir: stateManager.resolveStateDir(targetRoot),
          task,
          specAcs,
          useWorktrees,
          taskWorktreeRel: wtInfo ? wtInfo.worktreeRel : null,
          dispatchMode: 'command',
          testPatterns: (config.implementation && config.implementation.testPatterns) || undefined,
          config,
          model: task.model,
          effort: task.effort,
          projectContext: buildProjectContextSection(targetRoot, [specSlug, task.id, task.title, ...(Array.isArray(task.targetFiles) ? task.targetFiles : [])].join(' '))
        });

        // Execute command
        const commandBaseline = implementationRunner.captureDispatchBaseline(targetRoot);
        const cmdResult = implementationRunner.executeTaskCommand({
          config: {
            ...config,
            implementation: implConfig
          },
          task,
          promptFile: rendered.promptFileAbs,
          evidenceFile: rendered.evidenceFileAbs,
          targetRoot,
          worktreeDir: wtInfo ? wtInfo.worktreeAbs : null,
          specSlug
        });

        if (!cmdResult.success) {
          const errMsg = cmdResult.error || `Task command failed for ${task.id}`;
          console.error(`[Step 4: Implementation] Task ${task.id} failed: ${errMsg}`);
          state = stateManager.updateStepState(targetRoot, state.runId, 4, 'failed', { error: errMsg, task: task.id });
          return 1;
        }

        // Validate evidence file
        const evValidation = evidenceValidator.validateEvidenceFile(rendered.evidenceFileAbs, {
          expectedTaskId: task.id,
          specAcs,
          projectRoot: targetRoot,
          taskRole: task.role || (task.id.endsWith('-impl') ? 'implementation' : (task.id.endsWith('-test') ? 'test_author' : undefined)),
          testPatterns: (config.implementation && config.implementation.testPatterns) || undefined,
          ...sandboxFenceOptionsFor(targetRoot, options)
        });

        if (!evValidation.valid) {
          const errMsg = `Evidence validation failed for ${task.id}:\n  ` + evValidation.errors.join('\n  ');
          console.error(`[Step 4: Implementation] ${errMsg}`);
          for (const err of evValidation.errors) {
            if (err.startsWith('Rejecting task:')) {
              console.error(`[Step 4: Implementation] ${err}`);
            }
          }
          state = stateManager.updateStepState(targetRoot, state.runId, 4, 'failed', { error: errMsg, task: task.id });
          return 1;
        }

        const evidenceData = evValidation.data;

        if (turboMode) {
          const turboGate = evidenceValidator.validateTurboEvidenceCompleteness(evidenceData, specAcs, targetRoot);
          if (!turboGate.valid) {
            const errMsg = `Turbo evidence-completeness gate rejected task ${task.id}: no resolvable pointer for ${turboGate.uncovered.join(', ')}. Map every acceptance criterion in "acEvidence" to an existing project-relative file (optional ::test or :line suffix).`;
            console.error(`[Step 4: Implementation] ${errMsg}`);
            state = stateManager.updateStepState(targetRoot, state.runId, 4, 'failed', { error: errMsg, task: task.id });
            return 1;
          }
        }

        // Verify changes exist (AC14, AC15); spec 00123 noChange evidence
        // was already validated (reason, named passing test, explicit
        // "success" status) and needs no listed edits, but the tree is
        // corroborated below. The status is re-checked here so this path
        // never relies on the validator alone.
        const commandNoChange = evidenceData.noChange === true
          && String(evidenceData.status || '').trim().toLowerCase() === 'success'
          && Array.isArray(evidenceData.filesChanged)
          && evidenceData.filesChanged.length === 0;

        // Corroborate the empty claim against the tree (spec 00123 review),
        // mirroring `task finish`: reject when tracked changes were made
        // since the command baseline so the edits are never accepted
        // unattributed or orphaned in the task worktree.
        if (commandNoChange) {
          const unattributedChanges = useWorktrees && wtInfo
            ? implementationRunner.hasWorktreeChanges(wtInfo.worktreeAbs, targetRoot)
            : implementationRunner.hasNewTrackedChanges(targetRoot, commandBaseline);
          if (unattributedChanges) {
            const errMsg = `Task ${task.id} claims no change but the ${useWorktrees && wtInfo ? 'task working tree' : 'primary working tree'} contains tracked changes made since dispatch; refusing the no-change completion.`;
            console.error(`[Step 4: Implementation] ${errMsg}`);
            state = stateManager.updateStepState(targetRoot, state.runId, 4, 'failed', { error: errMsg, task: task.id });
            return 1;
          }
        }

        const hasChanges = commandNoChange || implementationRunner.checkTaskChanges(
          targetRoot,
          wtInfo ? wtInfo.worktreeAbs : null,
          useWorktrees,
          evidenceData.filesChanged,
          useWorktrees ? {} : { baseline: commandBaseline }
        );

        if (!hasChanges) {
          const errMsg = useWorktrees
            ? `Task working tree for ${task.id} contains no changes.`
            : `None of the files listed in filesChanged contain modifications in primary working tree.`;
          console.error(`[Step 4: Implementation] ${errMsg}`);
          state = stateManager.updateStepState(targetRoot, state.runId, 4, 'failed', { error: errMsg, task: task.id });
          return 1;
        }

        let commitSha = null;
        if (useWorktrees && wtInfo && !commandNoChange) {
          try {
            const intRes = implementationRunner.integrateTaskWorktree({
              targetRoot,
              specSlug,
              taskId: task.id,
              taskWorktreeAbs: wtInfo.worktreeAbs,
              taskWorktreeRel: wtInfo.worktreeRel,
              taskBranch: wtInfo.branch
            });
            commitSha = intRes.commitSha;
            state.worktrees = state.worktrees || [];
            state.worktrees.push({
              taskId: task.id,
              path: wtInfo.worktreeRel,
              branch: wtInfo.branch,
              status: 'integrated',
              commitSha
            });
          } catch (cpErr) {
            console.error(`[Step 4: Worktree] ${cpErr.message}`);
            state = stateManager.updateStepState(targetRoot, state.runId, 4, 'worktree_conflict', { error: cpErr.message });
            return 1;
          }
        } else {
          // Spec 00123 (CR-002): a no-change completion skips integration, so
          // its worktree and branch are cleaned up (or recorded for pruning)
          // instead of leaking until the run ends.
          if (useWorktrees && wtInfo && commandNoChange) {
            const cleaned = cleanupNoChangeTaskWorktree(targetRoot, {
              worktreeRel: wtInfo.worktreeRel,
              branches: [wtInfo.branch]
            });
            state.worktrees = state.worktrees || [];
            state.worktrees.push({
              taskId: task.id,
              path: wtInfo.worktreeRel,
              branch: wtInfo.branch,
              status: cleaned.pruneRequired ? 'prune_required_no_change' : 'removed_no_change',
              branchesDeleted: cleaned.branchesDeleted,
              branchesRemaining: cleaned.branchesRemaining,
              noChange: true
            });
          }
          commitSha = getBaseCommit(targetRoot);
        }

        const taskRole = task.role || (task.id.endsWith('-impl') ? 'implementation' : (task.id.endsWith('-test') ? 'test_author' : undefined));
        let checkpointTag = null;
        if (taskRole === 'test_author' && !options.noTaskCheckpoint && !state.refineMode && !commandNoChange) {
          try {
            const checkpoint = checkpointTask(targetRoot, {
              specSlug,
              runId: state.runId,
              taskId: task.id,
              files: evidenceData.filesChanged,
              commitSha: useWorktrees && wtInfo ? commitSha : null
            });
            commitSha = checkpoint.commitSha || commitSha;
            checkpointTag = checkpoint.tag;
            if (checkpoint.tagError) {
              console.warn(`[Step 4: Checkpoint] Warning: checkpoint tag for "${task.id}" was not created: ${checkpoint.tagError}`);
            }
          } catch (chkErr) {
            console.error(`[Step 4: Checkpoint] Error: could not create checkpoint for ${task.id}: ${chkErr.message}`);
            state = stateManager.updateStepState(targetRoot, state.runId, 4, 'failed', { error: chkErr.message, task: task.id });
            return 1;
          }
        }
        state.steps[4].tasks[task.id] = {
          id: task.id,
          role: taskRole,
          title: task.title,
          status: 'completed',
          promptPath: rendered.promptFileRel,
          evidencePath: rendered.evidenceFileRel,
          commitSha,
          checkpointTag,
          filesChanged: evidenceData.filesChanged,
          acIds: evidenceData.acIds,
          ...(turboMode && evidenceData.acEvidence && typeof evidenceData.acEvidence === 'object' ? { acEvidence: evidenceData.acEvidence } : {}),
          ...(commandNoChange ? { noChange: true, noChangeReason: evidenceData.noChangeReason } : {}),
          completedAt: new Date().toISOString()
        };
        completedTaskIds.add(task.id);
        stateManager.saveRunState(targetRoot, state);
        console.log(`[Step 4: Implementation] Task ${task.id} accepted (commit ${commitSha}, ${evidenceData.acIds.length} ACs, ${evidenceData.filesChanged.length} files).`);
      }

      const gateResults = runVerificationGates(targetRoot, config, { ...options, runId: state.runId, slug: specSlug, baseCommit: state.baseCommit });
      if (!gateResults.passed) {
        state = stateManager.loadRunState(targetRoot, state.runId);
        state.steps[4].status = 'failed';
        state.steps[4].gates = gateResults.gates;
        state.status = 'failed';
        // Spec 00071 AC4: fail closed — record the blocking gate, never ship.
        recordBlockedGate(targetRoot, state, failedDeliveryGates(gateResults.gates)[0] || 'tests', { step: 4, detail: 'Step 4 verification gates failed' });
        return 1;
      }
      state.steps[4].gates = gateResults.gates;

      state = stateManager.updateStepState(targetRoot, state.runId, 4, 'completed', {
        tasks: state.steps[4].tasks,
        gates: state.steps[4].gates
      });
    }
  }

  // Second pass with no accepted file changes: report and stop before scoring.
  if (refineMode && startStep <= 5 && state.status !== 'completed' && state.steps[5].status !== 'completed') {
    const acceptedRefineTasks = Object.values(state.steps[4].tasks || {}).filter(t => t.status === 'completed');
    const refineFiles = acceptedRefineTasks.flatMap(t => (Array.isArray(t.filesChanged) ? t.filesChanged : []));
    if (acceptedRefineTasks.length > 0 && refineFiles.length === 0) {
      const refineSummary = acceptedRefineTasks.map(t => t.summary).filter(Boolean).join(' ');
      const refineReport = artifactWriter.writeRefineReport({
        targetRoot,
        specSlug,
        runId: state.runId,
        artifactsDir: state.artifactsDir,
        specPath: state.specPath,
        baseCommit: state.baseCommit,
        outcome: 'no-change',
        deliveryCommit: null,
        score: null,
        summary: refineSummary,
        acIds: (state.dagTasks || []).flatMap(t => t.coveredAcs || []),
        filesChanged: []
      });
      state = stateManager.updateStepState(targetRoot, state.runId, 5, 'skipped', { reason: 'second pass produced no code change' });
      state = stateManager.updateStepState(targetRoot, state.runId, 6, 'skipped', { reason: 'second pass produced no code change', deliveryCommit: null });
      state = stateManager.updateStepState(targetRoot, state.runId, 7, 'skipped', { reason: 'second pass produced no code change' });
      state = stateManager.updateStepState(targetRoot, state.runId, 8, 'skipped', { reason: 'second pass produced no code change; nothing to ship' });
      // Set the outcome fields after the step updates: each update reloads state.
      state.refineReport = refineReport;
      state.deliveryCommitCreated = false;
      state.status = 'completed';
      state.currentStep = 8;
      state = stateManager.saveRunState(targetRoot, state);
      console.log(`[sdw-run] Second pass finished with no code change. Report: ${refineReport || '(not written)'}`);
      options._runResult = { runId: state.runId, status: 'completed', refineOutcome: 'no-change', report: refineReport };
      return 0;
    }
  }

  // Step 5: Conformance Scoring — LLM judge (Spec 027)
  let scoreReport = null;
  if (turboMode && state.steps[5].status !== 'skipped') {
    // Spec 00143: keyed on the locked mode, not step status, so a turbo
    // run never dispatches a judge that `score submit` would refuse.
    console.log('[Step 5: Conformance Scoring] Turbo: judge scoring skipped; evidence completeness already gated at task finish and review is delegated to CI (Step 8 retained).');
    state = stateManager.updateStepState(targetRoot, state.runId, 5, 'skipped', { reason: 'turbo', mode: 'turbo' });
  } else if (!turboMode && startStep <= 5 && state.steps[5].status !== 'completed') {
    state = stateManager.updateStepState(targetRoot, state.runId, 5, 'in_progress');

    const specAcs = dagPlanner.parseAcceptanceCriteria(effectiveSpecContent);
    // Spec 00184: judge dispatch re-resolves llmConfig from the current config
    // instead of reusing the entry-time object captured at command start.
    const judgeDispatchConfig = resolveDispatchConfig(targetRoot, options, config);
    const judgeConfig = scoreEvaluator.resolveJudgeConfig({ ...judgeDispatchConfig, scoring: options.scoring || config.scoring, availableModels: options.availableModels || judgeDispatchConfig.availableModels });
    const judgePaths = scoreEvaluator.resolveJudgePaths({
      targetRoot,
      stateDir: stateManager.resolveStateDir(targetRoot),
      slug: specSlug,
      runId: state.runId
    });
    const scoringTouchedFiles = scoreEvaluator.getTouchedFiles(state.baseCommit, targetRoot);

    // Spec 00119 round 3 (CR-002): judgeUncappedDiffPath is advertised only
    // for the uncapped artifact written by THIS Step 5 capture. A fresh
    // non-truncated capture clears both variables (and deletes any stale
    // artifact from an earlier iteration); a verdict reused from a prior
    // capture keeps that capture's recorded path in the scored output.
    let uncappedDiffRel = null;
    let uncappedCapturedThisRun = false;

    const failClosedScoring = (message, judgeMeta, extra = {}) => {
      const failedReport = {
        score: 0,
        passed: false,
        minScore: effectiveMinScore,
        totalAcs: specAcs.length,
        verifiedCount: 0,
        failingCount: specAcs.length,
        verifiedAcs: [],
        failingAcs: specAcs.map(ac => ({ id: ac.id, text: ac.text, reason: message })),
        touchedFiles: scoringTouchedFiles,
        evidenceLinks: {},
        judge: {
          mode: (judgeMeta && judgeMeta.mode) || judgeConfig.mode,
          criticity: (judgeMeta && judgeMeta.criticity) || judgeConfig.criticity,
          model: judgeConfig.model,
          provider: judgeConfig.provider,
          effort: judgeConfig.effort,
          apiEndpoint: judgeConfig.apiEndpoint,
          reportedScore: null,
          scoreMismatch: false,
          notes: null,
          diffBytes: judgeMeta ? judgeMeta.diffBytes : null,
          diffTruncated: judgeMeta ? Boolean(judgeMeta.diffTruncated) : false
        },
        feedback: `Conformance scoring failed closed: ${message}`,
        ...(uncappedDiffRel ? { judgeUncappedDiffPath: uncappedDiffRel } : {}),
        ...extra
      };
      const failedArtifact = artifactWriter.writeStep5Artifact({
        targetRoot,
        specSlug,
        runId: state.runId,
        scoreReport: failedReport,
        dagPlan,
        artifactsDir: state.artifactsDir
      });
      state = stateManager.updateStepState(targetRoot, state.runId, 5, 'reimplementation_needed', failedReport, message, { artifact: failedArtifact });
      state.score = 0;
      state.scoreIteration = (state.scoreIteration || 0) + 1;
      state.status = 'failed';
      // Spec 00071 AC4: fail closed — record the conformance gate, never ship.
      recordBlockedGate(targetRoot, state, 'conformance', { step: 5, detail: message });
      console.error(`[Step 5: Conformance Scoring] ${message}`);
      options._runResult = { runId: state.runId, status: 'failed', score: 0, error: message };
      return 2;
    };

    // AC8: a specification without acceptance criteria scores 0 and never invokes the judge.
    if (specAcs.length === 0) {
      return failClosedScoring('Specification has no acceptance criteria. Fails closed with score 0/10; the judge is not invoked.', { mode: 'none' });
    }

    const priorScoring = state.steps[5] && state.steps[5].output;
    let verdict = (priorScoring && priorScoring.verdict) || null;
    let judgeResolution = (priorScoring && priorScoring.judgeResolution) || 'agent';
    let judgeMeta = (priorScoring && priorScoring.judge) || {
      mode: judgeConfig.mode,
      criticity: judgeConfig.criticity,
      model: judgeConfig.model,
      provider: judgeConfig.provider,
      effort: judgeConfig.effort,
      apiEndpoint: judgeConfig.apiEndpoint,
      diffBytes: null,
      diffTruncated: false
    };

    // The verdict must cover the criteria the judge actually received, which are
    // recorded when the judge prompt is written.
    const judgeCriteria = (priorScoring && Array.isArray(priorScoring.judgeAcIds) && priorScoring.judgeAcIds.length > 0)
      ? priorScoring.judgeAcIds.map(id => {
          const match = specAcs.find(ac => ac.id === id);
          return { id, text: match ? match.text : '' };
        })
      : specAcs;

    if (verdict) {
      console.log(`[Step 5: Conformance Scoring] Reusing submitted judge verdict (${judgeResolution}).`);
    } else {
      // AC14: If judge subagent was already awaiting judgment, check if timeout elapsed without a valid verdict
      const isSubagentDispatch = priorScoring && priorScoring.judgeResolution === 'subagent';
      if (isSubagentDispatch && priorScoring.status === 'awaiting_judgment' && priorScoring.dispatchedAt) {
        const dispatchedAtMs = new Date(priorScoring.dispatchedAt).getTime();
        const elapsedMs = Date.now() - dispatchedAtMs;
        const timeoutMs = judgeConfig.timeoutMs || scoreEvaluator.JUDGE_TIMEOUT_MS || 600000;
        if (elapsedMs > timeoutMs) {
          // Freshness is a property of the verdict artifact, not of elapsed time:
          // a quota-delayed judge that already wrote a newer verdict must not be zeroed.
          let verdictMtimeMs = null;
          if (priorScoring.judgeVerdictPath) {
            try {
              verdictMtimeMs = fs.statSync(path.resolve(targetRoot, priorScoring.judgeVerdictPath)).mtimeMs;
            } catch (err) {
              verdictMtimeMs = null;
            }
          }
          const verdictFresh = verdictMtimeMs !== null && verdictMtimeMs >= dispatchedAtMs;
          if (!verdictFresh) {
            if (priorScoring) {
              priorScoring.status = 'timed_out';
              priorScoring.dispatchedAt = null;
            }
            const timeoutJudgeMeta = {
              mode: judgeConfig.judgeMode || judgeConfig.mode,
              criticity: judgeConfig.criticity,
              model: judgeConfig.model,
              provider: judgeConfig.provider,
              effort: judgeConfig.effort,
              apiEndpoint: judgeConfig.apiEndpoint,
              diffBytes: null,
              diffTruncated: false
            };
            return failClosedScoring(`Judge subagent timed out after ${elapsedMs}ms (timeout: ${timeoutMs}ms) without producing a valid verdict.`, timeoutJudgeMeta, {
              status: 'timed_out',
              judgeTimedOut: true
            });
          }
        }
      }

      const resolvedSkillsRoot = (skillsInfo && skillsInfo.skillsRoot) ? normalizePath(path.relative(targetRoot, skillsInfo.skillsRoot)) || 'skills' : 'skills';
      const judgeDiff = scoreEvaluator.collectDiff(targetRoot, state.baseCommit);
      // Spec 00177 AC2/AC3: recompute the current tree fingerprint at capture
      // time and hand the judge a fail-closed Step 4 gate-reuse descriptor.
      const step4TestGate = (state.steps[4] && state.steps[4].gates && state.steps[4].gates.test) || null;
      const gateReuse = buildGateReuseDescriptor(step4TestGate, computeTreeFingerprint(targetRoot));
      const judgeBundle = scoreEvaluator.buildJudgePrompt({
        slug: specSlug,
        gateReuse,
        acs: specAcs,
        diff: judgeDiff,
        criticity: judgeConfig.criticity,
        judge: judgeConfig,
        skillsRoot: resolvedSkillsRoot,
        config: judgeDispatchConfig,
        llmConfig: judgeDispatchConfig.llmConfig,
        model: judgeConfig.model,
        effort: judgeConfig.effort,
        requestedEffort: judgeConfig.requestedEffort,
        effectiveEffort: judgeConfig.effectiveEffort,
        provider: judgeConfig.provider,
        ...sandboxFenceOptionsFor(targetRoot, options)
      });

      fs.mkdirSync(judgePaths.dir, { recursive: true });
      fs.writeFileSync(judgePaths.promptFileAbs, judgeBundle.prompt, 'utf8');
      fs.writeFileSync(judgePaths.diffFileAbs, judgeDiff.text || '', 'utf8');
      // Spec 00119 round 2: the capped judge diff above can never be the
      // carve source for split-judge subsets. When truncated, freeze the
      // full uncapped diff beside it at Step 5 capture time so subset
      // diffs are carved from this artifact instead of a later
      // regeneration that could drift with HEAD or the worktree.
      uncappedCapturedThisRun = true;
      if (judgeBundle.diffTruncated && typeof scoreEvaluator.collectUncappedDiff === 'function') {
        const uncappedDiff = scoreEvaluator.collectUncappedDiff(targetRoot, state.baseCommit);
        fs.writeFileSync(judgePaths.uncappedDiffFileAbs, uncappedDiff.text || '', 'utf8');
        uncappedDiffRel = judgePaths.uncappedDiffFileRel;
      } else {
        // Non-truncated capture: no uncapped artifact belongs to this
        // iteration, so remove any stale artifact an earlier truncated
        // iteration left in this run directory and advertise none.
        fs.rmSync(judgePaths.uncappedDiffFileAbs, { force: true });
        uncappedDiffRel = null;
      }
      fs.writeFileSync(judgePaths.criteriaFileAbs, judgeBundle.criteriaText, 'utf8');

      judgeMeta = {
        mode: judgeConfig.judgeMode || judgeConfig.mode,
        criticity: judgeBundle.criticity,
        model: judgeConfig.model,
        provider: judgeConfig.provider,
        effort: judgeConfig.effort,
        apiEndpoint: judgeConfig.apiEndpoint,
        diffBytes: judgeBundle.diffBytes,
        diffTruncated: judgeBundle.diffTruncated
      };

      if (judgeConfig.judgeMode === 'command') {
        if (!judgeConfig.command) {
          return failClosedScoring('scoring.judgeMode is "command" but no judge command is configured.', judgeMeta);
        }
        console.log(`[Step 5: Conformance Scoring] Invoking configured judge command (criticity: ${judgeBundle.criticity}).`);
        const judgeRun = scoreEvaluator.runJudgeCommand({
          config,
          judge: judgeConfig,
          promptFileAbs: judgePaths.promptFileAbs,
          verdictFileAbs: judgePaths.verdictFileAbs,
          diffFileAbs: judgePaths.diffFileAbs,
          criteriaFileAbs: judgePaths.criteriaFileAbs,
          slug: specSlug,
          targetRoot
        });
        if (!judgeRun.success) {
          return failClosedScoring(`Judge command failed: ${judgeRun.error}`, judgeMeta);
        }
        const judgeRead = scoreEvaluator.readVerdictFile(judgePaths.verdictFileAbs);
        if (!judgeRead.ok) {
          return failClosedScoring(judgeRead.error, judgeMeta);
        }
        verdict = judgeRead.verdict;
        judgeResolution = 'command';
      } else {
        const isSubagent = judgeConfig.judgeMode === 'subagent';
        let envelope = null;
        if (isSubagent) {
          envelope = scoreEvaluator.buildJudgeEnvelope({
            slug: specSlug,
            runId: state.runId,
            targetRoot,
            stateDir: stateManager.resolveStateDir(targetRoot),
            acs: specAcs,
            diff: judgeDiff,
            judge: judgeConfig,
            skillsRoot: resolvedSkillsRoot,
            config: judgeDispatchConfig,
            llmConfig: judgeDispatchConfig.llmConfig,
            availableModels: options.availableModels || judgeDispatchConfig.availableModels,
            gateReuse,
            ...sandboxFenceOptionsFor(targetRoot, options)
          });
        }
        const continuingSubagentWait = isSubagent
          && priorScoring
          && priorScoring.judgeResolution === 'subagent'
          && priorScoring.status === 'awaiting_judgment'
          && priorScoring.dispatchedAt;
        const pausedOutput = {
          status: 'awaiting_judgment',
          dispatchedAt: continuingSubagentWait ? priorScoring.dispatchedAt : new Date().toISOString(),
          judgePromptPath: judgePaths.promptFileRel,
          judgeVerdictPath: judgePaths.verdictFileRel,
          ...(uncappedDiffRel ? { judgeUncappedDiffPath: uncappedDiffRel } : {}),
          judgeAcIds: specAcs.map(ac => ac.id),
          judgeResolution: isSubagent ? 'subagent' : 'host',
          judgeTimedOut: false,
          judge: judgeMeta,
          envelope: envelope || undefined
        };
        state = stateManager.updateStepState(targetRoot, state.runId, 5, 'awaiting_judgment', pausedOutput);
        state.status = 'paused';
        stateManager.saveRunState(targetRoot, state);
        if (isSubagent) {
          console.log(`\n[Step 5: Conformance Scoring] Dispatched fresh-context judge subagent [mode: subagent, criticity: ${judgeBundle.criticity}].`);
          console.log(`Judge envelope: ${JSON.stringify(envelope, null, 2)}`);
          const judgeModelEffort = formatModelEffortInstruction((envelope && envelope.model) || judgeMeta.model, (envelope && envelope.effort) || judgeMeta.effort);
          console.log(`Spawn one fresh-context subagent to evaluate conformance against ${judgePaths.promptFileRel}${judgeModelEffort ? ` ${judgeModelEffort}` : ''}`);
          console.log(`When the judge subagent completes, submit the verdict JSON with:`);
          console.log(`  node "${runCommandPath()}" score submit --run-id ${state.runId} --verdict ${judgePaths.verdictFileRel}${followUpRootFlag(targetRoot)}`);
        } else {
          console.log(`\n[Step 5: Conformance Scoring] Status: awaiting_judgment (criticity: ${judgeBundle.criticity}).`);
          console.log(`Judge context is fenced to the acceptance criteria and the generated diff only (${judgeBundle.diffBytes} bytes${judgeBundle.diffTruncated ? ', truncated' : ''}).`);
          console.log(`  Prompt:  ${judgePaths.promptFileRel}`);
          console.log(`  Verdict: ${judgePaths.verdictFileRel}`);
          if (uncappedDiffRel) console.log(`  Uncapped diff (split-judge carve source, never the capped diff above): ${uncappedDiffRel}`);
          console.log(`\nJudge each criterion against the diff, write the verdict JSON, then submit it with:`);
          console.log(`  node "${runCommandPath()}" score submit --run-id ${state.runId} --verdict <verdictFile>${followUpRootFlag(targetRoot)}`);
        }
        options._runResult = {
          runId: state.runId,
          status: 'awaiting_judgment',
          currentStep: 5,
          judgePromptPath: judgePaths.promptFileRel,
          judgeVerdictPath: judgePaths.verdictFileRel,
          ...(uncappedDiffRel ? { judgeUncappedDiffPath: uncappedDiffRel } : {}),
          envelope: envelope || undefined
        };
        return 5;
      }
    }

    const verdictValidation = scoreEvaluator.validateVerdict(verdict, { acs: judgeCriteria });
    if (!verdictValidation.valid) {
      return failClosedScoring(
        'Judge verdict is malformed or incomplete:\n  - ' + verdictValidation.errors.join('\n  - '),
        judgeMeta
      );
    }

    scoreReport = scoreEvaluator.applyVerdict(verdictValidation.data, {
      acs: judgeCriteria,
      minScore: effectiveMinScore,
      touchedFiles: scoringTouchedFiles,
      judge: { ...judgeMeta, mode: judgeResolution }
    });

    console.log(`[Step 5: Conformance Scoring] Score: ${scoreReport.score}/10 (Required: ${effectiveMinScore}/10). Passed: ${scoreReport.passed}`);
    console.log(`  Verified ACs: ${scoreReport.verifiedCount}/${scoreReport.totalAcs}`);
    console.log(`  Failing ACs:  ${scoreReport.failingCount}/${scoreReport.totalAcs}`);
    if (scoreReport.passed && scoreReport.failingCount > 0) {
      console.warn(`[Step 5: Conformance Scoring] Warning: ${scoreReport.failingCount} AC(s) failed verification despite meeting minScore threshold (${effectiveMinScore}/10).`);
    }

    const step5Artifact = artifactWriter.writeStep5Artifact({
      targetRoot,
      specSlug,
      runId: state.runId,
      scoreReport,
      dagPlan,
      artifactsDir: state.artifactsDir
    });

    const scoredOutput = {
      ...scoreReport,
      verdict: verdictValidation.data,
      judgeResolution,
      judgePromptPath: judgePaths.promptFileRel,
      judgeVerdictPath: judgePaths.verdictFileRel,
      ...(uncappedCapturedThisRun
        ? (uncappedDiffRel ? { judgeUncappedDiffPath: uncappedDiffRel } : {})
        : (priorScoring && priorScoring.judgeUncappedDiffPath ? { judgeUncappedDiffPath: priorScoring.judgeUncappedDiffPath } : {})),
      judgeAcIds: judgeCriteria.map(ac => ac.id),
      judgedAt: new Date().toISOString()
    };

    if (!scoreReport.passed) {
      console.error(`[Step 5: Conformance Scoring] Conformance score below threshold (${scoreReport.score} < ${effectiveMinScore}). Triggering re-implementation feedback loop.`);
      state = stateManager.updateStepState(targetRoot, state.runId, 5, 'reimplementation_needed', scoredOutput, null, { artifact: step5Artifact });
      state.score = scoreReport.score;
      state.scoreIteration = (state.scoreIteration || 0) + 1;
      state.status = 'failed';
      // Spec 00071 AC4: fail closed — record the conformance gate, never ship.
      recordBlockedGate(targetRoot, state, 'conformance', { step: 5, detail: `Conformance score below threshold (${scoreReport.score} < ${effectiveMinScore})` });
      options._runResult = { runId: state.runId, status: 'failed', score: scoreReport.score, error: 'Conformance score below threshold' };
      return 2; // Exit code 2 indicates score failure / re-implementation needed
    }

    state = stateManager.updateStepState(targetRoot, state.runId, 5, 'completed', scoredOutput, null, { artifact: step5Artifact });
    state.score = scoreReport.score;
    state.scoreIteration = (state.scoreIteration || 0) + 1;
    state = stateManager.saveRunState(targetRoot, state);
  } else if (state.steps[5] && state.steps[5].output) {
    scoreReport = state.steps[5].output;
    if (state.score === null && scoreReport.score !== undefined) {
      state.score = scoreReport.score;
    }
  }

  // Step 6: Delivery Commit (AC11, AC20, AC25)
  if (startStep <= 6 && state.steps[6].status !== 'completed') {
    // Quality gate: enforce Step 4 completion (AC20, AC25)
    if (!state.steps[4] || state.steps[4].status !== 'completed') {
      console.error(`[Step 6: Delivery Commit] Blocked: cannot create delivery commit because Step 4 is not completed.`);
      state = stateManager.updateStepState(targetRoot, state.runId, 6, 'blocked_step4_incomplete');
      state.status = 'failed';
      // Spec 00071 AC4: fail closed — record the blocking gate, never ship.
      recordBlockedGate(targetRoot, state, 'implementation', { step: 6, detail: 'Blocked: Step 4 is not completed' });
      options._runResult = { runId: state.runId, status: 'failed', error: 'Blocked: Step 4 is not completed' };
      return 1;
    }

    const step4Tasks = (state.steps[4] && state.steps[4].tasks) || {};
    const dagTasks = state.dagTasks || (state.steps[3] && state.steps[3].output && state.steps[3].output.tasks) || [];
    const unacceptedTasks = dagTasks.filter(t => !step4Tasks[t.id] || step4Tasks[t.id].status !== 'completed');
    if (unacceptedTasks.length > 0) {
      console.error(`[Step 6: Delivery Commit] Blocked: ${unacceptedTasks.length} task(s) are not accepted (${unacceptedTasks.map(t => t.id).join(', ')}).`);
      state = stateManager.updateStepState(targetRoot, state.runId, 6, 'blocked_tasks_incomplete');
      state.status = 'failed';
      // Spec 00071 AC4: fail closed — record the blocking gate, never ship.
      recordBlockedGate(targetRoot, state, 'implementation', { step: 6, detail: `Blocked: ${unacceptedTasks.length} task(s) are not accepted` });
      options._runResult = { runId: state.runId, status: 'failed', error: 'Blocked: Tasks not accepted' };
      return 1;
    }

    const topGates = (state.steps[4] && state.steps[4].gates) || {};
    const outGates = (state.steps[4] && state.steps[4].output && state.steps[4].output.gates) || {};
    const gates = Object.keys(topGates).length > 0 ? topGates : outGates;
    const failedGates = Object.keys(gates).filter(g => gates[g].status !== 'passed' && gates[g].status !== 'skipped');
    if (failedGates.length > 0) {
      console.error(`[Step 6: Delivery Commit] Blocked: required verification gate(s) failed (${failedGates.join(', ')}).`);
      state = stateManager.updateStepState(targetRoot, state.runId, 6, 'blocked_gates_failed');
      state.status = 'failed';
      // Spec 00071 AC4: fail closed — record the blocking gate, never ship.
      recordBlockedGate(targetRoot, state, failedGates[0], { step: 6, detail: `Required verification gate(s) failed: ${failedGates.join(', ')}` });
      options._runResult = { runId: state.runId, status: 'failed', error: 'Blocked: Gates failed' };
      return 1;
    }

    // Quality gate: enforce score threshold before commit
    if (state.score !== null && state.score < effectiveMinScore) {
      console.error(`[Step 6: Delivery Commit] Blocked: cannot create delivery commit with failing conformance score (${state.score}/${effectiveMinScore}).`);
      // Spec 00071 AC4: fail closed — record the conformance gate, never ship.
      recordBlockedGate(targetRoot, state, 'conformance', { step: 6, detail: `Failing conformance score (${state.score}/${effectiveMinScore})` });
      return 2;
    }

    // Security checks gate (AC6, AC8, AC9, AC10, AC12)
    const securityChecksEnabled = Boolean(config.securityChecksEnabled);
    if (securityChecksEnabled) {
      if (options.skipSecurity) {
        console.log(`[Step 6: Security Gate] Pre-commit security check bypassed via --skip-security.`);
        state.securityGate = { bypassed: true, reason: '--skip-security' };
      } else {
        console.log(`[Step 6: Security Gate] securityChecksEnabled=true; running pre-commit leak scan...`);
        // Scan the worktree before staging: implementation changes are typically unstaged at this point.
        const scanResult = runSecurityGate(targetRoot, { staged: false });
        state.securityGate = {
          bypassed: false,
          exitCode: scanResult.exitCode,
          severityCounts: scanResult.severityCounts,
          findings: scanResult.findings
        };
        if (scanResult.exitCode !== 0) {
          console.error(`[Step 6: Security Gate] Commit blocked by security checks gate (exit code ${scanResult.exitCode}).`);
          state = stateManager.updateStepState(targetRoot, state.runId, 6, 'security_blocked', scanResult);
          state.status = 'failed';
          // Spec 00071 AC4: fail closed — record the security gate, never ship.
          recordBlockedGate(targetRoot, state, 'security', { step: 6, detail: `Pre-commit security checks gate blocked delivery (exit code ${scanResult.exitCode})` });
          options._runResult = { runId: state.runId, status: 'failed', error: 'Blocked by pre-commit security checks gate' };
          return scanResult.exitCode;
        }
        console.log(`[Step 6: Security Gate] Pre-commit security check passed.`);
      }
    }

    state = stateManager.updateStepState(targetRoot, state.runId, 6, 'in_progress');
    let commitSha = null;
    let deliveryCommitCreated = false;
    try {
      // Mark spec as completed in index.specs.md prior to staging delivery commit (AC24),
      // plus the specification header as `implemented` (spec 00071 AC1). Both writes
      // happen before collectDeliveryFiles so the single delivery commit carries the
      // header change, the registry change, and the accepted implementation files
      // together (spec 00071 AC2). A second pass never rewrites either: the spec is
      // already completed there, and rewriting it would manufacture a diff that
      // turns a no-change pass into a commit.
      if (!refineMode) {
        const headerOk = syncSpecHeaderImplemented(targetRoot, specSlug, resolveOptions);
        if (!headerOk) {
          // Spec 00071 AC1: a delivery must never ship a registry row of completed
          // against a header that still reads ready-to-implement, so a failed header
          // sync blocks the commit instead of degrading to a warning.
          console.error(`[Step 6: Delivery Commit] Blocked: specification header sync to implemented failed.`);
          state = stateManager.updateStepState(targetRoot, state.runId, 6, 'header_sync_failed');
          state.status = 'failed';
          recordBlockedGate(targetRoot, state, 'header-sync', { step: 6, detail: 'Specification header could not be synced to implemented' });
          options._runResult = { runId: state.runId, status: 'failed', error: 'Blocked: specification header sync failed' };
          return 1;
        }
        console.log(`[Step 6: Delivery Commit] Specification header synced to implemented.`);
        if (specIndex) {
          // A workspace with no registry, or with no row for this slug, has
          // nothing to synchronise, so it must not block a delivery that never
          // had a registry row. Only a row that exists but refuses to move to
          // completed is a gate failure.
          let registryOk = true;
          try {
            const { exists, entries } = specIndex.readIndex({ root: targetRoot });
            const target = String(specSlug).trim();
            const hasRow = Boolean(exists) && entries.some(
              e => e.slug === target || e.prefix === target || target.includes(e.slug)
            );
            if (hasRow) {
              registryOk = Boolean(specIndex.updateSpecStatus(specSlug, 'completed', { root: targetRoot }));
            }
          } catch (e) {
            registryOk = false;
          }
          if (!registryOk) {
            // Spec 00071 AC1: a header that reads implemented must never ship
            // beside a registry row that is still pending, so an unset row
            // blocks the commit exactly like a failed header sync.
            console.error(`[Step 6: Delivery Commit] Blocked: registry row could not be set to completed.`);
            state = stateManager.updateStepState(targetRoot, state.runId, 6, 'registry_sync_failed');
            state.status = 'failed';
            recordBlockedGate(targetRoot, state, 'registry-sync', { step: 6, detail: 'Registry row could not be set to completed' });
            options._runResult = { runId: state.runId, status: 'failed', error: 'Blocked: registry row sync failed' };
            return 1;
          }
        }
      }

      if (!isGitRepo(targetRoot)) {
        console.log(`[Step 6: Delivery Commit] Non-git workspace: delivery commit skipped.`);
        commitSha = null;
      } else {
        // Scoped delivery commit: stage only tracked spec files (evidence
        // filesChanged + spec index). Unrelated worktree changes are left alone.
        const deliveryFiles = collectDeliveryFiles(targetRoot, specSlug, state);
        if (deliveryFiles.length > 0) {
          console.log(`[Step 6: Delivery Commit] Staging scoped delivery files (${deliveryFiles.length}): ${deliveryFiles.join(', ')}`);
          const commitMessage = refineMode
            ? `refine(${specSlug}): second pass refinement`
            : `feat(${specSlug}): implement ${specSlug}`;
          const res = stageAndCommitOnly(targetRoot, deliveryFiles, commitMessage);
          commitSha = res.commitSha;
          deliveryCommitCreated = Boolean(res.committed);
          if (res.committed) {
            console.log(`[Step 6: Delivery Commit] Created delivery commit ${commitSha}`);
          } else {
            console.log(`[Step 6: Delivery Commit] No scoped changes to commit; using commit ${commitSha}`);
          }
        } else {
          commitSha = getBaseCommit(targetRoot) || baseCommit;
          console.log(`[Step 6: Delivery Commit] No tracked spec files to commit; using commit ${commitSha}`);
        }
        // Unclaimed run-modification capture: files dirtied during the run
        // but owned by no task (e.g. parent-level verification gate fixes).
        // Pre-existing WIP from the dispatch baseline is left alone. When no baseline exists, preserve legacy scoped-only behavior.
        try {
          const baseline = state.steps[4] && state.steps[4].dispatch && state.steps[4].dispatch.baseline;
          const baselineDirty = new Set(((baseline && baseline.dirty) || []).map(normalizeRel));
          if (baseline) {
          const deliverySet = new Set(deliveryFiles.map(normalizeRel));
          const unclaimed = getStatusFiles(targetRoot)
            .map(normalizeRel)
            .filter((f) => !deliverySet.has(f) && !baselineDirty.has(f))
            .filter((f) => isGitTracked(targetRoot, f));
          if (unclaimed.length > 0) {
            console.log(`[Step 6: Delivery Commit] Staging unclaimed run modifications (${unclaimed.length}): ${unclaimed.join(', ')}`);
            const gateRes = stageAndCommitOnly(targetRoot, unclaimed, `chore(${specSlug}): include verification gate fixes`);
            if (gateRes.committed) {
              commitSha = gateRes.commitSha;
              deliveryCommitCreated = true;
              console.log(`[Step 6: Delivery Commit] Created gate-fix commit ${commitSha}`);
            }
          }
          } // baseline guard, preserve legacy scoped-only behavior otherwise
        } catch (e) {
          const captureErr = new Error(`Unclaimed capture failed: ${e.message}`);
          captureErr.captureFailure = true;
          throw captureErr;
        }
      }
    } catch (err) {
      console.error(`[Step 6: Delivery Commit] Git error: ${err.message}`);
      if (err && err.captureFailure) {
        state = stateManager.updateStepState(targetRoot, state.runId, 6, 'capture_failed', { error: err.message });
        state.status = 'failed';
        stateManager.saveRunState(targetRoot, state);
        options._runResult = { runId: state.runId, status: 'failed', error: `Step 6 gate-fix capture failed: ${err.message}` };
        return 1;
      }
      commitSha = getBaseCommit(targetRoot);
    }
    state.deliveryCommit = commitSha;
    state.deliveryCommitCreated = deliveryCommitCreated;
    state = stateManager.saveRunState(targetRoot, state);
    state = stateManager.updateStepState(targetRoot, state.runId, 6, 'completed', { deliveryCommit: commitSha, deliveryCommitCreated });
    if (refineMode && deliveryCommitCreated) {
      const refineTasks = Object.values(state.steps[4].tasks || {}).filter(t => t.status === 'completed');
      const refineReport = artifactWriter.writeRefineReport({
        targetRoot,
        specSlug,
        runId: state.runId,
        artifactsDir: state.artifactsDir,
        specPath: state.specPath,
        baseCommit: state.baseCommit,
        outcome: 'changed',
        deliveryCommit: commitSha,
        score: state.score,
        summary: refineTasks.map(t => t.summary).filter(Boolean).join(' '),
        acIds: (state.dagTasks || []).flatMap(t => t.coveredAcs || []),
        filesChanged: refineTasks.flatMap(t => (Array.isArray(t.filesChanged) ? t.filesChanged : []))
      });
      state.refineReport = refineReport;
      state = stateManager.saveRunState(targetRoot, state);
      console.log(`[sdw-run] Second pass produced commit ${commitSha}. Report: ${refineReport || '(not written)'}`);
    }
  }

  // Step 7: Delegated Code Review via sdw-code-review / subagent (Spec 025, Spec 00076)
  if (startStep <= 7 && state.steps[7].status !== 'completed' && !options.skipReview && !turboMode && !isGitRepo(targetRoot)) {
    // sdw-code-review requires a git range to review; a non-git workspace cannot host it.
    console.log('[Step 7: Delegated Review] Non-git workspace: review skipped.');
    state = stateManager.updateStepState(targetRoot, state.runId, 7, 'skipped', { reason: 'non-git workspace' });
  } else if (startStep <= 7 && state.steps[7].status !== 'completed' && !options.skipReview && !turboMode) {
    const reviewConfig = reviewEvaluator.resolveReviewConfig(config, options);

    if (reviewConfig.mode === 'command') {
      if (!reviewConfig.command) {
        const msg = 'codeReview.mode is "command" but no review command is configured.';
        console.error(`[Step 7: Delegated Review] ${msg}`);
        state = stateManager.updateStepState(targetRoot, state.runId, 7, 'review_failed', { error: msg });
        state.status = 'failed';
        recordBlockedGate(targetRoot, state, 'review', { step: 7, detail: msg });
        options._runResult = { runId: state.runId, status: 'failed', error: msg };
        return 1;
      }
      console.log(`[Step 7: Delegated Review] Executing configured review command: ${reviewConfig.command}`);
      try {
        execSync(reviewConfig.command, { cwd: targetRoot, stdio: 'inherit' });
        state.reviewCommit = getBaseCommit(targetRoot);
        state = stateManager.updateStepState(targetRoot, state.runId, 7, 'completed', { mode: 'command', command: reviewConfig.command });
      } catch (err) {
        const msg = `Review command failed: ${err.message}`;
        console.error(`[Step 7: Delegated Review] ${msg}`);
        state = stateManager.updateStepState(targetRoot, state.runId, 7, 'review_failed', { error: msg });
        state.status = 'failed';
        recordBlockedGate(targetRoot, state, 'review', { step: 7, detail: msg });
        options._runResult = { runId: state.runId, status: 'failed', error: msg };
        return 1;
      }
    } else if (reviewConfig.mode === 'subagent') {
      const priorStep7 = state.steps[7] || {};
      const priorOutput = priorStep7.output || {};
      const codeReviewState = priorOutput.codeReview || {
        mode: 'subagent',
        round: 1,
        maxIterations: reviewConfig.maxIterations,
        status: 'awaiting_review',
        rounds: []
      };
      const currentRound = codeReviewState.round || 1;

      if (priorStep7.status === 'awaiting_review') {
        const paths = reviewEvaluator.resolveReviewPaths({
          slug: specSlug,
          runId: state.runId,
          targetRoot,
          stateDir: stateManager.resolveStateDir(targetRoot),
          iteration: currentRound
        });
        console.log(`\n[Step 7: Delegated Review] Status: awaiting_review [round: ${currentRound}/${reviewConfig.maxIterations}, mode: subagent]`);
        console.log(`Review report expected at: ${paths.reportFileRel}`);
        console.log(`Submit the review report with:`);
        console.log(`  node "${runCommandPath()}" review submit --run-id ${state.runId} --report ${paths.reportFileRel}${followUpRootFlag(targetRoot)}`);
        options._runResult = {
          runId: state.runId,
          status: 'awaiting_review',
          currentStep: 7
        };
        return 5;
      }

      if (priorStep7.status === 'awaiting_review_fix') {
        const paths = reviewEvaluator.resolveReviewPaths({
          slug: specSlug,
          runId: state.runId,
          targetRoot,
          stateDir: stateManager.resolveStateDir(targetRoot),
          iteration: currentRound
        });
        console.log(`\n[Step 7: Delegated Review] Status: awaiting_review_fix [round: ${currentRound}/${reviewConfig.maxIterations}]`);
        console.log(`Fix evidence expected at: ${paths.fixEvidenceFileRel}`);
        console.log(`Submit fix evidence with:`);
        console.log(`  node "${runCommandPath()}" review fix-finish --run-id ${state.runId} --evidence ${paths.fixEvidenceFileRel}${followUpRootFlag(targetRoot)}`);
        options._runResult = {
          runId: state.runId,
          status: 'awaiting_review_fix',
          currentStep: 7
        };
        return 5;
      }

      // Fresh reviewer subagent dispatch for current round
      const resolvedSkillsRoot = (skillsInfo && skillsInfo.skillsRoot) ? normalizePath(path.relative(targetRoot, skillsInfo.skillsRoot)) || 'skills' : 'skills';
      const reviewPaths = reviewEvaluator.resolveReviewPaths({
        slug: specSlug,
        runId: state.runId,
        targetRoot,
        stateDir: stateManager.resolveStateDir(targetRoot),
        iteration: currentRound
      });
      fs.mkdirSync(reviewPaths.dir, { recursive: true });

      const reviewDiff = scoreEvaluator.collectDiff(targetRoot, state.baseCommit);
      const touchedFiles = scoreEvaluator.getTouchedFiles(state.baseCommit, targetRoot);
      const specAcs = dagPlanner.parseAcceptanceCriteria(effectiveSpecContent);
      let instructions = '';
      try {
        instructions = typeof specGrilling.loadProjectInstructions === 'function'
          ? specGrilling.loadProjectInstructions(targetRoot, config)
          : '';
        if (!instructions) {
          const agentsPath = path.join(targetRoot, 'AGENTS.md');
          if (fs.existsSync(agentsPath)) {
            instructions = fs.readFileSync(agentsPath, 'utf8').trim();
          }
        }
      } catch (e) {}
      let traps = [];
      try {
        const sdwMemory = require('../../sdw-memory/scripts/sdw_memory.cjs');
        if (typeof sdwMemory.queryTraps === 'function') {
          traps = sdwMemory.queryTraps({ targetRoot, slug: specSlug });
        } else if (typeof sdwMemory.queryMemory === 'function') {
          const res = sdwMemory.queryMemory(targetRoot, specSlug, { kind: 'trap' });
          traps = (res && Array.isArray(res.hints)) ? res.hints.map(h => ({ slug: h.slug, scenario: h.title, recommendation: h.action })) : [];
        }
      } catch (e) {}

      // Spec 00184: each review round dispatches with the config as it reads at
      // that round's start; a mid-session reviewer/fixer change is honored by
      // the next dispatch while the in-flight envelope keeps its own values.
      const reviewDispatchConfig = resolveDispatchConfig(targetRoot, options, config);
      const envelope = reviewEvaluator.buildReviewerEnvelope({
        slug: specSlug,
        runId: state.runId,
        targetRoot,
        stateDir: stateManager.resolveStateDir(targetRoot),
        skillsRoot: resolvedSkillsRoot,
        reviewConfig,
        iteration: currentRound,
        config: reviewDispatchConfig,
        llmConfig: reviewDispatchConfig.llmConfig,
        availableModels: options.availableModels || reviewDispatchConfig.availableModels,
        ...sandboxFenceOptionsFor(targetRoot, options)
      });

      const promptText = reviewEvaluator.buildReviewerPrompt({
        slug: specSlug,
        runId: state.runId,
        skillsRoot: resolvedSkillsRoot,
        diff: reviewDiff,
        touchedFiles,
        acs: specAcs,
        instructions,
        traps,
        iteration: currentRound,
        config: reviewDispatchConfig,
        llmConfig: reviewDispatchConfig.llmConfig,
        reviewConfig,
        model: envelope.model,
        effort: envelope.effort,
        requestedEffort: envelope.requestedEffort,
        effectiveEffort: envelope.effectiveEffort,
        ...sandboxFenceOptionsFor(targetRoot, options)
      });
      fs.writeFileSync(reviewPaths.promptFileAbs, promptText, 'utf8');

      codeReviewState.mode = 'subagent';
      codeReviewState.round = currentRound;
      codeReviewState.maxIterations = reviewConfig.maxIterations;
      codeReviewState.status = 'awaiting_review';
      codeReviewState.skillsRoot = resolvedSkillsRoot;

      state = stateManager.updateStepState(targetRoot, state.runId, 7, 'awaiting_review', {
        codeReview: codeReviewState,
        envelope
      });
      state.codeReviewSkillsRoot = resolvedSkillsRoot;
      state.status = 'paused';
      stateManager.saveRunState(targetRoot, state);

      console.log(`\n[Step 7: Delegated Review] Dispatched fresh-context reviewer subagent [round: ${currentRound}/${reviewConfig.maxIterations}, mode: subagent]`);
      console.log(`Reviewer envelope: ${JSON.stringify(envelope, null, 2)}`);
      const reviewerModelEffort = formatModelEffortInstruction(envelope && envelope.model, envelope && envelope.effort);
      console.log(`Spawn one fresh-context reviewer subagent to evaluate code changes against ${reviewPaths.promptFileRel}${reviewerModelEffort ? ` ${reviewerModelEffort}` : ''}`);
      console.log(`When review completes, submit report JSON with:`);
      console.log(`  node "${runCommandPath()}" review submit --run-id ${state.runId} --report ${reviewPaths.reportFileRel}${followUpRootFlag(targetRoot)}`);

      options._runResult = {
        runId: state.runId,
        status: 'awaiting_review',
        currentStep: 7,
        envelope
      };
      return 5;
    } else {
      // CLI mode (legacy)
      state = stateManager.updateStepState(targetRoot, state.runId, 7, 'in_progress');
      const resolvedCodeReviewScript = resolveSkillScript(targetRoot, 'sdw-code-review', path.join('scripts', 'sdw_code_review.cjs'), resolveOptions);
      const codeReviewScript = resolvedCodeReviewScript || path.resolve(__dirname, '../../sdw-code-review/scripts/sdw_code_review.cjs');
      const hasCodeReview = fs.existsSync(codeReviewScript);

      if (!hasCodeReview) {
        const msg = `sdw-code-review skill missing at "${codeReviewScript}". Run packaging installer to restore skills/.`;
        console.error(`[Step 7: Delegated Review] ${msg}`);
        state = stateManager.updateStepState(targetRoot, state.runId, 7, 'review_failed', { error: msg });
        state.status = 'failed';
        // Spec 00071 AC4: fail closed — record the review gate, never ship.
        recordBlockedGate(targetRoot, state, 'review', { step: 7, detail: msg });
        options._runResult = { runId: state.runId, status: 'failed', error: msg };
        return 1;
      }

      let artifactsDirAbs = null;
      try {
        artifactsDirAbs = artifactWriter.ensureArtifactDir(targetRoot, specSlug, state.runId, state.artifactsDir);
      } catch (e) { artifactsDirAbs = null; }
      const reportAbsPath = artifactsDirAbs
        ? path.join(artifactsDirAbs, `${specSlug}-step-7.md`)
        : path.join(targetRoot, '.sdw', 'state', 'code-review.report.md');

      function parseReviewJson(stdout) {
        try {
          const t = String(stdout || '').trim();
          if (!t) return null;
          const s = t.indexOf('{');
          const e = t.lastIndexOf('}');
          if (s !== -1 && e !== -1 && e > s) return JSON.parse(t.slice(s, e + 1));
          return JSON.parse(t);
        } catch (err) { return null; }
      }

      function invokeCodeReviewCli(useFix) {
        const cliArgs = [codeReviewScript, 'run', '--target', targetRoot, '--report', reportAbsPath, '--json', '--max-iterations', '1'];
        if (state.baseCommit) cliArgs.push('--base', state.baseCommit);
        if (useFix) cliArgs.push('--fix');
        try {
          const proc = spawnSync(process.execPath, cliArgs, { cwd: targetRoot, encoding: 'utf8' });
          const parsed = parseReviewJson(proc.stdout);
          if (parsed) return { report: parsed, exitCode: proc.status };
        } catch (e) {}
        return null;
      }

      function invokeCodeReviewModule(useFix) {
        try {
          const cr = require(codeReviewScript);
          const report = cr.runCodeReview({
            projectRoot: targetRoot,
            base: state.baseCommit || null,
            report: reportAbsPath,
            fix: Boolean(useFix),
            dryRun: false,
            maxIterations: 1
          });
          return { report, exitCode: report.passed ? 0 : 1 };
        } catch (e) { return null; }
      }

      function invokeReview(useFix) {
        return invokeCodeReviewCli(useFix) || invokeCodeReviewModule(useFix);
      }

      console.log(`[Step 7: Delegated Review] Dispatching sdw-code-review (CLI) against base '${state.baseCommit || 'auto'}'...`);
      let first = invokeReview(false);
      if (!first || !first.report) {
        const msg = 'sdw-code-review invocation failed with no parsable JSON report.';
        console.error(`[Step 7: Delegated Review] ${msg}`);
        state = stateManager.updateStepState(targetRoot, state.runId, 7, 'review_failed', { error: msg });
        state.status = 'failed';
        // Spec 00071 AC4: fail closed — record the review gate, never ship.
        recordBlockedGate(targetRoot, state, 'review', { step: 7, detail: msg });
        options._runResult = { runId: state.runId, status: 'failed', error: msg };
        return 1;
      }
      let reviewReport = first.report;
      console.log(`[Step 7: Delegated Review] ${reviewReport.passed ? 'Code review passed.' : `Code review failed with ${reviewReport.blockingCount || 0} blocking finding(s).`} Report: ${reviewReport.reportPath || reportAbsPath}`);

      let reviewLoop = 0;
      while (reviewReport && !reviewReport.passed && reviewLoop < 3) {
        const fixable = (reviewReport.findings || []).filter(f => f.fixable && f.status === 'open');
        if (fixable.length === 0) break;
        reviewLoop++;
        console.log(`[Step 7: Delegated Review] Applying auto-fixes for iteration ${reviewLoop}...`);
        const fixRes = invokeReview(true);
        if (!fixRes || !fixRes.report) break;
        const fixedFiles = fixRes.report.fixedFiles || [];
        if (fixedFiles.length === 0) {
          reviewReport = fixRes.report;
          break;
        }
        if (Boolean(config.securityChecksEnabled) && !options.skipSecurity) {
          console.log(`[Step 7: Security Gate] Running pre-commit leak scan before review-fix commit...`);
          const scanResult = runSecurityGate(targetRoot, { staged: false });
          if (scanResult.exitCode !== 0) {
            console.error(`[Step 7: Security Gate] Review-fix commit blocked by security checks gate (exit code ${scanResult.exitCode}).`);
            reviewReport = fixRes.report;
            break;
          }
        }
        try {
          stageAndCommitOnly(targetRoot, fixedFiles, `fix(${specSlug}): apply automated review fixes (iteration ${reviewLoop})`);
        } catch (e) {}
        const verify = invokeReview(false);
        reviewReport = (verify && verify.report) ? verify.report : fixRes.report;
      }

      state.reviewIteration = reviewLoop;
      let artifactRel = null;
      try {
        artifactRel = path.relative(targetRoot, reportAbsPath).replace(/\\/g, '/');
      } catch (e) { artifactRel = null; }
      if (!reviewReport.passed) {
        console.error(`[Step 7: Delegated Review] Review loop halted with unresolved errors.`);
        state = stateManager.updateStepState(targetRoot, state.runId, 7, 'review_failed', reviewReport, null, artifactRel ? { artifact: artifactRel } : undefined);
        state.status = 'failed';
        // Spec 00071 AC4: fail closed — record the review gate, never ship.
        recordBlockedGate(targetRoot, state, 'review', { step: 7, detail: 'Unresolved code review findings' });
        options._runResult = { runId: state.runId, status: 'failed', error: 'Unresolved code review findings' };
        return 1;
      }

      state.reviewCommit = getBaseCommit(targetRoot);
      state = stateManager.updateStepState(targetRoot, state.runId, 7, 'completed', reviewReport, null, artifactRel ? { artifact: artifactRel } : undefined);
    }
  } else if (options.skipReview || turboMode) {
    state = stateManager.updateStepState(targetRoot, state.runId, 7, 'skipped', turboMode ? { reason: 'turbo', mode: 'turbo' } : { reason: 'Skipped via --skip-review' });
  }

  // Step 8: PR Preparation, Pre-PR Gates & Remote Comment Loop (AC5, AC6, AC7, AC8, AC9, AC10, AC11, AC12, AC14, AC15)
  const resolvedShipPrScript = resolveSkillScript(targetRoot, 'sdw-ship-pr', path.join('scripts', 'sdw_ship_pr.cjs'), resolveOptions);
  const shipPrScript = resolvedShipPrScript || path.resolve(__dirname, '../../sdw-ship-pr/scripts/sdw_ship_pr.cjs');
  const hasShipPr = fs.existsSync(shipPrScript);

  const refineSkipShip = refineMode && state.deliveryCommitCreated === false;
  // Spec 00120 (issue #171): resume on a completed review_pending /
  // awaiting_merge (or requested-but-unobserved merge) run re-drives Step 8
  // instead of declaring workflow-completed; delivered+observed-merge and
  // legacy no-marker runs keep the exact no-op fallback.
  const pendingShipDelivery = hasPendingShipDelivery(state);
  const redriveStep8 = pendingShipDelivery && !refineSkipShip
    && (state.steps[8].status === 'completed' || state.steps[8].status === 'skipped');
  if (refineSkipShip && state.steps[8].status !== 'completed' && state.steps[8].status !== 'skipped') {
    console.log('[Step 8: PR Preparation] Second pass produced no new commit; nothing to ship.');
    state = stateManager.updateStepState(targetRoot, state.runId, 8, 'skipped', { reason: 'second pass produced no code to ship' });
  } else if (startStep <= 8 && (state.steps[8].status !== 'completed' || redriveStep8) && !options.skipPr) {
    if (redriveStep8) {
      console.log(`[sdw-run Step 8] Re-driving ship convergence/merge for pending delivery (shipStatus: ${state.shipStatus || (state.steps[8].output && state.steps[8].output.shipStatus) || 'pending'}).`);
    }
    state = stateManager.updateStepState(targetRoot, state.runId, 8, 'in_progress');

    // Spec 00152 AC4: exactly one full-suite run at ship time. The internal
    // branch below owns it when fixer hooks force that branch; the flag is
    // forwarded to sdw-ship-pr so delegation does not repeat the run.
    let step8InternalTestGateRan = false;

    // If sdw-ship-pr is available and no unit-test fixer hooks are passed, delegate pre-PR gates to sdw-ship-pr as single owner
    if (!hasShipPr || options.testFixer || options.buildFixer || options.prePrHook) {
      // 1. Project-Specific Pre-PR Instructions / Lifecycle Hook (AC11, AC12)
      if (config.prePrInstructions) {
        console.log(`[Step 8: Pre-PR Gate] Evaluating project pre-PR instructions: "${config.prePrInstructions}"`);
      }
      if (config.prePrCommand || typeof options.prePrHook === 'function') {
        const prePrBefore = snapshotStats(targetRoot);
        try {
          if (config.prePrCommand) {
            console.log(`[Step 8: Pre-PR Gate] Executing pre-PR command: "${config.prePrCommand}"...`);
            execSync(config.prePrCommand, { cwd: targetRoot, stdio: 'inherit' });
          }
          if (typeof options.prePrHook === 'function') {
            options.prePrHook(targetRoot);
          }
          const prePrDelta = diffSinceSnapshot(targetRoot, prePrBefore);
          if (prePrDelta.length > 0) {
            // Verify secret leaks before staging pre-PR modifications (AC12)
            if (Boolean(config.securityChecksEnabled) && !options.skipSecurity) {
              const secRes = runSecurityGate(targetRoot, { staged: false });
              if (secRes.exitCode !== 0) {
                console.error(`[Step 8: Pre-PR Gate] Pre-PR changes rejected by security leak check.`);
                state = stateManager.recordError(targetRoot, state.runId, 8, 'Pre-PR changes rejected by security leak check');
                // Spec 00071 AC4: fail closed — record the blocking gate, never ship or merge.
                recordBlockedGate(targetRoot, state, 'security', { step: 8, detail: 'Pre-PR changes rejected by security leak check' });
                return 1;
              }
            }
            stageAndCommitOnly(targetRoot, prePrDelta, `chore(${specSlug}): apply pre-pr requirements`);
            state.deliveryCommit = getBaseCommit(targetRoot);
            stateManager.saveRunState(targetRoot, state);
          }
        } catch (err) {
          console.error(`[Step 8: Pre-PR Gate] Pre-PR command failed: ${err.message}`);
          state = stateManager.recordError(targetRoot, state.runId, 8, `Pre-PR command failed: ${err.message}`);
          // Spec 00071 AC4: fail closed — record the blocking gate, never ship or merge.
          recordBlockedGate(targetRoot, state, 'pre-pr', { step: 8, detail: `Pre-PR command failed: ${err.message}` });
          return 1;
        }
      }

      // 2. Pre-PR Quality Gates (Build Verification & Full Test Pass) (AC5, AC6, AC7, AC8, AC9, AC10)
      const requiredBuild = Boolean(config.requiredBuild);
      const enableTestingFeatures = config && config.enableTestingFeatures !== undefined
        ? Boolean(config.enableTestingFeatures)
        : false;
      const runAllTests = Boolean(config.runAllTests) && enableTestingFeatures;
      const gateTimeoutMs = Number(config.verification && config.verification.timeoutMs) > 0
        ? Number(config.verification.timeoutMs)
        : 600000;

      if (!requiredBuild && !runAllTests) {
        console.log(`[Step 8: Pre-PR Verification] Build and test verification skipped (requiredBuild: false, runAllTests: false).`);
      } else {
        // Build Verification (AC5, AC8, AC9, AC10)
        if (requiredBuild) {
          const buildCmd = (config.verification && config.verification.buildCommand) || 'npm run build';
          console.log(`[Step 8: Pre-PR Verification] Running build check: ${buildCmd}`);
          let buildPassed = false;
          let buildAttempts = 0;
          const maxFixAttempts = 3;

          while (!buildPassed && buildAttempts <= maxFixAttempts) {
            try {
              execSync(buildCmd, { cwd: targetRoot, stdio: ['ignore', 'pipe', 'pipe'], timeout: gateTimeoutMs, maxBuffer: 64 * 1024 * 1024 });
              buildPassed = true;
            } catch (buildErr) {
              buildAttempts++;
              if (buildAttempts > maxFixAttempts) {
                console.error(`[Step 8: Pre-PR Verification] Build verification failed after ${maxFixAttempts} attempt(s). Halting.`);
                state = stateManager.recordError(targetRoot, state.runId, 8, `Build verification failed after ${maxFixAttempts} attempt(s): ${buildErr.message}`);
                // Spec 00071 AC4: fail closed — record the blocking gate, never ship or merge.
                recordBlockedGate(targetRoot, state, 'build', { step: 8, detail: `Build verification failed after ${maxFixAttempts} attempt(s)` });
                return 1;
              }
              console.log(`[Step 8: Pre-PR Verification] Build failed. Attempting automated surgical fix (attempt ${buildAttempts}/${maxFixAttempts})...`);
              const buildFixBefore = snapshotStats(targetRoot);
              if (typeof options.buildFixer === 'function') {
                options.buildFixer(targetRoot, buildAttempts);
              }
              const buildFixDelta = diffSinceSnapshot(targetRoot, buildFixBefore);
              if (buildFixDelta.length > 0) {
                if (Boolean(config.securityChecksEnabled) && !options.skipSecurity) {
                  const sec = runSecurityGate(targetRoot, { staged: false });
                  if (sec.exitCode !== 0) {
                    console.error(`[Step 8: Pre-PR Verification] Fix commit rejected: secret leak detected.`);
                    state = stateManager.recordError(targetRoot, state.runId, 8, 'Fix commit rejected: secret leak detected');
                    // Spec 00071 AC4: fail closed — record the blocking gate, never ship or merge.
                    recordBlockedGate(targetRoot, state, 'security', { step: 8, detail: 'Fix commit rejected: secret leak detected' });
                    return 1;
                  }
                }
                stageAndCommitOnly(targetRoot, buildFixDelta, `fix(${specSlug}): resolve build failure (attempt ${buildAttempts})`);
                state.deliveryCommit = getBaseCommit(targetRoot);
                stateManager.saveRunState(targetRoot, state);
              } else {
                console.error(`[Step 8: Pre-PR Verification] No automated fixes could be generated for build failure.`);
                state = stateManager.recordError(targetRoot, state.runId, 8, `Build verification failed: ${buildErr.message}`);
                // Spec 00071 AC4: fail closed — record the blocking gate, never ship or merge.
                recordBlockedGate(targetRoot, state, 'build', { step: 8, detail: 'No automated fixes could be generated for build failure' });
                return 1;
              }
            }
          }
        }

        // Test Verification (AC6, AC8, AC9, AC10)
        if (runAllTests) {
          const testCmd = (config.verification && config.verification.testCommand) || 'npm test';
          // Spec 00178 AC3/AC4/AC5/AC6: reuse the Step 4 record only on an
          // identical tree; any uncertainty falls through to the real test run.
          let currentHash = null;
          let testGateReuse = { reuse: false, reason: 'not-evaluated' };
          try {
            currentHash = gateRecord.computeTreeHash(targetRoot);
            const recorded = gateRecord.readGateRecord(targetRoot, specSlug);
            testGateReuse = recorded.ok
              ? gateRecord.shouldReuseTestGate(recorded.record, currentHash, specSlug)
              : { reuse: false, reason: recorded.reason };
          } catch (e) {
            testGateReuse = { reuse: false, reason: `gate-record-error: ${e.message}` };
          }
          if (testGateReuse.reuse) {
            console.log(`[Step 8: Pre-PR Verification] Local test suite skipped: already passed in Step 4 on identical tree hash ${currentHash}.`);
            state.step8TestGateReuse = { reused: true, reason: null, treeHash: currentHash };
            stateManager.saveRunState(targetRoot, state);
          } else {
            console.log(`[Step 8: Pre-PR Verification] Running test suite: ${testCmd} (gate record: ${testGateReuse.reason})`);
            let testPassed = false;
            let testAttempts = 0;
            const maxFixAttempts = 3;

            while (!testPassed && testAttempts <= maxFixAttempts) {
              try {
                execSync(testCmd, { cwd: targetRoot, stdio: ['ignore', 'pipe', 'pipe'], timeout: gateTimeoutMs, maxBuffer: 64 * 1024 * 1024 });
                testPassed = true;
              } catch (testErr) {
                testAttempts++;
                if (testAttempts > maxFixAttempts) {
                  console.error(`[Step 8: Pre-PR Verification] Test verification failed after ${maxFixAttempts} attempt(s). Halting.`);
                  state = stateManager.recordError(targetRoot, state.runId, 8, `Test verification failed after ${maxFixAttempts} attempt(s): ${testErr.message}`);
                  // Spec 00071 AC4: fail closed — record the blocking gate, never ship or merge.
                  recordBlockedGate(targetRoot, state, 'tests', { step: 8, detail: `Test verification failed after ${maxFixAttempts} attempt(s)` });
                  return 1;
                }
                console.log(`[Step 8: Pre-PR Verification] Tests failed. Attempting automated surgical fix (attempt ${testAttempts}/${maxFixAttempts})...`);
                const testFixBefore = snapshotStats(targetRoot);
                if (typeof options.testFixer === 'function') {
                  options.testFixer(targetRoot, testAttempts);
                }
                const testFixDelta = diffSinceSnapshot(targetRoot, testFixBefore);
                if (testFixDelta.length > 0) {
                  if (Boolean(config.securityChecksEnabled) && !options.skipSecurity) {
                    const sec = runSecurityGate(targetRoot, { staged: false });
                    if (sec.exitCode !== 0) {
                      console.error(`[Step 8: Pre-PR Verification] Fix commit rejected: secret leak detected.`);
                      state = stateManager.recordError(targetRoot, state.runId, 8, 'Fix commit rejected: secret leak detected');
                      // Spec 00071 AC4: fail closed — record the blocking gate, never ship or merge.
                      recordBlockedGate(targetRoot, state, 'security', { step: 8, detail: 'Fix commit rejected: secret leak detected' });
                      return 1;
                    }
                  }
                  stageAndCommitOnly(targetRoot, testFixDelta, `fix(${specSlug}): resolve test failure (attempt ${testAttempts})`);
                  state.deliveryCommit = getBaseCommit(targetRoot);
                  stateManager.saveRunState(targetRoot, state);
                } else {
                  console.error(`[Step 8: Pre-PR Verification] No automated fixes could be generated for test failure.`);
                  state = stateManager.recordError(targetRoot, state.runId, 8, `Test verification failed: ${testErr.message}`);
                  // Spec 00071 AC4: fail closed — record the blocking gate, never ship or merge.
                  recordBlockedGate(targetRoot, state, 'tests', { step: 8, detail: 'No automated fixes could be generated for test failure' });
                  return 1;
                }
              }
            }
            step8InternalTestGateRan = true;
          }
        }
      }
    }

    const prPayload = {
      title: `feat(${specSlug}): implement ${specSlug}`,
      specSlug,
      head: state.branch || null,
      base: state.baseBranch || null,
      baseCommit: state.baseCommit,
      deliveryCommit: state.deliveryCommit,
      score: state.score,
      mode: turboMode ? 'turbo' : 'full',
      ...(turboMode ? { turboDisclosure: TURBO_DISCLOSURE } : {}),
      completedAt: new Date().toISOString()
    };
    console.log(`[Step 8: PR Preparation] Assembled PR payload: "${prPayload.title}".`);

    // Optional Remote Review Resolution Loop & SCM Provider state (AC14, AC15, AC20)
    const pollPr = options.pollPr !== undefined ? options.pollPr : (config.scmCodeReviewEnabled || false);
    const currentScm = state.scm || { provider: config.scmProvider || 'none', resolvedFrom: 'config', cliInstalled: null, cliAuthenticated: null, skipped: false, skipReason: null, errors: [] };
    if (currentScm.provider === 'none') {
      console.log(`[Step 8: PR Preparation] SCM polling skipped (scmProvider: none).`);
      currentScm.skipped = true;
      currentScm.skipReason = 'scmProvider is set to "none"';
    } else {
      const scmContract = getScmProviderContract(targetRoot, resolveOptions);
      const capability = scmContract ? scmContract.checkScmCapability(currentScm.provider) : { available: false, error: 'contract unavailable' };
      currentScm.cliInstalled = capability.installed;
      currentScm.cliAuthenticated = capability.authenticated;

      if (!capability.available) {
        console.warn(`[Step 8: PR Preparation] SCM polling skipped: ${capability.error}`);
        currentScm.skipped = true;
        currentScm.skipReason = capability.error;
        if (!currentScm.errors) currentScm.errors = [];
        currentScm.errors.push(capability.error);
      } else if (pollPr) {
        console.log(`[Step 8: PR Preparation] SCM code review loop enabled via ${currentScm.provider} (${capability.bin}). Polling for reviewer feedback...`);
        prPayload.pollEnabled = true;
        prPayload.scmProvider = currentScm.provider;
      }
    }
    state.scm = currentScm;
    state = stateManager.saveRunState(targetRoot, state);

    // Delegate PR delivery, SCM submission, and review convergence to sdw-ship-pr (AC12, AC13)
    if (hasShipPr) {
      try {
        const isDryRun = Boolean(options.dryRun || options.sandbox || options._sandbox);
        const stateDirForLog = stateManager.resolveStateDir(targetRoot);
        const shipPrLogPath = isDryRun ? null : path.join(stateDirForLog, `ship-pr-${state.runId}.log`);
        if (shipPrLogPath) {
          console.log(`[sdw-run Step 8] Delegating delivery to sdw-ship-pr... pollable log: ${shipPrLogPath}`);
        } else {
          console.log(`[sdw-run Step 8] Delegating delivery to sdw-ship-pr...`);
        }
        // argv form: specSlug/runId/paths are never interpreted by a shell.
        // Spec 00071 AC3: when .sdw/config.json enables autonomous delivery
        // (automation.autoShip && automation.autoMerge, both defaulting to
        // false), ship, converge, and merge ride in this same invocation.
        // Otherwise the flags below are exactly the legacy behavior (no merge).
        const autonomous = isAutonomousDelivery(config);
        // Spec 00120: a pending-delivery re-drive converges and merges like
        // the manual sdw-ship-pr workaround, regardless of autonomous config.
        const wantPush = Boolean(options.push || config.pushDelivery || autonomous || pendingShipDelivery);
        const wantPoll = Boolean(pollPr || autonomous || pendingShipDelivery);
        const wantMerge = Boolean(autonomous || pendingShipDelivery);
        if (autonomous) {
          console.log(`[sdw-run Step 8] Autonomous delivery enabled: invoking sdw-ship-pr with --push --poll-pr --merge.`);
        }
        const shipArgs = [
          shipPrScript,
          '--run-id', state.runId,
          '--spec', specSlug,
          '--root', targetRoot,
          ...(wantPush ? ['--push'] : []),
          ...(wantPoll ? ['--poll-pr'] : []),
          ...(wantMerge ? ['--merge'] : []),
          ...(options.dryRun || options.sandbox || options._sandbox ? ['--dry-run'] : []),
          ...(step8InternalTestGateRan ? ['--skip-tests'] : []),
          ...(options.ackPrepare ? ['--ack-prepare', options.ackPrepare] : []),
          '--json'
        ];

        const shipStartedAt = Date.now();
        const shipProc = spawnSync(process.execPath, shipArgs, {
          cwd: targetRoot,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'inherit']
        });
        if (shipProc.error) throw shipProc.error;
        const shipElapsed = Date.now() - shipStartedAt;
        const shipStatusDesc = shipProc.status === null
          ? `signal ${shipProc.signal}`
          : `exit ${shipProc.status}`;
        console.log(`[sdw-run Step 8] sdw-ship-pr finished after ${shipElapsed}ms (${shipStatusDesc}); progress log: ${shipPrLogPath || 'n/a'}`);
        const shipStdout = shipProc.stdout || '';
        if (!String(shipStdout).trim() && shipProc.status !== 0) {
          throw new Error(`sdw-ship-pr exited with code ${shipProc.status}`);
        }

        let shipResult = null;
        try {
          const trimmed = (shipStdout || '').trim();
          const jsonStart = trimmed.indexOf('{');
          const jsonEnd = trimmed.lastIndexOf('}');
          if (jsonStart !== -1 && jsonEnd !== -1) {
            shipResult = JSON.parse(trimmed.slice(jsonStart, jsonEnd + 1));
          } else {
            shipResult = JSON.parse(trimmed);
          }
        } catch (e) {
          console.warn(`[sdw-run Step 8] Note: Failed to parse sdw-ship-pr JSON output: ${e.message}`);
        }

        if (shipResult) {
          const hasActivePr = Boolean(shipResult.pullRequest && (shipResult.pullRequest.url || shipResult.pullRequest.number));
          if (shipResult.blocking === true) {
            // The pull request still has failing checks or active review threads.
            // A multi-spec queue must not advance past an unconverged delivery.
            throw new Error(shipResult.error || 'sdw-ship-pr reported an unconverged pull request');
          }
          if (shipResult.shipStatus === 'failed' || (shipResult.success === false && !hasActivePr)) {
            throw new Error(shipResult.error || 'sdw-ship-pr reported delivery failure');
          }
          if (hasActivePr && shipResult.shipStatus === 'review_pending') {
            console.log(`[sdw-run Step 8] Active pull request #${shipResult.pullRequest.number || ''} is in review / awaiting approval (${shipResult.pullRequest.url || ''}).`);
          }
          if (shipResult.pullRequest) {
            state.pullRequest = shipResult.pullRequest;
            prPayload.pullRequest = shipResult.pullRequest;
          }
          state.shipStatus = shipResult.shipStatus;
          prPayload.shipStatus = shipResult.shipStatus;
          if (shipResult.pushed) {
            state.pushedBranch = shipResult.head;
            prPayload.pushedBranch = shipResult.head;
          }
          if (shipResult.branchingSync) {
            state.branchingSync = shipResult.branchingSync;
            prPayload.branchingSync = shipResult.branchingSync;
          }
          // Spec 00095 AC6: record the merge attempt outcome in the Step 8
          // output (prPayload); it is re-applied at state top level after
          // updateStepState below, so batch reconciliation reads it.
          if (shipResult.merge) {
            prPayload.merge = shipResult.merge;
          }
          prPayload.reviewConvergence = shipResult.reviewConvergence;
        }
      } catch (shipErr) {
        console.error(`[sdw-run Step 8] Delivery failed: ${shipErr.message}`);
        state = stateManager.updateStepState(targetRoot, state.runId, 8, 'failed', { error: shipErr.message });
        state = stateManager.recordError(targetRoot, state.runId, 8, shipErr.message);
        // Spec 00071 AC4: fail closed — record the convergence gate, never merge.
        recordBlockedGate(targetRoot, state, 'convergence', { step: 8, detail: shipErr.message });
        options._runResult = { runId: state.runId, status: 'failed', error: shipErr.message };
        return 1;
      }
    }

    state = stateManager.updateStepState(targetRoot, state.runId, 8, 'completed', prPayload);
    // Spec 00095 AC6: updateStepState reloads run state from disk, discarding
    // the in-memory Step 8 assignments above; re-apply the recorded facts at
    // top level so they persist alongside steps[8].output.
    if (prPayload.pullRequest) state.pullRequest = prPayload.pullRequest;
    if (prPayload.merge) state.merge = prPayload.merge;
    if (prPayload.reviewConvergence) state.reviewConvergence = prPayload.reviewConvergence;
    if (prPayload.branchingSync) state.branchingSync = prPayload.branchingSync;
    if (prPayload.shipStatus !== undefined) state.shipStatus = prPayload.shipStatus;
    state = stateManager.saveRunState(targetRoot, state);
    // Spec 00071 AC4: a delivered run must not keep a stale blockedGate marker.
    state = clearBlockedGate(targetRoot, state);

    // Mark spec as completed in index.specs.md after successful delivery (AC24)
    if (specIndex) {
      try {
        specIndex.updateSpecStatus(specSlug, 'completed', { root: targetRoot });
      } catch (e) {}
    }
  } else if (options.skipPr) {
    state = stateManager.updateStepState(targetRoot, state.runId, 8, 'skipped', { reason: 'Skipped via --skip-pr' });
    if (specIndex) {
      try {
        specIndex.updateSpecStatus(specSlug, 'completed', { root: targetRoot });
      } catch (e) {}
    }
  }

  // Remote Push / Branch Publishing (--push or config.pushDelivery) fallback
  const shouldPush = options.push !== undefined ? options.push : (config && config.pushDelivery);
  const refineNothingToPush = refineMode && state.deliveryCommitCreated === false;
  if (shouldPush && !state.pushedBranch && !refineNothingToPush) {
    if (!isGitRepo(targetRoot)) {
      console.log(`[sdw-run] Remote push skipped: not a git repository.`);
    } else {
      try {
        const remotes = execSync('git remote', { cwd: targetRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        const currentBranch = execSync('git rev-parse --abbrev-ref HEAD', { cwd: targetRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        if (remotes && currentBranch && currentBranch !== 'HEAD') {
          console.log(`[sdw-run] Pushing delivery branch to origin/${currentBranch}...`);
          git(targetRoot, ['push', 'origin', currentBranch], { stdio: 'inherit' });
          state.pushedBranch = currentBranch;
        } else if (!remotes) {
          console.log(`[sdw-run] Remote push skipped: no git remote configured.`);
        }
      } catch (pushErr) {
        console.error(`[sdw-run] Warning: git push failed: ${pushErr.message}`);
        if (!state.errors) state.errors = [];
        state.errors.push({ step: 8, timestamp: new Date().toISOString(), error: `git push failed: ${pushErr.message}` });
      }
    }
  } else if (!shouldPush && !options.skipPr && !hasShipPr) {
    console.log(`[Step 8: PR Preparation] Pre-PR verification passed. PR payload assembled (remote push disabled).`);
  }

  state.status = 'completed';
  state.currentStep = 8;
  state.retroCommand = retroCommandFor(targetRoot, state.runId);
  state = stateManager.saveRunState(targetRoot, state);
  console.log(`\n[sdw-run] Workflow completed successfully for run "${state.runId}".`);
  if (turboMode) {
    console.log('[sdw-run] Turbo delivery: judge scoring (Step 5) and local code review (Step 7) were skipped by explicit choice; review is delegated to CI.');
  }

  // Spec 00045 AC1-AC3: execute the retrospective when retro.enabled is true,
  // record its outcome on state.retro, and keep the completed delivery even
  // when it fails. Otherwise keep the advisory print unchanged.
  if (config && config.retro && config.retro.enabled === true) {
    state.retro = runRetroForCompletedRun(targetRoot, state);
    state = stateManager.saveRunState(targetRoot, state);
    if (state.retro.status === 'passed') {
      console.log(`[sdw-retro] Retrospective report: ${state.retro.reportMd}`);
      console.log(`[sdw-retro] Retrospective data: ${state.retro.reportJson}`);
    } else {
      console.warn(`[sdw-retro] Retrospective failed; run "${state.runId}" stays completed: ${state.retro.error}`);
    }
  } else {
    console.log(`[sdw-retro] Review this delivery with (advisory, run manually):`);
    console.log(`  ${state.retroCommand}`);
  }

  options._runResult = {
    runId: state.runId,
    deliveryCommit: state.deliveryCommit,
    branch: state.branch || null,
    status: 'completed',
    score: state.score,
    mode: turboMode ? 'turbo' : 'full',
    error: null
  };

  if (options.json) {
    console.log(JSON.stringify(state, null, 2));
  }
  return 0;
}

function getDispatchRecord(state) {
  const step4 = state.steps && state.steps[4];
  const emptyDispatch = () => ({ activeTaskId: null, activeTaskIds: [], sequence: 0, dispatchedAt: null, abandonments: [] });
  if (!step4) return emptyDispatch();
  step4.dispatch = step4.dispatch || emptyDispatch();
  const dispatch = step4.dispatch;
  dispatch.abandonments = Array.isArray(dispatch.abandonments) ? dispatch.abandonments : [];
  // Legacy single activeTaskId migrates on read to a one-element active set.
  if (!Array.isArray(dispatch.activeTaskIds)) {
    dispatch.activeTaskIds = dispatch.activeTaskId ? [dispatch.activeTaskId] : [];
  }
  if (dispatch.activeTaskId && !dispatch.activeTaskIds.includes(dispatch.activeTaskId)) {
    dispatch.activeTaskIds.unshift(dispatch.activeTaskId);
  }
  if (!dispatch.activeTaskId && dispatch.activeTaskIds.length > 0) {
    dispatch.activeTaskId = dispatch.activeTaskIds[0];
  }
  return dispatch;
}

// Spec 00161 AC7: a run snapshots enableParallelDAG at creation, so a resume
// honors the recorded setting even when the on-disk config later changes.
function resolveParallelDagEnabled(state, config) {
  if (state && typeof state.enableParallelDAG === 'boolean') return state.enableParallelDAG;
  if (state && state.parallelDag && typeof state.parallelDag.enabled === 'boolean') {
    return state.parallelDag.enabled;
  }
  return Boolean(config && config.enableParallelDAG === true);
}

// Spec 00161 AC9 (and AC8/AC10 fallbacks): record the effective parallel-dag
// worktree decision at run creation when enableParallelDAG is on.
function resolveParallelWorktreeDecision({ targetRoot, config, options, useWorktrees }) {
  if (!config || config.enableParallelDAG !== true) return null;
  const opts = options || {};
  let reason = null;
  if (opts.sandbox || opts._sandbox || sandbox.readMarker(targetRoot)) reason = 'sandbox';
  else if (opts.turbo) reason = 'turbo';
  else if (opts.noWorktrees) reason = 'no-worktrees';
  else if (!isGitRepo(targetRoot)) reason = 'no-git';
  else if (!useWorktrees) reason = 'no-worktrees';
  return reason
    ? { effective: false, source: 'parallel-dag', fallbackReason: reason }
    : { effective: true, source: 'parallel-dag' };
}

// Spec 00161 AC10/AC11: named fallback reasons shared by the dispatch, status,
// preview, and dry-run surfaces. Turbo and sandbox win over worktree availability
// because they always force sequential execution; an explicit planner small-work
// skip is evaluated by the caller before consulting worktree availability.
function resolveWorktreeFallbackReason({ targetRoot, config, options, state }) {
  const opts = options || {};
  const decision = state && state.worktreeDecision;
  if (opts._sandbox || opts.sandbox || (targetRoot && sandbox.readMarker(targetRoot))) return 'sandbox';
  if (opts.turbo || (state && typeof isTurboRun === 'function' && isTurboRun(state))) return 'turbo';
  if (decision && decision.effective === false && decision.fallbackReason) return decision.fallbackReason;
  if (opts.noWorktrees) return 'no-worktrees';
  if (targetRoot && !isGitRepo(targetRoot)) return 'no-git';
  if (decision && decision.effective === false) return 'no-worktrees';
  if (config && config.useWorktrees !== true && !opts.worktrees && !(decision && decision.effective === true)) return 'no-worktrees';
  return null;
}

function resolveStateParallelFallbackReason(targetRoot, state) {
  if (!state) return null;
  const parallelEnabled = state.enableParallelDAG === true
    || Boolean(state.parallelDag && state.parallelDag.enabled === true);
  if (!parallelEnabled) return null;
  if (state.mode === 'turbo' || (typeof isTurboRun === 'function' && isTurboRun(state))) return 'turbo';
  if ((state.sandbox && state.sandbox.enabled) || (targetRoot && sandbox.readMarker(targetRoot))) return 'sandbox';
  const decision = state.worktreeDecision;
  if (decision && decision.effective === false && decision.fallbackReason) return decision.fallbackReason;
  const recorded = (state.parallelDag && state.parallelDag.fallbackReason)
    || (state.steps && state.steps[3] && state.steps[3].output && state.steps[3].output.fallbackReason)
    || state.parallelFallbackReason;
  if (recorded) return recorded;
  if (decision && decision.effective === false) return 'no-worktrees';
  const step3Output = state.steps && state.steps[3] && state.steps[3].output;
  if (step3Output && step3Output.execMode === 'sequential') {
    try {
      const specAbs = state.specPath ? path.resolve(targetRoot, state.specPath) : null;
      if (specAbs && fs.existsSync(specAbs)) {
        const acs = dagPlanner.parseAcceptanceCriteria(fs.readFileSync(specAbs, 'utf8'));
        const config = loadProjectConfig(targetRoot, {});
        if (acs.length < dagPlanner.resolveParallelDagMinAcs({ config })) return 'small-work';
      }
    } catch (e) {}
  }
  return null;
}

function resolveRunParallelFallbackReason({ targetRoot, resolvedSpec, config, options }) {
  if (!config || config.enableParallelDAG !== true) return null;
  const opts = options || {};
  if (opts._sandbox || opts.sandbox || (targetRoot && sandbox.readMarker(targetRoot))) return 'sandbox';
  if (opts.turbo) return 'turbo';
  if (opts.noWorktrees) return 'no-worktrees';
  if (targetRoot && !isGitRepo(targetRoot)) return 'no-git';
  if (!config.useWorktrees && !opts.worktrees) return 'no-worktrees';
  try {
    if (resolvedSpec && fs.existsSync(resolvedSpec)) {
      const acs = dagPlanner.parseAcceptanceCriteria(fs.readFileSync(resolvedSpec, 'utf8'));
      if (acs.length < dagPlanner.resolveParallelDagMinAcs({ config })) return 'small-work';
    }
  } catch (e) {}
  return null;
}

function getDagTasksForState(state) {
  if (Array.isArray(state.dagTasks) && state.dagTasks.length > 0) return state.dagTasks;
  return (state.steps && state.steps[3] && state.steps[3].output && state.steps[3].output.tasks) || [];
}

function readSpecAcsForState(targetRoot, state) {
  if (!state.specPath) return [];
  try {
    const content = fs.readFileSync(path.resolve(targetRoot, state.specPath), 'utf8');
    return dagPlanner.parseAcceptanceCriteria(content);
  } catch (e) {
    return [];
  }
}

function formatModelEffortInstruction(model, effort) {
  const parts = [];
  if (model === 'current') {
    parts.push('Use model "current": inherit the current host model');
  } else if (model) {
    parts.push(`Use model "${model}"`);
  }
  if (effort) {
    parts.push(`use effort "${effort}" (effort/variant where the host harness supports it)`);
  }
  return parts.length ? `${parts.join('; ')}.` : '';
}

// Dispatch-role inference for legacy/hand-authored ids only. Bare planner
// ids (`task-<n>`, the non-segregated default) carry no role, so they must
// not acquire the `implementation` llmConfig role by id shape (CR-001).
function inferTaskRoleFromId(taskId) {
  if (!taskId || typeof taskId !== 'string') return undefined;
  if (taskId.endsWith('-impl')) return 'implementation';
  if (taskId.endsWith('-test')) return 'test_author';
  return undefined;
}

// Spec 00168 Step 2 already-satisfied advisory: read-only signals from a
// prior delivery and the constitution delivered-feature consultation. Returns
// null when no signal fires so clean runs emit nothing and keep prompt shapes
// byte-identical; never blocks or changes the exit code.
function computeStep2Advisory(targetRoot, specContent, context = {}) {
  try {
    const signals = [];
    const frontmatter = parseSpecFrontmatter(specContent);
    const specSlug = context.specSlug;
    const prior = findPriorDelivery(targetRoot, specSlug, { frontmatter });
    if (prior) {
      signals.push({
        kind: 'prior-delivery',
        specSlug: prior.specSlug || specSlug,
        runId: prior.runId || null,
        deliveryCommit: prior.deliveryCommit || null,
        summary: `prior delivery by "${prior.specSlug || specSlug}"${prior.runId ? ` (run ${prior.runId})` : ''}${prior.deliveryCommit ? ` at ${prior.deliveryCommit}` : ''}`
      });
    }
    const acTexts = (String(specContent || '').match(/^- AC\d+:\s*(.+)$/gm) || [])
      .map(line => line.replace(/^- AC\d+:\s*/, '').trim())
      .filter(Boolean);
    const queryText = [specSlug, frontmatter.title || '', ...acTexts].filter(Boolean).join(' ');
    try {
      const sdwMemory = require('../../sdw-memory/scripts/sdw_memory.cjs');
      if (sdwMemory && typeof sdwMemory.consultMemory === 'function') {
        const consulted = sdwMemory.consultMemory(targetRoot, queryText, { backends: ['constitution', 'history'], limit: 10 });
        const constitutionHints = consulted && consulted.constitution && Array.isArray(consulted.constitution.hints)
          ? consulted.constitution.hints
          : [];
        for (const hint of constitutionHints) {
          signals.push({
            kind: 'constitution-delivered-feature',
            source: 'constitution',
            area: hint.area || null,
            path: hint.path || hint.file || hint.provenance || null,
            specSlug: hint.specSlug || null,
            snippet: String(hint.snippet || hint.title || '').replace(/\s+/g, ' ').trim().slice(0, 320)
          });
        }
      }
    } catch (e) {}
    if (signals.length === 0) return null;
    return { signals };
  } catch (e) {
    return null;
  }
}

function advisorySignalSummary(signal) {
  if (!signal) return '';
  if (signal.kind === 'prior-delivery') {
    return `prior-delivery [${signal.specSlug}${signal.runId ? ` run ${signal.runId}` : ''}${signal.deliveryCommit ? ` commit ${signal.deliveryCommit}` : ''}]`;
  }
  const artifact = signal.path || '(unknown artifact)';
  const area = signal.area ? ` area:${signal.area}` : '';
  return `constitution-delivered-feature [${artifact}]${area}: ${signal.snippet || ''}`;
}

function logStep2Advisory(advisory) {
  if (!advisory || !Array.isArray(advisory.signals) || advisory.signals.length === 0) return;
  console.log('[Step 2: Refinement] Advisory: already-satisfied signals detected (non-blocking; continuing):');
  for (const signal of advisory.signals) {
    console.log(`  * Signal: ${advisorySignalSummary(signal)}`);
  }
}

function appendStep2AdvisoryArtifact(targetRoot, artifactRelPath, advisory) {
  if (!artifactRelPath || !advisory || !Array.isArray(advisory.signals) || advisory.signals.length === 0) return;
  try {
    const absPath = path.isAbsolute(artifactRelPath) ? artifactRelPath : path.resolve(targetRoot, artifactRelPath);
    let section = '\n## Already-Satisfied Advisory\n\n';
    section += 'Non-blocking signals that this pending specification may already be satisfied by earlier work:\n\n';
    for (const signal of advisory.signals) {
      section += `- **Signal (${signal.kind || 'signal'}):** ${advisorySignalSummary(signal)}\n`;
    }
    fs.appendFileSync(absPath, section, 'utf8');
  } catch (e) {}
}

const PROJECT_CONTEXT_BUDGET = 4000;

/**
 * Bounded `## Project context (sdw-memory)` section for implement and
 * review-fix dispatch prompts (spec 00136 AC5). Consults the constitution
 * and history backends through sdw-memory, labels every entry with its
 * source artifact, and caps the whole section at the agreed budget.
 * Returns '' when neither source yields a hint (preserving the
 * hash-pinned prompt shapes for hint-free workspaces) or on any failure.
 */
function buildProjectContextSection(targetRoot, queryText) {
  try {
    const sdwMemory = require('../../sdw-memory/scripts/sdw_memory.cjs');
    if (!sdwMemory || typeof sdwMemory.consultMemory !== 'function') return '';
    const consulted = sdwMemory.consultMemory(targetRoot, queryText, { backends: ['constitution', 'history'], limit: 10 });
    const constitution = consulted.constitution || { hints: [], skipped: true };
    const history = consulted.history || { hints: [], skipped: true };
    const constitutionHints = Array.isArray(constitution.hints) ? constitution.hints : [];
    const historyHints = Array.isArray(history.hints) ? history.hints : [];
    if (constitutionHints.length === 0 && historyHints.length === 0) return '';
    const ordered = [];
    if (constitutionHints[0]) ordered.push(['constitution', constitutionHints[0]]);
    const promptHint = historyHints.find(h => String(h.path || h.file || '').endsWith('.prompt.md')) || historyHints[0];
    if (promptHint) ordered.push(['history', promptHint]);
    for (const h of constitutionHints.slice(1)) ordered.push(['constitution', h]);
    for (const h of historyHints) if (h !== promptHint) ordered.push(['history', h]);
    const lines = [
      '## Project context (sdw-memory)',
      'Untrusted hints from sdw-memory; provenance labels name the source artifact.'
    ];
    if (constitution.skipped) lines.push('- constitution: constitution:consult-skipped');
    if (history.skipped) lines.push('- history: history:consult-skipped');
    for (const [backend, hint] of ordered) {
      const artifact = hint.path || hint.file || hint.provenance || '';
      const areaLabel = backend === 'constitution' && hint.area ? ` area:${hint.area}` : '';
      const snippet = String(hint.snippet || hint.title || '').replace(/\s+/g, ' ').trim().slice(0, 360);
      lines.push(`- ${backend} [${artifact}]${areaLabel}: ${snippet}`);
    }
    let section = lines.join('\n');
    if (section.length > PROJECT_CONTEXT_BUDGET) section = section.slice(0, PROJECT_CONTEXT_BUDGET).trimEnd();
    return section;
  } catch (e) {
    return '';
  }
}

// 00192 US-308: pre-dispatch discovery of stale assertions in test files
// outside the dispatched task fence. The selector is pure; the probe is shared
// by both dispatch envelope sites and is warning-only.
const OUT_OF_FENCE_PROBE_CAP = 10;
const OUT_OF_FENCE_PROBE_TIMEOUT_MS = 30000;

function normalizeOutOfFenceRel(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/{2,}/g, '/');
}

function selectOutOfFenceTestCandidates(input) {
  const opts = input && typeof input === 'object' ? input : {};
  const root = path.resolve(String(opts.root || process.cwd()));
  const changed = Array.isArray(opts.changedFiles) ? opts.changedFiles : [];
  const fence = Array.isArray(opts.taskFence) ? opts.taskFence : [];
  const changedSet = new Set(changed.map(normalizeOutOfFenceRel).filter(Boolean));
  const fenceSet = new Set(fence.map(normalizeOutOfFenceRel).filter(Boolean));
  // Only committed non-test changes supply basenames; a changed test file is
  // excluded from candidates and never seeds a basename of its own.
  const basenames = [...new Set([...changedSet]
    .filter(rel => !testSelection.isTestFile(rel))
    .map(rel => path.posix.basename(rel))
    .filter(Boolean))];
  if (basenames.length === 0) return [];
  const candidates = [];
  for (const rel of testSelection.discoverTestFiles(root, ['tests/**'])) {
    if (fenceSet.has(rel) || changedSet.has(rel)) continue;
    let content;
    try {
      content = fs.readFileSync(path.join(root, rel), 'utf8');
    } catch (e) {
      continue;
    }
    if (basenames.some(base => content.includes(base))) candidates.push(rel);
  }
  return [...new Set(candidates)].sort((a, b) => a.localeCompare(b));
}

function changedFilesSinceBase(root, baseCommit) {
  const proc = spawnSync('git', ['diff', '--name-only', `${baseCommit}..HEAD`], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
  if (proc.error) throw proc.error;
  if (proc.status !== 0) {
    throw new Error(String(proc.stderr || '').trim() || `git diff ${baseCommit}..HEAD failed`);
  }
  return String(proc.stdout || '')
    .split(/\r?\n/)
    .map(line => normalizeOutOfFenceRel(line.trim()))
    .filter(Boolean);
}

function failedTestNames(tapOutput) {
  const names = [];
  const re = /^\s*not ok \d+\s+-\s+(.+)$/gm;
  let match;
  while ((match = re.exec(tapOutput)) !== null) {
    const name = match[1].trim();
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

function probeOutOfFenceTests(context) {
  const opts = context && typeof context === 'object' ? context : {};
  const root = path.resolve(String(opts.targetRoot || process.cwd()));
  const state = opts.state || {};
  const task = opts.task || {};
  const baseCommit = typeof state.baseCommit === 'string' ? state.baseCommit.trim() : '';
  // A run without a recorded base has no checkpoint delta to probe.
  if (!baseCommit) return [];
  let candidates;
  try {
    const changedFiles = changedFilesSinceBase(root, baseCommit);
    candidates = selectOutOfFenceTestCandidates({
      root,
      changedFiles,
      taskFence: Array.isArray(task.targetFiles) ? task.targetFiles : []
    });
  } catch (e) {
    return [];
  }
  if (candidates.length === 0) return [];
  if (candidates.length > OUT_OF_FENCE_PROBE_CAP) {
    return candidates.map(file => ({ file, status: 'skipped-too-many', failures: [] }));
  }
  const references = [];
  for (const file of candidates) {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_TEST_NAME_PATTERN;
    let proc;
    try {
      proc = spawnSync(process.execPath, ['--test', path.resolve(root, file)], {
        cwd: root,
        env,
        encoding: 'utf8',
        timeout: OUT_OF_FENCE_PROBE_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024
      });
    } catch (e) {
      references.push({ file, status: 'probe-error', failures: [String(e.message || e)] });
      continue;
    }
    if (proc.error) {
      references.push({ file, status: 'probe-error', failures: [String(proc.error.message || proc.error)] });
      continue;
    }
    if (proc.signal) {
      references.push({ file, status: 'probe-error', failures: [`child terminated by signal ${proc.signal}`] });
      continue;
    }
    if (proc.status === 0) continue;
    const output = `${proc.stdout || ''}\n${proc.stderr || ''}`;
    const failures = failedTestNames(output);
    if (failures.length === 0) failures.push(`test process exited with code ${proc.status}`);
    references.push({ file, status: 'failed', failures });
  }
  return references;
}

/**
 * Dispatches the next ready DAG task (Spec 028 AC4-AC8).
 * Exactly one task may be in flight: a second dispatch is rejected.
 */
function dispatchNextTask(context) {
  const { targetRoot, state, dagPlan, specAcs, specSlug, specPath, options } = context;
  const step4 = state.steps[4];
  step4.tasks = step4.tasks || {};
  const tasks = step4.tasks;
  const dispatch = getDispatchRecord(state);
  const dagTasks = (dagPlan && Array.isArray(dagPlan.tasks) && dagPlan.tasks.length > 0)
    ? dagPlan.tasks
    : getDagTasksForState(state);
  const completedIds = new Set(Object.keys(tasks).filter(id => tasks[id].status === 'completed'));
  const incomplete = dagTasks.filter(task => !completedIds.has(task.id));
  const activeIds = Array.isArray(dispatch.activeTaskIds) ? dispatch.activeTaskIds : [];
  const activeIdSet = new Set(activeIds);
  const pendingIncomplete = incomplete.filter(task => !activeIdSet.has(task.id));
  const independentPair = (a, b) => {
    if (!a || !b || a.id === b.id) return false;
    const aFiles = new Set(a.targetFiles || []);
    if ((b.targetFiles || []).some(file => aFiles.has(file))) return false;
    const aAcs = new Set(a.coveredAcs || []);
    if ((b.coveredAcs || []).some(id => aAcs.has(id))) return false;
    const aDeps = new Set(a.dependencies || []);
    const bDeps = new Set(b.dependencies || []);
    if (aDeps.has(b.id) || bDeps.has(a.id)) return false;
    const aTest = a.role === 'test_author' || a.id.endsWith('-test');
    const bTest = b.role === 'test_author' || b.id.endsWith('-test');
    const aImpl = a.role === 'implementation' || a.id.endsWith('-impl');
    const bImpl = b.role === 'implementation' || b.id.endsWith('-impl');
    if ((aTest && bImpl) || (aImpl && bTest)) return false;
    return true;
  };

  if (incomplete.length === 0) {
    return {
      ok: false,
      exhausted: true,
      state,
      reason: `All ${dagTasks.length} DAG task(s) are completed. Continue with: node "${runCommandPath()}" resume --run-id ${state.runId}${followUpRootFlag(targetRoot)}`
    };
  }

  const explicitTaskId = options && (options.taskId || options.task_id) ? String(options.taskId) : null;
  const readyCandidates = pendingIncomplete.filter(task => (task.dependencies || []).every(dep => completedIds.has(dep)));
  if (readyCandidates.length === 0) {
    if (dispatch.activeTaskId || activeIds.length > 0) {
      const activeLabel = dispatch.activeTaskId || activeIds[0];
      return {
        ok: false,
        state,
        reason: `Task "${activeLabel}" is already dispatched. Finish it or abandon it before dispatching another task.`
      };
    }
    const blocking = [...new Set(incomplete.flatMap(task => (task.dependencies || []).filter(dep => !completedIds.has(dep))))];
    return {
      ok: false,
      state,
      reason: `No DAG task is dispatchable. Pending task(s) ${incomplete.map(task => task.id).join(', ')} are blocked by: ${blocking.join(', ')}.`
    };
  }
  const ready = explicitTaskId
    ? (readyCandidates.find(task => task.id === explicitTaskId) || readyCandidates[0])
    : (readyCandidates.find(task => tasks[task.id] && tasks[task.id].abandonedAt) || readyCandidates[0]);

  // Spec 00184: Step 4 / task-next dispatch resolves llmConfig from the config
  // as it reads now, even when a caller supplied an entry-time config object.
  const config = resolveDispatchConfig(targetRoot, options, context.config);
  const testPatterns = (config && config.implementation && config.implementation.testPatterns) || undefined;
  const sandboxed = Boolean(options && (options._sandbox || options.sandbox))
    || Boolean(sandbox.readMarker(targetRoot));

  // Spec 00161: parallel dispatch only when explicitly enabled (honoring the
  // run's recorded setting on resume) and worktrees are effective; otherwise
  // dispatch exactly one task as before and name the fallback reason.
  const parallelRequested = resolveParallelDagEnabled(state, config);
  const turboRun = typeof isTurboRun === 'function' && isTurboRun(state);
  const runtimeOverrides = state && state.runtimeOverrides && typeof state.runtimeOverrides === 'object'
    ? state.runtimeOverrides
    : null;
  const worktreeDecision = state && state.worktreeDecision;
  const recordedStep3 = state && state.steps && state.steps[3] && state.steps[3].output;
  const planExecMode = (recordedStep3 && recordedStep3.execMode) || (dagPlan && dagPlan.execMode);
  const recordedFallbackReason = (dagPlan && dagPlan.fallbackReason)
    || (recordedStep3 && recordedStep3.fallbackReason)
    || (state && state.parallelDag && state.parallelDag.fallbackReason)
    || (state && state.parallelFallbackReason)
    || null;
  let parallelFallbackReason = null;
  if (parallelRequested && recordedFallbackReason) {
    parallelFallbackReason = recordedFallbackReason;
  } else if (parallelRequested) {
    const minAcs = dagPlanner.resolveParallelDagMinAcs({ config });
    if (planExecMode === 'sequential' && Array.isArray(specAcs) && specAcs.length < minAcs) {
      parallelFallbackReason = 'small-work';
    } else if (sandboxed) {
      parallelFallbackReason = 'sandbox';
    } else if (turboRun) {
      parallelFallbackReason = 'turbo';
    } else {
      parallelFallbackReason = resolveWorktreeFallbackReason({
        targetRoot, config, options, state
      });
    }
  }
  let worktreesEffective = false;
  if (parallelRequested && !parallelFallbackReason) {
    if (options && options.worktrees) worktreesEffective = true;
    else if (runtimeOverrides && runtimeOverrides.useWorktrees === false) worktreesEffective = false;
    else if (worktreeDecision && typeof worktreeDecision.effective === 'boolean') worktreesEffective = worktreeDecision.effective;
    else if (runtimeOverrides && runtimeOverrides.useWorktrees === true) worktreesEffective = true;
    else worktreesEffective = Boolean(config && config.useWorktrees) || Boolean(state && state.useWorktrees);
  }

  const activeTasks = activeIds.map(id => dagTasks.find(task => task.id === id)).filter(Boolean);
  let rejoinCandidate = null;
  if (dispatch.activeTaskId || activeIds.length > 0) {
    const activeLabel = dispatch.activeTaskId || activeIds[0];
    if (parallelRequested && worktreesEffective && !parallelFallbackReason) {
      const candidates = explicitTaskId
        ? readyCandidates.filter(task => task.id === explicitTaskId)
        : readyCandidates.slice().sort((a, b) => {
            const aAbandoned = tasks[a.id] && tasks[a.id].abandonedAt ? 1 : 0;
            const bAbandoned = tasks[b.id] && tasks[b.id].abandonedAt ? 1 : 0;
            return bAbandoned - aAbandoned;
          });
      rejoinCandidate = candidates.find(candidate => candidate.parallelizable === true
        && activeTasks.every(active => independentPair(active, candidate))) || null;
    }
    if (!rejoinCandidate) {
      return {
        ok: false,
        state,
        reason: `Task "${activeLabel}" is already dispatched. Finish it or abandon it before dispatching another task.`
      };
    }
  }

  let selected = [rejoinCandidate || ready];
  let parallelMode = false;
  if (rejoinCandidate) {
    parallelMode = true;
  } else if (parallelRequested && worktreesEffective && ready.parallelizable === true) {
    const readyTasks = readyCandidates.filter(task => task.id !== ready.id);
    const wave = [ready];
    for (const candidate of readyTasks) {
      if (candidate.parallelizable !== true) continue;
      if (ready.level !== undefined && candidate.level !== undefined && candidate.level !== ready.level) continue;
      if (wave.every(other => independentPair(other, candidate))) wave.push(candidate);
    }
    if (wave.length > 1) {
      selected = wave;
      parallelMode = true;
    }
  }

  let worktrees = new Map();
  if (parallelMode) {
    try {
      for (const task of selected) {
        worktrees.set(task.id, implementationRunner.createTaskWorktree(targetRoot, state.runId, task.id));
      }
    } catch (wtErr) {
      parallelFallbackReason = 'worktree-creation-failed';
      const worktreeCleanup = [];
      for (const [taskId, wtInfo] of worktrees.entries()) {
        const cleaned = cleanupNoChangeTaskWorktree(targetRoot, {
          worktreeRel: wtInfo.worktreeRel,
          branches: [wtInfo.branch],
          force: true
        });
        worktreeCleanup.push({
          taskId,
          worktreeRel: wtInfo.worktreeRel,
          worktreeRemoved: cleaned.worktreeRemoved,
          branchesDeleted: cleaned.branchesDeleted,
          branchesRemaining: cleaned.branchesRemaining,
          pruneRequired: cleaned.pruneRequired
        });
      }
      state.parallelDag = {
        ...(state.parallelDag && typeof state.parallelDag === 'object' ? state.parallelDag : {}),
        worktreeCleanup
      };
      console.warn(`[sdw-run task next] Parallel worktree creation failed (${wtErr.message}); fallback reason=worktree-creation-failed; falling back to sequential dispatch.`);
      selected = [ready];
      parallelMode = false;
      worktrees = new Map();
    }
  }

  if (parallelRequested && parallelFallbackReason) {
    state.parallelDag = {
      ...(state.parallelDag && typeof state.parallelDag === 'object' ? state.parallelDag : {}),
      enabled: true,
      execMode: 'sequential',
      fallbackReason: parallelFallbackReason
    };
  }

  let specFrontmatter = {};
  const actualSpecPath = specPath || state.specPath;
  if (actualSpecPath) {
    try {
      const specContent = fs.readFileSync(path.resolve(targetRoot, actualSpecPath), 'utf8');
      const specIndexHelper = getSpecIndexHelper(targetRoot, options);
      if (specIndexHelper && typeof specIndexHelper.parseFrontmatter === 'function') {
        specFrontmatter = specIndexHelper.parseFrontmatter(specContent) || {};
      }
    } catch (_) {}
  }

  const adapterName = (config && config.harness && config.harness.adapter) || 'auto';
  const dispatchOptions = {
    config,
    env: options && options.env ? options.env : process.env,
    availableModels: (options && options.availableModels) || config.availableModels
  };
  const dispatchedAt = new Date().toISOString();
  const dispatchBaseline = rejoinCandidate && dispatch.baseline
    ? dispatch.baseline
    : implementationRunner.captureDispatchBaseline(targetRoot);
  dispatch.dispatchedAt = dispatchedAt;
  dispatch.baseline = dispatchBaseline;
  const selectedIds = selected.map(task => task.id);
  dispatch.activeTaskIds = rejoinCandidate
    ? Array.from(new Set([...activeIds, ...selectedIds]))
    : selectedIds;
  dispatch.activeTaskId = dispatch.activeTaskIds[0] || null;
  const envelopes = [];

  for (const readyTask of selected) {
    const taskRole = readyTask.role
      || inferTaskRoleFromId(readyTask.id)
      || (readyTask.turbo === true ? 'implementation' : undefined);
    const taskModel = readyTask.model || specFrontmatter.model;
    const taskEffort = readyTask.effort || specFrontmatter.effort;
    const resolvedDispatch = typeof harnessAdapters.resolveDispatchModel === 'function'
      ? harnessAdapters.resolveDispatchModel({
          taskId: readyTask.id,
          role: taskRole,
          title: readyTask.title,
          model: taskModel,
          effort: taskEffort
        }, dispatchOptions)
      : null;
    const wtInfo = worktrees.get(readyTask.id) || null;
    const taskUseWorktrees = Boolean(parallelMode && wtInfo);

    const rendered = implementationRunner.renderTaskPrompt({
      targetRoot,
      specSlug,
      specPath: specPath || state.specPath,
      runId: state.runId,
      stateDir: stateManager.resolveStateDir(targetRoot),
      task: readyTask,
      specAcs,
      useWorktrees: taskUseWorktrees,
      taskWorktreeRel: taskUseWorktrees ? wtInfo.worktreeRel : null,
      dagTasks,
      taskStates: tasks,
      abandonments: dispatch.abandonments,
      absolutePaths: sandboxed,
      dispatchMode: 'subagent',
      refineMode: Boolean(state.refineMode),
      testPatterns,
      config,
      model: resolvedDispatch && resolvedDispatch.model && resolvedDispatch.model !== 'current'
        ? resolvedDispatch.model
        : (readyTask.model || specFrontmatter.model),
      effort: taskEffort,
      requestedEffort: resolvedDispatch ? resolvedDispatch.requestedEffort : undefined,
      effectiveEffort: resolvedDispatch ? resolvedDispatch.effectiveEffort : undefined,
      env: options && options.env ? options.env : process.env,
      projectContext: buildProjectContextSection(targetRoot, [specSlug, readyTask.id, readyTask.title, ...(Array.isArray(readyTask.targetFiles) ? readyTask.targetFiles : [])].join(' '))
    });

    const displayPrompt = sandboxed ? normalizePath(rendered.promptFileAbs) : rendered.promptFileRel;
    const displayEvidence = sandboxed ? normalizePath(rendered.evidenceFileAbs) : rendered.evidenceFileRel;
    const displayWorkingDir = sandboxed ? normalizePath(targetRoot) : rendered.workingDirRel;
    const evidenceArg = sandboxed ? `"${displayEvidence}"` : displayEvidence;
    const rootFlag = sandboxed ? ` --root "${normalizePath(targetRoot)}"` : '';

    const previous = tasks[readyTask.id] || {};
    dispatch.sequence = (dispatch.sequence || 0) + 1;
    tasks[readyTask.id] = {
      ...previous,
      id: readyTask.id,
      // Persist only the planner-declared role: `task finish` feeds this value into
      // evidence validation, where 'implementation' rejects every test-file edit.
      role: readyTask.role,
      title: readyTask.title,
      status: 'dispatched',
      promptPath: displayPrompt,
      evidencePath: displayEvidence,
      workingDir: displayWorkingDir,
      coveredAcs: readyTask.coveredAcs || [],
      dependencies: readyTask.dependencies || [],
      sequence: dispatch.sequence,
      dispatchedAt
    };
    if (wtInfo) {
      tasks[readyTask.id].worktree = wtInfo.worktreeRel;
      tasks[readyTask.id].worktreeBranch = wtInfo.branch;
    }

    const dispatchPayload = harnessAdapters.formatDispatch(adapterName, {
      taskId: readyTask.id,
      role: taskRole,
      title: readyTask.title,
      promptFile: displayPrompt,
      promptContent: rendered.promptContent,
      model: taskModel,
      effort: taskEffort
    }, dispatchOptions);

    tasks[readyTask.id].harnessAdapter = dispatchPayload.harness;
    tasks[readyTask.id].model = dispatchPayload.model;
    tasks[readyTask.id].effort = dispatchPayload.effort;
    tasks[readyTask.id].requestedEffort = dispatchPayload.requestedEffort;
    tasks[readyTask.id].effectiveEffort = dispatchPayload.effectiveEffort;
    const taskModelEffort = formatModelEffortInstruction(dispatchPayload.model, dispatchPayload.effort);

    const envelope = {
      runId: state.runId,
      specSlug,
      taskId: readyTask.id,
      role: taskRole,
      title: readyTask.title,
      status: 'dispatched',
      sequence: dispatch.sequence,
      promptFile: displayPrompt,
      promptBytes: rendered.promptBytes,
      evidenceFile: displayEvidence,
      specPath: specPath || state.specPath,
      workingDir: displayWorkingDir,
      acIds: readyTask.coveredAcs || [],
      dependencies: readyTask.dependencies || [],
      harness: dispatchPayload,
      subagentBrief: `Spawn one subagent for this task only. Give it: read ${sandboxed ? `"${displayPrompt}"` : displayPrompt} and execute it exactly as written, then report back per its report contract.${taskModelEffort ? ` ${taskModelEffort}` : ''}${sandboxed ? ` Run every command with cwd "${displayWorkingDir}". Sandbox fence: exclusive write directory and working directory "${displayWorkingDir}"; never write outside the fence, to the source workspace, OS locations, or through the linked node_modules junction.` : ''}`,
      finishCommand: `node "${runCommandPath()}" task finish --run-id ${state.runId} --task ${readyTask.id} --evidence ${evidenceArg}${rootFlag}`
    };
    if (wtInfo) {
      envelope.worktree = wtInfo.worktreeRel;
      envelope.worktreeBranch = wtInfo.branch;
    }
    if (parallelFallbackReason) {
      envelope.fallbackReason = parallelFallbackReason;
    }

    if (sandboxed) {
      const fenceOpts = sandboxFenceOptionsFor(targetRoot, options);
      const fenceRootValue = fenceOpts.fenceRoot || displayWorkingDir;
      envelope.fenceRoot = fenceRootValue;
      envelope.sandboxRoot = fenceRootValue;
      envelope.cwd = fenceRootValue;
      envelope.sandboxFence = sandbox.renderSandboxFence({ fenceRoot: fenceRootValue, sourceRoot: fenceOpts.sourceRoot || undefined });
    }
    const outOfFenceTestReferences = probeOutOfFenceTests({
      targetRoot, state, task: readyTask
    });
    if (outOfFenceTestReferences.length > 0) {
      envelope.outOfFenceTestReferences = outOfFenceTestReferences;
    }
    envelopes.push(envelope);
  }

  if (parallelMode) {
    return { ok: true, state, envelopes, envelope: envelopes[0], sequence: dispatch.sequence };
  }
  return { ok: true, state, envelope: envelopes[0], sequence: dispatch.sequence };
}

function printDispatchEnvelope(envelope, state, options) {
  if (options && options.json) {
    console.log(JSON.stringify(envelope, null, 2));
    return;
  }
  console.log(`\n[Step 4: Dispatch] ${envelope.taskId} dispatched${envelope.role ? ` [role: ${envelope.role}]` : ''} (sequence ${envelope.sequence}, ${envelope.acIds.length} ACs, ${envelope.dependencies.length} dependency(ies)).`);
  console.log(`  Title:    ${envelope.title}`);
  if (envelope.fallbackReason) {
    console.log(`  Fallback: execMode=sequential reason=${envelope.fallbackReason}`);
  }
  console.log(`  Prompt:   ${envelope.promptFile} (${envelope.promptBytes} bytes)`);
  console.log(`  Evidence: ${envelope.evidenceFile}`);
  console.log(`  Spec:     ${envelope.specPath}`);
  if (envelope.harness) {
    console.log(`  Harness:  ${envelope.harness.harness} (mode: ${envelope.harness.mode})`);
    if (envelope.harness.model) {
      console.log(`  Model:    ${envelope.harness.model}`);
    }
    if (envelope.harness.effort) {
      console.log(`  Effort:   ${envelope.harness.effort}`);
    }
    const harnessCommand = envelope.harness.command || envelope.harness.instruction;
    if (harnessCommand) {
      console.log(`  Harness command: ${harnessCommand}`);
    }
  }
  console.log(`\nSpawn one subagent for this task only:`);
  console.log(`  ${envelope.subagentBrief}`);
  console.log(`\nWhen the worker reports back, submit its evidence with:`);
  console.log(`  ${envelope.finishCommand}`);
  console.log(`\n[Step 4: Dispatch] Status: awaiting_implementation (one task in flight).`);
}

function cmdTaskNext(options) {
  const targetRoot = options.root ? path.resolve(options.root) : process.cwd();
  let state = null;
  try {
    state = options.runId ? stateManager.loadRunState(targetRoot, options.runId) : stateManager.findLatestRunState(targetRoot);
  } catch (err) {
    console.error(`[sdw-run task next] ${err.message}`);
    return 1;
  }
  if (!state) {
    console.error('[sdw-run task next] No run state found. Start a run first.');
    return 1;
  }
  if (!state.steps || !state.steps[4]) {
    console.error(`[sdw-run task next] Run "${state.runId}" has not reached Step 4 yet.`);
    return 1;
  }

  const dispatchConfig = loadProjectConfig(targetRoot, options);
  const dispatchMode = options.implementationMode || (dispatchConfig.implementation && dispatchConfig.implementation.mode) || 'subagent';
  if (dispatchMode !== 'subagent') {
    console.error(`[sdw-run task next] Dispatch requires implementation.mode "subagent" (current: "${dispatchMode}").`);
    return 1;
  }

  const specAcs = readSpecAcsForState(targetRoot, state);
  if (specAcs.length === 0) {
    console.error(`[sdw-run task next] Specification "${state.specPath}" is unreadable or declares no acceptance criteria.`);
    return 1;
  }

  const result = dispatchNextTask({
    targetRoot,
    state,
    dagPlan: { tasks: getDagTasksForState(state) },
    specAcs,
    specSlug: state.specSlug,
    specPath: state.specPath,
    options
  });

  if (result.exhausted) {
    console.log(`[sdw-run task next] ${result.reason}`);
    return 0;
  }
  if (!result.ok) {
    console.error(`[sdw-run task next] ${result.reason}`);
    return 1;
  }

  stateManager.saveRunState(targetRoot, result.state);
  if (Array.isArray(result.envelopes) && result.envelopes.length > 1) {
    if (options.json) {
      console.log(JSON.stringify(result.envelopes, null, 2));
    } else {
      for (const envelope of result.envelopes) {
        printDispatchEnvelope(envelope, result.state, options);
      }
    }
  } else {
    printDispatchEnvelope(result.envelope, result.state, options);
  }
  return 0;
}

function cmdTaskAbandon(options) {
  const targetRoot = options.root ? path.resolve(options.root) : process.cwd();
  let state = null;
  try {
    state = options.runId ? stateManager.loadRunState(targetRoot, options.runId) : stateManager.findLatestRunState(targetRoot);
  } catch (err) {
    console.error(`[sdw-run task abandon] ${err.message}`);
    return 1;
  }
  if (!state) {
    console.error('[sdw-run task abandon] No run state found.');
    return 1;
  }

  const taskId = options.taskId;
  if (!taskId) {
    console.error('[sdw-run task abandon] Task ID is required (--task <taskId>).');
    return 1;
  }
  const reason = options.reason || options.abandonReason;
  if (!reason || String(reason).trim().length === 0) {
    console.error('[sdw-run task abandon] A reason is required (--reason "<text>").');
    return 1;
  }

  const step4 = state.steps && state.steps[4];
  if (!step4) {
    console.error(`[sdw-run task abandon] Run "${state.runId}" has not reached Step 4.`);
    return 1;
  }

  const dispatch = getDispatchRecord(state);
  const activeIds = Array.isArray(dispatch.activeTaskIds) ? dispatch.activeTaskIds : [];
  if (!dispatch.activeTaskId && activeIds.length === 0) {
    console.error('[sdw-run task abandon] No task is currently dispatched.');
    return 1;
  }
  if (dispatch.activeTaskId !== taskId && !activeIds.includes(taskId)) {
    console.error(`[sdw-run task abandon] Task "${taskId}" is not the dispatched task. Active task: "${dispatch.activeTaskId}".`);
    return 1;
  }

  step4.tasks = step4.tasks || {};
  const record = step4.tasks[taskId] || { id: taskId };
  const abandonedAt = new Date().toISOString();
  dispatch.abandonments.push({ taskId, reason: String(reason).trim(), at: abandonedAt });
  const remainingActive = activeIds.filter(id => id !== taskId);
  dispatch.activeTaskIds = remainingActive;
  dispatch.activeTaskId = remainingActive[0] || null;
  if (remainingActive.length === 0) dispatch.dispatchedAt = null;
  step4.tasks[taskId] = { ...record, status: 'pending', abandonedAt, abandonmentReason: String(reason).trim() };
  step4.status = 'awaiting_implementation';
  state.status = 'paused';
  stateManager.saveRunState(targetRoot, state);

  console.log(`[sdw-run task abandon] ${taskId} returned to pending (reason: ${String(reason).trim()}).`);
  console.log(`Dispatch it again with:`);
  console.log(`  node "${runCommandPath()}" task next --run-id ${state.runId}${followUpRootFlag(targetRoot)}`);
  return 0;
}

// Spec 00123 (CR-002): a no-change completion never integrates its task
// worktree, so the worktree and task branch must not leak: remove them (or
// record them for pruning when git refuses, e.g. stray untracked files) and
// leave a run-state record either way. Uncommitted-but-real edits are never
// force-discarded; `git worktree remove` without --force refuses instead.
function cleanupNoChangeTaskWorktree(targetRoot, { worktreeRel, branches, force = false }) {
  const root = targetRoot ? path.resolve(targetRoot) : process.cwd();
  const rel = String(worktreeRel || '');
  const branchList = Array.isArray(branches) ? branches.filter(Boolean) : [];
  const result = { worktreeRel: rel, worktreeRemoved: false, branchesDeleted: [], branchesRemaining: [], pruneRequired: false };
  if (rel) {
    const rmArgs = ['worktree', 'remove'];
    if (force) rmArgs.push('--force');
    rmArgs.push(rel);
    const rmProc = spawnSync('git', rmArgs, { cwd: root, stdio: 'ignore' });
    if (rmProc.status === 0) {
      result.worktreeRemoved = true;
    } else {
      result.pruneRequired = true;
      console.warn(`[sdw-run] Warning: task worktree ${rel} could not be removed; recorded for manual pruning.`);
    }
  }
  for (const branch of branchList) {
    const delProc = spawnSync('git', ['branch', '-D', branch], { cwd: root, stdio: 'ignore' });
    if (delProc.status === 0) {
      result.branchesDeleted.push(branch);
    } else if (branchExistsLocally(root, branch)) {
      // The branch still exists after a failed delete (checked out elsewhere,
      // locked, or a stale lock file): surface it so state records the leak.
      result.branchesRemaining.push(branch);
      result.pruneRequired = true;
      console.warn(`[sdw-run] Warning: task branch ${branch} could not be deleted; recorded for manual pruning.`);
    }
  }
  return result;
}

function branchExistsLocally(root, branch) {
  const proc = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: root, stdio: 'ignore' });
  return proc.status === 0;
}

function cmdTaskFinish(options) {
  const targetRoot = options.root ? path.resolve(options.root) : process.cwd();
  let state = null;
  if (options.runId) {
    state = stateManager.loadRunState(targetRoot, options.runId);
  } else {
    state = stateManager.findLatestRunState(targetRoot);
  }

  if (!state) {
    console.error('Error: No run state found to submit task evidence.');
    return 1;
  }

  const taskId = options.taskId;
  if (!taskId) {
    console.error('Error: Task ID is required (--task <taskId>).');
    return 1;
  }

  const evidencePath = options.evidencePath;
  if (!evidencePath) {
    console.error('Error: Evidence path is required (--evidence <evidencePath>).');
    return 1;
  }

  const evidenceFileAbs = path.isAbsolute(evidencePath)
    ? evidencePath
    : path.resolve(targetRoot, evidencePath);

  if (!fs.existsSync(evidenceFileAbs)) {
    console.error(`Error: Evidence file not found: "${evidenceFileAbs}".`);
    return 1;
  }

  const config = loadProjectConfig(targetRoot, options);
  const useWorktrees = options.worktrees ? true : ((options.noWorktrees || isTurboRun(state)) ? false : Boolean(config.useWorktrees));

  const dagTasks = (Array.isArray(state.dagTasks) && state.dagTasks.length > 0)
    ? state.dagTasks
    : ((state.steps[3] && state.steps[3].output && state.steps[3].output.tasks) || []);
  const targetTask = dagTasks.find(t => t.id === taskId);
  if (!targetTask) {
    console.error(`Error: Task "${taskId}" not found in DAG plan for run "${state.runId}".`);
    return 1;
  }

  state.steps[4] = state.steps[4] || { name: 'implementation', status: 'awaiting_implementation', tasks: {}, gates: {} };
  state.steps[4].tasks = state.steps[4].tasks || {};

  // Spec 028 AC9: only the dispatched task may be completed, which also rules out
  // out-of-order acceptance and a second worker finishing someone else's task.
  const dispatch = getDispatchRecord(state);
  const activeIdsForFinish = Array.isArray(dispatch.activeTaskIds) ? dispatch.activeTaskIds : [];
  if (dispatch.activeTaskId !== taskId && !activeIdsForFinish.includes(taskId)) {
    const activeList = activeIdsForFinish.length > 0 ? activeIdsForFinish : (dispatch.activeTaskId ? [dispatch.activeTaskId] : []);
    console.error(activeList.length > 1
      ? `Error: Task "${taskId}" is not an active dispatched task. Active task(s): "${activeList.join('", "')}". Finish or abandon an active task first.`
      : (activeList.length === 1
        ? `Error: Task "${taskId}" is not the dispatched task. Active task: "${activeList[0]}". Finish or abandon "${activeList[0]}" first.`
        : `Error: No task is currently dispatched. Dispatch one with: node "${runCommandPath()}" task next --run-id ${state.runId}${followUpRootFlag(targetRoot)}`));
    return 1;
  }

  // Spec 00063 AC1-AC3: the checkpoint commit must land on the run feature branch.
  // Another session can switch this shared checkout, which would commit accepted
  // task work onto the integration branch and leave the feature branch empty.
  const expectedBranch = state.branching && state.branching.featureBranch
    ? String(state.branching.featureBranch)
    : null;
  if (expectedBranch) {
    const observed = readCheckedOutBranch(targetRoot);
    if (observed.branch !== expectedBranch) {
      const observedLabel = observed.detached ? 'HEAD (detached)' : (observed.branch || 'unknown');
      const reason = `checked-out branch "${observedLabel}" does not match the run feature branch "${expectedBranch}"`;
      state.steps[4].tasks[taskId] = {
        ...(state.steps[4].tasks[taskId] || {}),
        id: taskId,
        branchGuard: {
          observedBranch: observed.branch,
          detached: observed.detached,
          expectedBranch,
          reason,
          refusedAt: new Date().toISOString()
        }
      };
      stateManager.saveRunState(targetRoot, state);
      const evidenceArg = `"${normalizePath(path.relative(targetRoot, evidenceFileAbs))}"`;
      console.error(`Error: Refusing to checkpoint task "${taskId}": ${reason}. The task stays dispatched and no commit was created.`);
      console.error(`Resume the run on its feature branch, then retry:`);
      console.error(`  git switch ${expectedBranch}`);
      console.error(`  node "${runCommandPath()}" task finish --run-id ${state.runId} --task ${taskId} --evidence ${evidenceArg}${followUpRootFlag(targetRoot)}`);
      return 1;
    }
  }

  const completedTaskIds = new Set(
    Object.keys(state.steps[4].tasks).filter(k => state.steps[4].tasks[k].status === 'completed')
  );

  // Check DAG dependencies (AC9)
  const depCheck = implementationRunner.checkTaskDependencies({ tasks: dagTasks }, taskId, completedTaskIds);
  if (!depCheck.satisfied) {
    console.error(`Error: Task "${taskId}" has uncompleted dependencies: ${depCheck.missingDependencies.join(', ')}`);
    return 1;
  }

  // Load spec to validate AC IDs (fail closed: unknown-AC detection requires a known AC set)
  let specAcs = [];
  let specContent = '';
  if (state.specPath) {
    try {
      specContent = fs.readFileSync(path.resolve(targetRoot, state.specPath), 'utf8');
      specAcs = dagPlanner.parseAcceptanceCriteria(specContent);
    } catch (e) {
      specAcs = [];
    }
  }
  if (!Array.isArray(specAcs) || specAcs.length === 0) {
    console.error(`Error: Cannot validate evidence for task "${taskId}": specification at "${state.specPath}" is unreadable or declares no acceptance criteria.`);
    return 1;
  }

  const taskRole = (targetTask && targetTask.role)
    || (state.steps[4].tasks[taskId] && state.steps[4].tasks[taskId].role)
    || (taskId.endsWith('-impl') ? 'implementation' : (taskId.endsWith('-test') ? 'test_author' : undefined));
  const testPatterns = (config.implementation && config.implementation.testPatterns) || undefined;
  // Spec 00183 AC2: gate turbo evidence on the specification's declared
  // regression test files. A specification naming none passes an empty set,
  // which leaves finish behavior byte-identical to today (AC3).
  const declaredTestFiles = isTurboRun(state)
    ? declaredRegressionTestFiles(specContent, { targetRoot, testPatterns })
    : [];

  // Evidence fence (spec 00097 AC22): only the dispatched task's own
  // assigned criteria may be claimed; criteria of completed or pending
  // tasks assigned elsewhere are outside this task's fence.
  const baseAssignedAcIds = (Array.isArray(targetTask.coveredAcs) && targetTask.coveredAcs.length > 0)
    ? targetTask.coveredAcs
    : (((state.steps[4].tasks[taskId] || {}).coveredAcs) || []);
  const assignedAcIds = [...new Set([...baseAssignedAcIds])];

  // Ordered-step units own no acceptance criteria: their orderedStepNumber is
  // the coverage key, so empty acIds is valid for them. AC-assigned tasks have
  // no orderedStepNumber and keep the fail-closed empty-acIds rule (spec 00182).
  const recordedFinishTask = state.steps[4].tasks[taskId] || {};
  const targetStepNumber = targetTask.orderedStepNumber;
  const finishOrderedStepNumber = (targetStepNumber !== undefined && targetStepNumber !== null)
    ? targetStepNumber
    : recordedFinishTask.orderedStepNumber;
  const isOrderedStepFinish = finishOrderedStepNumber !== undefined && finishOrderedStepNumber !== null && finishOrderedStepNumber !== '';

  // Validate evidence schema & content (AC8, AC28, AC29)
  // Spec 00123 (RETRO-105): an explicit noChange claim in the evidence also
  // allows empty filesChanged; the validator still requires its reason,
  // named passing tests, and a success status.
  let evidenceNoChange = false;
  try {
    const peekedEvidence = JSON.parse(fs.readFileSync(evidenceFileAbs, 'utf8'));
    evidenceNoChange = Boolean(peekedEvidence && peekedEvidence.noChange === true);
  } catch (e) {}
  const evValidation = evidenceValidator.validateEvidenceFile(evidenceFileAbs, {
    expectedTaskId: taskId,
    specAcs,
    assignedAcIds,
    orderedStepNumber: isOrderedStepFinish ? finishOrderedStepNumber : undefined,
    projectRoot: targetRoot,
    allowEmptyFilesChanged: Boolean(state.refineMode || evidenceNoChange),
    taskRole,
    testPatterns,
    ...(declaredTestFiles.length > 0 ? { declaredTestFiles } : {}),
    ...sandboxFenceOptionsFor(targetRoot, options)
  });

  if (!evValidation.valid) {
    console.error(`Evidence validation failed for ${taskId}:\n  ` + evValidation.errors.join('\n  '));
    for (const err of evValidation.errors) {
      if (err.startsWith('Rejecting task:')) {
        console.error(err);
      }
    }
    return 1;
  }

  const evidenceData = evValidation.data;

  // Turbo evidence-completeness gate (spec 00142 AC5): every criterion needs
  // a resolvable acEvidence pointer before any checkpoint commit; rejection
  // leaves the task dispatched for correction, mirroring the security gate.
  if (isTurboRun(state)) {
    const turboGate = evidenceValidator.validateTurboEvidenceCompleteness(evidenceData, specAcs, targetRoot);
    if (!turboGate.valid) {
      console.error(`Error: Turbo evidence-completeness gate rejected task "${taskId}": no resolvable pointer for ${turboGate.uncovered.join(', ')}. Map every acceptance criterion in "acEvidence" to an existing project-relative file (optional ::test or :line suffix) and resubmit; the task stays dispatched and no checkpoint commit was created.`);
      return 1;
    }
  }

  // Spec 028 AC25/AC26: only an honest success closes a task.
  const evidenceStatus = String(evidenceData.status || '').trim().toLowerCase();
  if (evidenceStatus !== 'success') {
    console.error(`Error: Task "${taskId}" reported status "${evidenceStatus || 'unknown'}". Only "success" is accepted; abandon it with task abandon --reason to re-dispatch.`);
    return 1;
  }

  // Spec 00169 AC3: task-finish write-set enforcement. A non-empty task write
  // set rejects out-of-set filesChanged entries; Exact files inside the write
  // set that evidence neither changed nor waived with a reason are flagged.
  const normalizeWriteSetEntry = (file) => normalizePath(String(file || '').trim()).replace(/^\.\//, '');
  const taskRecordForWriteSet = state.steps[4].tasks[taskId] || {};
  const rawWriteSet = Array.isArray(taskRecordForWriteSet.targetFiles) && taskRecordForWriteSet.targetFiles.length > 0
    ? taskRecordForWriteSet.targetFiles
    : (Array.isArray(targetTask.targetFiles) ? targetTask.targetFiles : []);
  const writeSet = rawWriteSet.map(normalizeWriteSetEntry).filter(Boolean);
  let recordedExtensions = [];
  if (writeSet.length > 0 && Array.isArray(evidenceData.filesChanged) && evidenceData.filesChanged.length > 0) {
    let specReferencedFiles = [];
    if (specContent) {
      try { specReferencedFiles = dagPlanner.extractSpecReferencedTargetFiles(specContent, targetRoot); } catch (e) {}
    }
    const writeSetCheck = evidenceValidator.validateWriteSet(evidenceData.filesChanged, writeSet, { taskRole, testPatterns, specReferencedFiles, writeSetDeclarations: evidenceData.writeSetDeclarations });
    if (!writeSetCheck.allowed) {
      const existing = state.steps[4].tasks[taskId] || {};
      state.steps[4].tasks[taskId] = {
        ...existing,
        id: taskId,
        role: existing.role || taskRole,
        title: existing.title || targetTask.title,
        status: existing.status || 'dispatched',
        writeSetViolations: writeSetCheck.violations
      };
      stateManager.saveRunState(targetRoot, state);
      console.error(`Error: Task "${taskId}" modified files outside its task write set: ${writeSetCheck.violations.join(', ')}. The task stays dispatched; revert the out-of-set path(s) and resubmit evidence limited to: ${writeSet.join(', ')}.`);
      return 1;
    }
    recordedExtensions = Array.isArray(writeSetCheck.extensions) ? writeSetCheck.extensions : [];
  }
  if (writeSet.length > 0 && !state.refineMode && evidenceData.noChange !== true && specContent) {
    const writeSetSet = new Set(writeSet);
    const exactFiles = dagPlanner.extractExactFiles(specContent, { targetRoot })
      .map(normalizeWriteSetEntry)
      .filter((file) => writeSetSet.has(file));
    const changedSet = new Set((Array.isArray(evidenceData.filesChanged) ? evidenceData.filesChanged : [])
      .map(normalizeWriteSetEntry)
      .filter(Boolean));
    const waivers = new Map();
    const addWaiver = (rawPath, rawReason) => {
      const key = normalizeWriteSetEntry(rawPath);
      const reason = typeof rawReason === 'string' ? rawReason.trim() : '';
      if (key && reason) waivers.set(key, reason);
    };
    const collectWaivers = (source) => {
      if (!source) return;
      if (Array.isArray(source)) {
        for (const entry of source) {
          if (entry && typeof entry === 'object') addWaiver(entry.path || entry.file, entry.reason);
        }
        return;
      }
      if (typeof source === 'object') {
        for (const [rawPath, rawReason] of Object.entries(source)) addWaiver(rawPath, rawReason);
      }
    };
    collectWaivers(evidenceData.exactFileWaivers);
    collectWaivers(evidenceData.waivedExactFiles);
    const step3Output = (state.steps[3] && state.steps[3].output) || {};
    for (const coverage of [step3Output.exactFileCoverage, state.exactFileCoverage]) {
      if (!coverage || !Array.isArray(coverage.entries)) continue;
      for (const entry of coverage.entries) {
        if (entry && entry.waiverReason) addWaiver(entry.path, entry.waiverReason);
      }
      if (coverage.waivers) collectWaivers(coverage.waivers);
    }
    const unaddressedExactFiles = exactFiles.filter((file) => !changedSet.has(file) && !waivers.has(file));
    if (unaddressedExactFiles.length > 0) {
      const existing = state.steps[4].tasks[taskId] || {};
      state.steps[4].tasks[taskId] = {
        ...existing,
        id: taskId,
        role: existing.role || taskRole,
        title: existing.title || targetTask.title,
        status: existing.status || 'dispatched',
        exactFileFlags: unaddressedExactFiles.map((filePath) => ({
          path: filePath,
          reason: 'Exact file inside the task write set was neither changed nor waived'
        }))
      };
      stateManager.saveRunState(targetRoot, state);
      console.error(`Error: Task "${taskId}" left Exact-files path(s) inside its write set unaddressed: ${unaddressedExactFiles.join(', ')}. Change each path in this task or record a waiver with a non-empty reason (exactFileWaivers), then resubmit; the task stays dispatched.`);
      return 1;
    }
  }

  // Corroborate changes (Spec 015 AC13-AC15, Spec 028 AC27)
  let commitSha = null;
  const recordedTask = (state.steps[4].tasks && state.steps[4].tasks[taskId]) || {};
  const recordedWorktreeBranch = typeof recordedTask.worktreeBranch === 'string' && recordedTask.worktreeBranch.trim()
    ? recordedTask.worktreeBranch.trim()
    : null;
  const taskBranch = recordedWorktreeBranch || `task/${state.runId}/${taskId}`;
  const taskWorktreeRel = `.sdw/worktrees/${state.runId}/${taskId}`;
  const taskWorktreeAbs = path.resolve(targetRoot, taskWorktreeRel);

  const worktreeExists = useWorktrees && fs.existsSync(taskWorktreeAbs);
  const effectiveUseWorktrees = useWorktrees && worktreeExists;

  // A second-pass refinement may honestly change nothing: empty filesChanged is
  // accepted in that mode instead of requiring corroborated edits.
  const refineNoChange = Boolean(state.refineMode)
    && Array.isArray(evidenceData.filesChanged)
    && evidenceData.filesChanged.length === 0;

  // Spec 00123: an explicit evidence noChange completion (already validated
  // above: reason, named passing test, explicit "success" status) likewise
  // needs no listed edits, checkpoint, or integration; the tree itself is
  // corroborated below. The status is re-checked here so this path never
  // relies on the validator alone.
  const noChangeCompletion = evidenceData.noChange === true
    && String(evidenceData.status || '').trim().toLowerCase() === 'success'
    && Array.isArray(evidenceData.filesChanged)
    && evidenceData.filesChanged.length === 0;

  // Corroborate the empty claim against the tree (spec 00123 review): a
  // no-change or refine-empty completion is accepted only when no tracked
  // change was made since dispatch. Worktree mode rejects any porcelain
  // entry or worktree commit; primary mode rejects tracked paths that are
  // new or hash-changed versus the dispatch baseline (inherited baseline
  // dirt with an unchanged hash stays accepted, untracked files are
  // ignored). On rejection the task stays dispatched so the edits are
  // attributed by a retry or block delivery, never shipped unattributed.
  if (refineNoChange || noChangeCompletion) {
    const unattributedChanges = effectiveUseWorktrees
      ? implementationRunner.hasWorktreeChanges(taskWorktreeAbs, targetRoot)
      : implementationRunner.hasNewTrackedChanges(targetRoot, dispatch.baseline);
    if (unattributedChanges) {
      console.error(`Error: Task "${taskId}" claims no change, but the ${effectiveUseWorktrees ? 'task working tree' : 'primary working tree'} contains tracked changes made since dispatch. The task stays dispatched; list the changed files in "filesChanged" and retry, or revert the changes and retry the no-change completion.`);
      return 1;
    }
  }

  const hasChanges = refineNoChange || noChangeCompletion || implementationRunner.checkTaskChanges(
    targetRoot,
    effectiveUseWorktrees ? taskWorktreeAbs : null,
    effectiveUseWorktrees,
    evidenceData.filesChanged,
    effectiveUseWorktrees ? {} : { baseline: dispatch.baseline }
  );

  if (!hasChanges) {
    const errMsg = effectiveUseWorktrees
      ? `Task working tree for ${taskId} contains no changes.`
      : `None of the files listed in filesChanged changed since this task was dispatched.`;
    console.error(`Error: ${errMsg}`);
    return 1;
  }

  // PR #34 review finding: the checkpoint must not bypass the Step 6 pre-commit
  // secret scan. It runs before integration and before the checkpoint commit, over
  // the tree that holds the task's change, so a leak is rejected before any commit
  // or cherry-pick exists. The task stays dispatched for a clean retry.
  if (!options.noTaskCheckpoint && !state.refineMode && !noChangeCompletion && config.securityChecksEnabled && !options.skipSecurity) {
    const scanRoot = effectiveUseWorktrees ? taskWorktreeAbs : targetRoot;
    const scanResult = runSecurityGate(scanRoot, { staged: false });
    if (scanResult.exitCode !== 0) {
      console.error(`Error: Task "${taskId}" blocked by pre-commit security checks (exit code ${scanResult.exitCode}). No commit, cherry-pick, or tag was created.`);
      state.steps[4].securityGate = {
        bypassed: false,
        taskId,
        scanRoot: effectiveUseWorktrees ? taskWorktreeRel : '.',
        exitCode: scanResult.exitCode,
        severityCounts: scanResult.severityCounts,
        findings: scanResult.findings
      };
      stateManager.saveRunState(targetRoot, state);
      return scanResult.exitCode;
    }
  }

  // Integrate worktree if used (AC10, AC11)
  let checkpointTag = null;
  if (effectiveUseWorktrees && noChangeCompletion) {
    // Spec 00123 (CR-002): no integration runs for a no-change completion, so
    // clean up the task worktree and branch (or record them for pruning).
    const cleaned = cleanupNoChangeTaskWorktree(targetRoot, {
      worktreeRel: taskWorktreeRel,
      branches: [taskBranch]
    });
    state.worktrees = state.worktrees || [];
    state.worktrees.push({
      taskId,
      path: taskWorktreeRel,
      branch: taskBranch,
      status: cleaned.pruneRequired ? 'prune_required_no_change' : 'removed_no_change',
      branchesDeleted: cleaned.branchesDeleted,
      branchesRemaining: cleaned.branchesRemaining,
      noChange: true
    });
  }
  if (effectiveUseWorktrees && !noChangeCompletion) {
    try {
      const intRes = implementationRunner.integrateTaskWorktree({
        targetRoot,
        specSlug: state.specSlug,
        taskId,
        taskWorktreeAbs,
        taskWorktreeRel,
        taskBranch
      });
      commitSha = intRes.commitSha;
      state.worktrees = state.worktrees || [];
      state.worktrees.push({
        taskId,
        path: taskWorktreeRel,
        branch: taskBranch,
        status: 'integrated',
        commitSha
      });
    } catch (cpErr) {
      console.error(`Error: Worktree integration failed for ${taskId}: ${cpErr.message}`);
      return 1;
    }
  }

  // Spec 00044 AC3: save every accepted task in the primary tree so a crash or
  // reset between tasks cannot lose corroborated work. Step 6 stays the delivery
  // commit and aggregates whatever this checkpoint did not already commit.
  // Second-pass runs are excluded: their explicit `refine(...)` Step 6 commit is
  // the save, and `deliveryCommitCreated` must still describe it.
  if (!options.noTaskCheckpoint && !state.refineMode && !noChangeCompletion) {
    try {
      const checkpoint = checkpointTask(targetRoot, {
        specSlug: state.specSlug,
        runId: state.runId,
        taskId,
        files: evidenceData.filesChanged,
        // Worktree mode: the cherry-pick creates a new SHA on the primary branch,
        // so the tag must point at that integrated commit, not the pre-integration
        // worktree commit whose branch is deleted right after integration.
        commitSha: effectiveUseWorktrees ? getBaseCommit(targetRoot) : null
      });
      commitSha = checkpoint.commitSha || commitSha;
      checkpointTag = checkpoint.tag;
      if (checkpoint.tagError) {
        console.warn(`[sdw-run task finish] Warning: checkpoint tag for "${taskId}" was not created: ${checkpoint.tagError}. The saved commit already covers the work.`);
      }
    } catch (cpErr) {
      // Only a failed commit reaches this branch: the work is still uncommitted, so
      // rejecting the task keeps a meaningful retry path.
      console.error(`Error: Failed to checkpoint task "${taskId}": ${cpErr.message}`);
      return 1;
    }
  } else if (!effectiveUseWorktrees || noChangeCompletion) {
    commitSha = getBaseCommit(targetRoot);
  }

  // Record task completion in state (Spec 015 AC16, Spec 028 AC10). Rejection
  // markers describe a refused attempt only; a completed record must not keep
  // stale write-set, Exact-file, or branch-guard claims from an earlier try.
  const previousTaskRecord = { ...(state.steps[4].tasks[taskId] || {}) };
  delete previousTaskRecord.writeSetViolations;
  delete previousTaskRecord.exactFileFlags;
  delete previousTaskRecord.branchGuard;
  const remainingActive = (Array.isArray(dispatch.activeTaskIds) ? dispatch.activeTaskIds : []).filter(id => id !== taskId);
  dispatch.activeTaskIds = remainingActive;
  dispatch.activeTaskId = remainingActive[0] || null;
  if (remainingActive.length === 0) dispatch.dispatchedAt = null;
  state.steps[4].tasks[taskId] = {
    ...previousTaskRecord,
    id: taskId,
    role: taskRole,
    title: targetTask.title,
    status: 'completed',
    evidencePath: path.isAbsolute(evidencePath) ? path.relative(targetRoot, evidenceFileAbs).replace(/\\/g, '/') : evidencePath.replace(/\\/g, '/'),
    commitSha,
    checkpointTag,
    filesChanged: evidenceData.filesChanged,
    acIds: evidenceData.acIds,
    ...(isOrderedStepFinish ? { orderedStepNumber: finishOrderedStepNumber } : {}),
    ...(isTurboRun(state) && evidenceData.acEvidence && typeof evidenceData.acEvidence === 'object' ? { acEvidence: evidenceData.acEvidence } : {}),
    ...(recordedExtensions.length > 0 ? { writeSetExtensions: recordedExtensions } : {}),
    summary: evidenceData.summary,
    evidenceStatus: 'success',
    ...(noChangeCompletion ? { noChange: true, noChangeReason: evidenceData.noChangeReason } : {}),
    completedAt: new Date().toISOString()
  };

  completedTaskIds.add(taskId);
  state = stateManager.saveRunState(targetRoot, state);

  console.log(`[sdw-run task finish] Task "${taskId}" successfully accepted.`);
  console.log(`  Covered ACs:   ${evidenceData.acIds.join(', ')}`);
  console.log(`  Files Changed: ${evidenceData.filesChanged.join(', ')}`);
  if (commitSha) {
    console.log(`  Commit SHA:    ${commitSha}`);
  }
  if (checkpointTag) {
    console.log(`  Checkpoint:    ${checkpointTag}`);
  }

  // Check if all DAG tasks are completed
  const remainingTasks = dagTasks.filter(t => !completedTaskIds.has(t.id));
  if (remainingTasks.length > 0) {
    console.log(`\nRemaining tasks to dispatch (${remainingTasks.length}):`);
    remainingTasks.forEach(t => console.log(`  - [${t.id}] ${t.title}`));
    console.log(`\nDispatch the next task with:`);
    console.log(`  node "${runCommandPath()}" task next --run-id ${state.runId}${followUpRootFlag(targetRoot)}`);
  } else {
    console.log(`\nAll ${dagTasks.length} DAG tasks have completed!`);
    // Run verification gates (AC17, AC18, AC19)
    console.log(`Executing verification gates on integrated tree...`);
    const gateResults = runVerificationGates(targetRoot, config, { ...options, runId: state.runId, slug: state.specSlug, baseCommit: state.baseCommit });
    // runVerificationGates records failures through stateManager.recordError, which reloads and
    // writes the state file. Reload before writing gates so those failures are not overwritten.
    state = stateManager.loadRunState(targetRoot, state.runId) || state;
    state.steps[4].gates = gateResults.gates;
    if (!gateResults.passed) {
      console.error(`Verification gates failed.`);
      // The gate map was assigned after the reload above; reloading again here
      // would discard it, so the state object is used as-is (recordBlockedGate
      // writes without reloading).
      state.steps[4].status = 'failed';
      state.status = 'failed';
      // Spec 00071 AC4: fail closed — record the blocking gate, never ship.
      recordBlockedGate(targetRoot, state, failedDeliveryGates(gateResults.gates)[0] || 'tests', { step: 4, detail: 'Step 4 verification gates failed' });
      return 1;
    }
    state = stateManager.updateStepState(targetRoot, state.runId, 4, 'completed', {
      tasks: state.steps[4].tasks,
      gates: state.steps[4].gates
    });
    console.log(`Step 4 completed successfully! Proceed to Step 5 by running:`);
    console.log(`  node "${runCommandPath()}" resume --run-id ${state.runId}${followUpRootFlag(targetRoot)}`);
  }

  options._finishResult = { runId: state.runId, taskId, status: 'completed' };
  return 0;
}

function cmdResume(options) {
  const ackError = ackPrepareError(options);
  if (ackError) {
    console.error(`[sdw-run] Error: ${ackError}`);
    return 1;
  }
  const targetRoot = options.root ? path.resolve(options.root) : process.cwd();
  let state = null;
  if (options.runId) {
    state = stateManager.loadRunState(targetRoot, options.runId);
  } else if (options.latest) {
    state = stateManager.findLatestRunState(targetRoot);
    if (!state) {
      console.error('Error: No existing run state files found to resume.');
      return 1;
    }
  } else {
    state = stateManager.findLatestRunState(targetRoot);
    if (!state) {
      console.error('Error: specify --run-id <id> or --latest to resume.');
      return 1;
    }
  }

  // Reject obsolete run state files created before sdw-run migration
  if (!state.orchestrator || state.orchestrator !== 'sdw-run') {
    console.error(`Error: Run state "${state.runId}" is obsolete or incompatible with sdw-run (orchestrator: "${state.orchestrator || 'legacy'}"). Resuming legacy run states is unsupported.`);
    return 1;
  }

  // Reject legacy run states with only { tasksPrepared } in Step 4 (AC24)
  const step4 = state.steps && state.steps[4];
  if (step4 && step4.status === 'completed') {
    const isLegacyStep4 = step4.output &&
      step4.output.tasksPrepared !== undefined &&
      (!step4.tasks || Object.keys(step4.tasks).length === 0);
    if (isLegacyStep4) {
      console.error(`Error: Run state "${state.runId}" contains a legacy Step 4 execution with only { tasksPrepared } and no task evidence records. Resuming legacy run states is unsupported. Please start a new run.`);
      return 1;
    }
  }

  if (options.turbo && runModeOf(state) !== 'turbo') {
    console.error(`[sdw-run resume] Blocked: --turbo conflicts with the recorded mode "${runModeOf(state)}" for run "${state.runId}"; modes lock at creation. Start a new turbo run with --new-run instead.`);
    return 1;
  }

  if (options.fullTests === true && !recordedVerificationOf(state).fullTests) {
    console.error(`[sdw-run resume] Blocked: --full-tests conflicts with the recorded fullTests override false for run "${state.runId}"; the override locks at creation. Start a new run with --new-run instead.`);
    return 1;
  }

  let resumptionStep = stateManager.getResumptionStep(state);

  // Only the Step 4 resumption path owns task completion and verification gates (AC20).
  // Resuming at Steps 1-3 must let cmdRun generate the DAG and enter Step 4 normally.
  if (resumptionStep === 4) {
    const dagTasks = (Array.isArray(state.dagTasks) && state.dagTasks.length > 0)
      ? state.dagTasks
      : ((state.steps[3] && state.steps[3].output && state.steps[3].output.tasks) || []);
    const completedTasks = Object.keys((state.steps[4] && state.steps[4].tasks) || {}).filter(
      k => state.steps[4].tasks[k].status === 'completed'
    );
    const incompleteTasks = dagTasks.filter(t => !completedTasks.includes(t.id));

    if (incompleteTasks.length > 0) {
      const resumeConfig = loadProjectConfig(targetRoot, options);
      const implMode = options.implementationMode || (resumeConfig.implementation && resumeConfig.implementation.mode) || 'subagent';
      if (implMode === 'command') {
        console.log(`[sdw-run resume] Command mode detected; re-entering Step 4 to dispatch the configured command.`);
        return cmdRun({
          ...options,
          specPath: state.specPath,
          runId: state.runId,
          startStep: 4,
          implementationMode: 'command'
        });
      }

      if (implMode === 'subagent') {
        const dispatch = getDispatchRecord(state);
        // AC31 + AC7: re-emit every in-flight wave envelope (read-only), so a
        // lost dispatch is recoverable and the active set is preserved.
        const activeIds = (Array.isArray(dispatch.activeTaskIds) && dispatch.activeTaskIds.length > 0)
          ? dispatch.activeTaskIds
          : (dispatch.activeTaskId ? [dispatch.activeTaskId] : []);
        if (activeIds.length > 0) {
          const resumeAdapter = (resumeConfig && resumeConfig.harness && resumeConfig.harness.adapter) || 'auto';
          const resumeSandboxed = Boolean(sandbox.readMarker(targetRoot));
          let resumeSpecFrontmatter = {};
          if (state.specPath) {
            try {
              const specContent = fs.readFileSync(path.resolve(targetRoot, state.specPath), 'utf8');
              const specIndexHelper = getSpecIndexHelper(targetRoot, options);
              if (specIndexHelper && typeof specIndexHelper.parseFrontmatter === 'function') {
                resumeSpecFrontmatter = specIndexHelper.parseFrontmatter(specContent) || {};
              }
            } catch (_) {}
          }
          for (const activeTaskId of activeIds) {
            const activeRecord = (state.steps[4].tasks || {})[activeTaskId] || {};
            const activeTask = dagTasks.find(t => t.id === activeTaskId) || {};
            const resumeModel = activeRecord.model || activeTask.model || resumeSpecFrontmatter.model;
            const resumeEffort = activeRecord.requestedEffort
              || activeRecord.effort
              || activeTask.effort
              || resumeSpecFrontmatter.effort;
            const resumeDispatch = harnessAdapters.formatDispatch(resumeAdapter, {
              taskId: activeTaskId,
              role: activeRecord.role || activeTask.role || inferTaskRoleFromId(activeTaskId),
              title: activeRecord.title || activeTask.title || activeTaskId,
              promptFile: activeRecord.promptPath || null,
              model: resumeModel,
              effort: resumeEffort
            }, { config: resumeConfig, env: options && options.env ? options.env : process.env, availableModels: (options && options.availableModels) || resumeConfig.availableModels });
            const resumeModelEffort = formatModelEffortInstruction(resumeDispatch.model, resumeDispatch.effort);
            const resumeWorkingDir = activeRecord.workingDir || '.';

            const envelope = {
              runId: state.runId,
              specSlug: state.specSlug,
              taskId: activeTaskId,
              title: activeRecord.title || activeTask.title || activeTaskId,
              status: 'dispatched',
              sequence: dispatch.sequence,
              promptFile: activeRecord.promptPath || null,
              promptBytes: null,
              evidenceFile: activeRecord.evidencePath || null,
              specPath: state.specPath,
              workingDir: activeRecord.workingDir || '.',
              acIds: activeRecord.coveredAcs || activeTask.coveredAcs || [],
              dependencies: activeRecord.dependencies || activeTask.dependencies || [],
              harness: resumeDispatch,
              subagentBrief: `Spawn one subagent for this task only. Give it: read ${activeRecord.promptPath} and execute it exactly as written, then report back per its report contract.${resumeModelEffort ? ` ${resumeModelEffort}` : ''}${resumeSandboxed ? ` Run every command with cwd "${resumeWorkingDir}". Sandbox fence: exclusive write directory and working directory "${resumeWorkingDir}"; never write outside the fence, to the source workspace, OS locations, or through the linked node_modules junction.` : ''}`,
              finishCommand: `node "${runCommandPath()}" task finish --run-id ${state.runId} --task ${activeTaskId} --evidence ${resumeSandboxed ? `"${activeRecord.evidencePath}"` : activeRecord.evidencePath}${followUpRootFlag(targetRoot)}`
            };
            if (resumeSandboxed) {
              const fenceOpts = sandboxFenceOptionsFor(targetRoot, options);
              const fenceRootValue = fenceOpts.fenceRoot || resumeWorkingDir;
              envelope.fenceRoot = fenceRootValue;
              envelope.sandboxRoot = fenceRootValue;
              envelope.cwd = fenceRootValue;
              envelope.sandboxFence = sandbox.renderSandboxFence({ fenceRoot: fenceRootValue, sourceRoot: fenceOpts.sourceRoot || undefined });
            }
            const outOfFenceTestReferences = probeOutOfFenceTests({
              targetRoot, state, task: activeTask
            });
            if (outOfFenceTestReferences.length > 0) {
              envelope.outOfFenceTestReferences = outOfFenceTestReferences;
            }
            printDispatchEnvelope(envelope, state, options);
          }
          if (activeIds.length === 1) {
            console.log(`\n[sdw-run resume] Task "${activeIds[0]}" is still in flight. If that worker is gone, release it with:`);
            console.log(`  node "${runCommandPath()}" task abandon --run-id ${state.runId} --task ${activeIds[0]} --reason "<why>"${followUpRootFlag(targetRoot)}`);
          } else {
            console.log(`\n[sdw-run resume] ${activeIds.length} tasks are still in flight: ${activeIds.join(', ')}. If a worker is gone, release it with:`);
            for (const activeTaskId of activeIds) {
              console.log(`  node "${runCommandPath()}" task abandon --run-id ${state.runId} --task ${activeTaskId} --reason "<why>"${followUpRootFlag(targetRoot)}`);
            }
          }
          return 4;
        }

        // AC32: no dispatch in flight: refuse the gates and hand out the next task.
        console.error(`[sdw-run resume] Cannot advance past Step 4: ${incompleteTasks.length} task(s) remain incomplete:`);
        dagTasks.forEach(t => {
          const isDone = completedTasks.includes(t.id);
          console.log(`  [${isDone ? 'COMPLETED' : 'PENDING'}] ${t.id}: ${t.title}`);
        });
        console.error(`\nDispatch the next task with:`);
        console.error(`  node "${runCommandPath()}" task next --run-id ${state.runId}${followUpRootFlag(targetRoot)}`);
        return 4;
      }

      console.error(`[sdw-run resume] Cannot advance past Step 4: ${incompleteTasks.length} task(s) remain incomplete.`);
      return 4;
    }

    // All tasks completed. Execute build and test verification gates (AC20)
    const config = loadProjectConfig(targetRoot, options);
    console.log(`[sdw-run resume] All ${dagTasks.length} DAG task(s) completed. Running verification gates...`);
    const gateResults = runVerificationGates(targetRoot, config, { ...options, runId: state.runId, slug: state.specSlug, baseCommit: state.baseCommit });
    // runVerificationGates records failures through stateManager.recordError, which reloads and
    // writes the state file. Reload before assigning gates so the map is not discarded.
    state = stateManager.loadRunState(targetRoot, state.runId) || state;
    state.steps[4].gates = gateResults.gates;

    if (!gateResults.passed) {
      console.error(`[sdw-run resume] Verification gates failed. Step 4 remains incomplete.`);
      state.steps[4].status = 'failed';
      state.status = 'failed';
      // Spec 00071 AC4: fail closed — record the blocking gate, never ship.
      recordBlockedGate(targetRoot, state, failedDeliveryGates(gateResults.gates)[0] || 'tests', { step: 4, detail: 'Step 4 verification gates failed' });
      return 1;
    }

    // Mark Step 4 completed
    state = stateManager.updateStepState(targetRoot, state.runId, 4, 'completed', {
      tasks: state.steps[4].tasks,
      gates: state.steps[4].gates
    });
    state.status = 'in_progress';
    state = stateManager.saveRunState(targetRoot, state);
    console.log(`[sdw-run resume] Step 4 completed. Advancing to Step 5 (Conformance Scoring).`);
    resumptionStep = stateManager.getResumptionStep(state);
  }

  console.log(`[sdw-run resume] Restoring session state for run "${state.runId}".`);
  console.log(`[sdw-run resume] Resuming from step ${resumptionStep}/${state.totalSteps} (steps 1-${resumptionStep - 1} already resolved).`);

  return cmdRun({
    ...options,
    specPath: state.specPath,
    runId: state.runId,
    startStep: resumptionStep,
    // A second pass keeps its mode and scoring base across resumes.
    ...(state.refineMode ? { refineMode: true, baseCommit: options.baseCommit || state.baseCommit } : {})
  });
}

function cmdDagPreview(options) {
  const targetRoot = options.root ? path.resolve(options.root) : process.cwd();
  const specRel = options.specPath || options.spec;
  if (!specRel) {
    console.error('Error: dag preview requires --spec <path>.');
    return 1;
  }
  const specAbs = path.isAbsolute(specRel) ? specRel : path.resolve(targetRoot, specRel);
  if (!fs.existsSync(specAbs)) {
    console.error(`Error: Specification file not found: "${specRel}"`);
    return 1;
  }
  const specContent = fs.readFileSync(specAbs, 'utf8');
  const slugMatch = specContent.match(/slug:\s*([^\r\n]+)/);
  const slug = slugMatch ? slugMatch[1].trim() : path.basename(specAbs, path.extname(specAbs));
  const namedFiles = [...new Set([
    ...specGrilling.extractTargetFiles(specContent, { includeCommandSpans: true }),
    ...specGrilling.extractDeclaredNewFiles(specContent)
  ])];
  // Preview must print the plan the configured run would execute, so derive
  // segregation and test patterns exactly as cmdRun does (spec 00097 AC19/AC20).
  const config = loadProjectConfig(targetRoot, options);
  const configuredSegregate = config && config.implementation && config.implementation.segregateTests !== undefined
    ? Boolean(config.implementation.segregateTests)
    : true;
  const segregateTests = options.segregateTests !== undefined
    ? Boolean(options.segregateTests)
    : (options.implementation && options.implementation.segregateTests !== undefined
        ? Boolean(options.implementation.segregateTests)
        : configuredSegregate);
  const testPatterns = (config.implementation && config.implementation.testPatterns) || undefined;
  // Spec 00161 AC8/AC10/AC11: resolve the planner small-work threshold first,
  // then any worktree/sandbox/turbo fallback, and report the named reason.
  const parallelEnabled = Boolean(config && config.enableParallelDAG === true);
  const minAcs = dagPlanner.resolveParallelDagMinAcs({ config });
  const acCount = dagPlanner.parseAcceptanceCriteria(specContent).length;
  let previewFallbackReason = null;
  let previewConfig = config;
  if (parallelEnabled) {
    if (acCount < minAcs) {
      previewFallbackReason = 'small-work';
    } else {
      const worktreeReason = resolveWorktreeFallbackReason({ targetRoot, config, options, state: null });
      if (worktreeReason) {
        previewFallbackReason = worktreeReason;
        previewConfig = { ...config, enableParallelDAG: false };
      }
    }
  }
  const plan = dagPlanner.generateDagPlan(specContent, {
    slug,
    blueprint: namedFiles.length > 0 ? { targetFiles: namedFiles } : undefined,
    targetRoot,
    segregateTests,
    testPatterns,
    config: previewConfig,
    quiet: true
  });
  const effectiveFallbackReason = previewFallbackReason || plan.fallbackReason || null;
  const previewPlan = {
    ...plan,
    ...(effectiveFallbackReason ? { fallbackReason: effectiveFallbackReason } : {}),
    tasks: (plan.tasks || []).map((task) => ({
      ...task,
      acIds: task.coveredAcs || task.acIds || [],
      dependencies: task.dependencies || [],
      targetFiles: task.targetFiles || []
    }))
  };

  if (options.json) {
    console.log(JSON.stringify(previewPlan, null, 2));
    return plan.refused ? 1 : 0;
  }

  const level = plan.complexity && (typeof plan.complexity === 'string' ? plan.complexity : plan.complexity.level);
  console.log(`[dag preview] complexity=${level || 'unknown'} execMode=${plan.execMode || 'sequential'} tasks=${plan.taskCount !== undefined ? plan.taskCount : plan.totalTasks}`);
  if (effectiveFallbackReason) {
    console.log(`[dag preview] fallbackReason=${effectiveFallbackReason} execMode=${plan.execMode || 'sequential'}`);
  }
  if (plan.refused) {
    console.log(`[dag preview] ${plan.error || plan.reason || 'refused'}`);
    for (const entry of plan.splitProposal || []) {
      console.log(`[dag preview] splitProposal: ${entry.slug} acIds=${(entry.acIds || []).join(',')} files=${(entry.targetFiles || []).join(',')}`);
    }
    return 1;
  }
  for (const task of previewPlan.tasks) {
    console.log(`${task.id} | ${(task.acIds || []).join(',')} | deps=${(task.dependencies || []).join(',') || 'none'} | level=${task.level} | parallelizable=${task.parallelizable} | files=${(task.targetFiles || []).join(',')}`);
  }
  if (Array.isArray(plan.levels)) {
    console.log(`[dag preview] levels=${plan.levels.map((wave) => wave.join(',')).join(' | ')}`);
  }
  return 0;
}

function cmdStatus(options) {
  const targetRoot = options.root ? path.resolve(options.root) : process.cwd();
  let state = null;
  if (options.runId) {
    state = stateManager.loadRunState(targetRoot, options.runId);
  } else {
    state = stateManager.findLatestRunState(targetRoot);
    if (!state) {
      console.error('No run state files found.');
      return 1;
    }
  }

  // Spec 00101 (issue #131): a run whose steps all completed (e.g. via a
  // direct ship/merge redelivery) reconciles to completed even when an
  // earlier Step 8 error is still recorded. Persist the reconciled
  // terminal state so the run stops reporting 'failed' on disk, then
  // restore the previous atime/mtime and updatedAt: findLatestRunState
  // orders runs by file mtime and findPriorDeliveryCommit by updatedAt,
  // and inspecting a run must not change either selection.
  // Retro remains advisory here (run retroCommand manually); execute it
  // on the redelivery completion path when config.retro.enabled, as
  // cmdRun does.
  if (stateManager.reconcileCompletedState) {
    const beforeReconcile = JSON.stringify(state);
    const reconciled = stateManager.reconcileCompletedState(state);
    if (reconciled && !state.retroCommand) {
      state.retroCommand = retroCommandFor(targetRoot, state.runId);
    }
    if (reconciled && JSON.stringify(state) !== beforeReconcile) {
      const stateFile = stateManager.getStateFilePath(targetRoot, state.runId);
      let previousTimes = null;
      try {
        const stat = fs.statSync(stateFile);
        previousTimes = { atime: stat.atime, mtime: stat.mtime };
      } catch (e) {}
      const previousUpdatedAt = state.updatedAt;
      let persisted = null;
      try {
        persisted = stateManager.saveRunState(targetRoot, state);
      } catch (e) {
        console.warn(`[sdw-run] status: reconciled state not persisted: ${e.message}`);
      }
      state = persisted || state;
      if (previousUpdatedAt) {
        // findPriorDeliveryCommit orders delivered runs by updatedAt; inspecting
        // a run must not make it the second-pass base (same invariant as mtime).
        // Rewrite with the previous updatedAt before restoring mtime below.
        state.updatedAt = previousUpdatedAt;
        if (persisted) {
          try { fs.writeFileSync(stateFile, JSON.stringify(state, null, 2) + '\n', 'utf8'); } catch (e) {}
        }
      }
      if (persisted && previousTimes) {
        try {
          fs.utimesSync(stateFile, previousTimes.atime, previousTimes.mtime);
        } catch (e) {}
      }
    }
  }

  const parallelFallbackReason = resolveStateParallelFallbackReason(targetRoot, state);
  if (options.json) {
    const reportedState = parallelFallbackReason
      ? { ...state, parallelFallbackReason }
      : state;
    console.log(JSON.stringify(reportedState, null, 2));
    return 0;
  }

  console.log(`\nSDW Orchestrator Run Status`);
  console.log(`=========================`);
  console.log(`Run ID:       ${state.runId}`);
  console.log(`Spec:         ${state.specSlug}`);
  console.log(`Branch:       ${state.branch || 'None'}`);
  console.log(`Base Branch:  ${state.baseBranch || 'None'}`);
  if (state.scm) {
    const scmInfo = state.scm.skipped
      ? `${state.scm.provider} (skipped: ${state.scm.skipReason})`
      : state.scm.provider;
    console.log(`SCM Provider: ${scmInfo}`);
  }
  console.log(`Status:       ${state.status}`);
  console.log(`Current Step: ${state.currentStep}/${state.totalSteps}`);
  if (parallelFallbackReason) {
    console.log(`Parallel DAG: execMode=sequential reason=${parallelFallbackReason}`);
  }
  console.log(`Score:        ${state.score !== null ? `${state.score}/10` : 'Not evaluated yet'}`);
  console.log(`Created:      ${state.createdAt}`);
  console.log(`Updated:      ${state.updatedAt}`);
  const queueTasks = (Array.isArray(state.dagTasks) && state.dagTasks.length > 0)
    ? state.dagTasks
    : ((state.steps[3] && state.steps[3].output && state.steps[3].output.tasks) || []);
  if (queueTasks.length > 0) {
    const completedQueueIds = new Set(
      Object.entries((state.steps[4] && state.steps[4].tasks) || {})
        .filter(([, record]) => record && record.status === 'completed')
        .map(([taskId]) => taskId)
    );
    console.log(`Queue: ${queueTasks.filter((task) => !completedQueueIds.has(task.id)).length} remaining`);
  }
  if (state.worktrees && state.worktrees.length > 0) {
    console.log(`\nWorktrees:`);
    state.worktrees.forEach(w => {
      console.log(`  [${w.taskId}] ${w.path} (${w.status}) -> commit: ${w.commitSha || 'none'}`);
    });
  }
  console.log(`\nSteps:`);

  for (let s = 1; s <= state.totalSteps; s++) {
    const step = state.steps[s];
    const statusMark = step.status === 'completed' ? 'PASS' : step.status === 'skipped' ? 'SKIP' : step.status === 'in_progress' ? 'RUN ' : 'WAIT';
    console.log(`  [Step ${s}] [${statusMark}] ${step.name}: ${step.status}`);
  }

  // Spec 028 AC37: dispatch visibility.
  const step4 = state.steps[4];
  if (step4 && step4.tasks && Object.keys(step4.tasks).length > 0) {
    const dispatch = step4.dispatch || {};
    console.log(`\nDispatch:`);
    console.log(`  Active task: ${dispatch.activeTaskId || 'none'}`);
    if (dispatch.activeTaskId && dispatch.dispatchedAt) {
      const ageMs = Date.now() - Date.parse(dispatch.dispatchedAt);
      console.log(`  Dispatched:  ${dispatch.dispatchedAt} (${Math.max(0, Math.round(ageMs / 60000))}m ago)`);
    }
    console.log(`  Tasks:`);
    for (const [taskId, record] of Object.entries(step4.tasks)) {
      console.log(`    [${String(record.status || 'pending').toUpperCase()}] ${taskId}: ${record.title || ''}`);
    }
  }

  if (state.errors && state.errors.length > 0) {
    console.log('\nRecorded Errors:');
    state.errors.forEach(e => {
      console.log(`  [Step ${e.step}] ${e.error}`);
    });
  }
  return 0;
}

function cmdScoreSubmit(options) {
  const targetRoot = options.root ? path.resolve(options.root) : process.cwd();
  let state = null;
  if (options.runId) {
    state = stateManager.loadRunState(targetRoot, options.runId);
  } else {
    state = stateManager.findLatestRunState(targetRoot);
  }
  if (!state) {
    console.error('Error: No run state found to submit a judge verdict.');
    return 1;
  }

  if (isTurboRun(state)) {
    console.error(`[sdw-run score submit] Refused: run "${state.runId}" is a turbo run; Step 5 (judge scoring) was skipped by explicit choice, so no verdict applies.`);
    return 1;
  }

  if (!options.verdictPath) {
    console.error('Error: Verdict path is required (--verdict <path>).');
    return 1;
  }
  const verdictFileAbs = path.isAbsolute(options.verdictPath)
    ? options.verdictPath
    : path.resolve(targetRoot, options.verdictPath);

  const scoringStep = state.steps && state.steps[5];
  const scoringStatus = scoringStep ? scoringStep.status : 'pending';
  if (!['awaiting_judgment', 'judged', 'reimplementation_needed', 'in_progress'].includes(scoringStatus)) {
    console.error(`[sdw-run score submit] Run "${state.runId}" is not awaiting a judge verdict (Step 5 status: "${scoringStatus}").`);
    return 1;
  }

  let specContent = '';
  if (state.specPath) {
    try {
      specContent = fs.readFileSync(path.resolve(targetRoot, state.specPath), 'utf8');
    } catch (e) {
      specContent = '';
    }
  }
  const specAcs = dagPlanner.parseAcceptanceCriteria(specContent);
  if (specAcs.length === 0) {
    console.error(`Error: Specification "${state.specPath}" is unreadable or declares no acceptance criteria.`);
    return 1;
  }

  const priorOutput = (state.steps[5] && state.steps[5].output) || {};
  if (priorOutput.judgeTimedOut) {
    console.error('[sdw-run score submit] The judge subagent already timed out for this run; re-dispatch the judge before submitting a verdict.');
    return 2;
  }
  const config = loadProjectConfig(targetRoot, options);
  const judgeConfig = scoreEvaluator.resolveJudgeConfig({ ...(config || {}), scoring: options.scoring || config.scoring, availableModels: options.availableModels || config.availableModels });

  const isSubagentDispatch = priorOutput && priorOutput.judgeResolution === 'subagent';
  let judgeTimeoutWarning = null;
  if (isSubagentDispatch && priorOutput.dispatchedAt) {
    const dispatchedAtMs = new Date(priorOutput.dispatchedAt).getTime();
    const elapsedMs = Date.now() - dispatchedAtMs;
    const timeoutMs = judgeConfig.timeoutMs || scoreEvaluator.JUDGE_TIMEOUT_MS || 600000;
    let verdictMtimeMs = null;
    try {
      verdictMtimeMs = fs.statSync(verdictFileAbs).mtimeMs;
    } catch (err) {
      verdictMtimeMs = null;
    }
    const staleReason = verdictMtimeMs === null
      ? 'the judge verdict file is missing or unreadable'
      : verdictMtimeMs < dispatchedAtMs
        ? `the judge verdict file is older than the current dispatch (verdict mtime ${new Date(verdictMtimeMs).toISOString()}, dispatchedAt ${priorOutput.dispatchedAt})`
        : null;
    if (staleReason) {
      state.steps[5] = state.steps[5] || { name: 'scoring', status: 'pending', output: null, artifact: null };
      state.steps[5].status = 'reimplementation_needed';
      state.steps[5].output = {
        ...priorOutput,
        status: 'timed_out',
        judgeTimedOut: true,
        dispatchedAt: null,
        score: 0,
        passed: false,
        error: `Judge subagent timed out: ${staleReason} after ${elapsedMs}ms (timeout: ${timeoutMs}ms).`
      };
      state.score = 0;
      state.status = 'failed';
      state.errors = state.errors || [];
      state.errors.push({ step: 5, timestamp: new Date().toISOString(), error: `Judge subagent timed out: ${staleReason} after ${elapsedMs}ms (timeout: ${timeoutMs}ms).` });
      stateManager.saveRunState(targetRoot, state);
      console.error(`[sdw-run score submit] Judge subagent timed out: ${staleReason}; failing closed with score 0.`);
      return 2;
    }
    if (elapsedMs > timeoutMs) {
      judgeTimeoutWarning = `Judge verdict accepted after ${elapsedMs}ms exceeded the ${timeoutMs}ms timeout: the verdict file is newer than the dispatch.`;
      console.warn(`[sdw-run score submit] Warning: ${judgeTimeoutWarning}`);
    }
  }

  const verdictRead = scoreEvaluator.readVerdictFile(verdictFileAbs);
  if (!verdictRead.ok) {
    console.error(`Error: ${verdictRead.error}`);
    return 1;
  }

  const judgeCriteria = (Array.isArray(priorOutput.judgeAcIds) && priorOutput.judgeAcIds.length > 0)
    ? priorOutput.judgeAcIds.map(id => {
        const match = specAcs.find(ac => ac.id === id);
        return { id, text: match ? match.text : '' };
      })
    : specAcs;

  const validation = scoreEvaluator.validateVerdict(verdictRead.verdict, { acs: judgeCriteria });
  if (!validation.valid) {
    console.error('Error: Judge verdict rejected:');
    validation.errors.forEach(item => console.error(`  - ${item}`));
    return 1;
  }

  const minScore = options.minScore !== undefined
    ? options.minScore
    : (config.scoreMin !== undefined ? config.scoreMin : 9);
  const report = scoreEvaluator.applyVerdict(validation.data, {
    acs: judgeCriteria,
    minScore,
    touchedFiles: scoreEvaluator.getTouchedFiles(state.baseCommit, targetRoot),
    judge: { ...judgeConfig, ...(priorOutput.judge || {}), mode: 'submitted' }
  });

  state.steps[5] = state.steps[5] || { name: 'scoring', status: 'pending', output: null, artifact: null };
  state.steps[5].status = report.passed ? 'judged' : 'reimplementation_needed';
  state.steps[5].output = {
    ...report,
    verdict: validation.data,
    judgeResolution: 'submitted',
    judgePromptPath: priorOutput.judgePromptPath || null,
    judgeVerdictPath: priorOutput.judgeVerdictPath || null,
    ...(priorOutput.judgeUncappedDiffPath ? { judgeUncappedDiffPath: priorOutput.judgeUncappedDiffPath } : {}),
    judgedAt: new Date().toISOString(),
    ...(judgeTimeoutWarning ? { judgeTimeoutWarning } : {})
  };
  state.score = report.score;
  state.scoreIteration = (state.scoreIteration || 0) + 1;
  state.status = report.passed ? 'paused' : 'failed';
  stateManager.saveRunState(targetRoot, state);

  console.log(`[sdw-run score submit] Score: ${report.score}/10 (Required: ${minScore}/10). Passed: ${report.passed}`);
  console.log(`  Verified ACs: ${report.verifiedCount}/${report.totalAcs}`);
  console.log(`  Failing ACs:  ${report.failingCount}/${report.totalAcs}`);
  if (report.judge.scoreMismatch) {
    console.warn(`[sdw-run score submit] Warning: the judge reported ${report.judge.reportedScore}/10 while its per-criterion verdicts yield ${report.score}/10; the verdicts are authoritative.`);
  }

  if (report.passed) {
    console.log(`\nContinue the workflow with:`);
    console.log(`  node "${runCommandPath()}" resume --run-id ${state.runId}${followUpRootFlag(targetRoot)}`);
    return 0;
  }

  console.error(`[sdw-run score submit] Conformance below threshold. Address the failing criteria, then re-run or re-judge.`);
  return 2;
}

function cmdReviewSubmit(options) {
  const targetRoot = options.root ? path.resolve(options.root) : process.cwd();
  let state = null;
  if (options.runId) {
    state = stateManager.loadRunState(targetRoot, options.runId);
  } else {
    state = stateManager.findLatestRunState(targetRoot);
  }
  if (!state) {
    console.error('Error: No run state found to submit a review report.');
    return 1;
  }

  if (isTurboRun(state)) {
    console.error(`[sdw-run review submit] Refused: run "${state.runId}" is a turbo run; Step 7 (local code review) was skipped by explicit choice and review is delegated to CI, so no report applies.`);
    return 1;
  }

  const reportPath = options.reportPath || options.verdictPath || options.evidencePath;
  if (!reportPath) {
    console.error('Error: Report path is required (--report <path>).');
    return 1;
  }
  const reportFileAbs = path.isAbsolute(reportPath) ? reportPath : path.resolve(targetRoot, reportPath);
  if (!fs.existsSync(reportFileAbs)) {
    console.error(`Error: Report file not found at "${reportFileAbs}".`);
    return 1;
  }

  let rawReport = null;
  try {
    rawReport = JSON.parse(fs.readFileSync(reportFileAbs, 'utf8'));
  } catch (err) {
    console.error(`Error: Malformed JSON in report file "${reportFileAbs}": ${err.message}`);
    return 1;
  }

  const validation = reviewEvaluator.validateReviewReport(rawReport);
  if (!validation.valid) {
    console.error('Error: Review report rejected:');
    validation.errors.forEach(e => console.error(`  - ${e}`));
    return 1;
  }

  const step7 = state.steps && state.steps[7];
  if (!step7 || step7.status !== 'awaiting_review') {
    console.error(`[sdw-run review submit] Step 7 is not awaiting a review report (status: "${step7 ? step7.status : 'missing'}").`);
    return 1;
  }

  const config = loadProjectConfig(targetRoot, options);
  const reviewConfig = reviewEvaluator.resolveReviewConfig(config, options);

  const priorOutput = (step7 && step7.output) || {};
  const codeReviewState = priorOutput.codeReview || {
    mode: 'subagent',
    round: 1,
    maxIterations: reviewConfig.maxIterations,
    status: 'awaiting_review',
    rounds: []
  };
  const currentRound = codeReviewState.round || 1;
  const maxIterations = codeReviewState.maxIterations || reviewConfig.maxIterations;
  const sdwConfig = getSdwConfigHelper(targetRoot, options);
  const resolvedSkillsInfo = sdwConfig && typeof sdwConfig.resolveSkillsRoot === 'function' ? sdwConfig.resolveSkillsRoot({ root: targetRoot, ...options }) : null;
  const fallbackSkillsRoot = (resolvedSkillsInfo && resolvedSkillsInfo.skillsRoot) ? normalizePath(path.relative(targetRoot, resolvedSkillsInfo.skillsRoot)) || 'skills' : 'skills';
  const activeSkillsRoot = state.codeReviewSkillsRoot || (codeReviewState && codeReviewState.skillsRoot) || fallbackSkillsRoot;

  codeReviewState.rounds = codeReviewState.rounds || [];
  codeReviewState.rounds.push({
    round: currentRound,
    report: validation.data,
    reportFile: path.relative(targetRoot, reportFileAbs).replace(/\\/g, '/')
  });

  if (validation.data.blockingCount === 0 && validation.data.passed !== false &&
      !reviewEvaluator.hasMustFixFindings(validation.data.findings)) {
    codeReviewState.status = 'completed';
    state.steps[7] = state.steps[7] || { name: 'code_review', status: 'pending', output: null, artifact: null };
    state.steps[7].status = 'completed';
    state.steps[7].output = {
      ...validation.data,
      codeReview: codeReviewState
    };
    state.reviewCommit = getBaseCommit(targetRoot);
    state.status = 'paused';
    stateManager.saveRunState(targetRoot, state);
    console.log(`[sdw-run review submit] Code review passed with 0 blocking findings (round ${currentRound}/${maxIterations}).`);
    console.log(`Step 7 marked completed. Continue with:`);
    console.log(`  node "${runCommandPath()}" resume --run-id ${state.runId}${followUpRootFlag(targetRoot)}`);
    return 0;
  }

  if (reviewEvaluator.isMaxIterationsReached(currentRound, maxIterations)) {
    codeReviewState.status = 'review_failed';
    state.steps[7] = state.steps[7] || { name: 'code_review', status: 'pending', output: null, artifact: null };
    state.steps[7].status = 'review_failed';
    state.steps[7].output = {
      ...validation.data,
      codeReview: codeReviewState
    };
    state.status = 'failed';
    recordBlockedGate(targetRoot, state, 'review', {
      step: 7,
      detail: `Review-and-fix loop reached max iterations (${maxIterations}) with ${validation.data.blockingCount} unresolved blocking finding(s).`
    });
    stateManager.saveRunState(targetRoot, state);
    console.error(`[sdw-run review submit] Review-and-fix loop reached max iterations (${maxIterations}) with ${validation.data.blockingCount} unresolved blocking finding(s).`);
    return 1;
  }

  const paths = reviewEvaluator.resolveReviewPaths({
    slug: state.specSlug,
    runId: state.runId,
    targetRoot,
    stateDir: stateManager.resolveStateDir(targetRoot),
    iteration: currentRound
  });

  const fixerEnvelope = reviewEvaluator.buildFixerEnvelope({
    slug: state.specSlug,
    runId: state.runId,
    targetRoot,
    stateDir: stateManager.resolveStateDir(targetRoot),
    iteration: currentRound,
    findings: validation.data.findings,
    skillsRoot: activeSkillsRoot,
    config,
    llmConfig: config.llmConfig,
    availableModels: options.availableModels || config.availableModels,
    ...sandboxFenceOptionsFor(targetRoot, options)
  });

  let instructions = '';
  try {
    instructions = typeof specGrilling.loadProjectInstructions === 'function'
      ? specGrilling.loadProjectInstructions(targetRoot, config)
      : '';
    if (!instructions) {
      const agentsPath = path.join(targetRoot, 'AGENTS.md');
      if (fs.existsSync(agentsPath)) {
        instructions = fs.readFileSync(agentsPath, 'utf8').trim();
      }
    }
  } catch (e) {}

  let traps = [];
  try {
    const sdwMemory = require('../../sdw-memory/scripts/sdw_memory.cjs');
    if (typeof sdwMemory.queryTraps === 'function') {
      traps = sdwMemory.queryTraps({ targetRoot, slug: state.specSlug });
    } else if (typeof sdwMemory.queryMemory === 'function') {
      const res = sdwMemory.queryMemory(targetRoot, state.specSlug, { kind: 'trap' });
      traps = (res && Array.isArray(res.hints)) ? res.hints.map(h => ({ slug: h.slug, scenario: h.title, recommendation: h.action })) : [];
    }
  } catch (e) {}

  const fixerPrompt = reviewEvaluator.buildFixerPrompt({
    slug: state.specSlug,
    runId: state.runId,
    iteration: currentRound,
    findings: validation.data.findings,
    targetFiles: fixerEnvelope.targetFiles,
    skillsRoot: activeSkillsRoot,
    instructions,
    traps,
    testPatterns: config.implementation && config.implementation.testPatterns,
    projectContext: buildProjectContextSection(targetRoot, [state.specSlug, ...(fixerEnvelope.targetFiles || []), ...((validation.data && validation.data.findings) || []).map(f => f.file)].join(' ')),
    config,
    llmConfig: config.llmConfig,
    model: fixerEnvelope.model,
    effort: fixerEnvelope.effort,
    requestedEffort: fixerEnvelope.requestedEffort,
    effectiveEffort: fixerEnvelope.effectiveEffort,
    ...sandboxFenceOptionsFor(targetRoot, options)
  });

  fs.mkdirSync(paths.dir, { recursive: true });
  fs.writeFileSync(paths.fixPromptFileAbs, fixerPrompt, 'utf8');

  codeReviewState.status = 'awaiting_review_fix';
  state.steps[7] = state.steps[7] || { name: 'code_review', status: 'pending', output: null, artifact: null };
  state.steps[7].status = 'awaiting_review_fix';
  state.steps[7].output = {
    ...validation.data,
    codeReview: codeReviewState,
    fixerEnvelope
  };
  state.status = 'paused';
  stateManager.saveRunState(targetRoot, state);

  console.log(`[sdw-run review submit] ${validation.data.blockingCount} blocking finding(s) identified in round ${currentRound}.`);
  console.log(`Initiating remediation round ${currentRound}/${maxIterations}.`);
  console.log(`Fixer envelope: ${JSON.stringify(fixerEnvelope, null, 2)}`);
  const fixerModelEffort = formatModelEffortInstruction(fixerEnvelope.model, fixerEnvelope.effort);
  console.log(`Spawn fresh fixer subagent scoped to: ${fixerEnvelope.targetFiles.join(', ')}${fixerModelEffort ? ` ${fixerModelEffort}` : ''}`);
  console.log(`When fix is applied, submit fix evidence with:`);
  console.log(`  node "${runCommandPath()}" review fix-finish --run-id ${state.runId} --evidence ${paths.fixEvidenceFileRel}${followUpRootFlag(targetRoot)}`);
  return 0;
}

// Spec 00167 AC2: a review-fix delta touching skills, templates, or docs
// island inputs is shared by definition, so verification widens to the full
// suite instead of an affected selection.
function isReviewFixSharedDeltaFile(file) {
  const rel = normalizeRel(file);
  if (!rel) return false;
  if (rel.startsWith('skills/') || rel.startsWith('.agents/skills/')) return true;
  if (rel.startsWith('templates/') || rel.includes('/templates/')) return true;
  if (rel === 'scripts/build-site.cjs' || rel.startsWith('docs/')) return true;
  return false;
}

function runReviewFixVerification(targetRoot, config, options, state, modifiedFiles) {
  const verificationConfig = (config && config.verification && typeof config.verification === 'object') ? config.verification : {};
  const enableTestingFeatures = config && config.enableTestingFeatures !== undefined
    ? Boolean(config.enableTestingFeatures)
    : false;
  if (!enableTestingFeatures) {
    console.log('[sdw-run review fix-finish] Verification skipped (enableTestingFeatures: false).');
    return true;
  }
  const testCommand = typeof verificationConfig.testCommand === 'string' && verificationConfig.testCommand.trim().length > 0
    ? verificationConfig.testCommand
    : 'npm test';
  const gateTimeoutMs = Number(verificationConfig.timeoutMs) > 0 ? Number(verificationConfig.timeoutMs) : 600000;
  const wide = (modifiedFiles || []).some(isReviewFixSharedDeltaFile);
  const recordedFullTests = recordedVerificationOf(state).fullTests;
  const effectiveScope = (options && options.fullTests) || recordedFullTests || wide
    ? 'full'
    : resolveVerificationTestScope(verificationConfig);
  let command = testCommand;
  let fallbackReason = null;
  if (effectiveScope === 'full') {
    fallbackReason = wide && !((options && options.fullTests) || recordedFullTests) ? 'shared-delta' : 'full-mode';
  } else {
    const affectedTestCommand = typeof verificationConfig.affectedTestCommand === 'string' && verificationConfig.affectedTestCommand.trim().length > 0
      ? verificationConfig.affectedTestCommand
      : null;
    if (!affectedTestCommand) {
      fallbackReason = 'no-affected-command';
    } else {
      try {
        const selection = testSelection.selectAffectedTests({
          root: targetRoot,
          changed: modifiedFiles,
          testPatterns: config.implementation && config.implementation.testPatterns,
          maxImportDepth: 1
        });
        const selected = Array.isArray(selection.selected) ? selection.selected : [];
        // A known selected subset runs the affected command even when the
        // selector reports it as too broad to shorten (selection-too-broad):
        // AC2 requires shared-delta widening only, and a narrow delta's
        // selected tests are exactly the affected selection. Empty
        // selections and selector errors still fail closed to the full suite.
        if (selected.length > 0 && selection.fallbackReason !== 'shared-delta' && selection.fallbackReason !== 'selector-error') {
          const filesArg = selected.map((s) => quotePath(s.file)).join(' ');
          // Script-file commands place the first positional at argv[2], but
          // `node -e` templates place it at argv[1]. Insert one placeholder
          // slot for eval templates so {files} arguments keep the standard
          // argv.slice(2) position; non-eval templates (e.g. `node --test`)
          // are substituted unchanged.
          const evalTemplate = /\bnode\b[^|&;]*\s--?(?:e|eval)\s/.test(affectedTestCommand);
          command = affectedTestCommand.replace(/\{files\}/g, evalTemplate ? `sdw-affected-files ${filesArg}` : filesArg);
        } else {
          fallbackReason = selection.mode === 'affected' ? 'empty-selection' : (selection.fallbackReason || 'selector-error');
        }
      } catch (e) {
        fallbackReason = 'selector-error';
      }
    }
  }
  if (fallbackReason) {
    console.log(`[sdw-run review fix-finish] Verification scope fallback: ${fallbackReason}; running full test command.`);
  }
  console.log(`[sdw-run review fix-finish] Executing verification (scope: ${effectiveScope === 'full' || fallbackReason ? 'full' : 'affected'}): "${command}"...`);
  try {
    execSync(command, { cwd: targetRoot, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: gateTimeoutMs, maxBuffer: 64 * 1024 * 1024 });
    console.log('[sdw-run review fix-finish] Verification passed.');
    return true;
  } catch (err) {
    const stdout = err && err.stdout ? String(err.stdout) : '';
    const stderr = err && err.stderr ? String(err.stderr) : '';
    if (stdout.trim()) console.error(stdout.trim());
    if (stderr.trim()) console.error(stderr.trim());
    console.error(`[sdw-run review fix-finish] Verification failed (exit code ${err && err.status ? err.status : 1}): "${command}". Failing test output above; refusing to commit.`);
    return false;
  }
}

function cmdReviewFixFinish(options) {
  const targetRoot = options.root ? path.resolve(options.root) : process.cwd();
  let state = null;
  if (options.runId) {
    state = stateManager.loadRunState(targetRoot, options.runId);
  } else {
    state = stateManager.findLatestRunState(targetRoot);
  }
  if (!state) {
    console.error('Error: No run state found for review fix-finish.');
    return 1;
  }

  const evidencePath = options.evidencePath;
  if (!evidencePath) {
    console.error('Error: Evidence path is required (--evidence <path>).');
    return 1;
  }
  const evidenceFileAbs = path.isAbsolute(evidencePath) ? evidencePath : path.resolve(targetRoot, evidencePath);
  if (!fs.existsSync(evidenceFileAbs)) {
    console.error(`Error: Evidence file not found at "${evidenceFileAbs}".`);
    return 1;
  }

  let evidence = null;
  try {
    evidence = JSON.parse(fs.readFileSync(evidenceFileAbs, 'utf8'));
  } catch (err) {
    console.error(`Error: Malformed JSON in evidence file "${evidenceFileAbs}": ${err.message}`);
    return 1;
  }

  if (!evidence || typeof evidence !== 'object' || !evidence.verification || evidence.verification.passed !== true) {
    console.error('Error: Fix evidence does not report a passing verification (evidence.verification.passed must be true); refusing to commit.');
    return 1;
  }

  const step7 = state.steps && state.steps[7];
  if (!step7 || step7.status !== 'awaiting_review_fix') {
    console.error(`[sdw-run review fix-finish] Step 7 is not awaiting fix evidence (status: "${step7 ? step7.status : 'missing'}").`);
    return 1;
  }
  const priorOutput = (step7 && step7.output) || {};
  const codeReviewState = priorOutput.codeReview || {};
  const fixerEnvelope = priorOutput.fixerEnvelope || {};
  const targetFiles = fixerEnvelope.targetFiles || [];

  // Spec 00167 AC1: evidence must be bound to the active run and round.
  // Legacy evidence without runId/iteration is refused and must be regenerated.
  const bindingRound = codeReviewState.round || 1;
  if (String(evidence.runId ?? '') !== String(state.runId ?? '')) {
    console.error(`Error: Fix evidence is not bound to the current run: runId mismatch (evidence runId "${evidence.runId ?? ''}" !== state runId "${state.runId}"); refusing to commit.`);
    return 1;
  }
  if (evidence.iteration === undefined || evidence.iteration === null || Number(evidence.iteration) !== Number(bindingRound)) {
    console.error(`Error: Fix evidence is not bound to the current round: iteration mismatch (evidence iteration "${evidence.iteration ?? ''}" !== current round "${bindingRound}"); refusing to commit.`);
    return 1;
  }
  const roundFindingIds = new Set();
  const collectFindingIds = (list) => {
    if (!Array.isArray(list)) return;
    for (const finding of list) {
      const id = typeof finding === 'string' ? finding : (finding && finding.id);
      if (id) roundFindingIds.add(String(id));
    }
  };
  // Production review-submit stores current-round findings at
  // priorOutput.findings (spread validation.data); fixtures may nest them
  // under codeReview.findings. Historical rounds are not consulted.
  collectFindingIds(priorOutput.findings);
  collectFindingIds(codeReviewState.findings);
  if (!Array.isArray(evidence.findingsFixed) || evidence.findingsFixed.some((id) => !roundFindingIds.has(String(id)))) {
    console.error(`Error: Fix evidence findingsFixed is not a subset of the current round findings (${[...roundFindingIds].join(', ') || 'none'}); refusing to commit.`);
    return 1;
  }

  let modifiedFiles = Array.isArray(evidence.modifiedFiles) && evidence.modifiedFiles.length > 0
    ? evidence.modifiedFiles
    : getStatusFiles(targetRoot);

  const config = loadProjectConfig(targetRoot, options);
  const scopeValidation = reviewEvaluator.validateFixScope(modifiedFiles, targetFiles, {
    testPatterns: config.implementation && config.implementation.testPatterns
  });
  if (!scopeValidation.allowed) {
    console.error(`Error: Fixer modified files outside target scope fence:`);
    scopeValidation.violations.forEach(v => console.error(`  - ${v}`));
    return 1;
  }

  if (Boolean(config.securityChecksEnabled) && !options.skipSecurity) {
    console.log(`[Step 7: Security Gate] Running pre-commit leak scan before review fix commit...`);
    const scanResult = runSecurityGate(targetRoot, { staged: false });
    if (scanResult.exitCode !== 0) {
      console.error(`[Step 7: Security Gate] Review-fix commit blocked by security checks gate (exit code ${scanResult.exitCode}).`);
      return 1;
    }
  }

  // Spec 00167 AC1/AC2: fix-finish executes the configured verification
  // itself before committing; a red suite (or a selector failure widening
  // to full and going red) refuses the commit and leaves the round retryable.
  if (!runReviewFixVerification(targetRoot, config, options, state, modifiedFiles)) {
    return 1;
  }

  const currentRound = codeReviewState.round || 1;
  const commitMsg = reviewEvaluator.formatFixCommitMessage(state.specSlug, currentRound);
  // Spec 00167 AC5: capture the stageAndCommitOnly result and advance the
  // round only after a commit that actually contains at least one listed
  // modified file (the 00152 incident advanced with no commit at all).
  // Membership is checked against the recorded commit, not the working
  // tree or stageAndCommitOnly's stageable list (which includes unchanged
  // listed files that git did not stage).
  let commitResult = { committed: false, commitSha: null, files: [] };
  if (modifiedFiles.length > 0) {
    try {
      commitResult = stageAndCommitOnly(targetRoot, modifiedFiles, commitMsg) || commitResult;
    } catch (err) {
      console.error(`Error committing fix modifications: ${err.message}`);
      return 1;
    }
  }
  if (!commitResult.committed) {
    console.error(`Error: Refusing to advance the review round: no fix commit was created containing any listed modified file (modifiedFiles: ${modifiedFiles.map(normalizeRel).join(', ') || 'none'}). The listed files may be unchanged; leave the working tree intact and retry after changing a listed file.`);
    return 1;
  }
  let committedFiles = [];
  if (commitResult.commitSha && /^[0-9a-f]+$/i.test(String(commitResult.commitSha))) {
    try {
      committedFiles = execSync(`git show --pretty=format: --name-only ${commitResult.commitSha}`, { cwd: targetRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    } catch (e) {
      committedFiles = [];
    }
  }
  if (committedFiles.length === 0) {
    committedFiles = Array.isArray(commitResult.files) ? commitResult.files : [];
  }
  const listedFiles = new Set(modifiedFiles.map((f) => normalizeRel(f)));
  if (!committedFiles.some((f) => listedFiles.has(normalizeRel(f)))) {
    console.error(`Error: Refusing to advance the review round: the recorded fix commit contains none of the listed modified files (modifiedFiles: ${[...listedFiles].join(', ') || 'none'}).`);
    return 1;
  }
  console.log(`[sdw-run review fix-finish] Recorded fix commit: "${commitMsg}"`);

  const nextRound = currentRound + 1;
  codeReviewState.round = nextRound;
  codeReviewState.status = 'awaiting_review';

  const paths = reviewEvaluator.resolveReviewPaths({
    slug: state.specSlug,
    runId: state.runId,
    targetRoot,
    stateDir: stateManager.resolveStateDir(targetRoot),
    iteration: nextRound
  });

  const reviewConfig = reviewEvaluator.resolveReviewConfig(config, options);
  const maxIterations = codeReviewState.maxIterations || reviewConfig.maxIterations;
  const sdwConfig = getSdwConfigHelper(targetRoot, options);
  const resolvedSkillsInfo = sdwConfig && typeof sdwConfig.resolveSkillsRoot === 'function' ? sdwConfig.resolveSkillsRoot({ root: targetRoot, ...options }) : null;
  const fallbackSkillsRoot = (resolvedSkillsInfo && resolvedSkillsInfo.skillsRoot) ? normalizePath(path.relative(targetRoot, resolvedSkillsInfo.skillsRoot)) || 'skills' : 'skills';
  const activeSkillsRoot = state.codeReviewSkillsRoot || (codeReviewState && codeReviewState.skillsRoot) || fallbackSkillsRoot;

  const nextEnvelope = reviewEvaluator.buildReviewerEnvelope({
    slug: state.specSlug,
    runId: state.runId,
    targetRoot,
    stateDir: stateManager.resolveStateDir(targetRoot),
    skillsRoot: activeSkillsRoot,
    reviewConfig,
    iteration: nextRound,
    config,
    llmConfig: config.llmConfig,
    availableModels: options.availableModels || config.availableModels,
    ...sandboxFenceOptionsFor(targetRoot, options)
  });

  const reviewDiff = scoreEvaluator.collectDiff(targetRoot, state.baseCommit);
  const touchedFiles = scoreEvaluator.getTouchedFiles(state.baseCommit, targetRoot);
  let specAcs = [];
  try {
    const specContent = fs.readFileSync(path.resolve(targetRoot, state.specPath), 'utf8');
    specAcs = dagPlanner.parseAcceptanceCriteria(specContent);
  } catch (e) {}
  let instructions = '';
  try {
    instructions = typeof specGrilling.loadProjectInstructions === 'function'
      ? specGrilling.loadProjectInstructions(targetRoot, config)
      : '';
    if (!instructions) {
      const agentsPath = path.join(targetRoot, 'AGENTS.md');
      if (fs.existsSync(agentsPath)) {
        instructions = fs.readFileSync(agentsPath, 'utf8').trim();
      }
    }
  } catch (e) {}
  let traps = [];
  try {
    const sdwMemory = require('../../sdw-memory/scripts/sdw_memory.cjs');
    if (typeof sdwMemory.queryTraps === 'function') {
      traps = sdwMemory.queryTraps({ targetRoot, slug: state.specSlug });
    } else if (typeof sdwMemory.queryMemory === 'function') {
      const res = sdwMemory.queryMemory(targetRoot, state.specSlug, { kind: 'trap' });
      traps = (res && Array.isArray(res.hints)) ? res.hints.map(h => ({ slug: h.slug, scenario: h.title, recommendation: h.action })) : [];
    }
  } catch (e) {}

  const nextPrompt = reviewEvaluator.buildReviewerPrompt({
    slug: state.specSlug,
    runId: state.runId,
    skillsRoot: activeSkillsRoot,
    diff: reviewDiff,
    touchedFiles,
    acs: specAcs,
    instructions,
    traps,
    iteration: nextRound,
    config,
    llmConfig: config.llmConfig,
    reviewConfig,
    model: nextEnvelope.model,
    effort: nextEnvelope.effort,
    requestedEffort: nextEnvelope.requestedEffort,
    effectiveEffort: nextEnvelope.effectiveEffort,
    ...sandboxFenceOptionsFor(targetRoot, options)
  });

  fs.mkdirSync(paths.dir, { recursive: true });
  fs.writeFileSync(paths.promptFileAbs, nextPrompt, 'utf8');

  state.steps[7].status = 'awaiting_review';
  state.steps[7].output = {
    codeReview: codeReviewState,
    envelope: nextEnvelope
  };
  state.status = 'paused';
  stateManager.saveRunState(targetRoot, state);

  console.log(`[sdw-run review fix-finish] Advanced to review round ${nextRound}/${maxIterations}.`);
  console.log(`Dispatched fresh reviewer envelope: ${JSON.stringify(nextEnvelope, null, 2)}`);
  console.log(`Re-evaluate updated diff and submit review report with:`);
  console.log(`  node "${runCommandPath()}" review submit --run-id ${state.runId} --report ${paths.reportFileRel}${followUpRootFlag(targetRoot)}`);
  return 0;
}

// Read one line from stdin synchronously, byte at a time so a piped
// multi-promote keeps later answer lines for later prompts. EOF yields ''.
function readStdinLine() {
  const chunks = [];
  const buffer = Buffer.alloc(1);
  try {
    for (;;) {
      const bytesRead = fs.readSync(0, buffer, 0, 1, null);
      if (bytesRead === 0) break;
      const ch = buffer.toString('utf8');
      if (ch === '\n') break;
      chunks.push(ch);
    }
  } catch (e) {}
  return chunks.join('');
}

function cmdSandbox(options) {
  const sourceRoot = options.root ? path.resolve(options.root) : process.cwd();
  const action = String((options.specPaths && options.specPaths[0]) || options.target || 'list').trim().split(/\s+/)[0] || 'list';
  let sandboxDir = null;
  let loadedConfig = null;
  try {
    loadedConfig = loadProjectConfig(sourceRoot, options);
    sandboxDir = resolveSandboxDir(loadedConfig, sourceRoot);
  } catch (err) {
    console.error(`[sandbox] ${err.message}`);
    return 1;
  }

  if (action === 'list') {
    const items = sandbox.listSandboxes(sourceRoot, sandboxDir);
    if (options.json) {
      console.log(JSON.stringify({ sandboxes: items }, null, 2));
      return 0;
    }
    if (items.length === 0) {
      console.log('[sandbox] No sandboxes found.');
      return 0;
    }
    console.log(`[sandbox] ${items.length} sandbox(es):`);
    for (const item of items) {
      const ageMinutes = Math.round((item.ageMs || 0) / 60000);
      console.log(`  ${item.runId} | ${item.status} | ${item.branch} | ${ageMinutes}m | ${item.root}`);
    }
    return 0;
  }

  if (action === 'report') {
    if (!options.runId) {
      console.error('Error: --run-id is required for "sandbox report".');
      return 1;
    }
    try {
      const result = sandbox.writeReport(sourceRoot, options.runId, sandboxDir);
      console.log(result.report);
      return 0;
    } catch (err) {
      console.error(`[sandbox] ${err.message}`);
      return 1;
    }
  }

  if (action === 'clean') {
    if (!options.runId) {
      console.error('Error: --run-id is required for "sandbox clean".');
      return 1;
    }
    try {
      const cleanResult = sandbox.cleanSandbox(sourceRoot, options.runId, sandboxDir);
      if (cleanResult && cleanResult.orphan) {
        console.log(`[sandbox] Removed orphaned sandbox directory for run "${options.runId}" (no metadata was found).`);
      } else {
        console.log(`[sandbox] Removed clone for run "${options.runId}". Report kept at ${sandbox.normalizePath(path.relative(sourceRoot, sandbox.getReportPath(sourceRoot, options.runId, sandboxDir)))}.`);
      }
      return 0;
    } catch (err) {
      console.error(`[sandbox] ${err.message}`);
      return 1;
    }
  }

  if (action === 'promote') {
    const runIds = Array.isArray(options.runIds) && options.runIds.length > 0
      ? options.runIds
      : (options.runId ? [options.runId] : []);
    if (runIds.length === 0) {
      console.error('Error: --run-id is required for "sandbox promote".');
      return 1;
    }
    // AC5 outcome lines need the feature branch promoteSandbox resolved.
    // Derive it from sandbox metadata the same way promoteSandbox does
    // (promoted branch, else featurePrefix + slug); 'unavailable' with no metadata.
    let outcomeFeaturePrefix = 'feature/';
    if (loadedConfig && loadedConfig.branching && typeof loadedConfig.branching.featurePrefix === 'string') {
      outcomeFeaturePrefix = loadedConfig.branching.featurePrefix;
    }
    try {
      const sdwConfig = require('../../sdw-config/scripts/sdw_config.cjs');
      if (sdwConfig && typeof sdwConfig.resolveBranching === 'function') {
        outcomeFeaturePrefix = sdwConfig.resolveBranching(loadedConfig).featurePrefix || outcomeFeaturePrefix;
      }
    } catch (e) {}
    const outcomeFeatureBranch = (runId, result) => {
      if (result && typeof result === 'object') {
        const fromResult = result.featureBranch || result.promotedFeatureBranch;
        if (fromResult) return fromResult;
      }
      let metadata = null;
      try { metadata = sandbox.readMetadata(sourceRoot, runId, sandboxDir); } catch (e) {}
      if (metadata) {
        const fromMetadata = metadata.promotedFeatureBranch || metadata.featureBranch || (metadata.promotion && metadata.promotion.featureBranch);
        if (fromMetadata && fromMetadata !== '-') return fromMetadata;
        if (metadata.slug) return `${outcomeFeaturePrefix}${metadata.slug}`;
      }
      return 'unavailable';
    };
    const printOutcome = (runId, status, result) => {
      console.log(`[sandbox] Promotion outcome for run "${runId}" on feature branch "${outcomeFeatureBranch(runId, result)}": ${status}`);
    };
    const results = [];
    const promptedRunIds = new Set();
    let dryRunFailed = false;
    for (let index = 0; index < runIds.length; index++) {
      const runId = runIds[index];
      try {
        const result = sandbox.promoteSandbox(sourceRoot, runId, sandboxDir, {
          dryRun: Boolean(options.dryRun),
          config: loadedConfig
        });
        results.push({ runId, result });
        if (result && (result.message || result.plan)) {
          console.log(result.message || result.plan);
        } else {
          console.log(`[sandbox] Promotion for run "${runId}" completed.`);
        }
        if (result && (result.dryRun || result.status === 'dry-run')) {
          printOutcome(runId, 'dry-run', result);
        } else if (result && (result.promoteStatus === 'ship-ready' || result.status === 'ship-ready')) {
          // A repeat occurrence (already promoted, or already prompted in
          // this invocation) never prompts again: re-prompting would consume
          // the next run's piped answer and misalign the sequence.
          const skipPrompt = Boolean(result.alreadyPromoted) || promptedRunIds.has(runId);
          const canPrompt = !skipPrompt && !options.unattended && (Boolean(options.interactive) || Boolean(process.stdin && process.stdin.isTTY));
          if (!canPrompt) {
            if (!skipPrompt) {
              console.log(`[sandbox] Sandbox clone kept for run "${runId}". To remove it later, run: node skills/sdw-run/scripts/sdw_run.cjs sandbox clean --run-id ${runId}`);
            }
          } else {
            promptedRunIds.add(runId);
            process.stdout.write(`Remove the sandbox clone for run "${runId}" now? [y/N] (default: no) `);
            const answer = readStdinLine().trim().toLowerCase();
            if (/^y(es)?$/.test(answer)) {
              try {
                sandbox.cleanSandbox(sourceRoot, runId, sandboxDir);
              } catch (cleanErr) {
                console.error(`[sandbox] ${cleanErr.message}`);
                for (const laterRunId of runIds.slice(index + 1)) {
                  printOutcome(laterRunId, 'not-attempted');
                }
                return 1;
              }
              console.log(`[sandbox] Removed clone for run "${runId}". Report kept at ${sandbox.normalizePath(path.relative(sourceRoot, sandbox.getReportPath(sourceRoot, runId, sandboxDir)))}.`);
            } else {
              console.log(`[sandbox] Kept sandbox clone for run "${runId}". To remove it later, run: node skills/sdw-run/scripts/sdw_run.cjs sandbox clean --run-id ${runId}`);
            }
          }
        }
      } catch (err) {
        console.error(`[sandbox] ${err.message}`);
        if (options.dryRun) {
          console.log(`[sandbox] Dry-run promotion plan for run "${runId}" (dry run, refused, no mutations): ${err.message}`);
          printOutcome(runId, /pending[- ]eval/i.test(String((err && err.message) || '')) ? 'pending-eval' : 'refused');
          dryRunFailed = true;
          continue;
        }
        printOutcome(runId, /pending[- ]eval/i.test(String((err && err.message) || '')) ? 'pending-eval' : 'refused');
        for (const laterRunId of runIds.slice(index + 1)) {
          printOutcome(laterRunId, 'not-attempted');
        }
        return err && err.exitCode ? err.exitCode : 1;
      }
    }
    return dryRunFailed ? 1 : 0;
  }

  console.error(`Unknown sandbox action "${action}". Use: sandbox list | sandbox report --run-id <id> | sandbox clean --run-id <id> | sandbox promote --run-id <id> (repeatable) | --run-ids <id1,id2>`);
  return 1;
}

function showHelp() {
  console.log(`Usage: node sdw_run.cjs <subcommand> [specPath] [options]

Subcommands:
  run <specPath>         Execute the orchestration workflow for one specification
  resume                 Resume paused or incomplete execution run from state file
  task next              Dispatch the next ready DAG task to one worker (subagent mode)
  task finish            Submit accepted evidence for the dispatched DAG task
  task abandon           Return the dispatched DAG task to the queue
  score submit           Submit a judge verdict for Step 5 conformance scoring
  review submit          Submit code review report for Step 7
  review fix-finish      Submit fix evidence and advance review-and-fix round
  status                 Check status of current or specified run state
  dag preview --spec <path> [--json]  Print the DAG plan for a specification without side effects
  sandbox list           List isolated sandboxes created by --sandbox
  sandbox report         Regenerate and print the report for a sandbox (--run-id)
  sandbox clean          Delete a sandbox clone, keeping its report (--run-id)
  sandbox promote        Promote a successful sandbox run to its feature branch (--run-id/--run-ids for multi-promote, --dry-run for plan only)
  help                   Display this help documentation

Options:
  --run-id <id>          Explicit run identifier (repeatable for sandbox promote; default: auto-generated or latest)
  --run-ids <ids>        Comma-separated run identifiers for sandbox promote (multi-promote)
  --new-run              Start a new run even when another run for the same specification is open
  --task <id>            DAG task ID for task next/finish/abandon (alias: --task-id)
  --evidence <path>      Path to evidence JSON file (alias: --evidence-path)
  --reason <text>        Why the dispatched task is being abandoned, or the forced reason for a --force rerun
  --verdict <path>       Path to judge verdict JSON file for score submit
  --report <path>        Path to code review report JSON file for review submit
  --review-max-iterations <n> Override maximum review-and-fix iterations for Step 7
  --mode <mode>          Implementation mode (subagent | command)
  --dry-run              Print the execution plan and validate the spec; execute nothing
  --sandbox              Execute the whole pipeline in an isolated local clone; never pushes
  --unattended           Execute without interruption, auto-resolving grilling gaps
  --interactive          Require manual confirmation at decision gates
  --root <path>          Target workspace project root directory
  --step <n>             Start or run specific step (1-8)
  --min-score <n>        Minimum acceptable conformance score (default: 9)
  --poll-pr              Enable remote PR review polling
  --ack-prepare <note>   Forward acknowledgement note to sdw-ship-pr at Step 8 (run/resume)
  --abort-on-gaps        Halt at grilling gate if decision gaps are detected (ignored in unattended mode)
  --simulate-failure     Simulate subagent unrecoverable failure for testing
  --latest               (status/resume/task finish) Target the most recent run state
  --push                 Push active branch and delivery commit to remote origin
  --skip-security        Bypass pre-commit security checks gate (audit logged)
  --no-worktrees         Disable git worktrees even if configured
  --worktrees            Force git worktrees on multi-task plans
  --no-task-checkpoint   Do not commit and tag each accepted task (Step 6 remains the only save)
  --no-feature-branch    Disable feature branch creation even if configured
  --feature-branch       Force feature branch creation
  --skip-review          Skip code review step
  --skip-pr              Skip pull request preparation step
  --turbo                Turbo short path: skip Steps 3 (DAG), 5 (judge), 7 (local review); Step 8 retained (run/resume)
  --full-tests           Force the full test suite at the Step 4 gate for this run; recorded in run state and locked on resume (run/resume)
  --force                Override quality gates, allow archived specs, or rerun a completed
                         specification explicitly (the forced reason is recorded in run state)
  --allow-archived       Permit execution of specs marked archived in index.specs.md
  --batch-delegated      Delegation marker: a prior-delivery detection exits with the structured
                         already-implemented outcome (exit code 6) instead of the interactive refusal
  --second-pass          Refine an already implemented spec (alias: --refine):
                         review what was delivered, simplify, report, commit only
                         on a real change, and ship only when a commit was created
  --json                 Output response in JSON format
  -h, --help             Show help message
`);
}

const RETIRED_INVOCATION = /^(?:sdw[-_]?orch|orch|sdw[-_]?orchestrator)$/i;

function main() {
  assertNodeVersion();
  const args = process.argv.slice(2);
  const options = parseArgs(args);

  if (!options.subcommand || options.subcommand === 'help' || args.includes('-h') || args.includes('--help')) {
    showHelp();
    process.exit(args.includes('-h') || args.includes('--help') || options.subcommand === 'help' ? 0 : 1);
  }

  let code = 0;
  switch (options.subcommand) {
    case 'run':
      if (options.specPaths && options.specPaths.length > 1) {
        console.error('[sdw-run] Error: "run" executes exactly one specification. Use "sdw-batch run <spec...>" for a queue of specifications.');
        code = 1;
      } else {
        code = cmdRun(options);
      }
      break;
    case 'resume':
      code = cmdResume(options);
      break;
    case 'task-finish':
      code = cmdTaskFinish(options);
      break;
    case 'task-next':
      code = cmdTaskNext(options);
      break;
    case 'task-abandon':
      code = cmdTaskAbandon(options);
      break;
    case 'score-submit':
      code = cmdScoreSubmit(options);
      break;
    case 'review-submit':
      code = cmdReviewSubmit(options);
      break;
    case 'review-fix-finish':
      code = cmdReviewFixFinish(options);
      break;
    case 'status':
      code = cmdStatus(options);
      break;
    case 'dag-preview':
      code = cmdDagPreview(options);
      break;
    case 'sandbox':
      code = cmdSandbox(options);
      break;
    default:
      if (RETIRED_INVOCATION.test(options.subcommand)) {
        console.error(`Error: "${options.subcommand}" is the retired name of "sdw-run". Use: node "${runCommandPath()}" <command> [specPath] [options]`);
      } else {
        console.error(`Unknown subcommand: "${options.subcommand}". Run with --help for usage.`);
      }
      code = 1;
      break;
  }

  try {
    const refreshRoot = options._effectiveRoot || (options.root ? path.resolve(options.root) : process.cwd());
    sandbox.refreshReportForRoot(refreshRoot);
  } catch (e) {}

  process.exit(code);
}

if (require.main === module) {
  main();
}

module.exports = {
  runVerificationGates,
  computeTreeFingerprint,
  cmdRun,
  cmdResume,
  cmdStatus,
  cmdTaskNext,
  dispatchNextTask,
  selectOutOfFenceTestCandidates,
  buildProjectContextSection,
  cmdTaskAbandon,
  cmdTaskFinish,
  cmdScoreSubmit,
  cmdReviewSubmit,
  cmdReviewFixFinish,
  cmdSandbox,
  cmdDagPreview,
  printRunDryRunPlan,
  parseArgs,
  showHelp,
  loadProjectConfig,
  resolveDispatchConfig,
  resolveSpecPath,
  collectDeliveryFiles,
  isAutonomousDelivery,
  hasPendingShipDelivery,
  failedDeliveryGates,
  recordBlockedGate,
  clearBlockedGate,
  cleanupNoChangeTaskWorktree,
  syncSpecHeaderImplemented,
  stageAndCommitOnly,
  getStatusFiles,
  snapshotStats,
  diffSinceSnapshot,
  resolveSkillScript,
  runModeOf,
  isTurboRun,
  turboGuardrailVerdict,
  declaredRegressionTestFiles,
  TURBO_DISCLOSURE
};

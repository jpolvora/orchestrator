'use strict';

const fs = require('fs');
const path = require('path');

function normalizePath(p) {
  return p.replace(/\\/g, '/');
}

function resolveStateDir(targetRoot) {
  const root = targetRoot ? path.resolve(targetRoot) : process.cwd();
  let stateDir = path.join(root, '.sdw', 'state');
  try {
    const sdwConfig = require('../../sdw-config/scripts/sdw_config.cjs');
    const config = sdwConfig.loadConfig(root);
    if (config && config.stateDir) {
      stateDir = path.resolve(config.stateDir);
    }
  } catch (e) {
    const configFile = path.join(root, '.sdw', 'config.json');
    if (fs.existsSync(configFile)) {
      try {
        const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
        if (raw.stateDir) {
          stateDir = path.resolve(raw.stateDir.replace(/\{projectRoot\}/g, normalizePath(root)));
        }
      } catch (err) {}
    }
  }
  if (!fs.existsSync(stateDir)) {
    fs.mkdirSync(stateDir, { recursive: true });
  }
  return stateDir;
}

function generateRunId(specSlug) {
  const cleanSlug = (specSlug || 'unnamed').replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 30);
  const timestamp = Date.now();
  return `run-${timestamp}-${cleanSlug}`;
}

function getStateFilePath(targetRoot, runId) {
  const stateDir = resolveStateDir(targetRoot);
  return path.join(stateDir, `${runId}.state.json`);
}

function resolveArtifactsDir(targetRoot, specSlug, runId) {
  const root = targetRoot ? path.resolve(targetRoot) : process.cwd();
  const stateDir = resolveStateDir(root);
  return normalizePath(path.join(stateDir, specSlug, runId));
}

function getArtifactsRelDir(targetRoot, specSlug, runId) {
  const root = targetRoot ? path.resolve(targetRoot) : process.cwd();
  const absDir = resolveArtifactsDir(root, specSlug, runId);
  return normalizePath(path.relative(root, absDir));
}

// Spec 00162 AC5: state.dag snapshots the resolved DAG thresholds at
// creation (the state.mode / state.verification precedent). A partial or
// absent dag object keeps the exact 5 / 5 / 3 sibling defaults instead of
// erasing them, and the input object is never mutated.
const DEFAULT_DAG_THRESHOLDS = { maxUnits: 5, maxAcsPerUnit: 5, maxFilesPerUnit: 3 };

function resolveDagSnapshot(dag) {
  const source = dag && typeof dag === 'object' && !Array.isArray(dag) ? dag : {};
  const resolved = {};
  for (const key of Object.keys(DEFAULT_DAG_THRESHOLDS)) {
    resolved[key] = Number.isInteger(source[key]) && source[key] > 0
      ? source[key]
      : DEFAULT_DAG_THRESHOLDS[key];
  }
  return resolved;
}

function createRunState(options) {
  const targetRoot = options.root ? path.resolve(options.root) : process.cwd();
  const specPath = options.specPath ? normalizePath(path.resolve(targetRoot, options.specPath)) : null;
  const specSlug = options.slug || (specPath ? path.basename(specPath, path.extname(specPath)).replace(/^step-\d+-/, '') : 'spec');
  const runId = options.runId || generateRunId(specSlug);
  const stateFilePath = getStateFilePath(targetRoot, runId);

  // If state already exists for this runId and overwrite is not forced, return existing state
  if (!options.overwrite && fs.existsSync(stateFilePath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
      if (!existing.artifactsDir) {
        existing.artifactsDir = getArtifactsRelDir(targetRoot, existing.specSlug || specSlug, existing.runId || runId);
      }
      return existing;
    } catch (e) {
      // If corrupted, recreate
    }
  }

  const artifactsRelDir = getArtifactsRelDir(targetRoot, specSlug, runId);

  const state = {
    orchestrator: 'sdw-run',
    runId,
    specSlug,
    specPath,
    projectRoot: normalizePath(targetRoot),
    status: 'in_progress', // 'in_progress' | 'paused' | 'completed' | 'failed'
    currentStep: 1,
    totalSteps: 8,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    baseCommit: options.baseCommit || null,
    refineMode: Boolean(options.refineMode),
    mode: options.mode === 'turbo' ? 'turbo' : 'full',
    turboForced: Boolean(options.turboForced),
    turboAuto: Boolean(options.turboAuto),
    turboFallback: null,
    verification: {
      testScope: options.verification && typeof options.verification.testScope === 'string' && options.verification.testScope.length > 0
        ? options.verification.testScope
        : 'affected',
      affectedTestCommandPresent: Boolean(options.verification && options.verification.affectedTestCommandPresent),
      fullTests: Boolean(options.verification && options.verification.fullTests)
    },
    dag: resolveDagSnapshot(options.dag),
    deliveryCommitCreated: null,
    branch: options.branch || null,
    baseBranch: options.baseBranch || null,
    branchReused: Boolean(options.branchReused),
    branching: options.branching || null,
    branchingSync: options.branchingSync || null,
    worktrees: [],
    worktreeSkipReason: null,
    runtimeOverrides: options.runtimeOverrides || null,
    scm: options.scm || {
      provider: 'none',
      resolvedFrom: 'default',
      cliInstalled: null,
      cliAuthenticated: null,
      skipped: false,
      skipReason: null,
      errors: []
    },
    deliveryCommit: null,
    reviewCommit: null,
    score: null,
    scoreIteration: 0,
    reviewIteration: 0,
    dagTasks: [],
    artifactsDir: options.artifactsDir || artifactsRelDir,
    steps: {
      1: { name: 'derivation', status: 'pending', startedAt: null, completedAt: null, output: null, artifact: null },
      2: { name: 'refinement', status: 'pending', startedAt: null, completedAt: null, output: null, artifact: null },
      3: { name: 'dag_generation', status: 'pending', startedAt: null, completedAt: null, output: null, artifact: null },
      4: { name: 'implementation', status: 'pending', startedAt: null, completedAt: null, output: null, artifact: null, tasks: {}, gates: {}, dispatch: { activeTaskId: null, activeTaskIds: [], sequence: 0, dispatchedAt: null, abandonments: [] } },
      5: { name: 'scoring', status: 'pending', startedAt: null, completedAt: null, output: null, artifact: null },
      6: { name: 'delivery_commit', status: 'pending', startedAt: null, completedAt: null, output: null, artifact: null },
      7: { name: 'code_review', status: 'pending', startedAt: null, completedAt: null, output: null, artifact: null },
      8: { name: 'pr_preparation', status: 'pending', startedAt: null, completedAt: null, output: null, artifact: null }
    },
    errors: []
  };
  fs.writeFileSync(stateFilePath, JSON.stringify(state, null, 2) + '\n', 'utf8');
  return state;
}

function loadRunState(targetRoot, runId) {
  const stateFilePath = getStateFilePath(targetRoot, runId);
  if (!fs.existsSync(stateFilePath)) {
    throw new Error(`State file not found for runId "${runId}" at ${normalizePath(stateFilePath)}`);
  }
  try {
    const raw = fs.readFileSync(stateFilePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Corrupted state file for runId "${runId}": ${err.message}`);
  }
}

function findLatestRunState(targetRoot) {
  const stateDir = resolveStateDir(targetRoot);
  const files = fs.readdirSync(stateDir).filter(f => f.endsWith('.state.json'));
  if (files.length === 0) return null;

  files.sort((a, b) => {
    const statA = fs.statSync(path.join(stateDir, a));
    const statB = fs.statSync(path.join(stateDir, b));
    return statB.mtimeMs - statA.mtimeMs;
  });

  const latestFile = path.join(stateDir, files[0]);
  return JSON.parse(fs.readFileSync(latestFile, 'utf8'));
}

function saveRunState(targetRoot, state) {
  const stateFilePath = getStateFilePath(targetRoot, state.runId);
  state.updatedAt = new Date().toISOString();
  fs.writeFileSync(stateFilePath, JSON.stringify(state, null, 2) + '\n', 'utf8');
  return state;
}

function getResumptionStep(state) {
  for (let s = 1; s <= state.totalSteps; s++) {
    const stepObj = state.steps[s];
    if (!stepObj || (stepObj.status !== 'completed' && stepObj.status !== 'skipped')) {
      return s;
    }
  }
  return state.totalSteps;
}

function recordError(targetRoot, runId, stepNum, errorMessage) {
  const state = loadRunState(targetRoot, runId);
  const now = new Date().toISOString();
  state.errors.push({ step: stepNum, timestamp: now, error: String(errorMessage), stepFailure: true });
  state.status = 'failed';
  if (state.steps[stepNum]) {
    state.steps[stepNum].status = 'failed';
    state.steps[stepNum].error = String(errorMessage);
  }
  return saveRunState(targetRoot, state);
}

function recordWarning(targetRoot, runId, stepNum, warningMessage) {
  const state = loadRunState(targetRoot, runId);
  const now = new Date().toISOString();
  state.errors = state.errors || [];
  state.errors.push({ step: stepNum, timestamp: now, error: String(warningMessage), warning: true });
  return saveRunState(targetRoot, state);
}

function recordStepArtifact(targetRoot, runId, stepNum, artifactRelPath) {
  const state = loadRunState(targetRoot, runId);
  if (state.steps && state.steps[stepNum]) {
    state.steps[stepNum].artifact = normalizePath(artifactRelPath);
  }
  return saveRunState(targetRoot, state);
}

// Spec 00101 (issue #131): when every step is completed/skipped, the run is
// delivered regardless of an earlier recorded error for a step that was later
// redelivered. Reconcile the terminal status to 'completed' and clear the
// superseded errors (and stale step errors) for completed/skipped steps.
// Warning entries are history and are preserved. Returns true when the
// state is terminal-completed (whether or not anything changed).
function reconcileCompletedState(state) {
  if (!state || !state.steps) return false;
  const totalSteps = state.totalSteps || 8;
  for (let s = 1; s <= totalSteps; s++) {
    const stepObj = state.steps[s];
    if (!stepObj || (stepObj.status !== 'completed' && stepObj.status !== 'skipped')) {
      return false;
    }
  }
  state.status = 'completed';
  if (state.blockedGate !== undefined) delete state.blockedGate;
  const superseded = new Set();
  for (let s = 1; s <= totalSteps; s++) {
    if (state.steps[s].error) {
      superseded.add(String(state.steps[s].error));
      delete state.steps[s].error;
    }
  }
  // CR-001 (round 4): sdw-ship-pr overwrites steps[8] with a fresh object on
  // success, so a pre-tag ship failure entry is untagged and unpinned. When
  // Step 8 records merge.ok, such entries are superseded by the successful
  // ship. The untagged 'git push failed:' advisory appended by sdw-run after
  // delivery (sdw_run.cjs) is not a step failure and stays visible.
  const step8 = state.steps[8];
  const step8MergeOk = Boolean(step8 && step8.output && step8.output.merge && step8.output.merge.ok === true);
  if (Array.isArray(state.errors)) {
    state.errors = state.errors.filter((entry) => {
      if (!entry || entry.warning) return true;
      const stepObj = state.steps[entry.step];
      if (!stepObj || (stepObj.status !== 'completed' && stepObj.status !== 'skipped')) return true;
      if (entry.stepFailure) {
        const completedAt = stepObj.completedAt || stepObj.timestamp;
        return !(entry.timestamp && completedAt
          && String(entry.timestamp) <= String(completedAt));
      }
      if (superseded.has(String(entry.error))) return false;
      if (step8MergeOk && Number(entry.step) === 8
        && !(typeof entry.error === 'string' && entry.error.startsWith('git push failed:'))) {
        return false;
      }
      return true;
    });
  }
  return true;
}

function updateStepState(targetRoot, runId, stepNum, status, outputData, error, options) {
  const state = loadRunState(targetRoot, runId);
  const now = new Date().toISOString();
  if (!state.steps[stepNum]) {
    state.steps[stepNum] = { name: `step_${stepNum}`, status: 'pending', startedAt: null, completedAt: null, output: null, artifact: null };
  }

  const stepObj = state.steps[stepNum];
  stepObj.status = status;
  if (status === 'in_progress' && !stepObj.startedAt) {
    stepObj.startedAt = now;
  }
  if (status === 'completed' || status === 'skipped') {
    stepObj.completedAt = now;
  }
  if (outputData !== undefined) {
    stepObj.output = outputData;
    if (outputData && typeof outputData === 'object') {
      if (outputData.gates) {
        stepObj.gates = outputData.gates;
      }
      if (outputData.tasks) {
        stepObj.tasks = outputData.tasks;
      }
    }
  }

  let opt = options;
  if (error && typeof error === 'object' && !error.message && !Array.isArray(error) && (error.artifact || error.artifactsDir)) {
    opt = error;
    error = null;
  }
  if (opt && opt.artifact) {
    stepObj.artifact = normalizePath(opt.artifact);
  }
  if (opt && opt.artifactsDir) {
    state.artifactsDir = normalizePath(opt.artifactsDir);
  }

  if (error) {
    stepObj.error = error;
    state.errors.push({ step: stepNum, timestamp: now, error: String(error), stepFailure: true });
    state.status = 'failed';
  } else {
    // A step that now completes supersedes only the error pinned on it
    // (stepObj.error); other non-warning errors recorded for the step
    // (e.g. a failed git push after Step 8) are not superseded and stay.
    if ((status === 'completed' || status === 'skipped') && Array.isArray(state.errors)) {
      const supersededError = stepObj.error ? String(stepObj.error) : null;
      state.errors = state.errors.filter((entry) => {
        if (!entry || entry.warning || entry.step !== stepNum) return true;
        if (entry.stepFailure) {
          const completedAt = stepObj.completedAt || stepObj.timestamp;
          return !(entry.timestamp && completedAt
            && String(entry.timestamp) <= String(completedAt));
        }
        return supersededError === null || String(entry.error) !== supersededError;
      });
    }
    if ((status === 'completed' || status === 'skipped') && stepObj.error) {
      delete stepObj.error;
    }
    reconcileCompletedState(state);
  }

  state.currentStep = stepNum;
  return saveRunState(targetRoot, state);
}

function updateTaskState(targetRoot, runId, taskId, taskState) {
  const state = loadRunState(targetRoot, runId);
  if (!state.steps[4]) {
    state.steps[4] = { name: 'implementation', status: 'pending', startedAt: null, completedAt: null, output: null, artifact: null, tasks: {}, gates: {} };
  }
  state.steps[4].tasks = state.steps[4].tasks || {};
  state.steps[4].tasks[taskId] = { ...(state.steps[4].tasks[taskId] || {}), ...taskState };
  return saveRunState(targetRoot, state);
}

function updateGateState(targetRoot, runId, gateName, gateState) {
  const state = loadRunState(targetRoot, runId);
  if (!state.steps[4]) {
    state.steps[4] = { name: 'implementation', status: 'pending', startedAt: null, completedAt: null, output: null, artifact: null, tasks: {}, gates: {} };
  }
  state.steps[4].gates = state.steps[4].gates || {};
  state.steps[4].gates[gateName] = { ...(state.steps[4].gates[gateName] || {}), ...gateState };
  return saveRunState(targetRoot, state);
}

module.exports = {
  normalizePath,
  resolveStateDir,
  resolveArtifactsDir,
  getArtifactsRelDir,
  generateRunId,
  getStateFilePath,
  createRunState,
  loadRunState,
  findLatestRunState,
  saveRunState,
  getResumptionStep,
  recordError,
  recordWarning,
  recordStepArtifact,
  reconcileCompletedState,
  updateStepState,
  updateTaskState,
  updateGateState
};

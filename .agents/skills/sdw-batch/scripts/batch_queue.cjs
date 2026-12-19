'use strict';

// sdw-batch queue: iterates a specification list and delegates each item to
// sdw-run as one independent single-specification run. This module owns the
// manifest and the loop; it never duplicates orchestrator step logic.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

// Spec 00113 (issue 153): the harness surface whose change between items must
// be signalled to the next delegation. Fixed paths only (spec out of scope:
// no consumer-side surfaces beyond these three).
const HARNESS_PATHS = ['skills', '.agents/skills', 'AGENTS.md'];

// Batch delegation is unattended and never passes --abort-on-gaps, so the only
// pause codes sdw-run can return here are dispatch (4) and judgment (5).
// Spec 00168: exit 6 is the reserved structured already-implemented outcome
// (prior delivery detected at run startup), mapped to already_implemented
// with skip-and-continue, never to a pause or failure.
const PAUSE_STATUS = {
  4: 'awaiting_implementation',
  5: 'awaiting_judgment'
};
const ALREADY_IMPLEMENTED_EXIT = 6;

// Spec 00046: a completed run records its retrospective candidates in
// state.retro. The batch consumes them under one explicit policy: only
// critical/high candidates become draft specifications, and a follow-up item
// is never allowed to queue more follow-ups.
const FOLLOW_UP_POLICIES = ['queue', 'record', 'none'];
const TURBO_BATCH_VALUES = ['auto', 'on', 'off'];
const DEFAULT_FOLLOW_UP_POLICY = 'queue';
const QUEUED_SEVERITIES = ['critical', 'high'];

function normalizePath(value) {
  return String(value || '').replace(/\\/g, '/');
}

// Human progress belongs on stderr under --json so stdout stays one JSON document.
function say(options, message) {
  if (options && options.json) console.error(message);
  else console.log(message);
}

// Spec 00170: the turbo guardrail limits resolve through the one shared
// resolver in sdw-config (absent keys keep the 15/6 defaults). No second
// default literal lives here.
let turboGuardrailResolver = null;
function turboGuardrailLimitsOf(config) {
  if (!turboGuardrailResolver) {
    const sdwConfig = require('../../sdw-config/scripts/sdw_config.cjs');
    if (!sdwConfig || typeof sdwConfig.resolveTurboGuardrailLimits !== 'function') {
      throw new Error('sdw-config resolveTurboGuardrailLimits is unavailable; cannot resolve turbo guardrail limits');
    }
    turboGuardrailResolver = sdwConfig.resolveTurboGuardrailLimits;
  }
  return turboGuardrailResolver(config || {});
}

// Spec 00171: the manifest policy stores the resolved limits under the shared
// resolver field names (acLimit / targetFileLimit) at creation. A legacy
// policy without those fields resumes on the defaults from the shared
// resolver applied to an empty config, never on live config edits.
function guardrailLimitsFromPolicy(policy) {
  const source = policy && typeof policy === 'object' && !Array.isArray(policy) ? policy : {};
  const defaults = turboGuardrailLimitsOf({});
  return {
    acLimit: typeof source.acLimit === 'number' ? source.acLimit : defaults.acLimit,
    targetFileLimit: typeof source.targetFileLimit === 'number' ? source.targetFileLimit : defaults.targetFileLimit
  };
}

function loadConfig(targetRoot) {
  const root = targetRoot ? path.resolve(targetRoot) : process.cwd();
  const configFile = path.join(root, '.sdw', 'config.json');
  let raw = {};
  if (fs.existsSync(configFile)) {
    try {
      raw = JSON.parse(fs.readFileSync(configFile, 'utf8'))
        || {};
    } catch (e) {
      throw new Error(`invalid .sdw/config.json: ${e.message}`);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('invalid .sdw/config.json: expected a JSON object');
    }
  }
  const expand = (value, fallback) => {
    const chosen = typeof value === 'string' && value.trim() ? value.trim() : fallback;
    return path.resolve(chosen.replace(/\{projectRoot\}/g, normalizePath(root)));
  };
  const turboBatchPresent = Object.prototype.hasOwnProperty.call(raw, 'turboBatch');
  if (turboBatchPresent && !TURBO_BATCH_VALUES.includes(raw.turboBatch)) {
    throw new Error(`invalid turboBatch "${raw.turboBatch}" in .sdw/config.json: expected one of auto, on, off`);
  }
  // Spec 00170 AC4: validate the guardrail limits at batch start, before any
  // delegation and regardless of turboBatch or a CLI --turbo switch.
  const turboGuardrailLimits = turboGuardrailLimitsOf(raw);
  return {
    root,
    specsDir: expand(raw.specsDir, path.join(root, '.sdw', 'specs')),
    stateDir: expand(raw.stateDir, path.join(root, '.sdw', 'state')),
    retro: raw.retro && typeof raw.retro === 'object' && !Array.isArray(raw.retro) ? raw.retro : {},
    automation: raw.automation && typeof raw.automation === 'object' && !Array.isArray(raw.automation) ? raw.automation : {},
    branching: raw.branching && typeof raw.branching === 'object' && !Array.isArray(raw.branching) ? raw.branching : {},
    scmProvider: typeof raw.scmProvider === 'string' && raw.scmProvider.trim() ? raw.scmProvider.trim() : 'none',
    turboBatch: turboBatchPresent ? raw.turboBatch : 'off',
    turboBatchPresent,
    turboGuardrailMaxAcs: turboGuardrailLimits.acLimit,
    turboGuardrailMaxTargetFiles: turboGuardrailLimits.targetFileLimit
  };
}

function runStateDir(config) {
  if (!fs.existsSync(config.stateDir)) fs.mkdirSync(config.stateDir, { recursive: true });
  return config.stateDir;
}

function resolveSpec(specInput, config) {
  const direct = path.isAbsolute(specInput) ? specInput : path.resolve(config.root, specInput);
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) return direct;
  const inSpecsDir = path.resolve(config.specsDir, specInput);
  if (fs.existsSync(inSpecsDir) && fs.statSync(inSpecsDir).isFile()) return inSpecsDir;
  if (fs.existsSync(`${inSpecsDir}.md`)) return `${inSpecsDir}.md`;
  return direct;
}

function inferSlug(specPath) {
  try {
    const content = fs.readFileSync(specPath, 'utf8');
    const match = content.match(/slug:\s*([^\r\n]+)/);
    if (match) return match[1].trim();
  } catch (e) {
    // Fall back to the file name.
  }
  return path.basename(specPath, path.extname(specPath));
}

function countSpecAcceptanceCriteria(content) {
  return (String(content || '').match(/^- AC\d+:/gm) || []).length;
}

// Spec 00176 AC4/AC6: the batch turbo count is the shared declared-target
// count from the DAG planner (acceptance-criterion targets, ordered-step
// deliverables, declared new files, and exact-file declarations), so batch
// preflight and the sdw-run Step 3 guardrail always agree. Validation
// commands, regeneration scripts, and the specification file itself count
// only when a declaration names them; declared new files count before they
// exist. Loaded lazily, mirroring the sdw-config resolver above.
let declaredTargetResolver = null;
function countNamedExistingTargetFiles(content, root) {
  if (!declaredTargetResolver) {
    const dagPlanner = require('../../sdw-run/scripts/dag_planner.cjs');
    if (!dagPlanner || typeof dagPlanner.resolveDeclaredTargetFiles !== 'function') {
      throw new Error('dag_planner resolveDeclaredTargetFiles is unavailable; cannot count declared target files');
    }
    declaredTargetResolver = dagPlanner.resolveDeclaredTargetFiles;
  }
  return declaredTargetResolver(content || '', { targetRoot: root || process.cwd() }).length;
}

// Batch turbo selection (spec 00142 AC14-AC17): CLI switch over the manifest
// snapshot of turboBatch over the absent-key default (off). `auto` decides
// from spec-text counts here and finalizes at the sdw-run Step 3 slot.
function resolveBatchTurboDecision({ config, manifest, item } = {}) {
  const root = config && config.root ? config.root : process.cwd();
  const policy = (manifest && manifest.policy) || {};
  const snapshot = TURBO_BATCH_VALUES.includes(policy.turboBatch) ? policy.turboBatch : 'off';
  const present = policy.turboBatchPresent === true;
  let content = '';
  if (item && item.spec) {
    try {
      content = fs.readFileSync(path.resolve(root, item.spec), 'utf8');
    } catch (e) {
      content = '';
    }
  }
  const acCount = countSpecAcceptanceCriteria(content);
  const targetFileCount = countNamedExistingTargetFiles(content, root);
  const limits = guardrailLimitsFromPolicy(policy);
  const counts = { acCount, targetFileCount, acLimit: limits.acLimit, targetFileLimit: limits.targetFileLimit };
  if (policy.turboCli) return { mode: 'turbo', basis: 'cli-forced', forced: true, ...counts };
  if (snapshot === 'on') return { mode: 'turbo', basis: 'config-on', forced: true, ...counts };
  if (snapshot === 'auto') {
    const fits = acCount <= limits.acLimit && targetFileCount <= limits.targetFileLimit;
    return { mode: fits ? 'turbo' : 'full', basis: 'config-auto', forced: false, auto: true, ...counts };
  }
  if (present) return { mode: 'full', basis: 'config-off', forced: false, ...counts };
  return { mode: 'full', basis: 'config-absent', forced: false, ...counts };
}

function generateRunId(slug) {
  const clean = String(slug || 'spec').replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 30);
  return `run-${Date.now()}-${clean}`;
}

function manifestFilePath(config, batchId) {
  return path.join(runStateDir(config), `${batchId}.json`);
}

// A specification is already implemented when the registry records it as
// completed or archived; the queue must not re-run it from scratch.
function implementedStatuses(config) {
  try {
    const specIndex = require('../../sdw-spec/scripts/spec_index.cjs');
    const { entries } = specIndex.readIndex({ root: config.root });
    const statuses = new Map();
    for (const entry of entries || []) {
      if (entry.status === 'completed' || entry.status === 'archived') {
        statuses.set(entry.slug, entry.status);
      }
    }
    return statuses;
  } catch (e) {
    console.warn(`[sdw-batch] WARNING: could not read the specification index: ${e.message}`);
    return new Map();
  }
}

function parseFrontmatterFields(content) {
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

function readSpecFrontmatterAt(root, filePath) {
  if (!filePath) return null;
  try {
    const abs = path.isAbsolute(filePath) ? filePath : path.resolve(root, filePath);
    if (fs.statSync(abs).isFile()) return parseFrontmatterFields(fs.readFileSync(abs, 'utf8'));
  } catch (e) {}
  return null;
}

// Spec 00168: when a delegated run exits 6 (run-level already-implemented
// outcome), resolve the delivering specification/run from completed run
// states (same slug, or same frontmatter id+source) for the skip reason.
function findDeliveringSpec(config, item) {
  const fallback = { specSlug: item.slug, runId: null, deliveryCommit: null };
  try {
    let stateDir = config.stateDir;
    if (fs.existsSync(path.join(config.root, '.sdw', 'config.json'))) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(config.root, '.sdw', 'config.json'), 'utf8'));
        if (raw && typeof raw.stateDir === 'string' && raw.stateDir.trim()) {
          stateDir = path.resolve(raw.stateDir.replace(/\{projectRoot\}/g, normalizePath(config.root)));
        }
      } catch (e) {}
    }
    if (!fs.existsSync(stateDir)) return fallback;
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
    if (deliveries.length === 0) return fallback;
    const sameSlug = deliveries.find(run => run.specSlug === item.slug);
    if (sameSlug) {
      return {
        specSlug: sameSlug.specSlug || item.slug,
        runId: sameSlug.runId || null,
        deliveryCommit: sameSlug.deliveryCommit || null
      };
    }
    const current = readSpecFrontmatterAt(config.root, item.spec);
    const currentId = current && current.id !== undefined && current.id !== null ? String(current.id).trim() : '';
    const currentSource = current && current.source !== undefined && current.source !== null ? String(current.source).trim() : '';
    if (currentId && currentSource) {
      for (const run of deliveries) {
        let fm = readSpecFrontmatterAt(config.root, run.specPath);
        if (!fm && run.specSlug) fm = readSpecFrontmatterAt(config.root, path.join(config.specsDir, `${run.specSlug}.md`));
        if (!fm) continue;
        const id = fm.id !== undefined && fm.id !== null ? String(fm.id).trim() : '';
        const source = fm.source !== undefined && fm.source !== null ? String(fm.source).trim() : '';
        if (id && source && id === currentId && source === currentSource) {
          return {
            specSlug: run.specSlug || item.slug,
            runId: run.runId || null,
            deliveryCommit: run.deliveryCommit || null
          };
        }
      }
    }
    return fallback;
  } catch (e) {
    return fallback;
  }
}

function createManifest({ specs, options, config }) {
  // Discovery without an explicit id only scans `batch-*.json`, so every batch
  // id is normalized to that prefix; a custom id stays resumable by itself.
  const requested = options.batchId ? String(options.batchId) : `batch-${Date.now()}`;
  const batchId = requested.startsWith('batch-') ? requested : `batch-${requested}`;
  const manifestFile = manifestFilePath(config, batchId);
  if (fs.existsSync(manifestFile)) {
    throw new Error(`batch "${batchId}" already exists at ${normalizePath(path.relative(config.root, manifestFile))}; pass a different --batch-id`);
  }
  const now = new Date().toISOString();
  const implemented = implementedStatuses(config);
  const queue = specs.map((specInput, index) => {
    const resolved = resolveSpec(specInput, config);
    const slug = inferSlug(resolved);
    const registryStatus = implemented.get(slug) || null;
    return {
      index,
      spec: normalizePath(path.relative(config.root, resolved)) || specInput,
      slug,
      status: registryStatus ? 'already_implemented' : 'pending',
      skipReason: registryStatus ? `already implemented (index.specs.md status: ${registryStatus})` : null,
      runId: null,
      deliveryCommit: null,
      branch: null,
      durationMs: null,
      startedAt: null,
      endedAt: null,
      error: null
    };
  });
  const snapshotLimits = turboGuardrailLimitsOf(config);
  const manifest = {
    batchId,
    createdAt: now,
    startedAt: now,
    endedAt: null,
    updatedAt: now,
    status: 'in_progress',
    policy: {
      continueOnError: Boolean(options.continueOnError),
      syncIndex: options.noSync ? false : true,
      autoMerge: typeof options.autoMerge === 'boolean'
        ? options.autoMerge
        : Boolean(config.automation && config.automation.autoMerge === true),
      turboBatch: config.turboBatchPresent ? config.turboBatch : 'off',
      turboBatchPresent: Boolean(config.turboBatchPresent),
      turboCli: Boolean(options.turbo),
      acLimit: snapshotLimits.acLimit,
      targetFileLimit: snapshotLimits.targetFileLimit
    },
    total: queue.length,
    currentIndex: 0,
    queue
  };
  saveManifest(config, manifest);
  return manifest;
}

function saveManifest(config, manifest) {
  manifest.updatedAt = new Date().toISOString();
  fs.mkdirSync(runStateDir(config), { recursive: true });
  fs.writeFileSync(manifestFilePath(config, manifest.batchId), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return manifest;
}

// Resolve the manifest file shared by the parsed and raw loads so that
// `status --json` can print the stored bytes exactly as written.
function findManifestFile(config, batchId) {
  const stateDir = runStateDir(config);
  if (batchId) {
    const clean = String(batchId).replace(/^batch-/, '');
    const direct = path.join(stateDir, `batch-${clean}.json`);
    if (fs.existsSync(direct)) return direct;
    const alt = path.join(stateDir, `${batchId}.json`);
    if (fs.existsSync(alt)) return alt;
    return null;
  }
  const files = fs.readdirSync(stateDir)
    .filter(name => name.startsWith('batch-') && name.endsWith('.json'))
    .map(name => ({ name, mtimeMs: fs.statSync(path.join(stateDir, name)).mtimeMs }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (files.length === 0) return null;
  return path.join(stateDir, files[0].name);
}

function loadManifestRaw(config, batchId) {
  const file = findManifestFile(config, batchId);
  return file ? fs.readFileSync(file, 'utf8') : null;
}

function loadManifest(config, batchId) {
  const raw = loadManifestRaw(config, batchId);
  return raw === null ? null : JSON.parse(raw);
}

function readRunState(config, runId) {
  if (!runId) return null;
  const file = path.join(runStateDir(config), `${runId}.state.json`);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return null;
  }
}

function retroFollowUpPolicy(config) {
  const followUp = config && config.retro ? config.retro.followUp : null;
  const value = typeof followUp === 'string' ? followUp.trim().toLowerCase() : '';
  return FOLLOW_UP_POLICIES.includes(value) ? value : DEFAULT_FOLLOW_UP_POLICY;
}

// One shape for every outcome: a status with no candidates still carries the
// fields the manifest and the summary read.
function followUpRecord(status, extras = {}) {
  return {
    status,
    candidates: 0,
    bySeverity: {},
    reportPath: null,
    queued: [],
    failures: [],
    processed: [],
    ...extras
  };
}

function describeCandidateValue(value) {
  if (value === null || value === undefined) return 'not recorded';
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && typeof value.artifact === 'string' && typeof value.ref === 'string') {
    return `${value.artifact}${value.ref}`;
  }
  if (typeof value === 'object' && typeof value.target === 'string') {
    const rest = { ...value };
    delete rest.target;
    return Object.keys(rest).length > 0 ? `${value.target} (${JSON.stringify(rest)})` : value.target;
  }
  return JSON.stringify(value);
}

function candidateSpecText(candidate) {
  const heading = candidate.id
    ? `Retro follow-up ${candidate.id}: ${candidate.title || 'untitled candidate'}`
    : `Retro follow-up: ${candidate.title || 'untitled candidate'}`;
  return [
    heading,
    '',
    `Proposed change: ${describeCandidateValue(candidate.proposedChange)}`,
    `Evidence: ${describeCandidateValue(candidate.evidence)}`
  ].join('\n');
}

function specScript() {
  return path.resolve(__dirname, '..', '..', 'sdw-spec', 'scripts', 'sdw_spec.cjs');
}

// Default seam: the sdw-spec CLI owns drafting, numbering, and index
// registration, so the batch never writes a specification itself.
function createSpecWithCli({ config, candidate }) {
  if (!config || !config.root) throw new Error('a resolved batch config is required to create a specification');
  const title = String(candidate.title || candidate.id || 'Retro follow-up').trim();
  const result = spawnSync(process.execPath, [
    specScript(),
    'new',
    candidateSpecText(candidate),
    '--title', title,
    '--type', 'bugfix',
    '--root', config.root,
    '--json'
  ], { cwd: config.root, encoding: 'utf8' });
  if (result.error) throw result.error;
  let payload = null;
  try {
    payload = String(result.stdout || '').trim() ? JSON.parse(String(result.stdout).trim()) : null;
  } catch (e) {
    payload = null;
  }
  if (result.status !== 0 || !payload || payload.status === 'error') {
    const detail = (payload && payload.error) || String(result.stderr || '').trim();
    throw new Error(detail || `sdw-spec new exited with code ${result.status}`);
  }
  if (typeof payload.filePath !== 'string' || !payload.filePath.trim()) {
    throw new Error('sdw-spec new did not return the created specification path');
  }
  return payload;
}

function appendFollowUpQueueEntry(manifest, item, candidate, created, config) {
  if (!manifest || !Array.isArray(manifest.queue)) throw new Error('batch manifest has no queue');
  const filePath = created && (created.filePath || created.file);
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error('sdw-spec new did not return the created specification path');
  }
  const absolute = path.isAbsolute(filePath) ? filePath : path.resolve(config.root, filePath);
  const nextIndex = manifest.queue.reduce(
    (max, entry) => (Number.isInteger(entry.index) && entry.index > max ? entry.index : max),
    -1
  ) + 1;
  const entry = {
    index: nextIndex,
    spec: normalizePath(path.relative(config.root, absolute)),
    slug: created.slug || inferSlug(absolute),
    status: 'pending',
    startedAt: null,
    endedAt: null,
    followUpDepth: 1,
    origin: { candidateId: candidate.id || null, runId: item.runId || null }
  };
  manifest.queue.push(entry);
  manifest.total = manifest.queue.length;
  return entry;
}

function followUpReportPath(config, manifest) {
  return path.join(runStateDir(config), `${manifest.batchId}.followups.md`);
}

function renderFollowUpSection(item, followUp, candidates) {
  const lines = [
    `## [${item.index + 1}] ${item.slug || item.spec || 'item'}`,
    '',
    `- **Run:** ${item.runId || 'unknown'}`,
    `- **Report:** \`${followUp.reportPath}\``,
    `- **Candidates:** ${candidates.length}`,
    ''
  ];
  if (candidates.length === 0) lines.push('No candidates recorded.', '');
  for (const candidate of candidates) {
    lines.push(`### ${candidate.id || 'candidate'}: ${candidate.title || 'untitled'}`);
    lines.push('');
    lines.push(`- **Severity:** ${candidate.severity || 'unknown'}`);
    lines.push(`- **Category:** ${candidate.category || 'unknown'}`);
    lines.push(`- **Evidence:** ${describeCandidateValue(candidate.evidence)}`);
    lines.push(`- **Proposed change:** ${describeCandidateValue(candidate.proposedChange)}`);
    lines.push('');
  }
  return lines.join('\n');
}

function writeFollowUpReport(config, manifest, item, followUp, candidates) {
  const file = followUpReportPath(config, manifest);
  const section = renderFollowUpSection(item, followUp, candidates);
  fs.mkdirSync(runStateDir(config), { recursive: true });
  if (fs.existsSync(file)) {
    fs.appendFileSync(file, section, 'utf8');
  } else {
    const header = [
      `# Batch Retro Follow-Ups: ${manifest.batchId}`,
      '',
      '- **Policy:** record',
      `- **Generated at:** ${new Date().toISOString()}`,
      ''
    ].join('\n');
    fs.writeFileSync(file, `${header}${section}`, 'utf8');
  }
  return file;
}

// Consumes the retrospective record of a completed item. It never throws: a
// missing report, a failed retro, malformed JSON, or a failed spec creation is
// recorded on the manifest and the queue keeps advancing.
function applyRetroFollowUp({ config, manifest, item, options, deps } = {}) {
  const record = followUp => {
    if (item) item.retroFollowUp = followUp;
    return followUp;
  };
  try {
    if (!item) return undefined;
    const policy = retroFollowUpPolicy(config);
    if (policy === 'none') return record({ status: 'skipped' });

    const state = readRunState(config, item.runId);
    const retro = state && state.retro;
    if (!retro) return record(followUpRecord('unavailable'));
    if (retro.status !== 'passed') {
      const failedPath = retro.reportJson ? normalizePath(retro.reportJson) : null;
      return record(followUpRecord('failed', { reportPath: failedPath }));
    }
    if (!retro.reportJson) return record(followUpRecord('unavailable'));
    const reportPath = normalizePath(retro.reportJson);

    let report;
    try {
      report = JSON.parse(fs.readFileSync(path.resolve(config.root, reportPath), 'utf8'));
    } catch (err) {
      const status = err && err.code === 'ENOENT' ? 'unavailable' : 'invalid';
      return record(followUpRecord(status, { reportPath }));
    }
    if (!report || typeof report !== 'object' || !Array.isArray(report.candidates)) {
      return record(followUpRecord('invalid', { reportPath }));
    }
    const candidates = report.candidates.filter(
      candidate => candidate && typeof candidate === 'object' && !Array.isArray(candidate)
    );
    const bySeverity = {};
    for (const candidate of candidates) {
      const severity = typeof candidate.severity === 'string' && candidate.severity ? candidate.severity : 'unknown';
      bySeverity[severity] = (bySeverity[severity] || 0) + 1;
    }
    const followUp = followUpRecord(policy === 'record' ? 'recorded' : 'queued', {
      candidates: candidates.length,
      bySeverity,
      reportPath
    });
    // Carry the checkpoint and the history across a resume: processed ids stop
    // duplicate specs, queued and failed entries stay visible in the summary.
    const previous = item.retroFollowUp && typeof item.retroFollowUp === 'object' ? item.retroFollowUp : {};
    if (Array.isArray(previous.queued)) followUp.queued = [...previous.queued];
    if (Array.isArray(previous.failures)) followUp.failures = [...previous.failures];
    if (Array.isArray(previous.processed)) followUp.processed = [...previous.processed];

    if (policy === 'record') {
      // A sync-failure pause after this stage re-enters it on resume; do not
      // append the same report section twice.
      if (previous.status === 'recorded' && previous.reportPath === followUp.reportPath) {
        return record(previous);
      }
      writeFollowUpReport(config, manifest, item, followUp, candidates);
      return record(followUp);
    }

    // A follow-up item still records what its own retrospective found; the depth
    // bound suppresses new specifications, not the candidate summary.
    if (item.followUpDepth >= 1) return record({ ...followUp, status: 'depth-exceeded' });

    const createSpec = deps && typeof deps.createSpec === 'function' ? deps.createSpec : createSpecWithCli;
    const processed = new Set(Array.isArray(followUp.processed) ? followUp.processed : []);
    for (const candidate of candidates) {
      if (!QUEUED_SEVERITIES.includes(candidate.severity)) continue;
      if (candidate.targetScope === 'upstream') continue;
      const candidateId = candidate.id || null;
      if (candidateId && processed.has(candidateId)) continue;
      try {
        const created = createSpec({ config, manifest, item, candidate, type: 'bugfix' });
        const entry = appendFollowUpQueueEntry(manifest, item, candidate, created, config);
        followUp.queued.push({ candidateId, spec: entry.spec, slug: entry.slug });
      } catch (err) {
        followUp.failures.push({
          candidateId,
          error: err && err.message ? err.message : String(err)
        });
      }
      // Checkpoint by candidate id and persist the entry together with the
      // manifest: a resumed batch must neither re-create a queued spec nor
      // drop the candidates that were still pending when it stopped.
      if (candidateId) {
        processed.add(candidateId);
        followUp.processed = [...processed];
      }
      saveManifest(config, manifest);
    }
    return record(followUp);
  } catch (err) {
    return record({
      ...followUpRecord('failed'),
      failures: [{ candidateId: null, error: err && err.message ? err.message : String(err) }]
    });
  }
}

// A resumed batch re-enters the follow-up stage for completed items whose
// candidate loop was interrupted. Processed candidate ids make the re-entry
// idempotent, and the remaining critical/high candidates are queued now instead
// of being silently lost because the item already counts as completed.
function recoverFollowUps(manifest, config, options = {}, deps) {
  if (!manifest || !Array.isArray(manifest.queue)) return 0;
  if (retroFollowUpPolicy(config) !== 'queue') return 0;
  let recovered = 0;
  for (const item of manifest.queue) {
    if (!item || item.status !== 'completed') continue;
    if (item.followUpDepth >= 1) continue;
    const followUp = item.retroFollowUp;
    if (!followUp || followUp.status === 'skipped' || followUp.status === 'unavailable') continue;
    const before = Array.isArray(followUp.queued) ? followUp.queued.length : 0;
    applyRetroFollowUp({ config, manifest, item, options, deps });
    const after = item.retroFollowUp && Array.isArray(item.retroFollowUp.queued)
      ? item.retroFollowUp.queued.length
      : 0;
    if (after > before) recovered += after - before;
  }
  if (recovered > 0) saveManifest(config, manifest);
  return recovered;
}

function triggerSpecSync(config) {
  try {
    const specSync = require('../../sdw-spec/scripts/spec_sync.cjs');
    if (specSync && typeof specSync.syncIndex === 'function') {
      specSync.syncIndex({ root: config.root });
      return true;
    }
  } catch (e) {
    // Index sync is best effort; the manifest outcome stays authoritative, but
    // the failure must reach the operator instead of leaving a stale registry.
    console.warn(`[sdw-batch] WARNING: spec index sync failed: ${e.message}`);
  }
  return false;
}

function orchestratorScript() {
  return path.resolve(__dirname, '..', '..', 'sdw-run', 'scripts', 'sdw_run.cjs');
}

// Spec 00184: each delegated item spawns a fresh sdw-run process, which reloads
// .sdw/config.json at dispatch. A mid-session llmConfig change therefore applies
// to the next item's dispatch, while the manifest turbo policy snapshot recorded
// at batch start stays unchanged (model resolution is the only live value).
function invokeOrchestrator({ config, runId, specPath, resume, harnessReload, turboDecision, turboLimits }) {
  const script = orchestratorScript();
  const args = resume
    ? [script, 'resume', '--run-id', runId, '--root', config.root]
    : [script, 'run', path.resolve(config.root, specPath), '--run-id', runId, '--unattended', '--batch-delegated', '--root', config.root];
  if (turboDecision && turboDecision.mode === 'turbo') {
    args.push('--turbo');
    if (turboDecision.forced) args.push('--turbo-forced');
    else if (turboDecision.basis === 'config-auto') args.push('--turbo-auto');
    const limits = guardrailLimitsFromPolicy(turboLimits || turboDecision);
    args.push('--turbo-ac-limit', String(limits.acLimit), '--turbo-file-limit', String(limits.targetFileLimit));
  }
  if (harnessReload) args.push('--harness-reload', JSON.stringify(harnessReload));
  const result = spawnSync(process.execPath, args, { cwd: config.root, stdio: 'inherit' });
  if (result.error) throw result.error;
  return typeof result.status === 'number' ? result.status : 1;
}

const RECOGNIZED_PR_STATES = new Set(['OPEN', 'MERGED', 'CLOSED']);

function normalizePrState(value) {
  return value === null || value === undefined || value === '' ? null : String(value).trim().toUpperCase();
}

function resolveAutoMerge(config, options, manifest) {
  if (options && typeof options.autoMerge === 'boolean') return options.autoMerge;
  if (manifest && manifest.policy && typeof manifest.policy.autoMerge === 'boolean') return manifest.policy.autoMerge;
  return Boolean(config && config.automation && config.automation.autoMerge === true);
}

function pullRequestOf(source) {
  if (!source || typeof source !== 'object') return null;
  if (source.pullRequest && typeof source.pullRequest === 'object') return source.pullRequest;
  if (source.number !== undefined || source.state !== undefined || source.merged !== undefined || source.url !== undefined) return source;
  return null;
}

function prNumberOf(source) {
  const pr = pullRequestOf(source);
  const value = (pr && (pr.number ?? pr.prNumber ?? pr.pullRequestNumber))
    ?? (source && (source.prNumber ?? source.pullRequestNumber));
  return value === null || value === undefined ? null : value;
}

function isMergedPr(source) {
  const pr = pullRequestOf(source);
  if (!pr) return false;
  const state = normalizePrState(pr.state ?? pr.prState ?? pr.pullRequestState);
  if (state && !RECOGNIZED_PR_STATES.has(state)) return false;
  return state === 'MERGED' || pr.merged === true || pr.prMerged === true;
}

// Record the pull-request facts carried by a run state (or an observed PR
// object) on the queue item, so resume reconciles recorded facts.
function recordPullRequest(item, source) {
  if (!item || !source) return null;
  const pr = pullRequestOf(source);
  if (!pr) return null;
  item.pullRequest = item.pullRequest && typeof item.pullRequest === 'object'
    ? { ...item.pullRequest, ...pr }
    : pr;
  const number = prNumberOf(pr);
  if (number !== null && number !== undefined) {
    item.prNumber = number;
    item.pullRequestNumber = number;
  }
  const state = normalizePrState(pr.state);
  if (state) {
    item.prState = state;
    item.pullRequestState = state;
    item.observedPrState = state;
  }
  if (pr.merged !== undefined || pr.prMerged !== undefined || state) {
    const merged = isMergedPr(pr);
    item.merged = merged;
    item.prMerged = merged;
  }
  return pr;
}

function normalizeObserved(result, item) {
  if (result === null || result === undefined) return null;
  // The real SCM providers are async; a Promise here is not an observation.
  if (typeof result === 'object' && typeof result.then === 'function') return null;
  if (typeof result === 'boolean') {
    return { merged: result, state: result ? 'MERGED' : 'OPEN', number: prNumberOf(item) };
  }
  if (typeof result === 'string') {
    return { merged: normalizePrState(result) === 'MERGED', state: result, number: prNumberOf(item) };
  }
  if (typeof result === 'object' && !Array.isArray(result)) return result;
  return null;
}

// The single observed pull-request state seam: a synchronous
// options.observePullRequest(context) returning a state string, a boolean
// merged flag, or a pull-request-shaped object. Production callers omit it
// and reconcileAwaitingMerge queries the configured SCM provider instead;
// the recorded run state stays the fallback when that query is unavailable.
function observePullRequest(options, item, state) {
  if (!options || typeof options !== 'object' || typeof options.observePullRequest !== 'function') return null;
  const context = {
    item,
    state: state || null,
    pullRequest: pullRequestOf(state) || pullRequestOf(item),
    prNumber: prNumberOf(item) ?? prNumberOf(state),
    runId: item && item.runId ? item.runId : (state && state.runId) || null
  };
  try {
    return normalizeObserved(options.observePullRequest(context), item);
  } catch (e) {
    return null;
  }
}

// Production observation: one synchronous query to the configured SCM CLI
// (gh for github, az for ado). Returns null when the provider is none, the
// CLI is missing/fails, or the payload carries no state, so callers fall
// back to the recorded run-state pull request (offline/non-git workspaces).
function readScmPullRequestState(config, prNumber) {
  if (!config || prNumber === null || prNumber === undefined) return null;
  const num = String(prNumber).trim();
  if (!/^\d+$/.test(num)) return null;
  const provider = String(config.scmProvider || 'none').trim().toLowerCase();
  try {
    if (provider === 'github' || provider === 'gh') {
      const result = spawnSync('gh', ['pr', 'view', num, '--json', 'number,state,mergedAt,url'], { cwd: config.root, encoding: 'utf8' });
      if (result.error || result.status !== 0 || !String(result.stdout || '').trim()) return null;
      const parsed = JSON.parse(String(result.stdout).trim());
      if (!parsed || typeof parsed !== 'object') return null;
      const state = normalizePrState(parsed.state);
      const merged = state === 'MERGED' || parsed.merged === true || Boolean(parsed.mergedAt);
      if (!state && !merged) return null;
      const observed = { number: parsed.number ?? Number(num), state: state || 'MERGED', merged, mergedAt: parsed.mergedAt || null };
      if (parsed.url) observed.url = parsed.url;
      return observed;
    }
    if (provider === 'ado' || provider === 'azure-devops' || provider === 'azure_devops' || provider === 'az') {
      const result = spawnSync('az', ['repos', 'pr', 'show', '--id', num, '--output', 'json'], { cwd: config.root, encoding: 'utf8' });
      if (result.error || result.status !== 0 || !String(result.stdout || '').trim()) return null;
      const parsed = JSON.parse(String(result.stdout).trim());
      if (!parsed || typeof parsed !== 'object') return null;
      const status = String(parsed.status || '').trim().toLowerCase();
      if (!status) return null;
      const state = status === 'completed' ? 'MERGED'
        : status === 'active' || status === 'draft' ? 'OPEN'
        : status === 'abandoned' ? 'CLOSED'
        : normalizePrState(status);
      if (!state) return null;
      const observed = { number: parsed.pullRequestId ?? parsed.id ?? Number(num), state, merged: state === 'MERGED' };
      const url = parsed.url || parsed.webUrl;
      if (url) observed.url = url;
      return observed;
    }
  } catch (e) {
    return null;
  }
  return null;
}

// Spec 00109 (RETRO-003): on awaiting-merge reconciliation, discharge the
// same source-issue closure sdw-ship-pr records: MERGED closes the spec's
// tracker item once with a delivery reference, anything else records the
// exact skipped fallback on the item. Batch reconciliation is synchronous,
// so this shells out to the same SCM CLIs readScmPullRequestState queries
// (gh / az) instead of the async provider contract.
function closureProviderLabel(name) {
  const norm = String(name || '').trim().toLowerCase();
  if (norm === 'github' || norm === 'gh') return 'github';
  if (norm === 'ado' || norm === 'azure-devops' || norm === 'azure_devops' || norm === 'az') return 'ado';
  return null;
}

const BATCH_CLOSURE_MISSING_RE = /could not resolve|not found|does not exist/i;

function batchFrontmatterValue(content, key) {
  const match = String(content || '').match(new RegExp(`^${key}:\\s*(.*)$`, 'm'));
  if (!match) return null;
  const raw = match[1].trim().replace(/^["']|["']$/g, '');
  return raw && raw !== 'null' && raw !== '~' ? raw : null;
}

function resolveBatchIssueLink(config, item, state) {
  const candidates = [
    state && state.issueLink,
    item && item.issueLink
  ].filter(candidate => candidate && typeof candidate === 'object');
  for (const candidate of candidates) {
    if (candidate.sourceIssue || candidate.id || candidate.provider || candidate.source) {
      return {
        id: candidate.id || null,
        provider: candidate.provider || candidate.source || null,
        sourceIssue: candidate.sourceIssue || null,
        sourceRepo: candidate.sourceRepo || null
      };
    }
  }
  try {
    if (item && item.spec) {
      const specPath = resolveSpec(item.spec, config);
      if (specPath && fs.existsSync(specPath)) {
        const content = fs.readFileSync(specPath, 'utf8').split(/\r?\n/).slice(0, 25).join('\n');
        return {
          id: batchFrontmatterValue(content, 'id'),
          provider: batchFrontmatterValue(content, 'source'),
          sourceIssue: batchFrontmatterValue(content, 'sourceIssue'),
          sourceRepo: batchFrontmatterValue(content, 'sourceRepo')
        };
      }
    }
  } catch (e) {}
  return {};
}

function runScmCli(config, args) {
  const result = spawnSync(args[0], args.slice(1), { cwd: config.root, encoding: 'utf8' });
  const text = String(result.stderr || '').trim()
    || String(result.stdout || '').trim()
    || (result.error ? result.error.message : '');
  return { ok: !result.error && result.status === 0, stdout: String(result.stdout || ''), text };
}

function reconcileBatchIssueClosure({ config, item, state, merged, prNumber, prUrl }) {
  const rawPrNumber = prNumber !== null && prNumber !== undefined
    ? prNumber
    : (prNumberOf(item) ?? prNumberOf(state));
  const prNum = rawPrNumber !== null && rawPrNumber !== undefined && /^\d+$/.test(String(rawPrNumber).trim())
    ? Number(String(rawPrNumber).trim())
    : (rawPrNumber ?? null);
  const record = (status, issueId, provider, reason) => ({ status, issueId, provider, prNumber: prNum, reason });
  try {
    const link = resolveBatchIssueLink(config, item, state);
    const rawIssueId = link.sourceIssue || link.id;
    const issueId = rawIssueId && /^\d+$/.test(String(rawIssueId).trim()) ? String(rawIssueId).trim() : null;
    const linkProviderRaw = link.provider || link.source || null;
    const trackerProvider = linkProviderRaw
      ? closureProviderLabel(linkProviderRaw)
      : closureProviderLabel(config && config.scmProvider);
    if (!issueId || !trackerProvider) {
      return record('skipped', null, null, 'specification has no tracker-backed source issue');
    }
    const providerLabel = trackerProvider;
    if (!merged) {
      return record('skipped', issueId, providerLabel, 'pull request not observed as MERGED');
    }
    const deliveryComment = prUrl ? `Delivered by ${prUrl}` : `Delivered by pull request #${prNum}`;
    const repo = providerLabel === 'github' ? (link.sourceRepo || null) : null;
    // Fetch first so an already-closed or missing item is recorded without
    // issuing a duplicate close mutation.
    if (providerLabel === 'github') {
      const view = runScmCli(config, ['gh', 'issue', 'view', issueId, ...(repo ? ['--repo', repo] : []), '--json', 'number,title,body,url,state,labels']);
      if (!view.ok) {
        if (BATCH_CLOSURE_MISSING_RE.test(view.text)) return record('missing', issueId, providerLabel, view.text);
      } else {
        try {
          const parsed = JSON.parse(view.stdout);
          if (String(parsed.state || '').trim().toUpperCase() === 'CLOSED') {
            return record('already_closed', issueId, providerLabel, null);
          }
        } catch (e) {}
      }
      const close = runScmCli(config, ['gh', 'issue', 'close', issueId, ...(repo ? ['--repo', repo] : []), '--comment', deliveryComment]);
      if (!close.ok) {
        return record(BATCH_CLOSURE_MISSING_RE.test(close.text) ? 'missing' : 'failed', issueId, providerLabel, close.text || 'GitHub closeIssue failed');
      }
      return record('closed', issueId, providerLabel, null);
    }
    if (providerLabel === 'ado') {
      const view = runScmCli(config, ['az', 'boards', 'work-item', 'show', '--id', issueId, '--output', 'json']);
      if (!view.ok) {
        if (BATCH_CLOSURE_MISSING_RE.test(view.text)) return record('missing', issueId, providerLabel, view.text);
      } else {
        try {
          const parsed = JSON.parse(view.stdout);
          const fields = (parsed && parsed.fields) || {};
          if (String(fields['System.State'] || '').trim().toLowerCase() === 'closed') {
            return record('already_closed', issueId, providerLabel, null);
          }
        } catch (e) {}
      }
      const close = runScmCli(config, ['az', 'boards', 'work-item', 'update', '--id', issueId, '--state', 'Closed', '--discussion', deliveryComment]);
      if (!close.ok) {
        return record(BATCH_CLOSURE_MISSING_RE.test(close.text) ? 'missing' : 'failed', issueId, providerLabel, close.text || 'Azure DevOps closeIssue failed');
      }
      return record('closed', issueId, providerLabel, null);
    }
    return record('failed', issueId, providerLabel, `closeIssue is not available for provider "${providerLabel}"`);
  } catch (err) {
    return record('failed', null, null, err && err.message ? err.message : String(err));
  }
}

function blockingReasons({ observed, state } = {}) {
  const reasons = [];
  const push = value => {
    if (typeof value !== 'string' || !value.trim()) return;
    const reason = value.trim();
    if (!reasons.includes(reason)) reasons.push(reason);
  };
  const collect = source => {
    if (!source || typeof source !== 'object') return;
    push(source.blockingReason);
    const failing = source.failingChecks ?? source.failingRequiredChecks ?? source.failedChecks;
    if (Array.isArray(failing) && failing.length > 0) push(`failing required checks: ${failing.join(', ')}`);
    else if (typeof failing === 'string' && failing.trim()) push(`failing required checks: ${failing.trim()}`);
    const threads = source.activeThreads ?? source.unresolvedThreads ?? source.blockingThreads ?? source.openThreads;
    if (typeof threads === 'number' && threads > 0) push(`unresolved blocking review threads: ${threads}`);
    else if (typeof threads === 'string' && threads.trim() && threads !== '0') push(`unresolved blocking review threads: ${threads.trim()}`);
    if (source.passing === false && !failing) push('failing required checks');
  };
  const collectMerge = merge => {
    if (!merge || typeof merge !== 'object') return;
    if (merge.ok === false) push(merge.reason || merge.error || 'merge refused');
    else if (merge.requested === true && merge.ok !== true) push(merge.reason || merge.error);
  };
  collect(observed);
  collect(state && state.reviewConvergence);
  collect(observed && observed.reviewConvergence);
  collectMerge(observed && observed.merge);
  collectMerge(state && state.merge);
  // An observed object may itself be the merge record.
  if (observed && (observed.requested !== undefined || observed.ok !== undefined)) collectMerge(observed);
  push(observed && observed.reason);
  const stateValue = normalizePrState((observed && observed.state) || (state && state.pullRequest && state.pullRequest.state));
  const number = prNumberOf(observed) ?? prNumberOf(state);
  if (stateValue && !RECOGNIZED_PR_STATES.has(stateValue)) {
    push(`unrecognized pull request state: ${stateValue}`);
  } else if (stateValue === 'CLOSED') {
    push(`pull request${number !== null && number !== undefined ? ` #${number}` : ''} is CLOSED without merging`);
  }
  return reasons;
}

function runGit(config, args) {
  const result = spawnSync('git', args, { cwd: config.root, encoding: 'utf8' });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: String(result.stdout || '').trim(),
    stderr: String(result.stderr || '').trim(),
    error: result.error || null
  };
}

function verifyCommit(config, ref) {
  const result = runGit(config, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return result.ok ? result.stdout : null;
}

// Harness fingerprint at delegation time (spec 00113 AC1): a digest of the
// tree/blob ids of the harness surface at HEAD. No HEAD (non-git workspace)
// yields the exact fallback digest null, never a fabricated digest.
function harnessSnapshot(config) {
  const head = verifyCommit(config, 'HEAD');
  if (!head) return { head: null, digest: null };
  const parts = HARNESS_PATHS.map(surface => {
    const result = runGit(config, ['rev-parse', '--verify', '--quiet', `HEAD:${surface}`]);
    return `${surface}:${result.ok ? result.stdout : 'missing'}`;
  });
  const digest = crypto.createHash('sha256').update(parts.join('\n')).digest('hex');
  return { head, digest };
}

function harnessChangedFiles(config, fromHead, toHead) {
  if (!fromHead || !toHead || fromHead === toHead) return [];
  const result = runGit(config, ['diff', '--name-only', fromHead, toHead, '--', ...HARNESS_PATHS]);
  if (!result.ok || !result.stdout) return [];
  return result.stdout.split('\n').map(line => line.trim()).filter(Boolean);
}

// Record this item's delegation fingerprint before it is delegated, and
// detect a harness change against the most recent prior delegation (spec
// 00113 AC2/AC3). Detection fires only when that prior item completed: a
// failed predecessor becomes the new baseline silently, and a legacy item
// with no recorded digest never fabricates one (no notice without a prior
// digest). Items already delegated (paused/resumed) keep their digest and
// reload record verbatim, so the notice fires exactly once per crossing.
function recordHarnessAtDelegation({ config, manifest, item, index, options }) {
  if (!item || item.harnessDigest !== undefined) return false;
  const snapshot = harnessSnapshot(config);
  item.harnessDigest = snapshot.digest;
  item.harnessHead = snapshot.head;
  let previous = null;
  for (let j = index - 1; j >= 0; j -= 1) {
    const candidate = manifest.queue[j];
    if (candidate && candidate.harnessDigest !== undefined) { previous = candidate; break; }
  }
  if (previous
    && previous.status === 'completed'
    && typeof previous.harnessDigest === 'string'
    && typeof snapshot.digest === 'string'
    && previous.harnessDigest !== snapshot.digest
    && previous.harnessHead
    && snapshot.head) {
    const changedFiles = harnessChangedFiles(config, previous.harnessHead, snapshot.head);
    if (changedFiles.length > 0) {
      item.harnessReload = { previousSlug: previous.slug, changedFiles, atHead: snapshot.head };
      say(options, `[sdw-batch] Harness changed by ${previous.slug}: reload before next delegation: ${changedFiles.join(', ')}`);
    }
  }
  return true;
}

// Fast-forward the work branch to the integration branch tip so the next
// feature branch starts from a base containing every merged queue item.
// A non-git workspace (or a missing branch) is skipped, never a halt; a
// divergent work branch in a real repository refuses the fast-forward.
function syncWorkBranchAfterMerge(config, { item, state, options } = {}) {
  const branching = (config && config.branching) || {};
  const syncState = (state && state.branchingSync) || (item && item.branchingSync) || {};
  const pr = pullRequestOf(state) || pullRequestOf(item) || {};
  const workBranch = syncState.workBranch || branching.workBranch || 'develop';
  const integrationBranch = syncState.integrationBranch || branching.integrationBranch || pr.base || workBranch;
  if (branching.syncWorkBranchAfterMerge === false || (options && options.syncWorkBranchAfterMerge === false)) {
    return { status: 'skipped', reason: 'syncWorkBranchAfterMerge is disabled', workBranch, integrationBranch };
  }
  if (!config || !config.root) return { status: 'skipped', reason: 'no project root', workBranch, integrationBranch };
  if (!runGit(config, ['rev-parse', '--git-dir']).ok) {
    return { status: 'skipped', reason: 'not a git repository', workBranch, integrationBranch };
  }
  if (runGit(config, ['remote', 'get-url', 'origin']).ok) {
    // Fetch with an explicit destination refspec: a bare branch-name fetch
    // only updates FETCH_HEAD, leaving origin/<integrationBranch> stale, and
    // preferring that stale ref below would declare the work branch synced
    // to a tip that does not contain the merged queue item (AC3).
    const fetched = runGit(config, ['fetch', '-q', 'origin', `+refs/heads/${integrationBranch}:refs/remotes/origin/${integrationBranch}`]);
    if (!fetched.ok) {
      return {
        status: 'failed',
        workBranch,
        integrationBranch,
        reason: `cannot fetch integration branch "${integrationBranch}" from origin: ${fetched.stderr || fetched.stdout || 'git fetch failed'}`
      };
    }
  }
  let targetRef = null;
  let targetSha = null;
  for (const candidate of [`origin/${integrationBranch}`, integrationBranch]) {
    const sha = verifyCommit(config, candidate);
    if (sha) { targetRef = candidate; targetSha = sha; break; }
  }
  if (!targetSha) {
    return { status: 'skipped', reason: `integration branch "${integrationBranch}" not found`, workBranch, integrationBranch };
  }
  const workRef = `refs/heads/${workBranch}`;
  const workSha = verifyCommit(config, workRef);
  if (!workSha) {
    return { status: 'skipped', reason: `work branch "${workBranch}" not found locally`, workBranch, integrationBranch };
  }
  if (workSha === targetSha) {
    return { status: 'synced', workBranch, integrationBranch, sha: workSha, target: targetSha };
  }
  const ancestor = runGit(config, ['merge-base', '--is-ancestor', workRef, targetRef]);
  if (!ancestor.ok) {
    return {
      status: 'failed',
      workBranch,
      integrationBranch,
      target: targetSha,
      reason: `cannot fast-forward work branch "${workBranch}" to synchronized "${integrationBranch}" tip ${targetSha}: the work branch has diverged (divergent branch "${workBranch}")`
    };
  }
  // Never switch branches to sync: with a dirty tree a checkout could
  // carry unowned modifications onto the work branch (and would strand
  // the operator there). A dirty tree blocks the sync outright; a clean
  // tree fast-forwards by ref only, unless the work branch is already
  // checked out, where a fast-forward merge updates the tree in place.
  const dirty = runGit(config, ['status', '--porcelain']).stdout;
  const currentBranch = runGit(config, ['branch', '--show-current']).stdout;
  let syncResult;
  if (dirty) {
    syncResult = { ok: false, stdout: '', stderr: 'working tree is dirty; refusing to switch branches' };
  } else if (currentBranch === workBranch) {
    syncResult = runGit(config, ['merge', '--ff-only', targetRef]);
  } else {
    syncResult = runGit(config, ['update-ref', workRef, targetSha]);
  }
  if (!syncResult.ok) {
    return {
      status: 'failed',
      workBranch,
      integrationBranch,
      target: targetSha,
      reason: `cannot fast-forward work branch "${workBranch}" to synchronized "${integrationBranch}" tip ${targetSha}: ${syncResult.stderr || syncResult.stdout || 'git merge --ff-only failed'}`
    };
  }
  return {
    status: 'synced',
    workBranch,
    integrationBranch,
    sha: verifyCommit(config, workRef) || targetSha,
    target: targetSha
  };
}

// Reconcile one awaiting_merge item against the observed pull-request state.
// The injected observer seam wins when it reports a state, otherwise the
// configured SCM provider is queried live; the recorded run state is the
// fallback when neither reports. Failing checks, blocking threads, a refused
// merge, a closed or unrecognized state keep the item awaiting with a reason.
function reconcileAwaitingMerge({ config, options, item, state }) {
  const prNumber = prNumberOf(item) ?? prNumberOf(state);
  const observed = observePullRequest(options, item, state) || readScmPullRequestState(config, prNumber);
  if (state) recordPullRequest(item, state);
  if (observed) recordPullRequest(item, observed);
  const mergeObject = state && state.merge ? state.merge : null;
  if (mergeObject) item.merge = mergeObject;
  const authoritative = [observed, state && state.pullRequest, item.pullRequest]
    .find(candidate => candidate && (candidate.state !== undefined || candidate.merged !== undefined || candidate.prMerged !== undefined));
  const merged = authoritative ? isMergedPr(authoritative) : false;
  const reasons = blockingReasons({ observed, state });
  return { merged, observed: observed || null, reasons, prNumber: prNumberOf(observed) ?? prNumberOf(state) ?? prNumberOf(item) };
}

function applyRunState(item, state) {
  if (!state) return;
  item.runId = state.runId || item.runId;
  item.branch = state.branch || item.branch || null;
  item.deliveryCommit = state.deliveryCommit || item.deliveryCommit || null;
  recordPullRequest(item, state);
  if (state.merge) item.merge = state.merge;
  if (state.reviewConvergence) item.reviewConvergence = state.reviewConvergence;
  if (state.branchingSync) item.branchingSync = state.branchingSync;
}

// Best-effort human transition render (AC9/AC10): format and emit are
// guarded together, suppressed under --json, and rendered only from the
// in-memory manifest, so a throwing render never changes the outcome.
function renderQueueTable(manifest, options) {
  if (options && options.json) return;
  try {
    console.log(formatStatus(manifest));
  } catch (e) {
    // A failed render must never halt or alter the queue.
  }
}

function hasLaterOpenItem(manifest, index) {
  return manifest.queue.slice(index + 1).some(item => item.status !== 'completed' && item.status !== 'already_implemented');
}

function printSummary(manifest, options = {}) {
  if (options.json) {
    process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
    return;
  }
  renderQueueTable(manifest, options);
  // Follow-up outcomes stay visible: queued specs and creation failures are
  // the operator's only signal that the retrospective changed the queue.
  const followUps = manifest.queue.filter(item => {
    const followUp = item.retroFollowUp;
    if (!followUp) return false;
    return followUp.status === 'queued'
      || followUp.status === 'recorded'
      || (Array.isArray(followUp.failures) && followUp.failures.length > 0);
  });
  if (followUps.length > 0) {
    console.log('------------------------------------------------------------');
    console.log('Retro Follow-Ups');
    followUps.forEach(item => {
      const followUp = item.retroFollowUp;
      const breakdown = Object.entries(followUp.bySeverity || {})
        .map(([severity, count]) => `${severity}: ${count}`)
        .join(', ');
      const candidateLabel = `candidates: ${followUp.candidates || 0}${breakdown ? ` (${breakdown})` : ''}`;
      const queuedCount = Array.isArray(followUp.queued) ? followUp.queued.length : 0;
      console.log(`${String(item.slug || item.spec).padEnd(30).slice(0, 30)} | ${String(followUp.status).padEnd(10)} | ${candidateLabel}, queued: ${queuedCount}`);
      (followUp.queued || []).forEach(entry => console.log(`  + ${entry.spec}`));
      (followUp.failures || []).forEach(failure => console.log(`  ! ${failure.candidateId || 'candidate'}: ${failure.error}`));
    });
  }
}

// Spec 00163 AC2/AC3: terminal transitions stamp the wall-clock end through
// the existing save path only when a start stamp exists. An existing end is
// kept until re-delegation clears it.
function stampItemEndedAt(item) {
  if (item && item.startedAt && !item.endedAt) item.endedAt = new Date(Date.now()).toISOString();
}

function stampManifestEndedAt(manifest) {
  if (manifest && !manifest.endedAt) manifest.endedAt = new Date(Date.now()).toISOString();
}

function finishFailure(manifest, config, item, exitCode, message, options, continueOnError) {
  item.status = 'failed';
  item.error = message || `sdw-run exited with code ${exitCode}`;
  stampItemEndedAt(item);
  saveManifest(config, manifest);
  if (!continueOnError) {
    manifest.status = 'halted';
    saveManifest(config, manifest);
    console.error(`\n[sdw-batch] Halting queue on failure: "${item.slug}". Remaining ${manifest.total - item.index - 1} specification(s) pending.`);
    printSummary(manifest, options);
    // Batch exit codes stay unambiguous: 0 completed, 1 failure, 4/5 pause,
    // 6 reserved for the run-level already-implemented skip-and-continue.
    return 1;
  }
  say(options, `[sdw-batch] "${item.slug}" failed; continuing queue (--continue-on-error).`);
  if (hasLaterOpenItem(manifest, manifest.queue.indexOf(item))) renderQueueTable(manifest, options);
  return null;
}

function executeQueue(manifest, config, options) {
  let anyFailed = false;
  const continueOnError = options.continueOnError !== undefined
    ? Boolean(options.continueOnError)
    : Boolean(manifest.policy.continueOnError);
  const syncIndex = options.noSync !== undefined
    ? !options.noSync
    : manifest.policy.syncIndex !== false;
  const implemented = implementedStatuses(config);

  for (let i = manifest.currentIndex; i < manifest.queue.length; i += 1) {
    const item = manifest.queue[i];
    if (item.status === 'completed') {
      say(options, `[sdw-batch] Skipping completed specification [${item.index + 1}/${manifest.total}]: ${item.slug}`);
      continue;
    }
    // An awaiting_merge item is reconciled against the observed pull-request
    // state before anything else: a MERGED observation clears it without
    // re-executing its run, anything else keeps the queue paused and named.
    if (item.status === 'awaiting_merge') {
      manifest.currentIndex = i;
      const awaitingState = readRunState(config, item.runId);
      if (awaitingState) applyRunState(item, awaitingState);
      const recon = reconcileAwaitingMerge({ config, options, item, state: awaitingState });
      const prLabel = recon.prNumber !== null && recon.prNumber !== undefined ? `#${recon.prNumber}` : 'unknown';
      if (!resolveAutoMerge(config, options, manifest)) {
        item.status = 'completed';
        item.error = null;
        item.blockingReason = null;
        stampItemEndedAt(item);
        applyRetroFollowUp({ config, manifest, item, options, deps: options._retroDeps });
        // autoMerge off advances without waiting, but an already-observed
        // MERGED pull request still discharges the source-issue closure;
        // anything else records the exact skipped fallback.
        item.issueClosure = reconcileBatchIssueClosure({
          config,
          item,
          state: awaitingState,
          merged: recon.merged,
          prNumber: recon.prNumber,
          prUrl: (item.pullRequest && item.pullRequest.url) || null
        });
        say(options, `[sdw-batch] "${item.slug}" advanced on run completion for pull request ${prLabel} (autoMerge disabled).`);
        saveManifest(config, manifest);
        if (hasLaterOpenItem(manifest, i)) renderQueueTable(manifest, options);
        if (syncIndex) triggerSpecSync(config);
        continue;
      }
      if (!recon.merged) {
        const reasonText = recon.reasons.length > 0
          ? recon.reasons.join('; ')
          : `pull request ${prLabel} is not merged`;
        item.status = 'awaiting_merge';
        item.blockingReason = reasonText;
        item.error = reasonText;
        item.issueClosure = reconcileBatchIssueClosure({
          config,
          item,
          state: awaitingState,
          merged: false,
          prNumber: recon.prNumber,
          prUrl: (item.pullRequest && item.pullRequest.url) || null
        });
        manifest.status = 'paused';
        saveManifest(config, manifest);
        say(options, `[sdw-batch] "${item.slug}" remains awaiting_merge for pull request ${prLabel}: ${reasonText}.`);
        say(options, `[sdw-batch] The queue is paused; the next specification is not delegated. Merge pull request ${prLabel} and resume with: sdw-batch resume ${manifest.batchId}`);
        printSummary(manifest, options);
        return 1;
      }
      const sync = syncWorkBranchAfterMerge(config, { item, state: awaitingState, options });
      item.workBranchSync = sync;
      // Follow-ups queued in this pass count as next items, so run retro
      // before the has-next check; sync stays first because creating
      // follow-up specs would dirty the tree and spuriously fail it.
      // Candidate-id checkpointing keeps a resume after the pause below
      // from re-creating them.
      applyRetroFollowUp({ config, manifest, item, options, deps: options._retroDeps });
      const hasNextItem = manifest.queue.slice(i + 1).some(next => next.status !== 'completed' && next.status !== 'already_implemented');
      if (sync.status === 'failed' && hasNextItem) {
        item.status = 'awaiting_merge';
        item.blockingReason = sync.reason;
        item.error = sync.reason;
        // The merge is already observed, so the closure is not held hostage
        // to the work-branch sync that paused the queue.
        item.issueClosure = reconcileBatchIssueClosure({
          config,
          item,
          state: awaitingState,
          merged: true,
          prNumber: recon.prNumber,
          prUrl: (item.pullRequest && item.pullRequest.url) || null
        });
        manifest.status = 'paused';
        saveManifest(config, manifest);
        say(options, `[sdw-batch] "${item.slug}" remains awaiting_merge for pull request ${prLabel}: ${sync.reason}.`);
        say(options, `[sdw-batch] The queue is paused; the next specification is not delegated. Resume with: sdw-batch resume ${manifest.batchId}`);
        printSummary(manifest, options);
        return 1;
      }
      item.issueClosure = reconcileBatchIssueClosure({
        config,
        item,
        state: awaitingState,
        merged: true,
        prNumber: recon.prNumber,
        prUrl: (item.pullRequest && item.pullRequest.url) || null
      });
      if (sync.sha) item.syncedWorkBranchTip = sync.sha;
      item.status = 'completed';
      item.error = null;
      item.blockingReason = null;
      stampItemEndedAt(item);
      say(options, `[sdw-batch] Pull request ${prLabel} for "${item.slug}" is MERGED; cleared awaiting_merge without re-executing its run${sync.status === 'synced' ? ` and synchronized work branch "${sync.workBranch}" to ${sync.sha}` : ''}.`);
      saveManifest(config, manifest);
      if (hasLaterOpenItem(manifest, i)) renderQueueTable(manifest, options);
      if (syncIndex) triggerSpecSync(config);
      continue;
    }
    // Re-check the registry per item so a spec completed since the manifest was
    // created is never implemented twice, including on resume. A recorded run
    // reconciles first (RETRO-001): Step 6 writes the registry `completed`
    // before Step 8, so a paused/in-progress run must delegate `sdw-run resume`,
    // a completed run must reconcile, and a failed run must be delegated again
    // with its recorded runId rather than masked as `already_implemented`.
    // The registry skip applies only to items with no open run.
    const priorRunState = readRunState(config, item.runId);
    const openRunStatuses = ['paused', 'in_progress', 'completed', 'failed'];
    const hasOpenRun = Boolean(item.runId) && (
      (priorRunState && openRunStatuses.includes(priorRunState.status))
      || ['in_progress', 'awaiting_implementation', 'awaiting_judgment', 'failed'].includes(item.status)
    );
    if (!hasOpenRun && item.status !== 'already_implemented' && implemented.has(item.slug)) {
      item.status = 'already_implemented';
      item.skipReason = `already implemented (index.specs.md status: ${implemented.get(item.slug)})`;
      stampItemEndedAt(item);
      saveManifest(config, manifest);
    }
    if (item.status === 'already_implemented') {
      if (!hasOpenRun) {
        stampItemEndedAt(item);
        saveManifest(config, manifest);
        say(options, `[sdw-batch] Skipping already-implemented specification [${item.index + 1}/${manifest.total}]: ${item.slug} (${item.skipReason})`);
        if (hasLaterOpenItem(manifest, i)) renderQueueTable(manifest, options);
        continue;
      }
      item.skipReason = null;
    }

    manifest.currentIndex = i;
    item.status = 'in_progress';
    saveManifest(config, manifest);

    say(options, `\n[sdw-batch] [${item.index + 1}/${manifest.total}] Delegating ${item.slug} to sdw-run (single run)`);
    const started = Date.now();
    const prior = readRunState(config, item.runId);
    // Spec 00143: a failed turbo run resumes under its lock (`sdw-run resume`);
    // a failed full-mode run keeps the fresh-`run` re-delegation with its runId.
    const resumable = prior && (prior.status === 'paused' || prior.status === 'in_progress'
      || (prior.status === 'failed' && prior.mode === 'turbo'));
    let exitCode = 0;
    let failureMessage = null;

    if (prior && prior.status === 'completed') {
      say(options, `[sdw-batch] Run "${item.runId}" already completed; reconciling queue item.`);
      applyRunState(item, prior);
    } else {
      const runId = item.runId || generateRunId(item.slug);
      item.runId = runId;
      // Turbo decision (spec 00142): computed once per item from the manifest
      // snapshot and persisted before delegation; resume reuses it verbatim.
      let turboDecision = item.modeDecision || null;
      const turboDecisionNew = !turboDecision;
      if (!turboDecision) {
        turboDecision = resolveBatchTurboDecision({ config, manifest, item });
        item.modeDecision = turboDecision;
      }
      if (turboDecision.mode === 'turbo') {
        say(options, `[sdw-batch] Turbo decision for "${item.slug}": ${turboDecision.basis} (ACs ${turboDecision.acCount}, target files ${turboDecision.targetFileCount})`);
      }
      // Spec 00163 AC6: stamp the item start once at its first delegation
      // (a resumed or legacy unstamped item keeps/gets exactly one stamp)
      // and clear any prior end so a re-delegated item shows running.
      const timingStamped = !item.startedAt || Boolean(item.endedAt);
      if (!item.startedAt) item.startedAt = new Date(started).toISOString();
      item.endedAt = null;
      // The digest and any reload record must be persisted before the
      // delegation happens (spec 00113 AC1-AC3); a resumed item keeps the
      // record it was first delegated with.
      if (recordHarnessAtDelegation({ config, manifest, item, index: i, options }) || turboDecisionNew || timingStamped) {
        saveManifest(config, manifest);
      }
      const turboLimits = guardrailLimitsFromPolicy(manifest.policy);
      try {
        exitCode = options._invoke
          ? options._invoke({ config, runId, specPath: item.spec, resume: Boolean(resumable), runState: prior, harnessReload: item.harnessReload, turboDecision, turboLimits })
          : invokeOrchestrator({ config, runId, specPath: item.spec, resume: Boolean(resumable), harnessReload: item.harnessReload, turboDecision, turboLimits });
      } catch (err) {
        exitCode = 1;
        failureMessage = err.message;
      }
      applyRunState(item, readRunState(config, item.runId));
      const postTurboState = readRunState(config, item.runId);
      if (postTurboState && postTurboState.turboFallback && item.modeDecision && item.modeDecision.basis === 'config-auto') {
        item.modeDecision = { ...item.modeDecision, mode: 'full', basis: 'auto-fallback', acCount: postTurboState.turboFallback.acCount, targetFileCount: postTurboState.turboFallback.targetFileCount };
        saveManifest(config, manifest);
      } else if (postTurboState && postTurboState.mode === 'turbo' && item.modeDecision
        && postTurboState.steps && postTurboState.steps[3] && postTurboState.steps[3].output
        && typeof postTurboState.steps[3].output.acCount === 'number') {
        item.modeDecision = { ...item.modeDecision, acCount: postTurboState.steps[3].output.acCount, targetFileCount: postTurboState.steps[3].output.targetFileCount };
        saveManifest(config, manifest);
      }
    }

    item.durationMs = (item.durationMs || 0) + (Date.now() - started);

    if (exitCode === 0) {
      const finalState = readRunState(config, item.runId);
      if (!finalState || finalState.status !== 'completed') {
        anyFailed = true;
        const halt = finishFailure(manifest, config, item, 1, `Run "${item.runId}" exited 0 without completing`, options, continueOnError);
        if (halt !== null) return halt;
        continue;
      }
      applyRunState(item, finalState);
      // Record the pull request state on every completing item (AC5), with
      // or without autoMerge: sdw-ship-pr records the pull request without
      // a state, so a PR whose recorded facts carry no state/merged is
      // observed live (the injected seam first, then the configured SCM
      // provider) and recorded on the item for summary/status; with no
      // observation available the recorded merge outcome decides MERGED
      // vs OPEN. A recorded state/merged is kept as-is (fast path).
      let effectivePr = finalState.pullRequest || null;
      let liveObserved = null;
      if (effectivePr) {
        const hasRecordedState = effectivePr.state !== undefined
          || effectivePr.merged !== undefined || effectivePr.prMerged !== undefined;
        liveObserved = observePullRequest(options, item, finalState);
        if (!liveObserved && !hasRecordedState) {
          liveObserved = readScmPullRequestState(config, prNumberOf(effectivePr));
        }
        if (liveObserved) {
          effectivePr = { ...effectivePr, ...liveObserved };
          recordPullRequest(item, liveObserved);
        } else if (!hasRecordedState) {
          const fallbackState = finalState.merge && finalState.merge.ok === true ? 'MERGED' : 'OPEN';
          effectivePr = { ...effectivePr, state: fallbackState };
          recordPullRequest(item, effectivePr);
        }
      }
      // With autoMerge enabled an open pull request is not completion: the
      // item pauses as awaiting_merge until resume observes MERGED. A PR
      // already merged at completion advances, after the work-branch sync.
      let retroApplied = false;
      if (resolveAutoMerge(config, options, manifest)) {
        const openPr = effectivePr && !isMergedPr(effectivePr) ? effectivePr : null;
        if (openPr) {
          const reasons = blockingReasons({ observed: liveObserved, state: finalState });
          const reasonText = reasons.length > 0
            ? reasons.join('; ')
            : `pull request #${openPr.number ?? ''} is not merged`;
          item.status = 'awaiting_merge';
          item.blockingReason = reasonText;
          item.error = reasonText;
          item.issueClosure = reconcileBatchIssueClosure({
            config,
            item,
            state: finalState,
            merged: false,
            prNumber: prNumberOf(openPr),
            prUrl: openPr.url || (item.pullRequest && item.pullRequest.url) || null
          });
          manifest.status = 'paused';
          saveManifest(config, manifest);
          say(options, `[sdw-batch] "${item.slug}" completed with open pull request #${openPr.number ?? ''} (${normalizePrState(openPr.state) || 'OPEN'}): ${reasonText}.`);
          say(options, `[sdw-batch] Recording awaiting_merge and pausing the queue; the next specification is not delegated. Merge pull request #${openPr.number ?? ''} and resume with: sdw-batch resume ${manifest.batchId}`);
          printSummary(manifest, options);
          return 1;
        }
        if (effectivePr && isMergedPr(effectivePr)) {
          const sync = syncWorkBranchAfterMerge(config, { item, state: finalState, options });
          // Follow-ups queued in this pass count as next items, so run
          // retro before the has-next check; sync stays first because
          // creating follow-up specs would dirty the tree and spuriously
          // fail it. Candidate-id checkpointing keeps a resume after the
          // pause below from re-creating them.
          applyRetroFollowUp({ config, manifest, item, options, deps: options._retroDeps });
          retroApplied = true;
          const hasNextItem = manifest.queue.slice(i + 1).some(next => next.status !== 'completed' && next.status !== 'already_implemented');
          if (sync.status === 'failed' && hasNextItem) {
            item.status = 'awaiting_merge';
            item.blockingReason = sync.reason;
            item.error = sync.reason;
            item.workBranchSync = sync;
            // Observed MERGED: discharge the closure before the sync pause,
            // not only when a later resume finally syncs and completes.
            item.issueClosure = reconcileBatchIssueClosure({
              config,
              item,
              state: finalState,
              merged: true,
              prNumber: prNumberOf(effectivePr),
              prUrl: effectivePr.url || (item.pullRequest && item.pullRequest.url) || null
            });
            manifest.status = 'paused';
            saveManifest(config, manifest);
            say(options, `[sdw-batch] "${item.slug}" remains awaiting_merge for pull request #${prNumberOf(effectivePr) ?? ''}: ${sync.reason}.`);
            say(options, `[sdw-batch] The queue is paused; the next specification is not delegated. Resume with: sdw-batch resume ${manifest.batchId}`);
            printSummary(manifest, options);
            return 1;
          }
          item.workBranchSync = sync;
          if (sync.sha) item.syncedWorkBranchTip = sync.sha;
        }
      }
      // A freshly completed item discharges the same closure: an observed
      // MERGED pull request closes its source issue here (idempotent when
      // sdw-ship-pr already closed it during the run), an open or unmerged
      // one records the exact skipped fallback. No pull request, no record.
      if (effectivePr && prNumberOf(effectivePr) !== null && prNumberOf(effectivePr) !== undefined) {
        item.issueClosure = reconcileBatchIssueClosure({
          config,
          item,
          state: finalState,
          merged: isMergedPr(effectivePr),
          prNumber: prNumberOf(effectivePr),
          prUrl: effectivePr.url || (item.pullRequest && item.pullRequest.url) || null
        });
      }
      item.status = 'completed';
      item.error = null;
      item.blockingReason = null;
      stampItemEndedAt(item);
      if (!retroApplied) applyRetroFollowUp({ config, manifest, item, options, deps: options._retroDeps });
      const followUp = item.retroFollowUp || {};
      const queued = Array.isArray(followUp.queued) ? followUp.queued.length : 0;
      const failures = Array.isArray(followUp.failures) ? followUp.failures.length : 0;
      if (queued > 0) {
        say(options, `[sdw-batch] Queued ${queued} retro follow-up specification(s) after the remaining items.`);
      }
      if (failures > 0) {
        say(options, `[sdw-batch] ${failures} retro follow-up specification(s) failed; see the summary.`);
      }
      say(options, `[sdw-batch] "${item.slug}" completed in ${(item.durationMs / 1000).toFixed(1)}s.`);
      saveManifest(config, manifest);
      if (hasLaterOpenItem(manifest, i)) renderQueueTable(manifest, options);
      if (syncIndex) triggerSpecSync(config);
    } else if (exitCode === ALREADY_IMPLEMENTED_EXIT) {
      const delivering = findDeliveringSpec(config, item);
      item.status = 'already_implemented';
      item.skipReason = `already implemented by ${delivering.specSlug}${delivering.runId ? ` (run ${delivering.runId})` : ''}`;
      item.error = null;
      item.blockingReason = null;
      stampItemEndedAt(item);
      saveManifest(config, manifest);
      say(options, `[sdw-batch] Skipping already-implemented specification [${item.index + 1}/${manifest.total}]: ${item.slug} (${item.skipReason})`);
      if (hasLaterOpenItem(manifest, i)) renderQueueTable(manifest, options);
    } else if (PAUSE_STATUS[exitCode]) {
      item.status = PAUSE_STATUS[exitCode];
      item.error = null;
      manifest.status = 'paused';
      saveManifest(config, manifest);
      say(options, `\n[sdw-batch] "${item.slug}" paused with ${item.status} (sdw-run exit code ${exitCode}).`);
      say(options, `[sdw-batch] Continue that run, then resume the queue with: sdw-batch resume ${manifest.batchId}`);
      printSummary(manifest, options);
      return exitCode;
    } else {
      anyFailed = true;
      const halt = finishFailure(manifest, config, item, exitCode, failureMessage, options, continueOnError);
      if (halt !== null) return halt;
    }
  }

  // A resume can begin past items that already failed, so the terminal status is
  // derived from the whole queue, not only from failures observed this pass.
  const stillFailed = manifest.queue.some(item => item.status === 'failed');
  manifest.status = (anyFailed || stillFailed) ? 'completed_with_errors' : 'completed';
  stampManifestEndedAt(manifest);
  saveManifest(config, manifest);
  printSummary(manifest, options);
  return manifest.status === 'completed' ? 0 : 1;
}

function validateSpecs(specs, config) {
  const resolved = [];
  for (const specInput of specs) {
    const specPath = resolveSpec(specInput, config);
    if (!fs.existsSync(specPath) || !fs.statSync(specPath).isFile()) {
      return { valid: false, missing: specInput, resolved: [] };
    }
    resolved.push(specPath);
  }
  return { valid: true, missing: null, resolved };
}

function runBatch(specs, options = {}) {
  const config = loadConfig(options.root);
  if (!specs || specs.length === 0) {
    console.error('Error: No specifications provided.');
    return 1;
  }
  const validation = validateSpecs(specs, config);
  if (!validation.valid) {
    console.error(`Error: Batch pre-flight failed: specification not found: "${validation.missing}"`);
    console.error('Batch rejected before any specification executed.');
    return 1;
  }
  if (options.dryRun) {
    const implemented = implementedStatuses(config);
    console.log(`\n[sdw-batch] Dry-run plan (${validation.resolved.length} specification(s)):`);
    const dryLimits = turboGuardrailLimitsOf(config);
    const dryPolicy = {
      turboBatch: config.turboBatchPresent ? config.turboBatch : 'off',
      turboBatchPresent: Boolean(config.turboBatchPresent),
      turboCli: Boolean(options.turbo),
      acLimit: dryLimits.acLimit,
      targetFileLimit: dryLimits.targetFileLimit
    };
    validation.resolved.forEach((specPath, index) => {
      const slug = inferSlug(specPath);
      const registryStatus = implemented.get(slug);
      const decision = resolveBatchTurboDecision({
        config,
        manifest: { policy: dryPolicy },
        item: { spec: normalizePath(path.relative(config.root, specPath)) }
      });
      const note = registryStatus
        ? ` - skipped: already implemented (${registryStatus})`
        : ` - ${decision.mode} (${decision.basis}, ACs ${decision.acCount}, target files ${decision.targetFileCount})`;
      console.log(`  ${index + 1}. ${slug} (${normalizePath(specPath)})${note}`);
    });
    console.log('No specification executed (--dry-run).\n');
    return 0;
  }
  const manifest = createManifest({ specs: validation.resolved, options, config });
  say(options, `[sdw-batch] Initialized "${manifest.batchId}" with ${manifest.total} specification(s).`);
  say(options, `Policy: continueOnError=${manifest.policy.continueOnError}, syncIndex=${manifest.policy.syncIndex}, turboBatch=${manifest.policy.turboBatch}${manifest.policy.turboCli ? ' (CLI --turbo overrides)' : ''}`);
  renderQueueTable(manifest, options);
  return executeQueue(manifest, config, options);
}

function resumeBatch(batchId, options = {}) {
  const config = loadConfig(options.root);
  const manifest = loadManifest(config, batchId);
  if (!manifest) {
    console.error(`Error: No batch manifest found (${batchId || 'latest'}).`);
    return 1;
  }
  if (manifest.status === 'completed' || manifest.status === 'completed_with_errors') {
    const ok = manifest.status === 'completed';
    say(options, `[sdw-batch] Batch "${manifest.batchId}" is already finished (${manifest.status}).`);
    printSummary(manifest, options);
    return ok ? 0 : 1;
  }
  manifest.status = 'in_progress';
  saveManifest(config, manifest);
  const recovered = recoverFollowUps(manifest, config, options, options._retroDeps);
  if (recovered > 0) {
    say(options, `[sdw-batch] Recovered ${recovered} interrupted retro follow-up specification(s).`);
  }
  say(options, `[sdw-batch] Resuming "${manifest.batchId}" (${manifest.currentIndex + 1}/${manifest.total})...`);
  return executeQueue(manifest, config, options);
}

const SPEC_COLUMN_WIDTH = 36;

function truncateSpec(value) {
  const text = String(value || '-').replace(/-us-\d+(?=-)/, '');
  if (text.length <= SPEC_COLUMN_WIDTH) return text;
  return `${text.slice(0, SPEC_COLUMN_WIDTH - 1)}…`;
}

function formatDurationMs(durationMs) {
  if (durationMs === null || durationMs === undefined || !Number.isFinite(Number(durationMs))) return '-';
  const totalSeconds = Math.floor(Math.max(0, Number(durationMs)) / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const pad2 = value => String(value).padStart(2, '0');
  if (totalSeconds < 3600) return `${Math.floor(totalSeconds / 60)}m${pad2(totalSeconds % 60)}s`;
  return `${Math.floor(totalSeconds / 3600)}h${pad2(Math.floor(totalSeconds / 60) % 60)}m`;
}

function legacyTimingOf(item) {
  const durationMs = item ? item.durationMs : undefined;
  const ms = Number(durationMs);
  const elapsed = durationMs !== null && durationMs !== undefined
    && Number.isFinite(ms) && ms >= 0
    ? formatDurationMs(ms)
    : '-';
  return { start: '-', end: '-', elapsed };
}

function parseTimestampMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = value instanceof Date ? value.getTime()
    : typeof value === 'number' ? value
    : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function formatTimestampMs(ms) {
  const d = new Date(ms);
  const pad2 = value => String(value).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}Z`;
}

const STEP_ABBREVIATIONS = {
  derivation: 'derive',
  refinement: 'refine',
  dag_generation: 'dag',
  implementation: 'impl',
  scoring: 'scoring',
  delivery_commit: 'delivery',
  code_review: 'review',
  pr_preparation: 'pr_prep'
};

function formatStatus(manifest, options = {}) {
  if (!manifest) {
    return ['No batch running', 'Start one with: sdw-batch run <specPath...>'].join('\n');
  }
  const queueItems = Array.isArray(manifest.queue) ? manifest.queue : [];
  const total = Number.isInteger(manifest.total) && manifest.total >= 0 ? manifest.total : queueItems.length;
  const itemNumberOf = (item, position) => (Number.isInteger(item && item.index) ? item.index + 1 : position + 1);
  const isDone = item => item && (item.status === 'completed' || item.status === 'already_implemented');
  const firstOpenPosition = queueItems.findIndex(item => !isDone(item));
  const firstOpen = firstOpenPosition >= 0 ? queueItems[firstOpenPosition] : null;
  const firstOpenNumber = firstOpen ? itemNumberOf(firstOpen, firstOpenPosition) : null;
  const doneCount = queueItems.filter(isDone).length;
  const slugOf = item => (item && (item.slug || item.spec)) || '-';
  const now = parseTimestampMs(options && options.now !== undefined && options.now !== null ? options.now : Date.now()) ?? Date.now();

  let header;
  if (manifest.status === 'paused') {
    header = firstOpen
      ? `paused at item ${firstOpenNumber}/${total} (${slugOf(firstOpen)}: ${firstOpen.status || 'unknown'}); resume with: sdw-batch resume ${manifest.batchId}`
      : `paused at item ${doneCount}/${total}; resume with: sdw-batch resume ${manifest.batchId}`;
  } else if (manifest.status === 'halted') {
    const failedPosition = queueItems.findIndex(item => item && item.status === 'failed');
    const failed = failedPosition >= 0 ? queueItems[failedPosition] : firstOpen;
    const failedNumber = failed ? itemNumberOf(failed, failedPosition >= 0 ? failedPosition : firstOpenPosition) : doneCount;
    header = failed && failed.error
      ? `halted: item ${failedNumber} failed: ${failed.error}`
      : `halted: item ${failedNumber} failed`;
  } else if (manifest.status === 'completed') {
    header = `completed ${doneCount}/${total}`;
  } else if (manifest.status === 'completed_with_errors') {
    header = `completed with errors ${doneCount}/${total}`;
  } else if (manifest.status === 'in_progress') {
    header = firstOpen ? `in progress: item ${firstOpenNumber}/${total}` : `in progress: item ${doneCount}/${total}`;
  } else {
    header = firstOpen
      ? `${manifest.status || 'unknown'}: item ${firstOpenNumber}/${total}`
      : `${manifest.status || 'unknown'} ${doneCount}/${total}`;
  }

  // Running row step label: resolve the run state lazily (only when a
  // non-terminal item carries a runId) so pure/static renders stay pure.
  let statusConfig = (options && options.config) || null;
  let statusConfigResolved = Boolean(statusConfig);
  const stepLabelOf = (item) => {
    try {
      if (!item || isDone(item) || !item.runId) return null;
      if (!statusConfigResolved) {
        statusConfigResolved = true;
        if (!statusConfig) {
          try { statusConfig = loadConfig(options && options.root ? options.root : undefined); }
          catch (e) { statusConfig = null; }
        }
      }
      if (!statusConfig) return null;
      const runState = readRunState(statusConfig, item.runId);
      if (!runState) return null;
      const totalSteps = Number.isInteger(runState.totalSteps) && runState.totalSteps > 0 ? runState.totalSteps : 8;
      // currentStep lags the executing step (it records the last entered
      // step), so derive the executing step as the first step that is not
      // completed/skipped; fall back to currentStep when none is recorded.
      let executingStep = null;
      let executingName = '';
      for (let n = 1; n <= totalSteps; n += 1) {
        const rec = runState.steps && runState.steps[String(n)];
        if (!rec) { executingStep = n; break; }
        if (rec.status !== 'completed' && rec.status !== 'skipped') {
          executingStep = n;
          executingName = typeof rec.name === 'string' && rec.name ? ` ${STEP_ABBREVIATIONS[rec.name] || rec.name}` : '';
          break;
        }
      }
      if (executingStep === null && Number.isInteger(runState.currentStep)) {
        executingStep = runState.currentStep;
        const rec = runState.steps && runState.steps[String(executingStep)];
        executingName = rec && typeof rec.name === 'string' && rec.name ? ` ${STEP_ABBREVIATIONS[rec.name] || rec.name}` : '';
      }
      if (executingStep === null) return null;
      return `${executingStep}/${totalSteps}${executingName}`;
    } catch (e) {
      return null;
    }
  };

  const rows = queueItems.map((item, position) => {
    const modeDecision = item && item.modeDecision;
    const mode = modeDecision && (modeDecision.mode || modeDecision.basis)
      ? [modeDecision.mode, modeDecision.basis].filter(Boolean).join(':')
      : '-';
    const prNumber = item ? prNumberOf(item) : null;
    let pr = '-';
    if (prNumber !== null && prNumber !== undefined && prNumber !== '') {
      const prObject = pullRequestOf(item) || {};
      const rawState = prObject.state !== undefined ? prObject.state : (item.prState || item.pullRequestState || item.observedPrState);
      const prState = rawState ? String(rawState).trim().toUpperCase() : '';
      pr = prState ? `#${prNumber} ${prState}` : `#${prNumber}`;
    }
    const startMs = parseTimestampMs(item && item.startedAt);
    const endMs = parseTimestampMs(item && item.endedAt);
    let elapsed = '-';
    if (startMs !== null) {
      elapsed = formatDurationMs((endMs !== null ? endMs : now) - startMs);
    } else {
      elapsed = legacyTimingOf(item).elapsed;
    }
    const stepLabel = stepLabelOf(item);
    return {
      index: String(itemNumberOf(item, position)),
      spec: truncateSpec(slugOf(item)),
      status: String((item && item.status) || 'unknown'),
      step: stepLabel || '-',
      mode,
      pr,
      elapsed
    };
  });
  const widths = {
    index: Math.max('#'.length, ...rows.map(row => row.index.length)),
    spec: SPEC_COLUMN_WIDTH,
    status: Math.max('Status'.length, ...rows.map(row => row.status.length)),
    step: Math.max('Step'.length, ...rows.map(row => row.step.length)),
    mode: Math.max('Mode'.length, ...rows.map(row => row.mode.length)),
    pr: Math.max('PR'.length, ...rows.map(row => row.pr.length)),
    elapsed: Math.max('Elapsed'.length, ...rows.map(row => row.elapsed.length))
  };
  const queueStartMs = parseTimestampMs(manifest.startedAt) ?? parseTimestampMs(manifest.createdAt);
  const queueEndMs = parseTimestampMs(manifest.endedAt);
  const queueStarted = queueStartMs !== null ? formatTimestampMs(queueStartMs) : '-';
  const isTerminalQueue = manifest.status === 'completed' || manifest.status === 'completed_with_errors';
  let queueTiming;
  if (isTerminalQueue) {
    const queueEnded = queueEndMs !== null ? formatTimestampMs(queueEndMs) : '-';
    const queueElapsed = queueStartMs !== null && queueEndMs !== null
      ? formatDurationMs(queueEndMs - queueStartMs)
      : '-';
    queueTiming = `Started: ${queueStarted}   Ended: ${queueEnded}   Elapsed: ${queueElapsed}`;
  } else {
    const queueElapsed = queueStartMs !== null ? formatDurationMs(now - queueStartMs) : '-';
    const queueLabel = manifest.status === 'paused' ? 'paused'
      : manifest.status === 'halted' ? 'halted' : 'running';
    queueTiming = `Started: ${queueStarted}   Elapsed: ${queueElapsed}   (queue ${queueLabel})`;
  }
  const pad = (value, width) => String(value).padEnd(width);
  const lines = [
    `Batch ID: ${manifest.batchId}`,
    `Status:   ${manifest.status}`,
    queueTiming,
    [
      pad('#', widths.index),
      pad('Spec', widths.spec),
      pad('Status', widths.status),
      pad('Step', widths.step),
      pad('Mode', widths.mode),
      pad('PR', widths.pr),
      'Elapsed'
    ].join(' | '),
    [
      '-'.repeat(widths.index),
      '-'.repeat(widths.spec),
      '-'.repeat(widths.status),
      '-'.repeat(widths.step),
      '-'.repeat(widths.mode),
      '-'.repeat(widths.pr),
      '-'.repeat(widths.elapsed)
    ].join('-+-')
  ];
  for (const row of rows) {
    lines.push([
      pad(row.index, widths.index),
      pad(row.spec, widths.spec),
      pad(row.status, widths.status),
      pad(row.step, widths.step),
      pad(row.mode, widths.mode),
      pad(row.pr, widths.pr),
      row.elapsed
    ].join(' | '));
  }
  // State sentence after the table: the first line naming an item status stays
  // its queue row, which carries the PR and mode facts for that item.
  lines.push(header);
  return lines.join('\n');
}

module.exports = {
  applyRetroFollowUp,
  blockingReasons,
  createManifest,
  executeQueue,
  formatStatus,
  generateRunId,
  inferSlug,
  invokeOrchestrator,
  isMergedPr,
  loadConfig,
  loadManifest,
  loadManifestRaw,
  manifestFilePath,
  observePullRequest,
  printSummary,
  readScmPullRequestState,
  readRunState,
  reconcileAwaitingMerge,
  reconcileBatchIssueClosure,
  recoverFollowUps,
  resolveAutoMerge,
  resolveSpec,
  resumeBatch,
  runBatch,
  saveManifest,
  syncWorkBranchAfterMerge,
  triggerSpecSync,
  validateSpecs,
  TURBO_BATCH_VALUES,
  ALREADY_IMPLEMENTED_EXIT,
  countSpecAcceptanceCriteria,
  countNamedExistingTargetFiles,
  resolveBatchTurboDecision
};

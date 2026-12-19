'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const MARKER_REL = path.join('.sdw', 'sandbox', '.sandbox-marker.json');

function normalizePath(p) {
  return String(p).replace(/\\/g, '/');
}

function runGit(cwd, args) {
  const proc = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (proc.error) throw proc.error;
  if (proc.status !== 0) {
    const detail = String(proc.stderr || proc.stdout || '').trim();
    throw new Error(`git ${args[0]} failed${detail ? `: ${detail}` : ''}`);
  }
  return String(proc.stdout || '').trim();
}

function isGitRepo(root) {
  try {
    return runGit(root, ['rev-parse', '--is-inside-work-tree']) === 'true';
  } catch (e) {
    return false;
  }
}

function isDirty(root) {
  try {
    return runGit(root, ['status', '--porcelain']).length > 0;
  } catch (e) {
    return false;
  }
}

function sandboxParent(sourceRoot, sandboxDir) {
  // Sandbox placement is configuration, so sdw-config owns the token expansion
  // and the "custom roots must stay outside the project" rule. Only a missing
  // sibling module falls back; a validation error must propagate.
  let sdwConfig = null;
  try {
    sdwConfig = require('../../sdw-config/scripts/sdw_config.cjs');
  } catch (e) {
    sdwConfig = null;
  }
  if (sdwConfig && typeof sdwConfig.resolveSandboxPath === 'function') {
    return sdwConfig.resolveSandboxPath(sourceRoot, sandboxDir);
  }
  if (!sandboxDir) return path.join(sourceRoot, '.sdw', 'sandbox');
  const value = String(sandboxDir).trim().replace(/\{temp\}/g, normalizePath(os.tmpdir()));
  return path.isAbsolute(value) ? path.normalize(value) : path.resolve(sourceRoot, value);
}

function getSandboxDir(sourceRoot, runId, sandboxDir) {
  return path.join(sandboxParent(sourceRoot, sandboxDir), runId);
}

function getCloneDir(sourceRoot, runId, sandboxDir) {
  return path.join(getSandboxDir(sourceRoot, runId, sandboxDir), 'repo');
}

function getMetadataPath(sourceRoot, runId, sandboxDir) {
  return path.join(getSandboxDir(sourceRoot, runId, sandboxDir), 'sandbox.json');
}

function getReportPath(sourceRoot, runId, sandboxDir) {
  return path.join(getSandboxDir(sourceRoot, runId, sandboxDir), 'report.md');
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return null;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function readMarker(root) {
  if (!root) return null;
  const marker = readJson(path.join(path.resolve(root), MARKER_REL));
  return marker && marker.runId ? marker : null;
}

function renderSandboxFence(options = {}) {
  const cloneRaw = options.fenceRoot || options.cloneRoot || options.sandboxRoot || options.root || options.clonePath || null;
  if (!cloneRaw) return '';
  const cloneRoot = normalizePath(path.resolve(String(cloneRaw)));
  let sourceRoot = options.sourceRoot || options.sourceWorkspace || null;
  if (!sourceRoot) {
    const marker = readMarker(cloneRoot);
    if (marker && marker.sourceRoot) sourceRoot = marker.sourceRoot;
  }
  const sourceText = sourceRoot
    ? `\`${normalizePath(path.resolve(String(sourceRoot)))}\``
    : 'the real source workspace';
  return [
    '## Sandbox Fence',
    `- Exclusive write directory (exclusive fence root): \`${cloneRoot}\``,
    `- Working directory: \`${cloneRoot}\` (run every command there with \`--root "${cloneRoot}"\`)`,
    `- Write only inside the fence root above. Never write to the source workspace ${sourceText}, and do not write outside the fence to the sandbox parent, another repository, or any OS location.`,
    '- The linked `node_modules` junction inside the clone is read-only: never write through `node_modules` into the real tree.',
    '- Parametrize every output, evidence, artifact, scratch, and TMPDIR path inside the fence; reads outside the fence are limited to explicitly named read-only inputs.',
    ''
  ].join('\n');
}

function sandboxFenceOptions(options = {}) {
  const cloneRaw = options.fenceRoot || options.cloneRoot || options.sandboxRoot || options.root || null;
  if (!cloneRaw) return null;
  const cloneRoot = path.resolve(String(cloneRaw));
  let sourceRoot = options.sourceRoot || null;
  if (!sourceRoot) {
    const marker = readMarker(cloneRoot);
    if (marker && marker.sourceRoot) sourceRoot = marker.sourceRoot;
  }
  return {
    sandboxRoot: normalizePath(cloneRoot),
    fenceRoot: normalizePath(cloneRoot),
    sourceRoot: sourceRoot ? normalizePath(path.resolve(String(sourceRoot))) : null,
    fenceText: renderSandboxFence({ fenceRoot: cloneRoot, sourceRoot })
  };
}

function readMetadata(sourceRoot, runId, sandboxDir) {
  return readJson(getMetadataPath(sourceRoot, runId, sandboxDir));
}

function updateMetadata(sourceRoot, runId, patch, sandboxDir) {
  const existing = readMetadata(sourceRoot, runId, sandboxDir);
  if (!existing) return null;
  const next = { ...existing, ...patch, updatedAt: new Date().toISOString() };
  writeJson(getMetadataPath(sourceRoot, runId, sandboxDir), next);
  return next;
}

function linkNodeModules(sourceRoot, cloneRoot) {
  const source = path.join(sourceRoot, 'node_modules');
  const target = path.join(cloneRoot, 'node_modules');
  if (!fs.existsSync(source) || fs.existsSync(target)) return false;
  try {
    fs.symlinkSync(path.resolve(source), target, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch (e) {
    console.warn(`[sandbox] Warning: could not link node_modules: ${e.message}`);
    return false;
  }
}

function copySpecIfMissing(sourceRoot, cloneRoot, specPath, metadata) {
  if (!specPath) return metadata;
  const absolute = path.resolve(sourceRoot, specPath);
  if (!fs.existsSync(absolute)) return metadata;
  const relative = normalizePath(path.relative(sourceRoot, absolute));
  const destination = path.join(cloneRoot, relative);
  if (fs.existsSync(destination)) return metadata;
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(absolute, destination);
  return { ...metadata, specCopied: true };
}

function removeTree(dir) {
  // Windows keeps a junction locked while the directory tree is walked, so drop
  // the node_modules link first, then retry the recursive removal.
  const nodeModules = path.join(dir, 'node_modules');
  if (fs.existsSync(nodeModules)) {
    try { fs.unlinkSync(nodeModules); } catch (e) {
      try { fs.rmdirSync(nodeModules); } catch (err) {}
    }
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

function copyGitIdentity(sourceRoot, cloneRoot) {
  // A local identity in the source repository is not cloned. Without it, the
  // orchestrator's delivery commits fail on hosts that only configure it per repo.
  for (const key of ['user.name', 'user.email']) {
    try {
      const value = runGit(sourceRoot, ['config', '--local', '--get', key]);
      if (value) runGit(cloneRoot, ['config', '--local', key, value]);
    } catch (e) {}
  }
}

function resolveSourceHead(sourceRoot) {
  let branch = null;
  try {
    const value = runGit(sourceRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (value && value !== 'HEAD') branch = value;
  } catch (e) {}
  const sha = runGit(sourceRoot, ['rev-parse', 'HEAD']);
  return { branch, sha };
}

// A shallow, single-branch clone is enough for a sandbox: it only walks forward
// from HEAD, so one commit and one branch keep creation cheap. `--no-local` is
// required because git ignores --depth for --local clones.
function cloneSource(sourceRoot, cloneRoot) {
  const head = resolveSourceHead(sourceRoot);
  const args = ['clone', '--no-local', '--depth', '1', '--single-branch'];
  if (head.branch) args.push('--branch', head.branch);
  args.push(sourceRoot, cloneRoot);
  runGit(sourceRoot, args);

  let clonedSha = '';
  try {
    clonedSha = runGit(cloneRoot, ['rev-parse', 'HEAD']);
  } catch (e) {}

  if (clonedSha === head.sha) {
    return { sourceBranch: head.branch, sourceSha: head.sha, depth: 1, singleBranch: true, fallback: false };
  }

  // Rare fallback: a shallow clone that cannot reproduce the exact HEAD commit.
  removeTree(cloneRoot);
  runGit(sourceRoot, ['clone', '--local', sourceRoot, cloneRoot]);
  runGit(cloneRoot, ['checkout', '--detach', head.sha]);
  return { sourceBranch: head.branch, sourceSha: head.sha, depth: null, singleBranch: false, fallback: true };
}

function createSandbox(options = {}) {
  const sourceRoot = path.resolve(options.sourceRoot || process.cwd());
  const runId = String(options.runId || '').trim();
  if (!runId) throw new Error('A run id is required to create a sandbox.');
  if (readMarker(sourceRoot)) {
    throw new Error(`Nested sandbox execution is not supported: "${sourceRoot}" is already a sandbox for run "${readMarker(sourceRoot).runId}".`);
  }
  if (!isGitRepo(sourceRoot)) {
    throw new Error(`Sandbox mode requires a git repository: "${normalizePath(sourceRoot)}" is not one.`);
  }

  const parentDir = sandboxParent(sourceRoot, options.sandboxDir);
  const sandboxDir = getSandboxDir(sourceRoot, runId, options.sandboxDir);
  if (fs.existsSync(sandboxDir)) {
    const relativeDir = normalizePath(path.relative(sourceRoot, sandboxDir));
    throw new Error(`Sandbox target already exists at ${relativeDir}. Run "node skills/sdw-run/scripts/sdw_run.cjs sandbox clean --run-id ${runId}" before starting a new run (or delete the directory manually).`);
  }

  const baselineDirty = isDirty(sourceRoot);
  const cloneRoot = getCloneDir(sourceRoot, runId, options.sandboxDir);
  const branch = `sdw-sandbox/${runId}`;
  fs.mkdirSync(sandboxDir, { recursive: true });

  let cloneInfo = null;
  try {
    cloneInfo = cloneSource(sourceRoot, cloneRoot);
    copyGitIdentity(sourceRoot, cloneRoot);
    runGit(cloneRoot, ['switch', '-c', branch]);
    runGit(cloneRoot, ['remote', 'remove', 'origin']);
  } catch (err) {
    try { removeTree(sandboxDir); } catch (cleanupErr) {}
    throw new Error(`Failed to create sandbox clone: ${err.message}`);
  }

  const baseCommit = runGit(cloneRoot, ['rev-parse', 'HEAD']);
  const createdAt = new Date().toISOString();

  let metadata = {
    runId,
    slug: options.slug || null,
    sourceRoot: normalizePath(sourceRoot),
    sandboxDir: normalizePath(parentDir),
    root: normalizePath(path.relative(sourceRoot, cloneRoot)),
    branch,
    baseCommit,
    createdAt,
    updatedAt: createdAt,
    baselineDirty,
    specCopied: false,
    clone: cloneInfo,
    status: 'active'
  };

  metadata = copySpecIfMissing(sourceRoot, cloneRoot, options.specPath, metadata);
  const nodeModulesLinked = linkNodeModules(sourceRoot, cloneRoot);
  metadata.nodeModulesLinked = nodeModulesLinked;

  writeJson(getMetadataPath(sourceRoot, runId, options.sandboxDir), metadata);
  writeJson(path.join(cloneRoot, MARKER_REL), {
    sourceRoot: normalizePath(sourceRoot),
    sandboxDir: normalizePath(parentDir),
    runId,
    branch,
    createdAt
  });

  return { ...metadata, absoluteRoot: cloneRoot };
}

function listSandboxes(sourceRoot, sandboxDir) {
  const parent = sandboxParent(sourceRoot, sandboxDir);
  if (!fs.existsSync(parent)) return [];
  return fs.readdirSync(parent)
    .map((entry) => readJson(path.join(parent, entry, 'sandbox.json')))
    .filter(Boolean)
    .map((meta) => ({
      ...meta,
      ageMs: Date.now() - Date.parse(meta.createdAt || 0)
    }))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

function readRunState(cloneRoot, runId) {
  const stateDir = path.join(cloneRoot, '.sdw', 'state');
  if (!fs.existsSync(stateDir)) return null;
  const preferred = path.join(stateDir, `${runId}.state.json`);
  const candidates = fs.existsSync(preferred)
    ? [preferred]
    : fs.readdirSync(stateDir).filter((f) => f.endsWith('.state.json')).map((f) => path.join(stateDir, f));
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return readJson(candidates[0]);
}

function gitFacts(cloneRoot, baseCommit) {
  const facts = { commits: '', diffStat: '' };
  try {
    facts.commits = runGit(cloneRoot, ['log', '--oneline', `${baseCommit}..HEAD`]);
  } catch (e) {}
  try {
    facts.diffStat = runGit(cloneRoot, ['diff', '--stat', baseCommit, 'HEAD']);
  } catch (e) {}
  return facts;
}

function clonePathFromMetadata(sourceRoot, metadata) {
  // Different Windows drives make path.relative return an absolute path, so
  // resolve instead of join (join would glue the absolute path onto the root).
  return path.resolve(sourceRoot, metadata.root || '');
}

function suggestSandboxFixes(state) {
  if (!state || state.status === 'completed') return [];
  const errors = Array.isArray(state.errors) ? state.errors.map(err => err.error || '').join('\n') : '';
  const stepStatuses = Object.values(state.steps || {}).map(step => (step && step.status) || '').join(' ');
  const text = `${errors}\n${stepStatuses}`;
  const fixes = [];
  if (/No valid skills directory|Cannot find module/i.test(text)) {
    fixes.push('Run `sdw-doctor check`; reinstall with `npx skills add jpolvora/spec-driven-workflow -y`.');
  }
  if (/Specification file not found/i.test(text)) {
    fixes.push('Verify the specification path and `specsDir`, then run `sdw-spec sync`.');
  }
  if (/Evidence validation failed|None of the files listed/i.test(text)) {
    fixes.push('Inspect the worker evidence contract and the task scope fence.');
  }
  if (/Verification Gate|Tests failed|Test verification failed/i.test(text)) {
    fixes.push('Run the configured verification command manually, then re-run the gate.');
  }
  if (/Conformance score below|reimplementation_needed/i.test(text)) {
    fixes.push('Read the Step 5 artifact and address the failing acceptance criteria.');
  }
  if (/Judge command failed|judge/i.test(text) && fixes.length === 0) {
    fixes.push('Check `scoring.judgeCommand` and its stdin/stdout contract.');
  }
  if (fixes.length === 0) {
    fixes.push('Inspect `.sdw/state/{runId}.state.json`, then re-run `sdw-doctor test`.');
  }
  return fixes;
}

function renderReport(sourceRoot, metadata) {
  const cloneRoot = clonePathFromMetadata(sourceRoot, metadata);
  const state = readRunState(cloneRoot, metadata.runId);
  const git = gitFacts(cloneRoot, metadata.baseCommit);
  const status = state && state.status ? state.status : (metadata.status || 'unknown');
  const lines = [];

  lines.push(`# Sandbox Run Report — ${metadata.runId}`);
  lines.push('');
  lines.push(`- Source root: \`${metadata.sourceRoot}\``);
  lines.push(`- Sandbox clone: \`${normalizePath(metadata.root)}\``);
  lines.push(`- Branch: \`${metadata.branch}\``);
  lines.push(`- Base commit: \`${metadata.baseCommit}\``);
  if (metadata.clone) {
    const cloneMode = metadata.clone.fallback
      ? 'full local fallback (detached)'
      : `shallow single-branch (${metadata.clone.sourceBranch || 'detached HEAD'})`;
    lines.push(`- Clone: ${cloneMode}`);
  }
  lines.push(`- Baseline dirty: ${metadata.baselineDirty ? 'true' : 'false'}`);
  lines.push(`- Specification copied: ${metadata.specCopied ? 'true' : 'false'}`);
  lines.push(`- Status: **${status}**`);
  lines.push(`- Created: ${metadata.createdAt}`);
  lines.push(`- Updated: ${new Date().toISOString()}`);
  lines.push('');

  if (state) {
    lines.push('## Steps');
    lines.push('');
    lines.push('| Step | Name | Status | Started | Completed | Artifact |');
    lines.push('|---|---|---|---|---|---|');
    for (let i = 1; i <= (state.totalSteps || 8); i++) {
      const step = (state.steps || {})[i] || {};
      const artifact = step.artifact ? step.artifact : '-';
      lines.push(`| ${i} | ${step.name || '-'} | ${step.status || 'pending'} | ${step.startedAt || '-'} | ${step.completedAt || '-'} | ${artifact} |`);
    }
    lines.push('');

    const tasks = (state.steps && state.steps[4] && state.steps[4].tasks) || {};
    const taskIds = Object.keys(tasks);
    if (taskIds.length > 0) {
      lines.push('## Tasks');
      lines.push('');
      lines.push('| Task | Title | Status | ACs | Files | Commit |');
      lines.push('|---|---|---|---|---|---|');
      for (const id of taskIds) {
        const task = tasks[id] || {};
        lines.push(`| ${id} | ${task.title || '-'} | ${task.status || '-'} | ${(task.acIds || task.coveredAcs || []).join(', ') || '-'} | ${(task.filesChanged || []).length} | ${task.commitSha || '-'} |`);
      }
      lines.push('');
    }

    const gates = (state.steps && state.steps[4] && state.steps[4].gates) || {};
    const gateNames = Object.keys(gates);
    if (gateNames.length > 0) {
      lines.push('## Verification Gates');
      lines.push('');
      for (const name of gateNames) {
        lines.push(`- ${name}: ${gates[name].status || 'unknown'}${gates[name].error ? ` — ${gates[name].error}` : ''}`);
      }
      lines.push('');
    }

    if (state.score !== null && state.score !== undefined) {
      lines.push('## Conformance Score');
      lines.push('');
      lines.push(`${state.score}/10 (threshold ${state.scoreThreshold || 'n/a'})`);
      lines.push('');
    }

    if (Array.isArray(state.errors) && state.errors.length > 0) {
      lines.push('## Errors');
      lines.push('');
      for (const err of state.errors.slice(-20)) {
        lines.push(`- [step ${err.step || '?'}] ${err.error}`);
      }
      lines.push('');
    }

    const fixes = suggestSandboxFixes(state);
    if (fixes.length > 0) {
      lines.push('## Suggested Fixes');
      lines.push('');
      for (const fix of fixes) lines.push(`- ${fix}`);
      lines.push('');
    }
  } else {
    lines.push('_No run state was found in the sandbox clone._');
    lines.push('');
  }

  if (metadata.promoteStatus || metadata.promotedFeatureBranch || metadata.promotion) {
    const promotion = metadata.promotion || {};
    const featureBranch = metadata.promotedFeatureBranch || promotion.featureBranch || '-';
    const preTip = metadata.prePromoteTip || promotion.prePromoteTip || '-';
    const postTip = metadata.promotedCommit || metadata.postMergeTip || promotion.postMergeTip || promotion.promotedCommit || '-';
    const sandboxTip = metadata.sandboxTip || promotion.sandboxTip || '-';
    const score = metadata.postMergeScore !== undefined ? metadata.postMergeScore
      : (promotion.score !== undefined ? promotion.score : (metadata.promotionJudge && metadata.promotionJudge.score));
    const gates = metadata.promotionGates || metadata.postMergeGates || promotion.gates || {};
    const gateEntries = Object.entries(gates || {});
    const review = metadata.promotionReview || metadata.postMergeReview || promotion.review || {};
    lines.push('## Promotion');
    lines.push('');
    lines.push(`- Promote status: **${metadata.promoteStatus || 'pending-eval'}**`);
    lines.push(`- Feature branch: \`${featureBranch}\``);
    lines.push(`- Pre-merge tip: \`${preTip}\``);
    lines.push(`- Post-merge tip: \`${postTip}\``);
    lines.push(`- Promote commit: \`${postTip}\``);
    lines.push(`- Sandbox commit: \`${sandboxTip}\``);
    if (metadata.mergedAt) lines.push(`- Merged at: ${metadata.mergedAt}`);
    if (metadata.promotedAt) lines.push(`- Promoted at: ${metadata.promotedAt}`);
    if (score !== undefined && score !== null) lines.push(`- Post-merge judge score: ${score}/10`);
    if (gateEntries.length > 0) {
      lines.push(`- Post-merge gates: ${gateEntries.map(([name, gate]) => `${name}: ${(gate && gate.status) || gate}`).join('; ')}`);
    } else if (metadata.promoteStatus) {
      lines.push('- Post-merge gates: none configured');
    }
    if (review && (review.status || review.passed !== undefined)) {
      lines.push(`- Post-merge review: ${review.status || (review.passed ? 'passed' : 'failed')}${review.blockingCount !== undefined ? `, blocking findings: ${review.blockingCount}` : ''}`);
    }
    lines.push('');
  }

  lines.push('## Commits Since Base');
  lines.push('');
  lines.push('```');
  lines.push(git.commits || '(no commits)');
  lines.push('```');
  lines.push('');
  lines.push('## Changed Files');
  lines.push('');
  lines.push('```');
  lines.push(git.diffStat || '(no changes)');
  lines.push('```');
  lines.push('');
  lines.push('## Inspect Or Keep');
  lines.push('');
  lines.push('```bash');
  lines.push(`git -C ${normalizePath(metadata.root)} log --oneline`);
  lines.push(`git -C ${normalizePath(metadata.root)} diff --stat ${metadata.baseCommit}..HEAD`);
  lines.push(`git fetch ${normalizePath(metadata.root)} ${metadata.branch}:refs/heads/${metadata.branch}`);
  lines.push('```');
  lines.push('');
  lines.push('## Remove');
  lines.push('');
  lines.push('```bash');
  lines.push(`node skills/sdw-run/scripts/sdw_run.cjs sandbox clean --run-id ${metadata.runId}`);
  lines.push('```');

  return lines.join('\n') + '\n';
}

function writeReport(sourceRoot, runId, sandboxDir) {
  const metadata = readMetadata(sourceRoot, runId, sandboxDir);
  if (!metadata) throw new Error(`Unknown sandbox run id "${runId}".`);
  const report = renderReport(sourceRoot, metadata);
  const reportPath = getReportPath(sourceRoot, runId, sandboxDir);
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, report, 'utf8');
  const state = readRunState(clonePathFromMetadata(sourceRoot, metadata), runId);
  const status = metadata.promoteStatus === 'ship-ready'
    ? 'promoted'
    : (metadata.promoteStatus ? metadata.status : (state && state.status ? state.status : metadata.status));
  updateMetadata(sourceRoot, runId, { status }, sandboxDir);
  return { reportPath, report, metadata: readMetadata(sourceRoot, runId, sandboxDir) };
}

function refreshReportForRoot(root) {
  const marker = readMarker(root);
  if (!marker) return null;
  try {
    return writeReport(marker.sourceRoot, marker.runId, marker.sandboxDir);
  } catch (err) {
    console.warn(`[sandbox] Warning: could not refresh report: ${err.message}`);
    return null;
  }
}

function tryGit(cwd, args) {
  const proc = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (proc.error || proc.status !== 0) return null;
  return String(proc.stdout || '').trim();
}

function isAncestorCommit(cwd, ancestor, descendant) {
  if (!ancestor || !descendant) return false;
  const proc = spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { cwd, encoding: 'utf8' });
  return !proc.error && proc.status === 0;
}

function parsePorcelainFiles(porcelain) {
  return String(porcelain || '')
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => {
      let file = line.slice(3).trim().replace(/^"(.*)"$/, '$1');
      if (file.includes(' -> ')) file = file.split(' -> ').pop().trim().replace(/^"(.*)"$/, '$1');
      return normalizePath(file);
    })
    .filter(Boolean);
}

function isExcludedPromotePath(filePath) {
  const normalized = normalizePath(filePath).replace(/^\.\//, '');
  const segments = normalized.split('/').filter(Boolean);
  return normalized === '.sdw/state' || normalized.startsWith('.sdw/state/')
    || normalized === '.sdw/sandbox' || normalized.startsWith('.sdw/sandbox/')
    || segments.includes('.sandbox-marker.json')
    || segments.includes('node_modules');
}

function loadPromoteConfig(sourceRoot, options) {
  if (options && options.config && typeof options.config === 'object') return options.config;
  let sdwConfig = null;
  try {
    sdwConfig = require('../../sdw-config/scripts/sdw_config.cjs');
  } catch (e) {}
  if (sdwConfig && typeof sdwConfig.loadConfig === 'function') {
    try {
      return sdwConfig.loadConfig(sourceRoot);
    } catch (e) {}
  }
  try {
    return JSON.parse(fs.readFileSync(path.join(sourceRoot, '.sdw', 'config.json'), 'utf8'));
  } catch (e) {
    return {};
  }
}

function resolvePromoteBranching(config) {
  let sdwConfig = null;
  try {
    sdwConfig = require('../../sdw-config/scripts/sdw_config.cjs');
  } catch (e) {}
  if (sdwConfig && typeof sdwConfig.resolveBranching === 'function') {
    try {
      return sdwConfig.resolveBranching(config);
    } catch (e) {}
  }
  const branching = (config && config.branching) || {};
  return {
    featurePrefix: typeof branching.featurePrefix === 'string' ? branching.featurePrefix : 'feature/',
    workBranch: branching.workBranch || null
  };
}

function firstFiniteNumber(...values) {
  for (const value of values) {
    const num = Number(value);
    if (value !== undefined && value !== null && value !== '' && Number.isFinite(num)) return num;
  }
  return undefined;
}

// Metadata lookup relies on readMetadata(sourceRoot, runId, sandboxDir); the
// configured dir already covers the in-project default. When HEAD sits on a
// branch without .sdw/config.json (for example history cut from unrelated
// roots), fall back only to sandboxDir values this workspace itself committed
// on local branches. Unknown ids refuse naming the run id (AC3); unrelated
// temp trees are never swept.
function findSandboxMetadataInHistory(sourceRoot, runId) {
  const matches = (meta) => meta && meta.runId === runId
    && (!meta.sourceRoot || normalizePath(path.resolve(meta.sourceRoot)) === normalizePath(sourceRoot));
  const refsOut = tryGit(sourceRoot, ['for-each-ref', '--format=%(refname)', 'refs/heads']);
  if (!refsOut) return null;
  for (const ref of refsOut.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)) {
    const cfgOut = tryGit(sourceRoot, ['show', `${ref}:.sdw/config.json`]);
    if (!cfgOut) continue;
    let cfg;
    try { cfg = JSON.parse(cfgOut); } catch (e) { continue; }
    if (!cfg || typeof cfg.sandboxDir !== 'string' || !cfg.sandboxDir.trim()) continue;
    const meta = readJson(path.join(sandboxParent(sourceRoot, cfg.sandboxDir), runId, 'sandbox.json'));
    if (matches(meta)) return meta;
  }
  return null;
}

function promoteEvalError(message, facts, exitCode = 1) {
  const err = new Error(message);
  err.isPromoteEval = true;
  err.facts = facts || {};
  err.exitCode = exitCode;
  return err;
}

function readPromoteSpecAcs(sourceRoot, cloneRoot, slug, config) {
  const candidates = [];
  const specsDir = config && typeof config.specsDir === 'string' ? config.specsDir : '';
  if (specsDir) {
    const replaced = specsDir.replace(/\{projectRoot\}/g, sourceRoot);
    const absDir = path.isAbsolute(replaced) ? replaced : path.resolve(sourceRoot, replaced);
    candidates.push(path.join(absDir, `${slug}.md`));
  }
  candidates.push(path.join(sourceRoot, '.sdw', 'specs', `${slug}.md`));
  candidates.push(path.join(cloneRoot, '.sdw', 'specs', `${slug}.md`));
  let dagPlanner = null;
  try { dagPlanner = require('./dag_planner.cjs'); } catch (e) { dagPlanner = null; }
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const content = fs.readFileSync(candidate, 'utf8');
      const acs = dagPlanner && typeof dagPlanner.parseAcceptanceCriteria === 'function'
        ? dagPlanner.parseAcceptanceCriteria(content)
        : [];
      if (Array.isArray(acs) && acs.length > 0) return acs;
    } catch (e) {}
  }
  return [];
}

function quotePathForCommand(value) {
  const str = String(value);
  if (process.platform === 'win32') {
    if (/["\r\n]/.test(str)) throw new Error(`Unsafe path for command substitution: ${str}`);
    return `"${str}"`;
  }
  return `'${str.replace(/'/g, "'\\''")}'`;
}

function runPromoteGateCommand(sourceRoot, command) {
  return spawnSync(command, {
    cwd: sourceRoot,
    shell: true,
    encoding: 'utf8',
    timeout: 600000
  });
}

// Spec 00153 AC4 (round-2 fix): loadConfig merges
// DEFAULT_CONFIG.enableTestingFeatures (false), so a merged
// enableTestingFeatures:false cannot distinguish an omitted key from an
// explicit false. Only an explicit false disables testing; an absent key
// preserves the legacy promote behavior (gates run). The merged config
// carries config.raw (the raw file content); direct configs fall back to
// their own key presence.
function isTestingExplicitlyDisabled(config) {
  if (!config || typeof config !== 'object') return false;
  const raw = config.raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if (!Object.prototype.hasOwnProperty.call(raw, 'enableTestingFeatures')) return false;
    return raw.enableTestingFeatures === false;
  }
  if (!Object.prototype.hasOwnProperty.call(config, 'enableTestingFeatures')) return false;
  return config.enableTestingFeatures === false;
}

function evaluatePromotedResult(ctx) {
  const { sourceRoot, cloneRoot, runId, slug, config, threshold } = ctx;
  const facts = { gates: {}, score: undefined, judge: null, review: null };
  const verification = (config && config.verification) || {};
  const gateSpecs = [];
  const reqBuild = Boolean((config && config.requiredBuild) || (typeof verification.buildCommand === 'string' && verification.buildCommand.trim()));
  // Spec 00153 AC4: with enableTestingFeatures:false test gates stay skipped
  // exactly as today and the selector is never invoked, at every promote gate.
  // Absence is not disabling: loadConfig merges DEFAULT_CONFIG (false), so an
  // omitted key must preserve the legacy promote behavior (gates run) and
  // only an explicit false skips. The merged config carries config.raw, so
  // check the raw file presence first; direct (unmerged) configs fall back to
  // their own key presence.
  const testingDisabled = isTestingExplicitlyDisabled(config);
  const reqTests = !testingDisabled && Boolean((config && config.runAllTests) || (typeof verification.testCommand === 'string' && verification.testCommand.trim()));
  if (reqBuild) gateSpecs.push(['build', (typeof verification.buildCommand === 'string' && verification.buildCommand.trim()) || 'npm run build']);
  const fullTestCommand = (typeof verification.testCommand === 'string' && verification.testCommand.trim()) || 'npm test';
  const resolvePromoteTestSelection = () => {
    const result = { command: fullTestCommand, scope: 'affected', fallbackReason: null, selected: [], total: 0, selectorMs: 0 };
    let selector = null;
    try { selector = require('./test_selection.cjs'); } catch (e) {}
    const scope = selector && typeof selector.resolveTestScope === 'function'
      ? selector.resolveTestScope(verification)
      : (verification.testScope === 'full' ? 'full' : 'affected');
    result.scope = scope;
    if (scope === 'full') { result.fallbackReason = 'full-mode'; return result; }
    if (ctx.fullTests === true || (ctx.state && ctx.state.verification && ctx.state.verification.fullTests === true)) {
      result.fallbackReason = 'full-mode';
      return result;
    }
    const affectedCommand = typeof verification.affectedTestCommand === 'string' && verification.affectedTestCommand.trim().length > 0
      ? verification.affectedTestCommand
      : null;
    if (!affectedCommand) { result.fallbackReason = 'no-affected-command'; return result; }
    if (!selector || typeof selector.selectAffectedTests !== 'function') {
      result.fallbackReason = 'selector-error';
      return result;
    }
    let changed = null;
    if (ctx.prePromoteTip) {
      const diffOut = tryGit(sourceRoot, ['diff', '--name-only', ctx.prePromoteTip]);
      if (diffOut === null) { result.fallbackReason = 'selector-error'; return result; }
      changed = diffOut ? diffOut.split(/\r?\n/).map(line => normalizePath(line.trim())).filter(Boolean) : [];
    }
    const selectorStart = Date.now();
    const selection = selector.selectAffectedTests({
      root: sourceRoot,
      changed,
      testPatterns: config && config.implementation && config.implementation.testPatterns,
      maxImportDepth: 1
    });
    result.selectorMs = Date.now() - selectorStart;
    result.selected = Array.isArray(selection.selected) ? selection.selected : [];
    result.total = typeof selection.total === 'number' ? selection.total : 0;
    if (selection.mode === 'affected') {
      result.command = affectedCommand.replace(/\{files\}/g, result.selected.map(s => quotePathForCommand(s.file)).join(' '));
      return result;
    }
    result.fallbackReason = selection.fallbackReason || 'selector-error';
    return result;
  };
  // Gates run at the top of every evaluation attempt: when the review step
  // moves the tip (fixer commits), the retry loop re-judges and re-reviews
  // the new tip, and it must also re-run the gates on it before ship-ready
  // can be recorded for that tip.
  const runPromoteGates = () => {
    facts.gates = {};
    // Spec 00153 AC4: keep the Step 4 skipped shape when testing is disabled.
    if (testingDisabled) facts.gates.test = { status: 'skipped', reason: 'enableTestingFeatures is false' };
    for (const [gateName, command] of gateSpecs) {
      const started = Date.now();
      const proc = runPromoteGateCommand(sourceRoot, command);
      const durationMs = Date.now() - started;
      if (proc.status !== 0) {
        facts.gates[gateName] = { status: 'failed', exitCode: proc.status || 1, durationMs, error: String(proc.stderr || proc.stdout || '').trim() };
        const detail = String(proc.stderr || proc.stdout || '').trim().split(/\r?\n/).slice(-3).join(' ');
        throw promoteEvalError(`verification gate "${gateName}" failed on the merged feature branch (gate ${gateName}): ${detail || 'command exited non-zero'}`, facts);
      }
      facts.gates[gateName] = { status: 'passed', exitCode: 0, durationMs };
    }
    if (reqTests) {
      const testSelectionResult = resolvePromoteTestSelection();
      const manifest = {
        scope: testSelectionResult.scope,
        fallbackReason: testSelectionResult.fallbackReason,
        selected: testSelectionResult.selected,
        total: testSelectionResult.total,
        selectorMs: testSelectionResult.selectorMs
      };
      const started = Date.now();
      const proc = runPromoteGateCommand(sourceRoot, testSelectionResult.command);
      const durationMs = Date.now() - started;
      if (proc.status !== 0) {
        facts.gates.test = { status: 'failed', exitCode: proc.status || 1, durationMs, error: String(proc.stderr || proc.stdout || '').trim(), ...manifest };
        const detail = String(proc.stderr || proc.stdout || '').trim().split(/\r?\n/).slice(-3).join(' ');
        throw promoteEvalError(`verification gate "test" failed on the merged feature branch (gate test): ${detail || 'command exited non-zero'}`, facts);
      }
      facts.gates.test = { status: 'passed', exitCode: 0, durationMs, ...manifest };
    }
  };

  const scoreEvaluator = require('./score_evaluator.cjs');
  const reviewEvaluator = require('./review_evaluator.cjs');
  const judgeConfig = scoreEvaluator.resolveJudgeConfig(config || {});
  const acs = readPromoteSpecAcs(sourceRoot, cloneRoot, slug, config);
  if (acs.length === 0) {
    throw promoteEvalError('Step 5 post-merge judge score is missing: no acceptance criteria could be read for the merged feature-branch result (judge score missing, threshold ' + threshold + ')', facts);
  }

  const evalDir = path.join(path.dirname(cloneRoot), 'promote-eval');
  fs.mkdirSync(evalDir, { recursive: true });
  const promptFileAbs = path.join(evalDir, 'promote-judge.prompt.md');
  const verdictFileAbs = path.join(evalDir, 'promote-judge.verdict.json');
  const verdictTipFileAbs = path.join(evalDir, 'promote-judge.verdict-tip.txt');
  const diffFileAbs = path.join(evalDir, 'promote-judge.diff.txt');
  const uncappedDiffFileAbs = path.join(evalDir, 'promote-judge-uncapped.diff.txt');
  const criteriaFileAbs = path.join(evalDir, 'promote-judge.criteria.txt');
  let verdictBoundTip = null;
  const readVerdictBoundTip = () => {
    try {
      const persisted = fs.readFileSync(verdictTipFileAbs, 'utf8').trim();
      if (persisted) return persisted;
    } catch (e) {}
    return verdictBoundTip;
  };
  const bindVerdictTip = (tip) => {
    verdictBoundTip = tip || null;
    if (tip) {
      try { fs.writeFileSync(verdictTipFileAbs, `${tip}\n`, 'utf8'); } catch (e) {}
    }
  };

  let scoreReport = null;
  let reviewFacts = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    runPromoteGates();
    const tipBeforeJudge = tryGit(sourceRoot, ['rev-parse', 'HEAD']);
    const judgeDiff = scoreEvaluator.collectDiff(sourceRoot, ctx.prePromoteTip);
    const judgeBundle = scoreEvaluator.buildJudgePrompt({
      slug,
      acs,
      diff: judgeDiff,
      criticity: judgeConfig.criticity,
      judge: judgeConfig,
      config,
      llmConfig: config && config.llmConfig,
      model: judgeConfig.model,
      effort: judgeConfig.effort,
      requestedEffort: judgeConfig.requestedEffort,
      effectiveEffort: judgeConfig.effectiveEffort,
      provider: judgeConfig.provider,
      diffFileName: 'promote-judge.diff.txt',
      uncappedDiffFileName: 'promote-judge-uncapped.diff.txt',
      uncappedDiffBaseLabel: 'prePromoteTip',
      uncappedDiffEmission: 'in the promote-eval directory'
    });
    fs.writeFileSync(promptFileAbs, judgeBundle.prompt, 'utf8');
    fs.writeFileSync(diffFileAbs, judgeDiff.text || '', 'utf8');
    fs.writeFileSync(criteriaFileAbs, judgeBundle.criteriaText, 'utf8');
    // Spec 00119: the truncated prompt promises split-judge completion from
    // an uncapped diff beside the capped one. Emit that artifact from
    // prePromoteTip (the same base collectDiff used) so the host can carve
    // subsets and mechanically merge a verdict instead of failing every
    // tail criterion on invisibility; a non-truncated iteration deletes
    // any stale artifact and advertises none (Step 5 parity).
    let uncappedDiffPath = null;
    if (judgeBundle.diffTruncated && typeof scoreEvaluator.collectUncappedDiff === 'function') {
      const uncappedDiff = scoreEvaluator.collectUncappedDiff(sourceRoot, ctx.prePromoteTip);
      fs.writeFileSync(uncappedDiffFileAbs, uncappedDiff.text || '', 'utf8');
      uncappedDiffPath = normalizePath(uncappedDiffFileAbs);
    } else {
      try { fs.rmSync(uncappedDiffFileAbs, { force: true }); } catch (e) {}
    }

    let verdict = null;
    if (judgeConfig.judgeMode === 'command') {
      if (!judgeConfig.command) {
        throw promoteEvalError(`Step 5 post-merge judge score is missing: scoring.judgeMode is "command" but no judge command is configured (judge score missing, threshold ${threshold})`, facts);
      }
      // A verdict left by a previous tip is stale: discard it and its tip
      // binding before running the command, so a command that exits 0
      // without writing a fresh verdict cannot be read back as a verdict
      // for the current tip.
      try { fs.rmSync(verdictFileAbs, { force: true }); } catch (e) {}
      try { fs.rmSync(verdictTipFileAbs, { force: true }); } catch (e) {}
      verdictBoundTip = null;
      fs.writeFileSync(verdictFileAbs, '', 'utf8');
      const judgeRun = scoreEvaluator.runJudgeCommand({
        config,
        judge: judgeConfig,
        promptFileAbs,
        verdictFileAbs,
        diffFileAbs,
        criteriaFileAbs,
        slug,
        targetRoot: sourceRoot
      });
      if (!judgeRun.success) {
        throw promoteEvalError(`Step 5 post-merge judge failed (judge score missing, threshold ${threshold}): ${judgeRun.error || 'judge command failed'}`, facts);
      }
      const judgeRead = scoreEvaluator.readVerdictFile(verdictFileAbs);
      if (!judgeRead.ok) {
        throw promoteEvalError(`Step 5 post-merge judge score is missing: ${judgeRead.error} (threshold ${threshold})`, facts);
      }
      verdict = judgeRead.verdict;
      if (tryGit(sourceRoot, ['rev-parse', 'HEAD']) !== tipBeforeJudge) {
        // The tip moved while the judge ran: the verdict judges the old tip.
        try { fs.rmSync(verdictFileAbs, { force: true }); } catch (e) {}
        try { fs.rmSync(verdictTipFileAbs, { force: true }); } catch (e) {}
        verdictBoundTip = null;
        if (attempt === 1) {
          throw promoteEvalError(`Step 5 post-merge judge verdict is stale: the feature branch tip moved during evaluation (judge score missing, threshold ${threshold})`, facts);
        }
        continue;
      }
      bindVerdictTip(tipBeforeJudge);
    } else if (fs.existsSync(verdictFileAbs) && (!readVerdictBoundTip() || readVerdictBoundTip() === tipBeforeJudge)) {
      const judgeRead = scoreEvaluator.readVerdictFile(verdictFileAbs);
      if (!judgeRead.ok) {
        throw promoteEvalError(`Step 5 post-merge judge score is missing: ${judgeRead.error} (threshold ${threshold})`, facts);
      }
      verdict = judgeRead.verdict;
      bindVerdictTip(tipBeforeJudge);
    } else {
      // A verdict bound to another tip is stale: discard it so the operator's
      // fresh verdict is accepted on the next run instead of looping exit 5.
      try { fs.rmSync(verdictFileAbs, { force: true }); } catch (e) {}
      try { fs.rmSync(verdictTipFileAbs, { force: true }); } catch (e) {}
      verdictBoundTip = null;
      try {
        const judgeEnvelope = scoreEvaluator.buildJudgeEnvelope({ slug, runId, targetRoot: sourceRoot, acs, diff: judgeDiff, judge: judgeConfig, config });
        const promoteJudgeEnvelope = {
          ...judgeEnvelope,
          promptFile: normalizePath(promptFileAbs),
          verdictFile: normalizePath(verdictFileAbs),
          ...(uncappedDiffPath ? { judgeUncappedDiffPath: uncappedDiffPath } : {}),
          submitCommand: `node skills/sdw-run/scripts/sdw_run.cjs sandbox promote --run-id ${runId}`
        };
        fs.writeFileSync(path.join(evalDir, 'promote-judge.envelope.json'), JSON.stringify(promoteJudgeEnvelope, null, 2) + '\n', 'utf8');
      } catch (e) {}
      // Bind the pending evaluation to the tip it was dispatched for: a tip
      // move before the verdict lands makes that verdict stale on resume.
      bindVerdictTip(tipBeforeJudge);
      facts.judge = { status: 'awaiting_judgment', verdictFile: normalizePath(verdictFileAbs), envelope: 'promote-judge.envelope.json', ...(uncappedDiffPath ? { judgeUncappedDiffPath: uncappedDiffPath } : {}) };
      throw promoteEvalError(`promotion paused pending a ${judgeConfig.judgeMode || 'subagent'} judge verdict for the merged feature-branch result; write the verdict JSON to ${normalizePath(verdictFileAbs)} and re-run sandbox promote --run-id ${runId}`, facts, 5);
    }

    const verdictValidation = scoreEvaluator.validateVerdict(verdict, { acs });
    if (!verdictValidation.valid) {
      throw promoteEvalError(`Step 5 post-merge judge score is missing or malformed (judge score, threshold ${threshold}): ${verdictValidation.errors.join('; ')}`, facts);
    }
    scoreReport = scoreEvaluator.applyVerdict(verdictValidation.data, {
      acs,
      minScore: threshold,
      touchedFiles: judgeDiff.files,
      judge: { ...judgeConfig, mode: judgeConfig.judgeMode || judgeConfig.mode, diffBytes: judgeBundle.diffBytes, diffTruncated: judgeBundle.diffTruncated }
    });
    if (uncappedDiffPath) scoreReport.judgeUncappedDiffPath = uncappedDiffPath;
    facts.score = scoreReport.score;
    facts.judge = scoreReport;
    if (!scoreReport.passed) {
      throw promoteEvalError(`Step 5 post-merge judge score ${scoreReport.score} is below threshold ${threshold} (judge score vs threshold)`, facts);
    }

    const reviewConfig = reviewEvaluator.resolveReviewConfig(config || {}, {});
    const reviewReportFile = path.join(evalDir, 'promote-review.report.json');
    // A report written for a previous tip is stale once the tip moves; the
    // retry loop re-judges and re-reviews the new tip, so drop it per attempt.
    if (attempt > 0) {
      try { if (fs.existsSync(reviewReportFile)) fs.unlinkSync(reviewReportFile); } catch (e) {}
    }
    const reviewTipFile = path.join(evalDir, 'promote-review.tip.txt');
    const boundReviewTip = (() => { try { return fs.readFileSync(reviewTipFile, 'utf8').trim(); } catch (e) { return null; } })();
    if (boundReviewTip && boundReviewTip !== tryGit(sourceRoot, ['rev-parse', 'HEAD'])) {
      // A report bound to another tip is stale: discard it so a fresh report
      // for the current tip is required instead of reusing the old review.
      try { fs.rmSync(reviewReportFile, { force: true }); fs.rmSync(reviewTipFile, { force: true }); } catch (e) {}
    }
    const validatePromoteReviewReport = () => {
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(reviewReportFile, 'utf8'));
      } catch (e) {
        facts.review = { status: 'failed', mode: reviewConfig.mode, passed: false };
        throw promoteEvalError(`Step 7 post-merge review report is malformed (review state: invalid report at ${normalizePath(reviewReportFile)}: ${e.message})`, facts);
      }
      const rv = reviewEvaluator.validateReviewReport(parsed);
      const blockingCount = rv.data ? rv.data.blockingCount : undefined;
      if (!rv.valid || !rv.data || rv.data.passed === false || blockingCount > 0) {
        facts.review = { status: 'failed', mode: reviewConfig.mode, passed: false, blockingCount };
        throw promoteEvalError(`Step 7 post-merge review refused (blocking findings: ${blockingCount === undefined ? 'unknown' : blockingCount}${rv.valid ? '' : `; ${rv.errors.join('; ')}`})`, facts);
      }
      return { mode: reviewConfig.mode, status: 'completed', passed: true, blockingCount: rv.data.blockingCount };
    };
    if (reviewConfig.mode !== 'command') {
      const reviewPromptFile = path.join(evalDir, 'promote-review.prompt.md');
      try {
        const reviewPrompt = reviewEvaluator.buildReviewerPrompt({
          slug,
          runId,
          diff: judgeDiff,
          touchedFiles: judgeDiff.files,
          acs,
          iteration: attempt + 1,
          config,
          llmConfig: config && config.llmConfig,
          reviewConfig,
          model: reviewConfig.model,
          effort: reviewConfig.effort,
          requestedEffort: reviewConfig.requestedEffort,
          effectiveEffort: reviewConfig.effectiveEffort
        });
        fs.writeFileSync(reviewPromptFile, reviewPrompt, 'utf8');
      } catch (e) {}
      try {
        const reviewEnvelope = reviewEvaluator.buildReviewerEnvelope({ slug, runId, targetRoot: sourceRoot, reviewConfig, iteration: attempt + 1, config });
        const promoteReviewEnvelope = {
          ...reviewEnvelope,
          promptFile: normalizePath(reviewPromptFile),
          reportFile: normalizePath(reviewReportFile),
          submitCommand: `node skills/sdw-run/scripts/sdw_run.cjs sandbox promote --run-id ${runId}`
        };
        fs.writeFileSync(path.join(evalDir, 'promote-review.envelope.json'), JSON.stringify(promoteReviewEnvelope, null, 2) + '\n', 'utf8');
      } catch (e) {}
      if (!fs.existsSync(reviewReportFile)) {
        // Bind the pending review to the tip it was dispatched for: a tip
        // move before the report lands makes that report stale on resume.
        try { fs.writeFileSync(reviewTipFile, `${tryGit(sourceRoot, ['rev-parse', 'HEAD'])}\n`, 'utf8'); } catch (e) {}
        facts.review = { status: 'pending', mode: reviewConfig.mode, envelope: 'promote-review.envelope.json', reportFile: normalizePath(reviewReportFile) };
        throw promoteEvalError(`Step 7 post-merge review is pending: write the review report to ${normalizePath(reviewReportFile)} and re-run sandbox promote --run-id ${runId}`, facts, 5);
      }
      reviewFacts = validatePromoteReviewReport();
      try { fs.writeFileSync(reviewTipFile, `${tryGit(sourceRoot, ['rev-parse', 'HEAD'])}\n`, 'utf8'); } catch (e) {}
      facts.review = reviewFacts;
    } else {
      if (!reviewConfig.command) {
        facts.review = { status: 'incomplete', mode: 'command' };
        throw promoteEvalError('Step 7 post-merge review is incomplete: codeReview.mode is "command" but no review command is configured (review state: incomplete)', facts);
      }
      try { if (fs.existsSync(reviewReportFile)) fs.unlinkSync(reviewReportFile); } catch (e) {}
      const reviewProc = spawnSync(reviewConfig.command, { cwd: sourceRoot, shell: true, encoding: 'utf8', timeout: 600000 });
      if (reviewProc.status !== 0) {
        const detail = String(reviewProc.stderr || reviewProc.stdout || '').trim().split(/\r?\n/).slice(-3).join(' ');
        facts.review = { status: 'failed', mode: 'command', blockingCount: 1, passed: false };
        throw promoteEvalError(`Step 7 post-merge review failed with blocking findings (review blocking): ${detail || 'review command exited non-zero'}`, facts);
      }
      // A command that writes a report must pass it; exit 0 without a report
      // keeps the legacy command contract (no report artifact is produced).
      reviewFacts = fs.existsSync(reviewReportFile)
        ? validatePromoteReviewReport()
        : { mode: 'command', status: 'completed', passed: true, blockingCount: 0 };
      facts.review = reviewFacts;
    }

    const tipAfterReview = tryGit(sourceRoot, ['rev-parse', 'HEAD']);
    if (!tipBeforeJudge || !tipAfterReview || tipAfterReview === tipBeforeJudge) break;
    if (attempt === 1) {
      throw promoteEvalError('Step 7 post-merge review changed the feature branch tip after the judge verdict (review state: tip moved)', facts);
    }
  }
  return { ...facts, scoreReport, review: reviewFacts };
}

// Spec 00093 AC1-AC19: fail-closed promotion preflight, fetch/merge onto the
// feature branch, and post-merge gates/judge/review evaluation recorded in the
// sandbox metadata. Promotion never pushes and never opens a pull request.
function promoteSandbox(sourceRootInput, runIdInput, sandboxDir, options = {}) {
  const sourceRoot = path.resolve(sourceRootInput || process.cwd());
  const runId = String(runIdInput || '').trim();
  if (!runId) throw new Error('A run id is required to promote a sandbox.');
  const refuse = (message) => {
    throw new Error(`Promotion refused for run "${runId}": ${message}`);
  };

  let metadata = readMetadata(sourceRoot, runId, sandboxDir);
  if (!metadata) metadata = findSandboxMetadataInHistory(sourceRoot, runId);
  if (!metadata) throw new Error(`Unknown sandbox run id "${runId}".`);

  const cloneRoot = clonePathFromMetadata(sourceRoot, metadata);
  if (metadata.sourceRoot && normalizePath(path.resolve(metadata.sourceRoot)) !== normalizePath(sourceRoot)) {
    refuse(`sandbox metadata source root "${normalizePath(metadata.sourceRoot)}" does not match the real workspace "${normalizePath(sourceRoot)}".`);
  }

  // A ship-ready run stays already promoted even after its clone was cleaned
  // (confirmed removal in the same multi-promote, or a later repeat
  // invocation): the promotion is recorded in metadata, so a duplicate
  // reports it and the sequence continues instead of hitting the
  // cleaned/missing-clone refusal below. Cleaned runs that never reached
  // ship-ready still refuse there.
  if (metadata.promoteStatus === 'ship-ready') {
    const existingBranch = metadata.promotedFeatureBranch || (metadata.promotion && metadata.promotion.featureBranch) || '-';
    const existingTip = metadata.promotedCommit || metadata.postMergeTip || metadata.promoteCommit || (metadata.promotion && (metadata.promotion.postMergeTip || metadata.promotion.promotedCommit)) || '-';
    const clonePresent = metadata.status !== 'cleaned' && fs.existsSync(cloneRoot);
    const message = clonePresent
      ? `[sandbox] Promotion already ship-ready for run "${runId}" on feature branch "${existingBranch}" (promoted commit ${existingTip}). No second merge was performed. Clone kept at ${normalizePath(cloneRoot)}. Proposed cleanup: node skills/sdw-run/scripts/sdw_run.cjs sandbox clean --run-id ${runId}`
      : `[sandbox] Promotion already ship-ready for run "${runId}" on feature branch "${existingBranch}" (promoted commit ${existingTip}). No second merge was performed. Clone not present at ${normalizePath(cloneRoot)}.`;
    return {
      alreadyPromoted: true,
      status: 'ship-ready',
      promoteStatus: 'ship-ready',
      runId,
      featureBranch: existingBranch,
      promotedFeatureBranch: existingBranch,
      promotedCommit: existingTip,
      prePromoteTip: metadata.prePromoteTip || (metadata.promotion && metadata.promotion.prePromoteTip) || null,
      message,
      plan: message,
      cloneRoot: normalizePath(cloneRoot),
      fenceRoot: normalizePath(cloneRoot)
    };
  }
  if (metadata.status === 'cleaned' || !fs.existsSync(cloneRoot) || !fs.existsSync(path.join(cloneRoot, '.git'))) {
    throw new Error(`Unknown sandbox run id "${runId}": sandbox clone is missing or cleaned (not found at ${normalizePath(cloneRoot)}).`);
  }

  const sandboxRunDir = path.dirname(cloneRoot);
  const metadataFile = path.join(sandboxRunDir, 'sandbox.json');
  const patchPromotionMetadata = (patch) => {
    const current = readJson(metadataFile) || metadata;
    const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
    writeJson(metadataFile, next);
    metadata = next;
    return next;
  };
  const writePromotionReport = () => {
    try {
      const fresh = readJson(metadataFile) || metadata;
      const report = renderReport(sourceRoot, fresh);
      fs.mkdirSync(sandboxRunDir, { recursive: true });
      fs.writeFileSync(path.join(sandboxRunDir, 'report.md'), report, 'utf8');
    } catch (e) {}
  };

  const state = readRunState(cloneRoot, runId);
  if (!state) refuse('sandbox run state is missing in the clone (Step 4 incomplete, no run state found).');
  if (state.status !== 'completed') {
    refuse(`sandbox run state is not completed (state: "${state.status || 'missing'}", Step 4 incomplete).`);
  }

  const step4 = (state.steps && (state.steps[4] || state.steps['4'])) || {};
  const tasks = step4.tasks && typeof step4.tasks === 'object' ? step4.tasks : null;
  if (!tasks || Object.keys(tasks).length === 0) {
    refuse('Step 4 tasks are missing (no Step 4 task evidence in the sandbox run state).');
  }
  for (const [taskId, task] of Object.entries(tasks)) {
    const taskStatus = (task && task.status) || 'missing';
    if (taskStatus !== 'completed' && taskStatus !== 'accepted') {
      refuse(`Step 4 task "${taskId}" is not accepted (task status: "${taskStatus}").`);
    }
  }

  const gates = step4.gates && typeof step4.gates === 'object' ? step4.gates : null;
  if (!gates || Object.keys(gates).length === 0) {
    refuse('Step 4 verification gates are missing (gate evidence missing in the sandbox run state).');
  }
  for (const [gateName, gate] of Object.entries(gates)) {
    const gateStatus = (gate && gate.status) || 'missing';
    if (gateStatus !== 'passed' && gateStatus !== 'skipped') {
      refuse(`Step 4 verification gate "${gateName}" has not passed (gate status: "${gateStatus}").`);
    }
  }

  const config = loadPromoteConfig(sourceRoot, options);
  const threshold = firstFiniteNumber(state.scoreThreshold, config.scoreMin, 9);
  const score = firstFiniteNumber(
    state.score,
    state.steps && state.steps[5] && state.steps[5].score,
    state.steps && state.steps[5] && state.steps[5].output && state.steps[5].output.score
  );
  if (score === undefined) {
    refuse(`Step 5 conformance score is missing (score: missing, threshold: ${threshold}).`);
  }
  if (score < threshold) {
    refuse(`Step 5 conformance score ${score} is below threshold ${threshold} (score vs threshold).`);
  }

  const step7 = (state.steps && (state.steps[7] || state.steps['7'])) || null;
  if (!step7) {
    refuse('Step 7 review is missing (review state: "missing", not completed).');
  }
  const rounds = step7.output && step7.output.codeReview && Array.isArray(step7.output.codeReview.rounds)
    ? step7.output.codeReview.rounds
    : [];
  const lastRoundReport = rounds.length > 0 ? (rounds[rounds.length - 1].report || {}) : {};
  let blockingCount = firstFiniteNumber(
    step7.output && step7.output.blockingCount,
    step7.blockingCount,
    step7.output && step7.output.codeReview && step7.output.codeReview.blockingCount,
    lastRoundReport.blockingCount
  );
  if (blockingCount === undefined) {
    const findings = (step7.output && step7.output.findings) || step7.findings;
    if (Array.isArray(findings)) {
      blockingCount = findings.filter((finding) => finding && (finding.blocking === true || finding.severity === 'blocking')).length;
    }
  }
  const reviewPassed = step7.output && typeof step7.output.passed === 'boolean'
    ? step7.output.passed
    : (typeof lastRoundReport.passed === 'boolean' ? lastRoundReport.passed : undefined);
  const reviewStatus = step7.status || 'missing';
  if (reviewStatus !== 'completed' || reviewPassed === false || (blockingCount !== undefined && blockingCount > 0) || (blockingCount === undefined && reviewPassed !== true)) {
    refuse(`Step 7 review is not completed (review state: "${reviewStatus}", blocking findings: ${blockingCount === undefined ? 'missing' : blockingCount}).`);
  }

  const baseCommit = metadata.baseCommit;
  if (!baseCommit) refuse('sandbox metadata is missing baseCommit, so the promotion range cannot be verified.');
  const sandboxBranch = metadata.branch || `sdw-sandbox/${runId}`;
  const rescueCommand = `git fetch ${normalizePath(cloneRoot)} ${sandboxBranch}:refs/heads/${sandboxBranch}`;

  const commitsOut = tryGit(cloneRoot, ['log', '--oneline', `${baseCommit}..HEAD`]);
  if (commitsOut === null) {
    refuse(`cannot read commit range ${baseCommit}..HEAD in the sandbox clone. Manual rescue: ${rescueCommand}`);
  }
  const commits = commitsOut.split(/\r?\n/).filter((line) => line.trim());
  if (commits.length === 0) {
    refuse(`nothing to promote: commit range ${baseCommit}..HEAD is empty for run "${runId}".`);
  }

  const changedFilesOut = tryGit(cloneRoot, ['diff', '--name-only', `${baseCommit}..HEAD`]);
  const changedFiles = changedFilesOut ? changedFilesOut.split(/\r?\n/).filter((line) => line.trim()).map(normalizePath) : [];
  const excluded = changedFiles.filter(isExcludedPromotePath);
  if (excluded.length > 0) {
    refuse(`sandbox commit range contains excluded path "${excluded[0]}"${excluded.length > 1 ? ` (also: ${excluded.slice(1).join(', ')})` : ''}; excluded paths under .sdw/state/, .sdw/sandbox/, .sandbox-marker.json, or node_modules are never promoted.`);
  }

  const originalBranch = tryGit(sourceRoot, ['symbolic-ref', '-q', '--short', 'HEAD']);
  if (!originalBranch) {
    refuse('real workspace HEAD is detached (detached HEAD); promotion refused with the real workspace unchanged.');
  }
  const porcelain = tryGit(sourceRoot, ['status', '--porcelain']);
  if (porcelain === null) {
    refuse('cannot read the real workspace git status; promotion refused.');
  }
  if (porcelain) {
    const dirtyFiles = parsePorcelainFiles(porcelain);
    refuse(`real workspace is dirty (${dirtyFiles.join(', ')}); commit, stash, or remove the dirty files before promoting. Nothing was mutated.`);
  }

  const slug = metadata.slug || state.specSlug || null;
  if (!slug) refuse('sandbox metadata is missing the specification slug, so the feature branch cannot be resolved.');
  const branching = resolvePromoteBranching(config);
  const featurePrefix = typeof branching.featurePrefix === 'string' ? branching.featurePrefix : 'feature/';
  const featureBranch = `${featurePrefix}${slug}`;
  const featureTip = tryGit(sourceRoot, ['rev-parse', '--verify', `refs/heads/${featureBranch}`]);
  let sourceTip = featureTip;
  let sourceDescription;
  if (featureTip) {
    sourceDescription = `existing feature branch ${featureBranch} tip ${featureTip}`;
  } else {
    const workBranch = typeof branching.workBranch === 'string' && branching.workBranch.trim() ? branching.workBranch.trim() : null;
    const workTip = workBranch ? tryGit(sourceRoot, ['rev-parse', '--verify', `refs/heads/${workBranch}`]) : null;
    if (workTip) {
      sourceTip = workTip;
      sourceDescription = `configured work lane ${workBranch} tip ${workTip}`;
    } else {
      sourceTip = tryGit(sourceRoot, ['rev-parse', 'HEAD']);
      sourceDescription = workBranch
        ? `current HEAD ${sourceTip} (work lane ${workBranch} not found locally)`
        : `current HEAD ${sourceTip}`;
    }
  }
  if (!sourceTip || !isAncestorCommit(sourceRoot, baseCommit, sourceTip)) {
    refuse(`baseCommit ${baseCommit} is not an ancestor of ${sourceDescription}. History may have been rewritten; promotion refused. Manual rescue: ${rescueCommand}`);
  }

  const sandboxTip = tryGit(cloneRoot, ['rev-parse', 'HEAD']);
  let mode = 'merge';
  if (sourceTip === baseCommit || isAncestorCommit(sourceRoot, sourceTip, baseCommit) || (sandboxTip && isAncestorCommit(cloneRoot, sourceTip, sandboxTip))) {
    mode = 'fast-forward';
  }

  const verification = (config && config.verification) || {};
  // Mirror Step 4 gate resolution: requiredBuild/runAllTests fall back to the
  // default npm commands when no explicit command is configured.
  const reqBuild = Boolean((config && config.requiredBuild) || (typeof verification.buildCommand === 'string' && verification.buildCommand.trim()));
  // Spec 00153 AC4: the dry-run plan must not plan a test gate while testing
  // is disabled, mirroring the skipped promote gate above. Absence is not
  // disabling (see isTestingExplicitlyDisabled): only explicit false skips.
  const testingDisabled = isTestingExplicitlyDisabled(config);
  const reqTests = !testingDisabled && Boolean((config && config.runAllTests) || (typeof verification.testCommand === 'string' && verification.testCommand.trim()));
  const plannedGates = [];
  if (reqBuild) plannedGates.push(`build: ${(typeof verification.buildCommand === 'string' && verification.buildCommand.trim()) || 'npm run build'}`);
  if (reqTests) plannedGates.push(`test: ${(typeof verification.testCommand === 'string' && verification.testCommand.trim()) || 'npm test'}`);
  const git = gitFacts(cloneRoot, baseCommit);
  const fenceRoot = normalizePath(cloneRoot);

  const planLines = [
    `[sandbox] Dry-run promotion plan for run "${runId}" (dry run, no mutations):`,
    `- Exclusive fence root (clone root): ${fenceRoot}`,
    `- Feature branch: ${featureBranch} (${featureTip ? `check out existing branch (tip ${featureTip})` : `create from ${sourceDescription}`})`,
    `- Merge mode: ${mode} of ${sandboxBranch} into ${featureBranch}`,
    `- Sandbox branch: ${sandboxBranch} (tip ${sandboxTip || 'unknown'}) fetched from the clone`,
    `- Base commit: ${baseCommit}`,
    '- Commits in baseCommit..HEAD:',
    ...commits.map((line) => `  ${line}`),
    '- Changed files in baseCommit..HEAD:',
    ...(changedFiles.length > 0 ? changedFiles.map((file) => `  ${file}`) : ['  (none)']),
    '- Diff stat:',
    ...(git.diffStat ? git.diffStat.split(/\r?\n/).map((line) => `  ${line}`) : ['  (no changes)']),
    `- Verification gates that would run after the merge: ${plannedGates.length > 0 ? plannedGates.join('; ') : 'none configured'}`,
    `- Step 5 judge evaluation that would run after the merge: judge conformance of the merged result against the specification acceptance criteria (threshold ${threshold})`,
    '- Step 7 review evaluation that would run after the merge: delegated code review of the merged result (zero blocking findings required)',
    '- Dry run: nothing was mutated in the real workspace or the clone.'
  ];
  const plan = planLines.join('\n');

  const runGitCapture = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8' });
  const promotionFactsFrom = (evalFacts, evalMessage) => {
    const currentTip = tryGit(sourceRoot, ['rev-parse', 'HEAD']);
    const gates = (evalFacts && evalFacts.gates) || {};
    return {
      featureBranch,
      prePromoteTip: pendingPrePromoteTip || prePromoteTipValue,
      postMergeTip: currentTip || promotedCommitValue,
      promotedCommit: currentTip || promotedCommitValue,
      promoteCommit: currentTip || promotedCommitValue,
      sandboxTip,
      score: evalFacts ? evalFacts.score : undefined,
      scoreThreshold: threshold,
      gates,
      gateResults: gates,
      judge: evalFacts ? evalFacts.judge : undefined,
      review: evalFacts ? evalFacts.review : undefined,
      ...(evalMessage ? { error: evalMessage } : {})
    };
  };
  let pendingPrePromoteTip = null;
  let promotedCommitValue = null;
  let prePromoteTipValue = null;

  const finishEvaluation = (evalCtx) => {
    try {
      const evalFacts = evaluatePromotedResult(evalCtx);
      const finalTip = tryGit(sourceRoot, ['rev-parse', 'HEAD']) || evalCtx.promotedCommit;
      const promotion = {
        featureBranch,
        prePromoteTip: evalCtx.prePromoteTip,
        postMergeTip: finalTip,
        promotedCommit: finalTip,
        promoteCommit: finalTip,
        sandboxTip,
        score: evalFacts.score,
        scoreThreshold: threshold,
        gates: evalFacts.gates,
        gateResults: evalFacts.gates,
        judge: evalFacts.judge,
        review: evalFacts.review
      };
      patchPromotionMetadata({
        status: 'promoted',
        promoteStatus: 'ship-ready',
        promotedAt: new Date().toISOString(),
        promotedFeatureBranch: featureBranch,
        prePromoteTip: evalCtx.prePromoteTip,
        promotedCommit: finalTip,
        promoteCommit: finalTip,
        postMergeTip: finalTip,
        sandboxTip,
        mergedAt: metadata.mergedAt || new Date().toISOString(),
        postMergeScore: evalFacts.score,
        promotionGates: evalFacts.gates,
        postMergeGates: evalFacts.gates,
        promotionJudge: evalFacts.judge,
        postMergeJudge: evalFacts.judge,
        promotionReview: evalFacts.review,
        postMergeReview: evalFacts.review,
        promotion
      });
      writePromotionReport();
      return { evalFacts, finalTip, promotion };
    } catch (err) {
      if (err && err.isPromoteEval) {
        const promotion = promotionFactsFrom(err.facts, err.message);
        patchPromotionMetadata({
          promoteStatus: 'pending-eval',
          promotedFeatureBranch: featureBranch,
          prePromoteTip: promotion.prePromoteTip,
          promotedCommit: promotion.promotedCommit,
          promoteCommit: promotion.promoteCommit,
          postMergeTip: promotion.postMergeTip,
          sandboxTip,
          promotionGates: promotion.gates,
          postMergeGates: promotion.gates,
          ...(promotion.score !== undefined ? { postMergeScore: promotion.score } : {}),
          ...(promotion.judge ? { promotionJudge: promotion.judge, postMergeJudge: promotion.judge } : {}),
          ...(promotion.review ? { promotionReview: promotion.review, postMergeReview: promotion.review } : {}),
          promotion
        });
        writePromotionReport();
        const wrapped = new Error(`Promotion refused for run "${runId}": ${err.message} Promotion is recorded as pending evaluation; the merge is left on ${featureBranch} and was not reverted automatically.`);
        wrapped.exitCode = err.exitCode || 1;
        throw wrapped;
      }
      throw err;
    }
  };

  if (metadata.promoteStatus === 'pending-eval') {
    if (options.dryRun) {
      const resumePlan = [
        `[sandbox] Dry-run promotion plan for run "${runId}" (resume pending evaluation, no merge):`,
        `- Feature branch: ${featureBranch}`,
        `- Pre-merge tip: ${metadata.prePromoteTip}`,
        '- Merge mode: none (already merged)',
        `- Evaluations that would resume: ${plannedGates.join('; ') || 'none configured'}, Step 5 judge, Step 7 review`
      ].join('\n');
      return { dryRun: true, status: 'dry-run', resume: true, runId, featureBranch, prePromoteTip: metadata.prePromoteTip, plan: resumePlan };
    }
    pendingPrePromoteTip = metadata.prePromoteTip || null;
    promotedCommitValue = metadata.promotedCommit || metadata.postMergeTip || null;
    if (!pendingPrePromoteTip) {
      refuse('promotion is pending evaluation but sandbox metadata is missing prePromoteTip.');
    }
    const currentBranch = tryGit(sourceRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (currentBranch !== featureBranch) {
      const switchProc = runGitCapture(sourceRoot, ['switch', featureBranch]);
      if (switchProc.status !== 0) {
        refuse(`cannot resume pending promotion on feature branch "${featureBranch}": ${String(switchProc.stderr || switchProc.stdout || '').trim()}`);
      }
    }
    const resumeTip = tryGit(sourceRoot, ['rev-parse', 'HEAD']) || promotedCommitValue;
    const { evalFacts, finalTip } = finishEvaluation({
      sourceRoot, cloneRoot, runId, slug, config, threshold, featureBranch,
      prePromoteTip: pendingPrePromoteTip, promotedCommit: resumeTip, sandboxTip, state
    });
    const resumeMessage = `[sandbox] Resumed pending promotion for run "${runId}": promotion ship-ready on feature branch "${featureBranch}" (pre-merge ${pendingPrePromoteTip}, post-merge ${finalTip}, sandbox ${sandboxTip}, score ${evalFacts.score}). No second merge was performed. Clone kept at ${normalizePath(cloneRoot)}. Proposed cleanup: node skills/sdw-run/scripts/sdw_run.cjs sandbox clean --run-id ${runId}`;
    return {
      status: 'promoted',
      promoteStatus: 'ship-ready',
      resumed: true,
      runId,
      featureBranch,
      promotedFeatureBranch: featureBranch,
      prePromoteTip: pendingPrePromoteTip,
      promotedCommit: finalTip,
      promoteCommit: finalTip,
      postMergeTip: finalTip,
      sandboxTip,
      score: evalFacts.score,
      gates: evalFacts.gates,
      message: resumeMessage,
      plan: resumeMessage
    };
  }

  if (!options.dryRun) {
    const existingSandboxTip = tryGit(sourceRoot, ['rev-parse', '--verify', `refs/heads/${sandboxBranch}`]);
    if (existingSandboxTip && sandboxTip && existingSandboxTip !== sandboxTip) {
      refuse(`local branch "${sandboxBranch}" already exists with divergent tip ${existingSandboxTip} (clone tip ${sandboxTip}); refusing to overwrite it. Manual rescue: ${rescueCommand}`);
    }

    if (featureTip) {
      const switchProc = runGitCapture(sourceRoot, ['switch', featureBranch]);
      if (switchProc.status !== 0) {
        refuse(`cannot check out feature branch "${featureBranch}": ${String(switchProc.stderr || switchProc.stdout || '').trim()}`);
      }
      prePromoteTipValue = featureTip;
    } else {
      const createProc = runGitCapture(sourceRoot, ['switch', '-c', featureBranch, sourceTip]);
      if (createProc.status !== 0) {
        refuse(`cannot create feature branch "${featureBranch}" from ${sourceDescription}: ${String(createProc.stderr || createProc.stdout || '').trim()}`);
      }
      prePromoteTipValue = sourceTip;
    }
    pendingPrePromoteTip = prePromoteTipValue;

    const fetchProc = runGitCapture(sourceRoot, ['fetch', cloneRoot, `${sandboxBranch}:refs/heads/${sandboxBranch}`]);
    if (fetchProc.status !== 0) {
      tryGit(sourceRoot, ['switch', originalBranch]);
      refuse(`fetch of "${sandboxBranch}" from the sandbox clone failed: ${String(fetchProc.stderr || fetchProc.stdout || '').trim()}. Manual rescue: ${rescueCommand}`);
    }

    const mergeProc = runGitCapture(sourceRoot, ['merge', '--no-edit', '-m', `promote(${slug}): sandbox run ${runId}`, `refs/heads/${sandboxBranch}`]);
    if (mergeProc.status !== 0) {
      const conflictsOut = tryGit(sourceRoot, ['diff', '--name-only', '--diff-filter=U']) || '';
      const conflicts = conflictsOut.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      if (fs.existsSync(path.join(sourceRoot, '.git', 'MERGE_HEAD')) || conflicts.length > 0) {
        runGitCapture(sourceRoot, ['merge', '--abort']);
      }
      tryGit(sourceRoot, ['switch', originalBranch]);
      refuse(`merge of "${sandboxBranch}" into "${featureBranch}" conflicts in ${conflicts.length > 0 ? conflicts.join(', ') : 'unknown files'}; merge aborted, feature branch left at ${prePromoteTipValue}, workspace restored to ${originalBranch}, sandbox clone untouched. Manual rescue: ${rescueCommand}`);
    }

    promotedCommitValue = tryGit(sourceRoot, ['rev-parse', 'HEAD']);
    patchPromotionMetadata({
      promoteStatus: 'pending-eval',
      promotedFeatureBranch: featureBranch,
      prePromoteTip: prePromoteTipValue,
      promotedCommit: promotedCommitValue,
      promoteCommit: promotedCommitValue,
      postMergeTip: promotedCommitValue,
      sandboxTip,
      mergedAt: new Date().toISOString(),
      promotion: {
        featureBranch,
        prePromoteTip: prePromoteTipValue,
        postMergeTip: promotedCommitValue,
        promotedCommit: promotedCommitValue,
        promoteCommit: promotedCommitValue,
        sandboxTip
      }
    });
    writePromotionReport();

    const { evalFacts, finalTip } = finishEvaluation({
      sourceRoot, cloneRoot, runId, slug, config, threshold, featureBranch,
      prePromoteTip: prePromoteTipValue, promotedCommit: promotedCommitValue, sandboxTip, state
    });
    const successMessage = `[sandbox] Promotion ship-ready for run "${runId}" on feature branch "${featureBranch}" (pre-merge ${prePromoteTipValue}, post-merge ${finalTip}, sandbox ${sandboxTip}, score ${evalFacts.score}). Clone kept at ${normalizePath(cloneRoot)}. Proposed cleanup: node skills/sdw-run/scripts/sdw_run.cjs sandbox clean --run-id ${runId}`;
    return {
      status: 'promoted',
      promoteStatus: 'ship-ready',
      runId,
      featureBranch,
      promotedFeatureBranch: featureBranch,
      prePromoteTip: prePromoteTipValue,
      promotedCommit: finalTip,
      promoteCommit: finalTip,
      postMergeTip: finalTip,
      sandboxTip,
      score: evalFacts.score,
      gates: evalFacts.gates,
      message: successMessage,
      plan: successMessage
    };
  }

  return {
    dryRun: true,
    runId,
    status: 'dry-run',
    cloneRoot: fenceRoot,
    fenceRoot,
    featureBranch,
    featureBranchExists: Boolean(featureTip),
    mode,
    sandboxBranch,
    sandboxTip,
    baseCommit,
    sourceTip,
    originalBranch,
    commits,
    changedFiles,
    diffStat: git.diffStat,
    plannedGates,
    score,
    scoreThreshold: threshold,
    plan
  };
}

function cleanSandbox(sourceRoot, runId, sandboxDir) {
  const metadata = readMetadata(sourceRoot, runId, sandboxDir);
  if (!metadata) {
    // An interrupted creation can leave the target directory without metadata.
    const orphanDir = getSandboxDir(sourceRoot, runId, sandboxDir);
    if (!fs.existsSync(orphanDir)) throw new Error(`Unknown sandbox run id "${runId}".`);
    removeTree(orphanDir);
    if (fs.existsSync(orphanDir)) {
      throw new Error(`Failed to remove orphaned sandbox directory at ${normalizePath(orphanDir)}. Remove it manually and retry.`);
    }
    return { runId, status: 'cleaned', orphan: true, removedAt: new Date().toISOString() };
  }
  try {
    writeReport(sourceRoot, runId, sandboxDir);
  } catch (err) {
    console.warn(`[sandbox] Warning: could not refresh report before cleanup: ${err.message}`);
  }
  const cloneRoot = clonePathFromMetadata(sourceRoot, metadata);
  removeTree(cloneRoot);
  if (fs.existsSync(cloneRoot)) {
    throw new Error(`Failed to remove sandbox clone at ${normalizePath(cloneRoot)}. Remove it manually and retry "sandbox clean".`);
  }
  return updateMetadata(sourceRoot, runId, { status: 'cleaned', cleanedAt: new Date().toISOString() }, sandboxDir);
}

module.exports = {
  normalizePath,
  isGitRepo,
  isDirty,
  sandboxParent,
  getSandboxDir,
  getCloneDir,
  getMetadataPath,
  getReportPath,
  readMarker,
  renderSandboxFence,
  sandboxFenceOptions,
  readMetadata,
  updateMetadata,
  createSandbox,
  listSandboxes,
  renderReport,
  suggestSandboxFixes,
  writeReport,
  refreshReportForRoot,
  promoteSandbox,
  cleanSandbox
};

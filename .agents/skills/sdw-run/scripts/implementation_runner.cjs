'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync, execSync } = require('child_process');
const stateManager = require('./state_manager.cjs');
const { WORKER_ENVIRONMENT_BLOCK } = require('./worker_environment.cjs');
const { renderTemplate, resolveDispatchIdentity, prependRoleBrief } = require('./prompt_templates.cjs');

function normalizePath(p) {
  return p.replace(/\\/g, '/');
}

/**
 * Strips checkout-absolute `<checkoutRoot>/` prefixes from prompt text before
 * hashing (Spec 00130), so prompt hash pins stay machine-independent.
 * The checkout root defaults to this script's repository root; a caller may
 * pass an explicit checkoutRoot (for example a simulated second checkout).
 * Fenced (sandbox) prompts embed two roots: the clone fence root and the real
 * source workspace, so callers may pass an array `[cloneRoot, sourceRoot]`.
 * Bare roots (no trailing slash) are replaced with `<checkoutRoot>` instead of
 * being dropped, so absolutePaths `--root "<root>"` and fence lines stay
 * structurally intact.
 */
function normalizePromptPaths(text, checkoutRoot) {
  if (typeof text !== 'string') {
    throw new Error('normalizePromptPaths: prompt text must be a string');
  }
  const requestedRoots = checkoutRoot === undefined ? []
    : (Array.isArray(checkoutRoot) ? checkoutRoot : [checkoutRoot]);
  if (requestedRoots.some((r) => typeof r !== 'string' || !r.trim())) {
    // `null` is a non-string here and is rejected like any other invalid value;
    // only an omitted (undefined) checkoutRoot falls back to the repo root.
    throw new Error('normalizePromptPaths: checkoutRoot must be a string when provided');
  }
  const roots = new Set();
  const addRoot = (value) => {
    const normalized = typeof value === 'string'
      ? normalizePath(value).replace(/\/+$/, '')
      : '';
    if (normalized) roots.add(normalized);
  };
  for (const r of requestedRoots) addRoot(r);
  addRoot(path.resolve(__dirname, '../../..'));
  // Longest root first so a nested checkout root is consumed before the
  // shorter root that contains it.
  const orderedRoots = [...roots].sort((a, b) => b.length - a.length);
  let normalizedText = text;
  // `<root>/...` (finish-command script path, absolute skills roots): drop the
  // root so the parsed remainder is project-relative. Roots are matched in
  // both separator forms: producers normalize most embeddings to forward
  // slashes, but a native Windows path.join embedding (for example the
  // skillsRoot template substitution) keeps backslashes, and those must not
  // survive normalization either. Other backslashes in prompt text (diff
  // contents, escapes) are left untouched.
  for (const root of orderedRoots) {
    normalizedText = normalizedText.split(`${root}/`).join('');
    const backslashRoot = root.split('/').join('\\');
    if (backslashRoot !== root) {
      normalizedText = normalizedText.split(`${backslashRoot}\\`).join('');
    }
  }
  // Bare `<root>` (absolutePaths `--root "<root>"`, working directory line,
  // sandbox fence): keep a stable token so the surrounding structure survives.
  // Replacement is boundary-aware: a longer sibling path that merely starts
  // with the root (`/srv/repository` for root `/srv/repo`) is not a bare root
  // and must survive untouched, in both separator forms.
  for (const root of orderedRoots) {
    const variants = [...new Set([root, root.split('/').join('\\')])];
    for (const variant of variants) {
      const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      normalizedText = normalizedText.replace(
        new RegExp(`(^|[^A-Za-z0-9._-])${escaped}(?![A-Za-z0-9._-])`, 'g'),
        '$1<checkoutRoot>');
    }
  }
  return normalizedText;
}

function resolveTaskBriefRole(task, refineMode) {
  if (refineMode) return 'refiner';
  const declared = task && (task.role || task.type);
  if (typeof declared === 'string' && declared.trim()) return declared.trim();
  // Turbo's synthetic task carries no planner-declared role; its catalog role
  // is implementation so the brief and config-resolved identity render.
  if (task && task.turbo === true) return 'implementation';
  const taskId = task && typeof task.id === 'string' ? task.id : '';
  if (taskId.endsWith('-test')) return 'test_author';
  if (taskId.endsWith('-impl')) return 'implementation';
  return null;
}

/**
 * Rewrites the shared report contract for command-mode workers (Spec 00191).
 *
 * Both parent-addressed anchors must be present. A missing anchor fails closed:
 * String.replace silently no-ops on an absent pattern, which would emit a
 * parent-worded contract to a command-mode worker while the terminal section
 * names the CLI as submitter.
 */
function applyCommandModeReportContract(reportContract) {
  if (typeof reportContract !== 'string') {
    throw new Error('applyCommandModeReportContract: report contract text must be a string');
  }
  const anchors = [
    { from: 'Reply to the parent agent', to: 'Reply to the CLI' },
    { from: 'the parent will abandon', to: 'the CLI will abandon' }
  ];
  const missing = anchors
    .filter(anchor => !reportContract.includes(anchor.from))
    .map(anchor => anchor.from);
  if (missing.length > 0) {
    throw new Error(`applyCommandModeReportContract: missing command-mode anchor(s): ${missing.join(', ')}`);
  }
  let rewritten = reportContract;
  for (const anchor of anchors) {
    rewritten = rewritten.replace(anchor.from, anchor.to);
  }
  return rewritten;
}

/**
 * Renders the dispatch prompt for a DAG task (Spec 028).
 *
 * The prompt is a complete brief: assigned criteria verbatim, the criteria it
 * must not regress, its target files, a scope fence, dependency context,
 * partial progress inherited from an abandoned dispatch, explicit prohibitions,
 * an honest evidence template, a report contract, and a mode-aware terminal
 * submission section naming the owner of `task finish`.
 */
function renderTaskPrompt(options) {
  const {
    targetRoot, specSlug, specPath, runId, stateDir, task, specAcs, useWorktrees, taskWorktreeRel,
    dagTasks, taskStates, abandonments, absolutePaths, refineMode, testPatterns: optTestPatterns
  } = options;
  const hasTestingConfig = (options.enableTestingFeatures !== undefined) ||
    (options.config && options.config.enableTestingFeatures !== undefined);

  const enableTestingFeatures = hasTestingConfig
    ? (options.enableTestingFeatures !== undefined
      ? Boolean(options.enableTestingFeatures)
      : Boolean(options.config.enableTestingFeatures))
    : (task && (task.role === 'test_author' || (task.dependencies && task.dependencies.some(d => d.includes('-test')))));
  const root = targetRoot ? path.resolve(targetRoot) : process.cwd();
  const absStateDir = stateDir ? (path.isAbsolute(stateDir) ? stateDir : path.resolve(root, stateDir)) : path.join(root, '.sdw', 'state');
  const taskPromptDir = path.join(absStateDir, specSlug, runId);

  const testPatterns = (Array.isArray(optTestPatterns) && optTestPatterns.length > 0)
    ? optTestPatterns
    : (Array.isArray(task && task.testPatterns) && task.testPatterns.length > 0
      ? task.testPatterns
      : ['tests/**', '**/*.test.*', '**/*.spec.*']);
  const patternsDisplay = testPatterns.join(', ');
  const declaredTestFiles = (Array.isArray(task && task.declaredTestFiles) ? task.declaredTestFiles : [])
    .map(f => normalizePath(String(f || '').trim()))
    .filter(Boolean);
  const declaredTestsDisplay = declaredTestFiles.join(', ');
  const declaredTestsBackticked = declaredTestFiles.map(f => `\`${f}\``).join(', ');

  if (!fs.existsSync(taskPromptDir)) {
    fs.mkdirSync(taskPromptDir, { recursive: true });
  }

  const promptFileAbs = path.join(taskPromptDir, `task-${task.id}.prompt.md`);
  const evidenceFileAbs = path.join(taskPromptDir, `task-${task.id}.evidence.json`);

  const promptFileRel = normalizePath(path.relative(root, promptFileAbs));
  const evidenceFileRel = normalizePath(path.relative(root, evidenceFileAbs));

  const workingDirRel = (useWorktrees && taskWorktreeRel) ? normalizePath(taskWorktreeRel) : '.';
  const workingDirDisplay = absolutePaths ? normalizePath(root) : workingDirRel;
  const evidenceDisplay = absolutePaths ? normalizePath(evidenceFileAbs) : evidenceFileRel;

  const coveredAcs = Array.isArray(task.coveredAcs) ? task.coveredAcs : [];
  const normalizedAcs = Array.isArray(specAcs)
    ? specAcs.map(ac => (typeof ac === 'string' ? { id: ac, text: '' } : { id: ac.id, text: ac.text || '' }))
    : [];

  const assignedAcs = normalizedAcs.filter(ac => coveredAcs.includes(ac.id));
  const remainingAcs = normalizedAcs.filter(ac => !coveredAcs.includes(ac.id));

  const dependencies = Array.isArray(task.dependencies) ? task.dependencies : [];
  const acceptedById = (taskStates && typeof taskStates === 'object') ? taskStates : {};

  const specNumberMatch = String(specSlug || '').match(/^(\d+)(?:-|$)/);
  const displayTaskId = specNumberMatch ? `${specNumberMatch[1]}-${task.id}` : task.id;

  let prompt = `# Implementation Task Prompt: ${displayTaskId} (${specSlug})\n\n`;

  prompt += `## Task Context\n`;
  prompt += `- **Task ID:** ${displayTaskId}\n`;
  prompt += `- **Task Title:** ${task.title || task.id}\n`;
  prompt += `- **Specification:** ${specPath ? normalizePath(specPath) : '(not recorded)'}\n`;
  prompt += `- **Specification Slug:** ${specSlug}\n`;
  prompt += `- **Run ID:** ${runId}\n`;
  prompt += `- **Working Directory:** \`${workingDirDisplay}\`\n`;
  prompt += `- **Evidence File Destination:** \`${evidenceDisplay}\`\n\n`;

  if (absolutePaths) {
    try {
      const sandboxMod = require('./sandbox.cjs');
      const fence = sandboxMod.renderSandboxFence({ fenceRoot: root });
      if (fence) prompt += `${fence}\n`;
    } catch (e) {}
  }

  prompt += `${WORKER_ENVIRONMENT_BLOCK}\n\n`;

  if (refineMode) {
    prompt += `${renderTemplate('refine-mode')}\n\n`;
  }

  prompt += `## Description\n`;
  prompt += `${task.description || 'Implement the assigned requirements in accordance with the specification.'}\n\n`;

  if (options.projectContext) {
    prompt += `${String(options.projectContext).trim()}\n\n`;
  }

  prompt += `## Assigned Acceptance Criteria\n`;
  if (assignedAcs.length > 0) {
    assignedAcs.forEach(ac => { prompt += `- ${ac.id}: ${ac.text || '(see specification)'}\n`; });
  } else {
    prompt += `- (none assigned; treat the task description as the requirement)\n`;
  }
  prompt += `\n`;

  if (remainingAcs.length > 0) {
    prompt += `## Remaining Acceptance Criteria (do not regress)\n`;
    prompt += `Other tasks own these criteria. Do not claim them and do not break them:\n`;
    prompt += remainingAcs.map(ac => `- ${ac.id}`).join('\n') + `\n\n`;
  }

  const role = task && task.role;

  prompt += `## Target Files\n`;
  if (Array.isArray(task.targetFiles) && task.targetFiles.length > 0) {
    task.targetFiles.forEach(f => { prompt += `- \`${normalizePath(f)}\`\n`; });
  } else if (role === 'test_author') {
    prompt += `- Test files matching configured test file patterns (${patternsDisplay}).\n`;
  } else {
    prompt += `- No explicit targets. Modify the minimum number of files required to satisfy the assigned criteria.\n`;
  }
  prompt += `\n`;

  prompt += `## Scope Fence\n`;
  prompt += `- **Write fence:** read any project file (the specification's Exact files first as primary context); write only files in the task write set below. Role segregation still governs which files each role may write.\n`;
  if (role === 'test_author') {
    prompt += `- **Permitted:** only test files matching configured test file patterns (${patternsDisplay}).\n`;
    prompt += `- **Forbidden:** modifying production code files. All non-test files are strictly prohibited.\n`;
  } else if (role === 'implementation' && enableTestingFeatures) {
    if (declaredTestFiles.length > 0) {
      prompt += `- **Permitted:** production code files (the target files above, plus new production files required by the assigned criteria), plus the spec-declared regression test files: ${declaredTestsBackticked}.\n`;
      prompt += `- **Forbidden:** modifying any other test file matching configured test file patterns (${patternsDisplay}). The test-file prohibition is waived only for the spec-declared regression test files named here.\n`;
    } else {
      prompt += `- **Permitted:** only production code files (the target files above, plus new production files required by the assigned criteria). All test files are explicitly excluded.\n`;
      prompt += `- **Forbidden:** modifying test files matching configured test file patterns (${patternsDisplay}). Test file modifications are strictly prohibited.\n`;
    }
  } else {
    prompt += `- **Permitted:** the target files above, plus new files required by the assigned criteria.\n`;
  }
  prompt += `- **Forbidden:** files owned by other tasks, \`.sdw/state/**\`, task prompt and evidence files of other tasks, and \`.git/**\`.\n`;
  if (specPath) {
    prompt += `- **Forbidden:** editing the specification (\`${normalizePath(specPath)}\`); report a needed spec change instead.\n`;
  }
  prompt += `\n`;

  if (dependencies.length > 0) {
    const acceptedDeps = dependencies
      .map(depId => ({ depId, record: acceptedById[depId] }))
      .filter(entry => entry.record && entry.record.status === 'completed');
    if (acceptedDeps.length > 0) {
      prompt += `## Dependency Context\n`;
      prompt += `Previously accepted tasks this task builds on:\n`;
      acceptedDeps.forEach(({ depId, record }) => {
        const files = Array.isArray(record.filesChanged) && record.filesChanged.length > 0
          ? record.filesChanged.map(normalizePath).join(', ')
          : '(no files recorded)';
        const summary = String(record.summary || '(no summary recorded)').replace(/\s+/g, ' ').trim();
        prompt += `- ${depId}: ${summary} — files: ${files}\n`;
      });
      prompt += `\n`;
    }
  }

  const abandoned = Array.isArray(abandonments)
    ? abandonments.filter(entry => entry && entry.taskId === task.id)
    : [];
  if (abandoned.length > 0) {
    const lastAbandonment = abandoned[abandoned.length - 1];
    const dirty = collectModifiedPaths(root);
    prompt += `## Prior Partial Progress\n`;
    prompt += `A previous worker was abandoned for this task: ${lastAbandonment.reason || 'no reason recorded'}.\n`;
    if (dirty.length > 0) {
      prompt += `The working tree already carries modifications. Inspect them first and keep what is correct; do not revert blindly:\n`;
      dirty.slice(0, 20).forEach(f => { prompt += `- \`${f}\`\n`; });
      if (dirty.length > 20) prompt += `- ... and ${dirty.length - 20} more modified path(s)\n`;
    } else {
      prompt += `The working tree carries no modifications, so start from the current files.\n`;
    }
    prompt += `\n`;
  }

  if (task.contextPrompt) {
    let cp = task.contextPrompt;
    if (!enableTestingFeatures) {
      cp = cp
        .replace(/Satisfy the existing test suite[^\n]*\n?/gi, '')
        .replace(/without modifying test files[^\n]*/gi, '')
        .trim();
    }
    prompt += `## Architectural Guidance\n`;
    prompt += `${cp}\n\n`;
  }

  if (role === 'test_author') {
    prompt += `${renderTemplate('test-author-instructions')}\n\n`;
  } else if (role === 'implementation') {
    prompt += renderTemplate('implementation-instructions', {
      IMPL_INSTRUCTIONS: enableTestingFeatures
        ? (declaredTestFiles.length > 0
          ? `Satisfy the existing test suite. Create or update and run the spec-declared regression test files (${declaredTestsDisplay}); they are mandatory deliverables. Modifying any other test files is strictly prohibited.`
          : 'Satisfy the existing test suite. Modifying test files is strictly prohibited.')
        : 'Satisfy assigned acceptance criteria directly in accordance with sdw-rules.'
    }) + '\n\n';
  }

  if (role === 'implementation') {
    prompt += `${renderTemplate('invariant-sweep')}\n\n`;
  }

  prompt += `${renderTemplate('implementation-rules')}\n\n`;

  if (enableTestingFeatures) {
    prompt += `${renderTemplate('test-discipline')}\n\n`;
  }

  const roleProhibition = role === 'test_author'
    ? '- Modifying production code files is strictly prohibited. You may only create or modify test files.\n'
    : (role === 'implementation' && enableTestingFeatures
      ? (declaredTestFiles.length > 0
        ? `- Modifying test files is strictly prohibited except the spec-declared regression test files: ${declaredTestsBackticked}. Test suite assertions must not be weakened or altered.\n`
        : '- Modifying test files is strictly prohibited. Test suite assertions must not be weakened or altered.\n')
      : '');
  prompt += renderTemplate('prohibited-actions', {
    ROLE_PROHIBITION: roleProhibition,
    TEST_RECORD_LINE: enableTestingFeatures ? '- Do not record a test you did not execute.\n' : ''
  }) + '\n\n';

  prompt += `## Evidence Schema (\`${evidenceDisplay}\`)\n`;
  prompt += `Write this file when the work is done. Fill every field honestly; no field is pre-filled:\n`;
  prompt += `\`\`\`json\n`;
  const evidenceExample = {
    taskId: task.id,
    status: '',
    acIds: [],
    filesChanged: [],
    ...(task.turbo === true ? {
      acEvidence: Object.fromEntries(assignedAcs.map((ac) => [ac.id, '<existing project-relative file>::<test name or line>']))
    } : {}),
    exactFileWaivers: [{
      path: '<project-relative exact-file path intentionally left unchanged>',
      reason: '<non-empty truthful reason it was left unchanged; never a token edit made only to satisfy the gate>'
    }],
    writeSetDeclarations: [{
      path: '<project-relative file referenced by the specification but outside the task write set>',
      reason: '<non-empty truthful reason the file had to change>'
    }],
    noChange: false,
    noChangeReason: '<non-empty reason; required only when noChange is true>',
    tests: [{
      name: '<short test name>',
      status: '',
      command: '<command you ran>',
      result: '<exit code and summary>'
    }],
    summary: ''
  };
  prompt += JSON.stringify(evidenceExample, null, 2) + `\n`;
  prompt += `\`\`\`\n`;
  prompt += renderTemplate('evidence-notes', {
    FILES_CHANGED_SUFFIX: refineMode ? '; `[]` is required when the refinement changed nothing' : '',
    SUMMARY_BULLET: role === 'implementation'
      ? '- `summary`: one or two sentences describing what changed; the summary must also list invariants considered and sibling writers checked (and the differential diff count when applicable).'
      : '- `summary`: one or two sentences describing what changed.'
  }) + '\n\n';
  if (task.turbo === true) {
    prompt += 'Turbo evidence gate: `acEvidence` must map EVERY assigned acceptance criterion to a non-empty pointer naming an existing project-relative file, optionally suffixed with `::testName` or `:line` (for example `skills/example.cjs::my test`). A missing or unresolvable pointer rejects acceptance before the checkpoint commit and names the uncovered criteria.\n\n';
  }
  if (declaredTestFiles.length > 0) {
    prompt += `Declared regression tests gate: \`filesChanged\` must include every spec-declared regression test file (${declaredTestsBackticked}) and \`tests\` must record at least one \`passed\` entry whose \`name\` or \`command\` names each declared file. A missing declared test change or passing entry rejects acceptance before the checkpoint commit.\n\n`;
  }

  // Submission ownership follows the dispatch mode (spec 00190): the host
  // submits in subagent mode, the CLI accepts the evidence file in command
  // mode. With no explicit mode the legacy command-shaped section is kept for
  // renderers that are not part of a dispatch run.
  const dispatchMode = options.dispatchMode;
  let reportContract = renderTemplate('report-contract');
  let submissionNextAction = '';
  if (dispatchMode === 'subagent') {
    submissionNextAction = 'The parent submits `task finish` from the evidence file path after the worker reports; do not run it yourself.';
  } else if (dispatchMode === 'command') {
    reportContract = applyCommandModeReportContract(reportContract);
    submissionNextAction = 'The CLI accepts the evidence file and submits the task after the subprocess exits; do not run `task finish` from the subprocess.';
  }
  prompt += `${reportContract}\n`;
  if (submissionNextAction) prompt += `${submissionNextAction}\n`;
  prompt += `\n`;

  prompt += `## Finish Command\n`;
  if (dispatchMode === 'subagent') {
    prompt += `Do not run \`task finish\` yourself. After the worker reports, the parent submits \`task finish\` from the evidence file path; the parent owns submission and the worker must not run it.\n`;
  } else if (dispatchMode === 'command') {
    prompt += `Do not run \`task finish\` from the subprocess. After the subprocess exits, the CLI accepts the evidence file and submits the task; the CLI owns submission and the subprocess must not run \`task finish\`.\n`;
  } else {
    prompt += `Run this once the evidence file exists:\n`;
    prompt += `\`\`\`bash\n`;
    prompt += `node "${normalizePath(path.join(__dirname, 'sdw_run.cjs'))}" task finish --run-id ${runId} --task ${task.id} --evidence ${absolutePaths ? `"${evidenceDisplay}"` : evidenceFileRel}${absolutePaths ? ` --root "${normalizePath(root)}"` : ''}\n`;
    prompt += `\`\`\`\n`;
  }

  const briefRole = resolveTaskBriefRole(task, refineMode);
  const taskModel = (task && task.model) || options.model;
  const taskEffort = (task && task.effort) || options.effort;
  const requestedEffort = options.requestedEffort !== undefined
    ? options.requestedEffort
    : ((task && task.effort) || undefined);
  const identity = resolveDispatchIdentity(briefRole, {
    config: options.config,
    llmConfig: options.llmConfig,
    model: taskModel,
    effort: taskEffort,
    requestedEffort,
    effectiveEffort: options.effectiveEffort,
    provider: options.provider,
    harness: options.harness || options.harnessAdapter,
    env: options.env
  });
  prompt = prependRoleBrief(prompt, identity);

  fs.writeFileSync(promptFileAbs, prompt, 'utf8');

  return {
    promptFileAbs,
    promptFileRel,
    evidenceFileAbs,
    evidenceFileRel,
    workingDirRel,
    promptBytes: Buffer.byteLength(prompt, 'utf8')
  };
}

/**
 * Lists working-tree paths with uncommitted modifications (Spec 028 AC14).
 */
function collectModifiedPaths(root) {
  try {
    const statusOut = execSync('git status --porcelain', {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
    return statusOut.split('\n')
      .map(line => line.trim().replace(/^[A-Z?]{1,2}\s+/, '').trim())
      .filter(Boolean)
      .map(line => normalizePath(line.replace(/^"(.*)"$/, '$1')))
      .filter(p => !p.startsWith('.sdw/state/'));
  } catch (e) {
    return [];
  }
}

/**
 * Checks if all DAG dependencies for a task are completed.
 */
function checkTaskDependencies(dagPlan, taskId, completedTaskIds = new Set()) {
  if (!dagPlan || !Array.isArray(dagPlan.tasks)) {
    return { satisfied: true, missingDependencies: [] };
  }

  const targetTask = dagPlan.tasks.find(t => t.id === taskId);
  if (!targetTask) {
    return { satisfied: true, missingDependencies: [] };
  }

  const dependencies = targetTask.dependencies || [];
  const missing = [];
  for (const depId of dependencies) {
    if (!completedTaskIds.has(depId)) {
      missing.push(depId);
    }
  }

  return {
    satisfied: missing.length === 0,
    missingDependencies: missing
  };
}

/**
 * Creates an isolated git worktree for a task branching from the primary tree HEAD.
 */
function createTaskWorktree(targetRoot, runId, taskId) {
  const root = targetRoot ? path.resolve(targetRoot) : process.cwd();
  const worktreeRel = `.sdw/worktrees/${runId}/${taskId}`;
  const worktreeAbs = path.join(root, worktreeRel);
  const taskBranch = `task/${runId}/${taskId}`;

  const baseCommit = execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf8' }).trim();

  const addProc = spawnSync('git', ['worktree', 'add', worktreeRel, '-b', taskBranch, 'HEAD'], {
    cwd: root,
    encoding: 'utf8'
  });

  if (addProc.status !== 0) {
    throw new Error(`Failed to create git worktree at ${worktreeRel}: ${addProc.stderr || 'git worktree add error'}`);
  }

  return {
    worktreeRel: normalizePath(worktreeRel),
    worktreeAbs: normalizePath(worktreeAbs),
    branch: taskBranch,
    baseCommit
  };
}

/**
 * Captures the working-tree state at dispatch time (Spec 028 AC24, AC27).
 *
 * Records the paths already dirty before the task started, with a content hash
 * for each, so a task can be corroborated by comparing content instead of
 * trusting filesystem timestamps (which have coarse granularity on some hosts).
 */
function captureDispatchBaseline(root) {
  const cwd = root ? path.resolve(root) : process.cwd();
  const dirty = collectModifiedPaths(cwd);
  const hashes = {};
  for (const relPath of dirty) {
    try {
      const absPath = path.resolve(cwd, relPath);
      if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
        hashes[relPath] = crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
      } else {
        // Deleted (or non-file) at dispatch: record null so an unchanged
        // inherited deletion is distinguishable from a path whose content
        // was never captured.
        hashes[relPath] = null;
      }
    } catch (e) {
      // Unreadable at dispatch: no hash entry, so never inherited dirt.
    }
  }
  let head = null;
  try {
    const proc = spawnSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    if (proc.status === 0 && proc.stdout && proc.stdout.trim()) head = proc.stdout.trim();
  } catch (e) {}
  return { dirty, hashes, head };
}

function hashFile(root, relPath) {
  try {
    const absPath = path.resolve(root, relPath);
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return null;
    return crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
  } catch (e) {
    return null;
  }
}

/**
 * Whether tracked paths changed since a dispatch baseline (spec 00123 review).
 *
 * Compares `git diff --name-only` against the baseline HEAD (falling back to
 * HEAD for legacy baselines) so staged and unstaged edits, staged new files,
 * deletions, and edits committed after dispatch all count. Untracked paths
 * never appear in that diff and are ignored, mirroring Step 6 tracked-only
 * capture. A baseline-dirty path whose current hash still matches the
 * dispatch hash (including null for a path already deleted at dispatch) is
 * inherited dirt, not a new change. A path captured without a hash is never
 * inherited. Non-git workspaces have no tracked paths and report false; a
 * git diff that cannot run fails closed with true.
 */
function hasNewTrackedChanges(root, baseline) {
  const cwd = root ? path.resolve(root) : process.cwd();
  if (!fs.existsSync(path.join(cwd, '.git'))) return false;
  const baselineDirty = new Set(Array.isArray(baseline && baseline.dirty) ? baseline.dirty.map(normalizePath) : []);
  const baselineHashes = new Map();
  if (baseline && baseline.hashes && typeof baseline.hashes === 'object') {
    for (const [relPath, hash] of Object.entries(baseline.hashes)) {
      baselineHashes.set(normalizePath(relPath), hash);
    }
  }
  const target = baseline && typeof baseline.head === 'string' && baseline.head.trim() ? baseline.head.trim() : 'HEAD';
  const diffProc = spawnSync('git', ['diff', '--name-only', '-z', target, '--'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore']
  });
  if (diffProc.status !== 0) return true;
  const changedPaths = String(diffProc.stdout || '').split('\0')
    .map(p => p.trim())
    .filter(Boolean)
    .map(p => normalizePath(p.replace(/^"(.*)"$/, '$1')).replace(/^\.\//, ''));
  for (const relPath of changedPaths) {
    if (baselineDirty.has(relPath) && baselineHashes.has(relPath)
      && baselineHashes.get(relPath) === hashFile(cwd, relPath)) {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Whether a task worktree carries changes a no-change claim must not skip
 * (spec 00123 review): any `git status --porcelain` entry (tracked edits,
 * staged files, untracked files) or a worktree HEAD that has diverged from
 * the primary HEAD through commits made inside the worktree. A status or
 * rev-parse that cannot run fails closed with true.
 */
function hasWorktreeChanges(worktreeAbs, primaryRoot) {
  if (!worktreeAbs || !fs.existsSync(worktreeAbs)) return false;
  const statusProc = spawnSync('git', ['status', '--porcelain'], {
    cwd: worktreeAbs,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore']
  });
  if (statusProc.status !== 0) return true;
  if (String(statusProc.stdout || '').trim()) return true;
  if (primaryRoot) {
    const revParse = (cwd) => {
      const proc = spawnSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      return proc.status === 0 && proc.stdout ? proc.stdout.trim() : null;
    };
    const worktreeHead = revParse(worktreeAbs);
    const primaryHead = revParse(primaryRoot);
    if (!worktreeHead || !primaryHead) return true;
    if (worktreeHead !== primaryHead) return true;
  }
  return false;
}

/**
 * Checks whether a task produced real changes (Spec 015 AC14/AC15, Spec 028 AC27).
 *
 * In primary-tree mode a listed file corroborates the task only when it is
 * modified now and either it was clean at dispatch or its content differs from
 * the hash captured then, so edits inherited from an earlier task never
 * satisfy the check. Non-git workspaces fall back to existence only (AC28).
 */
function checkTaskChanges(targetRoot, taskWorktreeAbs, useWorktrees, filesChanged = [], options = {}) {
  const root = targetRoot ? path.resolve(targetRoot) : process.cwd();
  const baseline = options.baseline && typeof options.baseline === 'object' ? options.baseline : null;
  const baselineDirty = new Set(Array.isArray(baseline && baseline.dirty) ? baseline.dirty.map(normalizePath) : []);
  const baselineHashes = (baseline && baseline.hashes && typeof baseline.hashes === 'object') ? baseline.hashes : {};

  const isInheritedDirt = (relPath) => {
    if (!baselineDirty.has(normalizePath(relPath))) return false;
    const priorHash = baselineHashes[normalizePath(relPath)];
    if (!priorHash) return false;
    const currentHash = hashFile(root, relPath);
    return currentHash === priorHash;
  };

  if (useWorktrees && taskWorktreeAbs && fs.existsSync(taskWorktreeAbs)) {
    try {
      const statusOut = execSync('git status --porcelain', {
        cwd: taskWorktreeAbs,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      }).trim();
      return Boolean(statusOut);
    } catch (e) {
      return false;
    }
  }

  // Primary-tree mode
  const isGit = fs.existsSync(path.join(root, '.git'));
  if (!isGit) {
    if (filesChanged && filesChanged.length > 0) {
      return filesChanged.every(f => fs.existsSync(path.resolve(root, f)));
    }
    return false;
  }

  try {
    const changed = new Set();
    const statusOut = execSync('git status --porcelain', {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();

    if (statusOut) {
      statusOut.split('\n')
        .map(l => l.trim().replace(/^[A-Z?]{1,2}\s+/, '').trim())
        .map(p => p.replace(/^"(.*)"$/, '$1'))
        .map(normalizePath)
        .map(p => p.replace(/^\.\//, ''))
        .forEach(p => changed.add(p));
    }

    const diffOut = execSync('git diff --name-only HEAD', {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    if (diffOut) {
      diffOut.split('\n').map(l => normalizePath(l.trim())).filter(Boolean).forEach(p => changed.add(p));
    }

    for (const f of filesChanged) {
      const normF = normalizePath(f).replace(/^\.\//, '');
      if (changed.has(normF) && !isInheritedDirt(normF)) {
        return true;
      }
    }
  } catch (e) {
    return false;
  }

  return false;
}

/**
 * Commits changes inside task worktree, cherry-picks into primary tree, and cleans up worktree.
 */
function integrateTaskWorktree(options) {
  const { targetRoot, specSlug, taskId, taskWorktreeAbs, taskWorktreeRel, taskBranch } = options;
  const root = targetRoot ? path.resolve(targetRoot) : process.cwd();

  // 1. Commit inside task worktree (argv form: no shell interpolation of specSlug/taskId)
  const addProc = spawnSync('git', ['add', '-A'], { cwd: taskWorktreeAbs, stdio: 'ignore' });
  if (addProc.status !== 0) {
    throw new Error(`Failed to stage changes for task ${taskId} in worktree ${taskWorktreeRel}.`);
  }
  const commitProc = spawnSync('git', ['commit', '-m', `task(${specSlug}): ${taskId}`], {
    cwd: taskWorktreeAbs,
    stdio: 'ignore'
  });
  if (commitProc.status !== 0) {
    throw new Error(`Failed to commit changes for task ${taskId} in worktree ${taskWorktreeRel}.`);
  }
  const revProc = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: taskWorktreeAbs,
    encoding: 'utf8'
  });
  if (revProc.status !== 0 || !revProc.stdout) {
    throw new Error(`Failed to resolve task commit SHA for task ${taskId}.`);
  }
  const taskCommitSha = String(revProc.stdout).trim();

  // 2. Cherry-pick into primary tree (argv form: commit SHA passed without shell)
  const cherryProc = spawnSync('git', ['cherry-pick', taskCommitSha], { cwd: root, stdio: 'ignore' });
  if (cherryProc.status !== 0) {
    // Preserves worktree for inspection on conflict
    const conflictErr = new Error(`Cherry-pick conflict during integration of task ${taskId} (commit ${taskCommitSha}). Worktree preserved at ${taskWorktreeRel}.`);
    conflictErr.isConflict = true;
    conflictErr.commitSha = taskCommitSha;
    throw conflictErr;
  }

  // 3. Safe cleanup of worktree and branch (argv form: no shell interpolation)
  try {
    const rmProc = spawnSync('git', ['worktree', 'remove', taskWorktreeRel], { cwd: root, stdio: 'ignore' });
    if (rmProc.status !== 0) throw new Error('git worktree remove failed');
    // The cherry-pick above integrated the task commit as a new SHA, so the task
    // branch tip is never an ancestor of HEAD: `-d` would always refuse (AC13).
    const delProc = spawnSync('git', ['branch', '-D', taskBranch], { cwd: root, stdio: 'ignore' });
    if (delProc.status !== 0) throw new Error('git branch delete failed');
  } catch (rmErr) {
    console.warn(`[sdw-run] Warning: Failed to cleanly remove worktree ${taskWorktreeRel}: ${rmErr.message}`);
  }

  return {
    commitSha: taskCommitSha,
    integrated: true
  };
}

/**
 * Executes implementation command in command mode with token substitution and environment allowlist.
 */
function executeTaskCommand(options) {
  const { config, task, promptFile, evidenceFile, targetRoot, worktreeDir, specSlug } = options;
  const root = targetRoot ? path.resolve(targetRoot) : process.cwd();
  const cwd = worktreeDir ? (path.isAbsolute(worktreeDir) ? worktreeDir : path.resolve(root, worktreeDir)) : root;

  const implConfig = (config && config.implementation) || {};
  const rawCommand = implConfig.command;
  if (!rawCommand || typeof rawCommand !== 'string') {
    return {
      success: false,
      exitCode: 1,
      error: 'Missing implementation.command configuration in command mode.'
    };
  }

  const absPromptFile = normalizePath(path.resolve(root, promptFile));
  const absEvidenceFile = normalizePath(path.resolve(root, evidenceFile));
  const absWorkingDir = normalizePath(cwd);
  const absTargetRoot = normalizePath(root);

  // Token substitutions (AC22). Path-valued tokens are shell-quoted per spec 015
  // (Security): an unquoted path breaks the command on spaces and metacharacters.
  const quotePath = (value) => {
    const str = String(value);
    if (process.platform === 'win32') {
      if (/["\r\n]/.test(str)) throw new Error(`Unsafe path for command substitution: ${str}`);
      return `"${str}"`;
    }
    return `'${str.replace(/'/g, "'\\''")}'`;
  };
  const substituted = rawCommand
    .replace(/\{taskId\}/g, task.id)
    .replace(/\{promptFile\}/g, quotePath(absPromptFile))
    .replace(/\{evidenceFile\}/g, quotePath(absEvidenceFile))
    .replace(/\{workingDir\}/g, quotePath(absWorkingDir))
    .replace(/\{targetRoot\}/g, quotePath(absTargetRoot))
    .replace(/\{cwd\}/g, quotePath(absWorkingDir))
    .replace(/\{slug\}/g, specSlug);

  // Environment allowlist (AC23)
  const defaultAllowlist = ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'TEMP', 'TMP', 'NODE_PATH', 'LANG', 'LC_ALL'];
  const allowlist = implConfig.envAllowlist || defaultAllowlist;
  const filteredEnv = {};
  for (const key of allowlist) {
    const foundKey = Object.keys(process.env).find(k => k.toUpperCase() === key.toUpperCase());
    if (foundKey) {
      filteredEnv[key] = process.env[foundKey];
    }
  }

  // SDW variables (AC23)
  filteredEnv.SDW_TASK_ID = task.id;
  filteredEnv.SDW_TASK_ROLE = task.role || '';
  filteredEnv.SDW_PROMPT_FILE = absPromptFile;
  filteredEnv.SDW_EVIDENCE_FILE = absEvidenceFile;
  filteredEnv.SDW_WORKING_DIR = absWorkingDir;
  filteredEnv.SDW_TARGET_ROOT = absTargetRoot;
  filteredEnv.SDW_SPEC_SLUG = specSlug;
  const acList = Array.isArray(task.coveredAcs)
    ? task.coveredAcs
    : (Array.isArray(task.acceptanceCriteria)
      ? task.acceptanceCriteria
      : (Array.isArray(task.acIds) ? task.acIds : []));
  filteredEnv.SDW_AC_IDS = acList.join(',');

  const timeoutMs = implConfig.timeoutMs || 1800000;

  console.log(`[Step 4: Command Mode] Executing task command for ${task.id}...`);
  const proc = spawnSync(substituted, {
    cwd,
    shell: true,
    env: filteredEnv,
    timeout: timeoutMs,
    encoding: 'utf8'
  });

  if (proc.error && proc.error.code === 'ETIMEDOUT') {
    console.error(`[Step 4: Command Mode] Command exceeded timeout of ${timeoutMs}ms for task ${task.id}.`);
    return {
      success: false,
      timedOut: true,
      exitCode: 1,
      error: `Implementation command timed out after ${timeoutMs}ms.`
    };
  }

  if (proc.status !== 0) {
    const errMsg = proc.stderr ? proc.stderr.trim() : `Command exited with status ${proc.status}`;
    console.error(`[Step 4: Command Mode] Implementation command failed for task ${task.id}: ${errMsg}`);
    return {
      success: false,
      exitCode: proc.status || 1,
      error: errMsg
    };
  }

  return {
    success: true,
    exitCode: 0,
    output: proc.stdout
  };
}

module.exports = {
  normalizePromptPaths,
  applyCommandModeReportContract,
  renderTaskPrompt,
  collectModifiedPaths,
  captureDispatchBaseline,
  hashFile,
  hasNewTrackedChanges,
  hasWorktreeChanges,
  checkTaskDependencies,
  createTaskWorktree,
  checkTaskChanges,
  integrateTaskWorktree,
  executeTaskCommand
};

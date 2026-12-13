'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { followUpRootFlag } = require('./harness_adapters.cjs');
const { DEFAULT_TEST_PATTERNS, isTestFile } = require('./evidence_validator.cjs');
const { WORKER_ENVIRONMENT_BLOCK } = require('./worker_environment.cjs');

// Spec 00102 (#132): regression test files added by the fixer for a finding
// fix are omitted from the fixer envelope targetFiles (derived from finding
// locations only), so the review fix scope fence must permit test files
// matching the configured test patterns, plus test/** additions, while
// still rejecting non-test files outside the envelope.
function resolveFixerTestPatterns(input) {
  let patterns = null;
  if (Array.isArray(input)) {
    patterns = input;
  } else if (input && typeof input === 'object' && Array.isArray(input.testPatterns)) {
    patterns = input.testPatterns;
  }
  const effective = [...((patterns && patterns.length > 0) ? patterns : DEFAULT_TEST_PATTERNS)];
  if (!effective.includes('test/**')) effective.push('test/**');
  return effective;
}

const DEFAULT_MODE = 'subagent';
const DEFAULT_MAX_ITERATIONS = 5;
const ALLOWED_MODES = ['subagent', 'cli', 'command'];
const SEVERITIES = ['critical', 'warning', 'info'];
const SEVERITY_ALIASES = { nitpick: 'info' };

function normalizeSeverity(value) {
  const key = value === undefined || value === null ? '' : String(value).trim().toLowerCase();
  return SEVERITY_ALIASES[key] || key;
}

function normalizePath(p) {
  return p ? p.replace(/\\/g, '/') : '';
}

function normOpt(val) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  return s.length > 0 ? s : null;
}

function sandboxFenceFor(options = {}) {
  const cloneRaw = options.fenceRoot || options.cloneRoot || options.sandboxRoot || null;
  if (!cloneRaw) return null;
  try {
    const sandboxMod = require('./sandbox.cjs');
    return sandboxMod.sandboxFenceOptions({
      fenceRoot: cloneRaw,
      sourceRoot: options.sourceRoot || null
    });
  } catch (e) {
    return null;
  }
}

/**
 * Resolves codeReview configuration settings (Spec 00076 AC1, AC2, AC16, Spec 00080 AC2/AC4).
 * Explicit llmConfig.reviewer wins over the legacy codeReview knobs, then "current".
 * Legacy knobs remain supported overrides. Command mode records the key without
 * changing dispatch behaviour.
 */
function resolveReviewConfig(config = {}, cliOverrides = {}) {
  const codeReview = (cliOverrides && typeof cliOverrides.codeReview === 'object' && cliOverrides.codeReview)
    ? cliOverrides.codeReview
    : ((config && typeof config.codeReview === 'object' && config.codeReview) ? config.codeReview : {});
  const rawMode = typeof codeReview.mode === 'string' ? codeReview.mode.trim().toLowerCase() : null;
  const mode = ALLOWED_MODES.includes(rawMode) ? rawMode : DEFAULT_MODE;

  let maxIterations = DEFAULT_MAX_ITERATIONS;
  if (cliOverrides && cliOverrides.reviewMaxIterations !== undefined) {
    const parsed = Number(cliOverrides.reviewMaxIterations);
    if (!isNaN(parsed) && parsed >= 1) maxIterations = Math.floor(parsed);
  } else if (codeReview.maxIterations !== undefined) {
    const parsed = Number(codeReview.maxIterations);
    if (!isNaN(parsed) && parsed >= 1) maxIterations = Math.floor(parsed);
  }

  let llmModel = null;
  let llmEffort = null;
  let llmSource = null;
  try {
    const effective = { ...(config || {}) };
    if (cliOverrides && cliOverrides.llmConfig && !effective.llmConfig) {
      effective.llmConfig = cliOverrides.llmConfig;
    }
    const llmMod = require('../../sdw-config/scripts/llm_config.cjs');
    if (llmMod && typeof llmMod.resolveLlmConfig === 'function') {
      const resolved = llmMod.resolveLlmConfig(effective, 'reviewer');
      if (resolved && typeof resolved === 'object') {
        llmModel = resolved.model;
        llmEffort = resolved.effort;
        llmSource = resolved.source;
      }
    }
  } catch (_) {
    // fall through to legacy
  }

  return {
    mode,
    maxIterations,
    command: normOpt(codeReview.command),
    model: llmModel || normOpt(codeReview.model),
    effort: llmEffort || normOpt(codeReview.effort),
    llmSource: llmSource || null
  };
}

/**
 * Resolves directory and file paths for Step 7 code review and local fix loops.
 */
function resolveReviewPaths(options = {}) {
  const { slug, runId, targetRoot, stateDir, iteration = 1 } = options;
  const baseDir = stateDir ? path.resolve(targetRoot, stateDir) : path.resolve(targetRoot, '.sdw', 'state');
  const reviewDir = slug && runId
    ? path.join(baseDir, slug, runId)
    : baseDir;

  const promptFile = path.join(reviewDir, `step-7-review-round-${iteration}.prompt.md`);
  const reportFile = path.join(reviewDir, `step-7-review-round-${iteration}.report.json`);
  const fixPromptFile = path.join(reviewDir, `step-7-fix-round-${iteration}.prompt.md`);
  const fixEvidenceFile = path.join(reviewDir, `step-7-fix-round-${iteration}.evidence.json`);

  return {
    dir: reviewDir,
    promptFileAbs: promptFile,
    reportFileAbs: reportFile,
    promptFileRel: normalizePath(path.relative(targetRoot, promptFile)),
    reportFileRel: normalizePath(path.relative(targetRoot, reportFile)),
    fixPromptFileAbs: fixPromptFile,
    fixEvidenceFileAbs: fixEvidenceFile,
    fixPromptFileRel: normalizePath(path.relative(targetRoot, fixPromptFile)),
    fixEvidenceFileRel: normalizePath(path.relative(targetRoot, fixEvidenceFile))
  };
}

/**
 * Builds the dispatch envelope for the fresh-context reviewer subagent (Spec 00076 AC3-AC5, Spec 00080 AC3).
 * Carries the resolved llmConfig.reviewer model and effort.
 */
function buildReviewerEnvelope(options = {}) {
  const { slug, runId, targetRoot, stateDir, skillsRoot, reviewConfig = {}, iteration = 1 } = options;
  const paths = resolveReviewPaths({ slug, runId, targetRoot, stateDir, iteration });
  const resolvedSkillsRoot = skillsRoot || 'skills';

  let llmRes = null;
  try {
    const effective = (options.config && typeof options.config === 'object') ? options.config : {};
    const merged = { ...effective };
    if (options.llmConfig && typeof options.llmConfig === 'object') {
      merged.llmConfig = options.llmConfig;
    }
    if (merged.llmConfig || merged.codeReview || merged.harness) {
      const llmMod = require('../../sdw-config/scripts/llm_config.cjs');
      if (llmMod && typeof llmMod.resolveLlmConfig === 'function') {
        llmRes = llmMod.resolveLlmConfig(merged, 'reviewer');
      }
    }
  } catch (_) {
    llmRes = null;
  }
  const hasExplicit = Boolean(
    (options.llmConfig && options.llmConfig.reviewer !== undefined) ||
    (options.config && options.config.llmConfig && options.config.llmConfig.reviewer !== undefined)
  );
  const model = hasExplicit && llmRes ? llmRes.model : (reviewConfig.model || (llmRes && llmRes.model) || null);
  const effort = hasExplicit && llmRes ? (llmRes.effort || reviewConfig.effort || null) : (reviewConfig.effort || (llmRes && llmRes.effort) || null);

  // Spec 00080 AC8: unavailable configured model falls back to "current".
  let finalModel = model;
  let finalEffort = effort;
  try {
    const available = (options && Array.isArray(options.availableModels) && options.availableModels)
      || (options && options.config && Array.isArray(options.config.availableModels) && options.config.availableModels)
      || null;
    if (available && available.length > 0 && finalModel && finalModel !== 'current' && !available.includes(finalModel)) {
      const llmMod = require('../../sdw-config/scripts/llm_config.cjs');
      if (llmMod && typeof llmMod.applyModelFallback === 'function') {
        const fb = llmMod.applyModelFallback('reviewer', { model: finalModel, effort: finalEffort, source: null }, available);
        finalModel = fb.model;
        finalEffort = fb.effort;
      } else {
        console.warn(
          `[sdw-llm] Fallback: role "reviewer" requested model "${finalModel}" unavailable in active harness; using fallback source "current".`
        );
        finalModel = 'current';
      }
    }
  } catch (_) {
    // fallback must never fail the run
  }

  const envelope = {
    type: 'review',
    role: 'code_reviewer',
    permissions: 'read_only',
    slug,
    runId,
    iteration,
    model: finalModel,
    effort: finalEffort,
    skillsRoot: resolvedSkillsRoot,
    promptFile: paths.promptFileRel,
    reportFile: paths.reportFileRel,
    submitCommand: `node "${resolvedSkillsRoot}/sdw-run/scripts/sdw_run.cjs" review submit --run-id ${runId} --report ${paths.reportFileRel}${followUpRootFlag(targetRoot)}`
  };
  const fenceOpts = sandboxFenceFor(options);
  if (fenceOpts) {
    envelope.fenceRoot = fenceOpts.fenceRoot;
    envelope.sandboxRoot = fenceOpts.sandboxRoot;
    envelope.cwd = fenceOpts.fenceRoot;
    envelope.workingDir = fenceOpts.fenceRoot;
    envelope.sandboxFence = fenceOpts.fenceText;
  }
  return envelope;
}

/**
 * Synthesizes the reviewer prompt with read-only fencing, repository instructions,
 * memory traps, sdw-rules, and defect-class aggregation guidance (Spec 00076 AC4-AC7).
 */
function buildReviewerPrompt(options = {}) {
  const {
    slug,
    runId,
    skillsRoot = 'skills',
    diff = {},
    touchedFiles = [],
    acs = [],
    instructions = '',
    traps = [],
    iteration = 1
  } = options;

  const lines = [];
  lines.push(`# Code Review Brief: ${slug} (Round ${iteration})`);
  lines.push('');
  lines.push(`- **Run ID:** ${runId || 'unknown'}`);
  lines.push('- **Review Mode:** fresh_context_subagent');
  lines.push('- **Access Level:** strictly read-only (zero file mutations permitted)');
  lines.push('');
  const fenceOpts = sandboxFenceFor(options);
  if (fenceOpts) {
    lines.push(fenceOpts.fenceText);
  }
  lines.push(WORKER_ENVIRONMENT_BLOCK);
  lines.push('');
  lines.push('## Fenced Context & Security Guardrails');
  lines.push('You are an impartial, fresh-context code reviewer. You have no prior conversation turns or implementation transcript.');
  lines.push('- **PROHIBITION:** You are strictly forbidden from modifying, creating, or deleting files in the workspace.');
  lines.push('- **PROHIBITION:** Running `git commit`, `git push`, `git checkout`, or any mutating git commands is strictly prohibited.');
  lines.push('- You must inspect the code diff and touched files against project standards and acceptance criteria.');
  lines.push('');

  if (instructions && instructions.trim()) {
    lines.push('## Repository Instructions (Project Authority)');
    lines.push(instructions.trim());
    lines.push('');
  }

  lines.push('## Quality Standards & Harness Guardrails (sdw-rules)');
  lines.push(`Load and apply \`${skillsRoot}/sdw-rules/SKILL.md\` (or \`.agents/skills/sdw-rules/SKILL.md\`) and its anti-patterns reference.`);
  lines.push('Enforce:');
  lines.push('1. Architectural simplicity (strict YAGNI, no speculative abstractions, no premature generalizations).');
  lines.push('2. Surgical scope adherence (only files required for the feature should be touched).');
  lines.push('3. Implementation soundness, correctness, and edge-case handling.');
  lines.push('4. Performance efficiency and computational overhead elimination.');
  lines.push('');

  if (Array.isArray(traps) && traps.length > 0) {
    lines.push('## Active Project Traps & Invariants (sdw-memory)');
    traps.forEach(trap => {
      lines.push(`- **[${trap.slug || 'trap'}]:** ${trap.scenario || ''} -> ${trap.recommendation || trap.rule || ''}`);
    });
    lines.push('');
  }

  if (Array.isArray(acs) && acs.length > 0) {
    lines.push('## Specification Acceptance Criteria');
    acs.forEach(ac => lines.push(`- ${ac.id}: ${ac.text}`));
    lines.push('');
  }

  lines.push(`## Code Diff (${(diff.files || []).length} file(s), ${diff.bytes || 0} bytes)`);
  if (touchedFiles.length > 0) {
    lines.push('### Touched Files');
    touchedFiles.forEach(f => lines.push(`- ${f}`));
    lines.push('');
  }
  lines.push('```diff');
  lines.push(diff.text || '(empty diff)');
  lines.push('```');
  lines.push('');

  lines.push('## Defect Aggregation & Reporting Policy');
  lines.push('Align with `.github/agentic-code-reviewers-prompt.md`:');
  lines.push('- Aggregate all occurrences of the same underlying defect class into a single finding thread (do not duplicate issues across files).');
  lines.push('- For each finding, name its defect class and the sibling shapes you probed in the same area, so the fixer sweep starts from your map instead of rediscovering it.');
  lines.push('- Maximum 6 findings per review round.');
  lines.push('- Each finding must provide: primary file:line coordinate, concrete evidence, minimal suggested fix diff, severity, and otherLocations list.');
  lines.push('- Allowed severities: critical, warning, info ("nitpick" is accepted and normalized to info).');
  lines.push('- Blocking semantics: critical and warning are blocking; info is non-blocking (informational only).');
  lines.push('');
  lines.push('## Output Contract');
  lines.push('Write your review verdict JSON to the designated report file. Output JSON only, no surrounding markdown:');
  lines.push('```json');
  lines.push('{');
  lines.push('  "passed": true,');
  lines.push('  "blockingCount": 0,');
  lines.push('  "findings": [');
  lines.push('    {');
  lines.push('      "id": "CR-001",');
  lines.push('      "defectClass": "defect-category-identifier",');
  lines.push('      "file": "path/to/file.js",');
  lines.push('      "line": 10,');
  lines.push('      "evidence": "Concrete description of the failing behavior",');
  lines.push('      "suggestedFix": "- old\\n+ new",');
  lines.push('      "otherLocations": ["path/to/sibling.js:25"],');
  lines.push('      "severity": "critical"');
  lines.push('    }');
  lines.push('  ],');
  lines.push('  "summary": "Summary of findings or clean review approval."');
  lines.push('}');
  lines.push('```');

  return lines.join('\n');
}

/**
 * Validates the reviewer report JSON (Spec 00076 AC6, AC7).
 */
function validateReviewReport(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, errors: ['Review report must be a non-null object.'], data: null };
  }

  const errors = [];
  if (typeof raw.passed !== 'boolean') {
    errors.push('Report "passed" must be a boolean.');
  }

  const blockingCount = Number(raw.blockingCount);
  if (!Number.isInteger(blockingCount) || blockingCount < 0) {
    errors.push('Report "blockingCount" must be a non-negative integer.');
  }

  if (typeof raw.passed === 'boolean' && Number.isInteger(blockingCount) && blockingCount >= 0) {
    if (raw.passed && blockingCount > 0) {
      errors.push(`Contradictory report: "passed" is true but "blockingCount" is ${blockingCount} (> 0).`);
    } else if (!raw.passed && blockingCount === 0) {
      errors.push('Contradictory report: "passed" is false but "blockingCount" is 0.');
    }
  }

  if (!Array.isArray(raw.findings)) {
    errors.push('Report "findings" must be an array.');
  } else {
    if (raw.findings.length > 6) {
      errors.push(`Report exceeds the maximum allowed 6 findings per round (got ${raw.findings.length}).`);
    }

    raw.findings.forEach((finding, idx) => {
      if (!finding || typeof finding !== 'object' || Array.isArray(finding)) {
        errors.push(`Finding at index ${idx} must be an object.`);
        return;
      }
      if (!finding.id || typeof finding.id !== 'string') {
        errors.push(`Finding at index ${idx} must contain a string "id".`);
      }
      if (!finding.defectClass || typeof finding.defectClass !== 'string' || !finding.defectClass.trim()) {
        errors.push(`Finding at index ${idx} must contain a non-empty string "defectClass".`);
      }
      if (!finding.file || typeof finding.file !== 'string' || !finding.file.trim()) {
        errors.push(`Finding at index ${idx} must contain a non-empty string "file".`);
      }
      if (typeof finding.line !== 'number' || isNaN(finding.line)) {
        errors.push(`Finding at index ${idx} must contain a numeric "line".`);
      }
      if (!finding.evidence || typeof finding.evidence !== 'string' || !finding.evidence.trim()) {
        errors.push(`Finding at index ${idx} must contain a non-empty string "evidence".`);
      }
      if (!Array.isArray(finding.otherLocations)) {
        errors.push(`Finding at index ${idx} must contain an "otherLocations" array.`);
      }
      if (!finding.severity || !SEVERITIES.includes(normalizeSeverity(finding.severity))) {
        errors.push(`Finding at index ${idx} severity must be one of: ${SEVERITIES.join(', ')}.`);
      }
    });
  }

  const valid = errors.length === 0;
  return {
    valid,
    errors,
    data: valid ? {
      passed: raw.passed,
      blockingCount,
      findings: raw.findings.map(f => ({
        id: String(f.id).trim(),
        defectClass: String(f.defectClass).trim(),
        file: normalizePath(String(f.file).trim()),
        line: Number(f.line),
        evidence: String(f.evidence).trim(),
        suggestedFix: f.suggestedFix ? String(f.suggestedFix) : null,
        otherLocations: (f.otherLocations || []).map(loc => normalizePath(String(loc).trim())),
        severity: normalizeSeverity(f.severity)
      })),
      summary: raw.summary ? String(raw.summary).trim() : null
    } : null
  };
}

/**
 * Builds the dispatch envelope for the fresh-context fixer subagent (Spec 00076 AC10, AC11, Spec 00080 AC3).
 * Carries the resolved llmConfig.fixer model and effort.
 */
function buildFixerEnvelope(options = {}) {
  const { slug, runId, targetRoot, stateDir, iteration = 1, findings = [], skillsRoot } = options;
  const paths = resolveReviewPaths({ slug, runId, targetRoot, stateDir, iteration });
  const resolvedSkillsRoot = skillsRoot || 'skills';

  let model = null;
  let effort = null;
  try {
    const effective = (options.config && typeof options.config === 'object') ? options.config : {};
    const merged = { ...effective };
    if (options.llmConfig && typeof options.llmConfig === 'object') {
      merged.llmConfig = options.llmConfig;
    }
    if (merged.llmConfig || merged.harness) {
      const llmMod = require('../../sdw-config/scripts/llm_config.cjs');
      if (llmMod && typeof llmMod.resolveLlmConfig === 'function') {
        const res = llmMod.resolveLlmConfig(merged, 'fixer');
        if (res) {
          model = res.model;
          effort = res.effort;
        }
      }
    }
  } catch (_) {
    // keep nulls
  }

  // Spec 00080 AC8: unavailable configured model falls back to "current".
  try {
    const available = (options && Array.isArray(options.availableModels) && options.availableModels)
      || (options && options.config && Array.isArray(options.config.availableModels) && options.config.availableModels)
      || null;
    if (available && available.length > 0 && model && model !== 'current' && !available.includes(model)) {
      const llmMod = require('../../sdw-config/scripts/llm_config.cjs');
      if (llmMod && typeof llmMod.applyModelFallback === 'function') {
        const fb = llmMod.applyModelFallback('fixer', { model, effort, source: null }, available);
        model = fb.model;
        effort = fb.effort;
      } else {
        console.warn(
          `[sdw-llm] Fallback: role "fixer" requested model "${model}" unavailable in active harness; using fallback source "current".`
        );
        model = 'current';
      }
    }
  } catch (_) {
    // fallback must never fail the run
  }

  // Derive target files from findings primary files and otherLocations
  const targetFilesSet = new Set();
  findings.forEach(f => {
    if (f.file) targetFilesSet.add(normalizePath(f.file));
    if (Array.isArray(f.otherLocations)) {
      f.otherLocations.forEach(loc => {
        const filePart = loc.split(':')[0].trim();
        if (filePart) targetFilesSet.add(normalizePath(filePart));
      });
    }
  });
  const targetFiles = Array.from(targetFilesSet);

  const envelope = {
    type: 'fix',
    role: 'review_fixer',
    slug,
    runId,
    iteration,
    targetFiles,
    model,
    effort,
    skillsRoot: resolvedSkillsRoot,
    promptFile: paths.fixPromptFileRel,
    evidenceFile: paths.fixEvidenceFileRel,
    finishCommand: `node "${resolvedSkillsRoot}/sdw-run/scripts/sdw_run.cjs" review fix-finish --run-id ${runId} --evidence ${paths.fixEvidenceFileRel}${followUpRootFlag(targetRoot)}`
  };
  const fenceOpts = sandboxFenceFor(options);
  if (fenceOpts) {
    envelope.fenceRoot = fenceOpts.fenceRoot;
    envelope.sandboxRoot = fenceOpts.sandboxRoot;
    envelope.cwd = fenceOpts.fenceRoot;
    envelope.workingDir = fenceOpts.fenceRoot;
    envelope.sandboxFence = fenceOpts.fenceText;
  }
  return envelope;
}

/**
 * Synthesizes the fixer subagent prompt with surgical target file scope fencing (Spec 00076 AC11, AC12).
 */
function buildFixerPrompt(options = {}) {
  const {
    slug,
    runId,
    iteration = 1,
    findings = [],
    targetFiles = [],
    skillsRoot = 'skills',
    instructions = '',
    traps = []
  } = options;

  const lines = [];
  lines.push(`# Code Review Remediation Brief: ${slug} (Round ${iteration})`);
  lines.push('');
  lines.push(`- **Run ID:** ${runId || 'unknown'}`);
  lines.push('- **Role:** review_fixer (surgical remediation subagent)');
  lines.push('');
  const fixerFenceOpts = sandboxFenceFor(options);
  if (fixerFenceOpts) {
    lines.push(fixerFenceOpts.fenceText);
  }
  lines.push(WORKER_ENVIRONMENT_BLOCK);
  lines.push('');
  lines.push('## Scope Fence & Target Files');
  lines.push('Your modifications are strictly enclosed by the scope fence below:');
  lines.push('- **Permitted target files:**');
  targetFiles.forEach(f => lines.push(`  - \`${f}\``));
  lines.push('');
  const fixerTestPatterns = resolveFixerTestPatterns(options);
  lines.push(`- **Permitted regression test files:** Adding regression tests for a finding fix is permitted even when omitted from the target files list, for files matching ${fixerTestPatterns.map(p => `\`${p}\``).join(', ')}.`);
  lines.push('- **FORBIDDEN:** Modifying any files outside the target files list (other than permitted regression test files above) is strictly prohibited.');
  lines.push('- **FORBIDDEN:** Do not run `git commit`, `git push`, or direct version control mutations.');
  lines.push('');

  if (instructions && instructions.trim()) {
    lines.push('## Repository Instructions (Project Authority)');
    lines.push(instructions.trim());
    lines.push('');
  }

  lines.push('## Quality Standards (sdw-rules)');
  lines.push(`Load and apply \`${skillsRoot}/sdw-rules/SKILL.md\`. Apply the minimal, surgical fix that resolves the findings without overengineering.`);
  lines.push('');

  if (Array.isArray(traps) && traps.length > 0) {
    lines.push('## Project Memory Traps (sdw-memory)');
    traps.forEach(trap => {
      lines.push(`- **[${trap.slug || 'trap'}]:** ${trap.scenario || ''} -> ${trap.recommendation || trap.rule || ''}`);
    });
    lines.push('');
  }

  lines.push('## Findings to Remediate');
  findings.forEach(f => {
    lines.push(`### [${f.id}] ${f.defectClass} (Severity: ${f.severity})`);
    lines.push(`- **Location:** \`${f.file}:${f.line}\``);
    if (f.otherLocations && f.otherLocations.length > 0) {
      lines.push(`- **Other locations:** ${f.otherLocations.map(l => `\`${l}\``).join(', ')}`);
    }
    lines.push(`- **Evidence:** ${f.evidence}`);
    if (f.suggestedFix) {
      lines.push('- **Suggested Fix:**');
      lines.push('```diff');
      lines.push(f.suggestedFix);
      lines.push('```');
    }
    lines.push('');
  });

  lines.push('## Post-Fix Re-Audit & Regression Tests');
  lines.push('- After applying the fix, perform a post-fix re-audit: re-check the producers and consumers of every changed field/behavior, scoped to the fix delta (not the whole repository).');
  lines.push('- Add regression tests per finding: at least one regression test per finding, covering the fixed behavior.');
  lines.push('- The evidence `summary` must state which neighboring writers/consumers were re-checked (the sibling writers and producers/consumers re-audited for the fix delta).');
  lines.push('- After fixing the reported finding, sweep the same function/area for other shapes of the same defect class: enumerate the variants you considered, fix any in-fence gap with a regression test, and list shapes-considered in the evidence summary. Out-of-fence suspicions are noted in the summary only, not fixed.');
  lines.push('');

  lines.push('## Instructions');
  lines.push('1. Surgically edit only the permitted target files to resolve the reported findings.');
  lines.push('2. Run verification checks to confirm fixes are correct and no regressions exist.');
  lines.push('3. Write the evidence JSON in the exact schema below. `review fix-finish` refuses evidence unless "verification": { "passed": true, "commands": [...] } is present; also record modifiedFiles and findingsFixed so the remediation is auditable.');
  lines.push('');
  lines.push('## Evidence Schema (required by review fix-finish)');
  lines.push('Write the evidence JSON with this exact shape (replace the example values; keep the field names and types):');
  lines.push('```json');
  const exampleFindingIds = findings.map(f => f.id).filter(Boolean);
  const evidenceExample = {
    modifiedFiles: ['path/to/modified-file.js'],
    findingsFixed: exampleFindingIds.length > 0 ? exampleFindingIds : ['CR-001'],
    verification: {
      passed: true,
      commands: ['<exact verification command you ran>']
    },
    summary: '<one-sentence remediation summary>'
  };
  lines.push(JSON.stringify(evidenceExample, null, 2));
  lines.push('```');
  lines.push('- "modifiedFiles": list every file you modified (must stay inside the scope fence above).');
  lines.push('- "findingsFixed": list the finding ids you fixed.');
  lines.push('- "verification": { "passed": true, "commands": [...] } where passed must be exactly true and commands lists each verification command you ran; fix-finish refuses to commit otherwise (evidence.verification.passed must be true).');
  lines.push('- "summary": state which neighboring writers/consumers were re-checked in the post-fix re-audit (sibling writers/producers re-audited for the fix delta); also list shapes-considered from the same-class sweep in the evidence summary.');

  return lines.join('\n');
}

/**
 * Validates that all modified files stay within the target finding scope fence (Spec 00076 AC11, AC12).
 * Regression test files omitted from the fixer envelope are permitted
 * (Spec 00102 AC1): files matching the configured test patterns (or
 * test/**) do not count as violations; non-test files outside the
 * envelope remain violations.
 */
function validateFixScope(modifiedFiles = [], targetFiles = [], testPatternsOrOptions) {
  const allowedSet = new Set(targetFiles.map(normalizePath));
  const testPatterns = resolveFixerTestPatterns(testPatternsOrOptions);
  const violations = [];
  modifiedFiles.forEach(file => {
    const normalized = normalizePath(file);
    if (!allowedSet.has(normalized) && !isTestFile(normalized, testPatterns)) {
      violations.push(normalized);
    }
  });
  return {
    allowed: violations.length === 0,
    violations
  };
}

/**
 * Formats the conventional commit message for a review remediation round (Spec 00076 AC13).
 */
function formatFixCommitMessage(slug, iteration = 1) {
  return `fix(${slug}): address code review findings (round ${iteration})`;
}

/**
 * Checks if the review-and-fix loop has reached its iteration ceiling (Spec 00076 AC15).
 */
function isMaxIterationsReached(iteration, maxIterations = DEFAULT_MAX_ITERATIONS) {
  return Number(iteration) >= Number(maxIterations);
}

module.exports = {
  DEFAULT_MODE,
  DEFAULT_MAX_ITERATIONS,
  ALLOWED_MODES,
  resolveReviewConfig,
  resolveReviewPaths,
  buildReviewerEnvelope,
  buildReviewerPrompt,
  validateReviewReport,
  buildFixerEnvelope,
  buildFixerPrompt,
  validateFixScope,
  formatFixCommitMessage,
  isMaxIterationsReached
};

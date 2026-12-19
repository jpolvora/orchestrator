'use strict';

const fs = require('fs');
const path = require('path');
const { execSync, spawnSync } = require('child_process');
const { parseAcceptanceCriteria } = require('./dag_planner.cjs');
const { followUpRootFlag, resolveEffectiveEffort } = require('./harness_adapters.cjs');
const { WORKER_ENVIRONMENT_BLOCK } = require('./worker_environment.cjs');
const { renderTemplate, loadJsonTemplate, resolveDispatchIdentity, prependRoleBrief } = require('./prompt_templates.cjs');

const CRITICITY_LEVELS = ['permissive', 'strict', 'perfectionist'];
const DEFAULT_CRITICITY = 'strict';
const VERDICT_VALUES = ['verified', 'failed'];
const DIFF_BYTE_LIMIT = 120000;
const JUDGE_TIMEOUT_MS = 600000;
const DEFAULT_ENV_ALLOWLIST = ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'TEMP', 'TMP', 'LANG', 'LC_ALL'];

const CRITICITY_RUBRIC = loadJsonTemplate('criticity-rubric');

function normalizePath(p) {
  return p.replace(/\\/g, '/');
}

function getTouchedFiles(baseCommit, projectRoot) {
  const cwd = projectRoot || process.cwd();
  const fileSet = new Set();
  try {
    if (baseCommit) {
      const diffUncommitted = execSync(`git diff --name-only ${baseCommit}`, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      diffUncommitted.split('\n').map(l => l.trim()).filter(Boolean).forEach(f => fileSet.add(normalizePath(f)));

      const diffCommitted = execSync(`git diff --name-only ${baseCommit} HEAD`, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      diffCommitted.split('\n').map(l => l.trim()).filter(Boolean).forEach(f => fileSet.add(normalizePath(f)));
    }

    const statusOut = execSync('git status --porcelain', { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    statusOut.split('\n')
      .map(l => l.trim().replace(/^[A-Z?]{1,2}\s+/, '').trim())
      .filter(Boolean)
      .forEach(f => fileSet.add(normalizePath(f)));
  } catch (err) {
    // Git errors are ignored: a non-git workspace simply reports no touched files.
  }
  return Array.from(fileSet);
}

/**
 * Resolves the judge configuration (Spec 027 AC4, AC5, AC6).
 * Precedence for the judge command: explicit option or config value, then the
 * SDW_JUDGE_COMMAND environment variable (CI/unattended injection). When no
 * command is configured the judge defaults to the current agent model instance:
 * the host agent performs the judgment and submits the verdict.
 *
 * Spec 00184: callers pass the config as it read at judge-dispatch start, so a
 * mid-session llmConfig.judge change resolves here on the next dispatch while
 * an envelope already built for an in-flight judge keeps its own values. The
 * availableModels catalog on that fresh config drives AC4 fallback to current.
 */
function resolveJudgeConfig(config) {
  const scoring = (config && typeof config.scoring === 'object' && config.scoring) ? config.scoring : {};
  const rawCriticity = String(scoring.judgeCriticity || '').trim().toLowerCase();
  const criticity = CRITICITY_LEVELS.includes(rawCriticity) ? rawCriticity : DEFAULT_CRITICITY;
  const command = normOpt(scoring.judgeCommand) || normOpt(process.env.SDW_JUDGE_COMMAND) || null;
  const rawJudgeMode = typeof scoring.judgeMode === 'string' ? scoring.judgeMode.trim().toLowerCase() : null;
  let judgeMode = 'subagent';
  if (rawJudgeMode === 'host') {
    judgeMode = 'host';
  } else if (rawJudgeMode === 'command' || command) {
    judgeMode = 'command';
  } else if (rawJudgeMode === 'subagent') {
    judgeMode = 'subagent';
  }

  const timeoutMs = Number(scoring.judgeTimeoutMs || scoring.timeoutMs) || JUDGE_TIMEOUT_MS;

  // Spec 00080 AC2/AC4: explicit llmConfig.judge > legacy scoring knobs > "current".
  // Legacy knobs remain supported overrides. Command/host modes record the key
  // without changing dispatch behaviour.
  let llmModel = null;
  let llmEffort = null;
  let llmSource = null;
  try {
    const llmMod = require('../../sdw-config/scripts/llm_config.cjs');
    if (llmMod && typeof llmMod.resolveLlmConfig === 'function') {
      const resolved = llmMod.resolveLlmConfig(config || {}, 'judge');
      if (resolved && typeof resolved === 'object') {
        llmModel = resolved.model;
        llmEffort = resolved.effort;
        llmSource = resolved.source;
      }
    }
  } catch (_) {
    // fall through to legacy
  }

  const baseModel = llmModel || normOpt(scoring.judgeModel);
  const baseEffort = llmEffort || normOpt(scoring.judgeEffort);
  const fb = applyJudgeFallback(baseModel, baseEffort, config);
  const effortResolution = resolveEffectiveEffort(fb.effort, fb.model, config || {});

  return {
    mode: command ? 'command' : 'agent',
    judgeMode,
    command,
    model: fb.model,
    provider: normOpt(scoring.judgeProvider),
    effort: effortResolution.effectiveEffort,
    requestedEffort: effortResolution.requestedEffort,
    effectiveEffort: effortResolution.effectiveEffort,
    apiEndpoint: normOpt(scoring.judgeApiEndpoint),
    criticity,
    timeoutMs,
    llmSource: llmSource || null
  };
}

function applyJudgeFallback(model, effort, config) {
  const requested = model || null;
  const available = config && Array.isArray(config.availableModels) ? config.availableModels : null;
  if (!requested || requested === 'current' || !available || available.length === 0) {
    return { model: requested, effort: effort || null };
  }
  if (available.includes(requested)) return { model: requested, effort: effort || null };
  try {
    const llmMod = require('../../sdw-config/scripts/llm_config.cjs');
    if (llmMod && typeof llmMod.applyModelFallback === 'function') {
      const fb = llmMod.applyModelFallback('judge', { model: requested, effort: effort || null, source: null }, available);
      return { model: fb.model, effort: fb.effort };
    }
  } catch (_) {
    // fall through
  }
  console.warn(
    `[sdw-llm] Fallback: role "judge" requested model "${requested}" unavailable in active harness; using fallback source "current".`
  );
  return { model: 'current', effort: effort || null };
}

function normOpt(value) {
  const str = typeof value === 'string' ? value.trim() : '';
  return str ? str : null;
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
 * Resolves judge artifact paths under the run directory.
 */
function resolveJudgePaths(options) {
  const root = path.resolve(options.targetRoot || process.cwd());
  const stateDir = options.stateDir ? path.resolve(root, options.stateDir) : path.join(root, '.sdw', 'state');
  const dir = path.join(stateDir, options.slug, options.runId);
  const rel = (p) => normalizePath(path.relative(root, p));
  const promptFile = path.join(dir, 'step-5-judge.prompt.md');
  const verdictFile = path.join(dir, 'step-5-judge.verdict.json');
  const diffFile = path.join(dir, 'step-5-judge.diff.txt');
  const uncappedDiffFile = path.join(dir, 'step-5-judge-uncapped.diff.txt');
  const criteriaFile = path.join(dir, 'step-5-judge.criteria.txt');
  return {
    dir,
    promptFileAbs: promptFile,
    promptFileRel: rel(promptFile),
    verdictFileAbs: verdictFile,
    verdictFileRel: rel(verdictFile),
    diffFileAbs: diffFile,
    diffFileRel: rel(diffFile),
    uncappedDiffFileAbs: uncappedDiffFile,
    uncappedDiffFileRel: rel(uncappedDiffFile),
    criteriaFileAbs: criteriaFile,
    criteriaFileRel: rel(criteriaFile)
  };
}

/**
 * Builds the dispatch envelope for a fresh-context judge subagent (Spec 00075 AC2-AC7, Spec 00080 AC3).
 * Carries the resolved llmConfig.judge model and effort.
 */
function buildJudgeEnvelope(options) {
  const { slug, runId, targetRoot, stateDir, acs, diff, judge, skillsRoot } = options;
  const paths = resolveJudgePaths({ slug, runId, targetRoot, stateDir });
  const resolvedSkillsRoot = skillsRoot || 'skills';
  let resolvedModel = (judge && judge.model) || null;
  let resolvedEffort = (judge && judge.effort) || null;
  let requestedEffort = (judge && judge.requestedEffort) || resolvedEffort || null;
  const effectiveConfig = (options && options.config && typeof options.config === 'object')
    ? options.config
    : {};
  const merged = { ...effectiveConfig };
  try {
    if (options && options.llmConfig && typeof options.llmConfig === 'object') {
      merged.llmConfig = options.llmConfig;
    }
    if (merged.llmConfig || effectiveConfig.scoring || effectiveConfig.harness) {
      const llmMod = require('../../sdw-config/scripts/llm_config.cjs');
      if (llmMod && typeof llmMod.resolveLlmConfig === 'function') {
        const res = llmMod.resolveLlmConfig(merged, 'judge');
        if (res) {
          if (!resolvedModel && res.model) resolvedModel = res.model;
          else if (!resolvedModel) resolvedModel = res.model;
          else if (merged.llmConfig) resolvedModel = res.model;
          if (!resolvedEffort && res.effort) {
            resolvedEffort = res.effort;
            requestedEffort = res.effort;
          } else if (merged.llmConfig && res.effort) {
            resolvedEffort = res.effort;
            requestedEffort = res.effort;
          }
          // When an explicit llmConfig is present it wins over a stale judge param.
          if (merged.llmConfig) {
            resolvedModel = res.model;
            if (res.effort) {
              resolvedEffort = res.effort;
              requestedEffort = res.effort;
            }
          }
        }
      }
    }
  } catch (_) {
    // keep judge-provided values
  }
  // Spec 00080 AC8: unavailable configured model falls back to "current".
  try {
    const available = (options && Array.isArray(options.availableModels) && options.availableModels)
      || (options && options.config && Array.isArray(options.config.availableModels) && options.config.availableModels)
      || null;
    if (available && available.length > 0 && resolvedModel && resolvedModel !== 'current' && !available.includes(resolvedModel)) {
      const llmMod = require('../../sdw-config/scripts/llm_config.cjs');
      if (llmMod && typeof llmMod.applyModelFallback === 'function') {
        const fb = llmMod.applyModelFallback('judge', { model: resolvedModel, effort: resolvedEffort, source: null }, available);
        resolvedModel = fb.model;
        resolvedEffort = fb.effort;
      } else {
        console.warn(
          `[sdw-llm] Fallback: role "judge" requested model "${resolvedModel}" unavailable in active harness; using fallback source "current".`
        );
        resolvedModel = 'current';
      }
    }
  } catch (_) {
    // fallback must never fail the run
  }
  const explicitEffective = (judge && judge.effectiveEffort !== undefined)
    ? normOpt(judge.effectiveEffort)
    : ((options && options.effectiveEffort !== undefined) ? normOpt(options.effectiveEffort) : undefined);
  const effortResolution = resolveEffectiveEffort(requestedEffort || resolvedEffort, resolvedModel, merged);
  const effectiveEffort = explicitEffective !== undefined
    ? explicitEffective
    : effortResolution.effectiveEffort;
  const envelope = {
    type: 'judge',
    role: 'conformance_judge',
    slug,
    runId,
    model: resolvedModel,
    effort: effectiveEffort,
    requestedEffort: requestedEffort || effortResolution.requestedEffort,
    effectiveEffort,
    skillsRoot: resolvedSkillsRoot,
    promptFile: paths.promptFileRel,
    verdictFile: paths.verdictFileRel,
    submitCommand: `node "${resolvedSkillsRoot}/sdw-run/scripts/sdw_run.cjs" score submit --run-id ${runId} --verdict ${paths.verdictFileRel}${followUpRootFlag(targetRoot)}`
  };
  const fenceOpts = sandboxFenceFor(options);
  if (fenceOpts) {
    envelope.fenceRoot = fenceOpts.fenceRoot;
    envelope.sandboxRoot = fenceOpts.sandboxRoot;
    envelope.cwd = fenceOpts.fenceRoot;
    envelope.workingDir = fenceOpts.fenceRoot;
    envelope.sandboxFence = fenceOpts.fenceText;
  }
  // Forward the Step 4 gate-reuse descriptor to the fresh-context judge so it
  // receives the same gate summary (or fail-closed reason) as the prompt.
  if (options && options.gateReuse && typeof options.gateReuse === 'object') {
    const gr = options.gateReuse;
    envelope.gateReuse = {
      reusable: gr.reusable === true,
      reason: (gr.reason === undefined || gr.reason === null) ? null : String(gr.reason),
      gate: (gr.gate && typeof gr.gate === 'object' && !Array.isArray(gr.gate)) ? { ...gr.gate } : null
    };
  }
  return envelope;
}

/**
 * Collects the raw generated diff with no byte cap (Spec 00119 round 2):
 * the single source both the capped judge diff and the uncapped split-judge
 * source are derived from, so subset diffs are never carved from the capped
 * `step-5-judge.diff.txt` artifact.
 */
function collectRawDiff(targetRoot, baseCommit) {
  const cwd = targetRoot || process.cwd();
  let text = '';
  let files = [];
  try {
    text = execSync(baseCommit ? `git diff ${baseCommit}` : 'git diff HEAD', {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024
    });
  } catch (e) {
    text = '';
  }
  try {
    const names = execSync(baseCommit ? `git diff --name-only ${baseCommit}` : 'git diff --name-only HEAD', {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
    files = names.split('\n').map(l => normalizePath(l.trim())).filter(Boolean);
  } catch (e) {
    files = [];
  }
  return { text, bytes: Buffer.byteLength(text, 'utf8'), files };
}

/**
 * Collects the generated diff for the judge context (Spec 027 AC3), capped
 * at DIFF_BYTE_LIMIT with an explicit truncation marker.
 */
function collectDiff(targetRoot, baseCommit) {
  const raw = collectRawDiff(targetRoot, baseCommit);
  const capped = capSubsetDiff(raw.text);
  return { text: capped.text, bytes: raw.bytes, truncated: capped.truncated, files: raw.files };
}

/**
 * Collects the full uncapped diff (`git diff <baseCommit>`, the same command
 * collectDiff uses, without the 120000-byte cap). Split-judge subset diffs
 * are carved from this source only, never from the capped judge artifact.
 */
function collectUncappedDiff(targetRoot, baseCommit) {
  const raw = collectRawDiff(targetRoot, baseCommit);
  return { text: raw.text, bytes: raw.bytes, truncated: false, files: raw.files };
}

/**
 * Caps a diff text at DIFF_BYTE_LIMIT with the explicit truncation marker,
 * mirroring collectDiff. `bytes` always records the pre-cap byte count so a
 * truncated bundle/prompt reports the true size of the diff it was handed,
 * while `text` is what a judge can actually see. A carved subset can exceed
 * the cap even though each file is carved whole (one oversized file section,
 * or many files whose sections sum past the cap), so subset emission must
 * cap its carve instead of assuming the carve fits.
 */
function capSubsetDiff(text) {
  const source = typeof text === 'string' ? text : '';
  const bytes = Buffer.byteLength(source, 'utf8');
  if (bytes <= DIFF_BYTE_LIMIT) return { text: source, bytes, truncated: false };
  return {
    text: Buffer.from(source, 'utf8').subarray(0, DIFF_BYTE_LIMIT).toString('utf8') + '\n... [diff truncated at ' + DIFF_BYTE_LIMIT + ' bytes]\n',
    bytes,
    truncated: true
  };
}

/**
 * Caps an over-cap judge diff handed directly to a prompt builder (the
 * exported supplementary/primary builders are documented dispatch-prompt
 * equivalents, so a direct caller must not bypass the emitter cap). A text
 * already carrying the truncation marker is returned unchanged: it was
 * capped by its producer and its byte count records the original size.
 * When this helper performs the cap, the touched-files list is trimmed to
 * files whose sections survive in the capped text, so the prompt never
 * claims a file its visible window does not contain.
 */
function capDiffInput(diff) {
  if (!diff || typeof diff !== 'object' || typeof diff.text !== 'string') return diff;
  if (Buffer.byteLength(diff.text, 'utf8') <= DIFF_BYTE_LIMIT) return diff;
  if (/\[diff truncated at \d+ bytes\]/.test(diff.text)) return diff;
  const capped = capSubsetDiff(diff.text);
  const result = { ...diff, text: capped.text, bytes: capped.bytes, truncated: true };
  if (Array.isArray(diff.files) && diff.files.length > 0) {
    const visible = new Set();
    for (const section of parseDiffSections(capped.text)) {
      visible.add(section.file);
      visible.add(section.aFile);
    }
    if (visible.size > 0) {
      result.files = diff.files.filter(f => visible.has(normalizeDiffPath(String(f))));
    }
  }
  return result;
}

function normalizeDiffPath(p) {
  let out = String(p || '').trim().replace(/\\/g, '/');
  while (out.startsWith('./')) out = out.slice(2);
  if (out.startsWith('a/') || out.startsWith('b/')) out = out.slice(2);
  return out;
}

/**
 * Splits a unified diff into per-file sections by `diff --git` headers.
 * Each section carries its a/b paths, char offset of its header in the
 * source text, and its verbatim text.
 */
function parseDiffSections(diffText) {
  if (typeof diffText !== 'string' || !diffText) return [];
  const sections = [];
  const lines = diffText.split('\n');
  let current = null;
  let offset = 0;
  for (const line of lines) {
    const match = /^diff --git a\/(.*) b\/(.*)$/.exec(line.trimEnd());
    if (match) {
      if (current) sections.push(current);
      current = {
        aFile: normalizeDiffPath(match[1]),
        bFile: normalizeDiffPath(match[2]),
        file: normalizeDiffPath(match[2]),
        index: offset,
        lines: [line]
      };
    } else if (current) {
      current.lines.push(line);
    }
    offset += line.length + 1;
  }
  if (current) sections.push(current);
  for (const section of sections) {
    section.text = section.lines.join('\n');
    if (section.text && !section.text.endsWith('\n')) section.text += '\n';
    delete section.lines;
  }
  return sections;
}

function diffFilesInText(diffText) {
  const files = [];
  for (const section of parseDiffSections(diffText)) {
    for (const f of [section.aFile, section.bFile]) {
      if (f && !files.includes(f)) files.push(f);
    }
  }
  return files;
}

/**
 * Deterministically carves a subset diff for the listed files out of a full
 * (uncapped) diff, in diff order. With no files listed the whole diff is
 * returned. Requested files absent from the source are reported in
 * `missingFiles` instead of silently producing an empty or head-only carve.
 */
function carveSubsetDiff(diffText, files) {
  const source = typeof diffText === 'string' ? diffText : '';
  const sections = parseDiffSections(source);
  const requestedRaw = Array.isArray(files) ? files.map(f => normalizeDiffPath(f)).filter(Boolean) : [];
  const requested = Array.from(new Set(requestedRaw));
  if (requested.length === 0) {
    return {
      text: source && !source.endsWith('\n') ? source + '\n' : source,
      files: sections.map(s => s.file),
      missingFiles: []
    };
  }
  const wanted = new Set(requested);
  const picked = sections.filter(s => wanted.has(s.file) || wanted.has(s.aFile));
  const found = new Set();
  picked.forEach(s => { found.add(s.file); found.add(s.aFile); });
  return {
    text: picked.map(s => s.text).join(''),
    files: picked.map(s => s.file),
    missingFiles: requested.filter(f => !found.has(f))
  };
}

function criteriaBlock(acs) {
  return acs.map(ac => `- ${ac.id.trim()}: ${ac.text}`).join('\n');
}

const GATE_REUSE_REASONS = new Set(['missing-gate', 'gate-not-passed', 'missing-fingerprint', 'fingerprint-mismatch']);

/**
 * Normalizes the Step 5 gate-reuse descriptor without mutating the caller's
 * object. Only an explicitly reusable descriptor yields the reuse path; every
 * other shape, including an absent descriptor, is fail-closed to a concrete
 * fallback reason so the judge never treats stale or missing Step 4 test gate
 * evidence as a pass on the current tree.
 */
function normalizeGateReuse(raw) {
  if (raw && typeof raw === 'object' && raw.reusable === true) {
    const gate = (raw.gate && typeof raw.gate === 'object' && !Array.isArray(raw.gate)) ? raw.gate : {};
    const selected = Array.isArray(gate.selected)
      ? gate.selected.map(s => {
        // Step 4 affected-test selection records {file, reason} objects
        // (test_selection.cjs). Render the file path, not "[object Object]".
        if (s && typeof s === 'object' && !Array.isArray(s)) {
          if (typeof s.file === 'string' && s.file.length > 0) return s.file;
          if (typeof s.path === 'string' && s.path.length > 0) return s.path;
        }
        return String(s);
      }).join(', ')
      : (gate.selected === undefined || gate.selected === null ? '' : String(gate.selected));
    return {
      reusable: true,
      status: gate.status === undefined || gate.status === null ? '' : String(gate.status),
      scope: gate.scope === undefined || gate.scope === null ? '' : String(gate.scope),
      selected,
      total: gate.total === undefined || gate.total === null ? '' : String(gate.total),
      durationMs: gate.durationMs === undefined || gate.durationMs === null ? '' : String(gate.durationMs)
    };
  }
  const rawReason = raw && typeof raw === 'object' && typeof raw.reason === 'string' ? raw.reason.trim() : '';
  return {
    reusable: false,
    reason: GATE_REUSE_REASONS.has(rawReason) ? rawReason : 'missing-gate'
  };
}

/**
 * Renders the judge's Step 4 test gate guidance through the judge-step4-gate*
 * template fragments. A reusable gate carries the recorded gate facts and
 * forbids a full-suite rerun while allowing affected or targeted suites. A
 * non-reusable gate names the exact fail-closed reason and instructs the judge
 * to run tests; it carries no full-suite prohibition and no claim that tests
 * passed on an identical tree.
 */
function renderJudgeGateSection(raw) {
  const gate = normalizeGateReuse(raw);
  if (gate.reusable) {
    return renderTemplate('judge-step4-gate', {
      GATE_STATUS: gate.status,
      GATE_SCOPE: gate.scope,
      GATE_SELECTED: gate.selected,
      GATE_TOTAL: gate.total,
      GATE_DURATION: gate.durationMs
    });
  }
  return renderTemplate('judge-step4-gate-unavailable', { GATE_REASON: gate.reason });
}

/**
 * Builds the fenced judge prompt: acceptance criteria plus diff only
 * (Spec 027 AC3). Cumulative transcripts, evidence records, and blueprints are
 * deliberately excluded so the judge cannot inherit the implementer's claims.
 */
function buildJudgePrompt(options) {
  const { slug, acs, criticity, judge } = options;
  const diff = capDiffInput(options.diff);
  const criticityLevel = CRITICITY_LEVELS.includes(criticity) ? criticity : DEFAULT_CRITICITY;
  const total = acs.length;

  const lines = [];
  lines.push(`# Conformance judge — ${slug}`);
  lines.push('');
  lines.push('You are an independent acceptance-criteria judge. Decide, for every criterion below, whether the provided diff satisfies it.');
  lines.push('');
  const fenceOpts = sandboxFenceFor(options);
  if (fenceOpts) {
    lines.push(fenceOpts.fenceText);
  }
  lines.push(WORKER_ENVIRONMENT_BLOCK);
  lines.push('');
  lines.push(`## Criticity: ${criticityLevel}`);
  lines.push(CRITICITY_RUBRIC[criticityLevel]);
  lines.push('');
  lines.push(`## Acceptance criteria (${total})`);
  lines.push(criteriaBlock(acs));
  lines.push('');
  lines.push(`## Code diff (${diff.files.length} file(s), ${diff.bytes} byte(s)${diff.truncated ? ', TRUNCATED' : ''})`);
  if (diff.files && diff.files.length > 0) {
    lines.push('');
    lines.push('### Touched files');
    diff.files.forEach(f => lines.push(`- ${f}`));
  }
  lines.push('');
  lines.push('```diff');
  lines.push(diff.text || '(empty diff)');
  lines.push('```');
  lines.push('');
  const resolvedSkillsRoot = options.skillsRoot || 'skills';
  lines.push(renderTemplate('judge-qualitative-instructions', { SKILLS_ROOT: resolvedSkillsRoot }));
  lines.push('');
  lines.push(renderTemplate('judge-output-contract', {
    INTRO_TAIL: '',
    EXAMPLE_ID: 'AC1',
    NOTES_TEXT: 'optional short justification'
  }));
  lines.push('');
  lines.push(renderTemplate('judge-rules'));
  // Artifact names are caller-owned (Step 5 writes step-5-judge.* beside
  // the run state; sandbox promote writes promote-judge.* in its eval
  // directory from prePromoteTip), so the truncated-diff guidance below
  // must name the artifacts the actual producer emits, never a fixed
  // context's files.
  const diffFileName = normOpt(options.diffFileName) || 'step-5-judge.diff.txt';
  const uncappedDiffFileName = normOpt(options.uncappedDiffFileName) || 'step-5-judge-uncapped.diff.txt';
  const uncappedDiffBaseLabel = normOpt(options.uncappedDiffBaseLabel) || 'baseCommit';
  const uncappedDiffEmission = normOpt(options.uncappedDiffEmission) || 'at Step 5';
  if (diff.truncated) {
    lines.push('');
    lines.push(renderTemplate('judge-split-truncated', {
      DIFF_FILE: diffFileName,
      UNCAPPED_FILE: uncappedDiffFileName,
      EMISSION: uncappedDiffEmission,
      BASE_LABEL: uncappedDiffBaseLabel
    }));
  }
  // Step 4 test gate handoff. The descriptor is caller-owned and always
  // fail-closed: no descriptor (or any unusable record) tells the judge to
  // run tests instead of assuming the capped diff was already verified.
  lines.push('');
  lines.push(renderJudgeGateSection(options.gateReuse));
  lines.push('');

  const judgeMeta = [];
  if (judge && judge.model) judgeMeta.push(`model=${judge.model}`);
  if (judge && judge.provider) judgeMeta.push(`provider=${judge.provider}`);
  if (judge && judge.effort) judgeMeta.push(`effort=${judge.effort}`);
  if (judge && judge.apiEndpoint) judgeMeta.push(`endpoint=${judge.apiEndpoint}`);

  const identity = resolveDispatchIdentity('conformance_judge', {
    config: options.config,
    llmConfig: options.llmConfig,
    model: options.model || (judge && judge.model),
    effort: options.effort || (judge && judge.effort),
    requestedEffort: options.requestedEffort !== undefined
      ? options.requestedEffort
      : (judge && judge.requestedEffort),
    effectiveEffort: options.effectiveEffort !== undefined
      ? options.effectiveEffort
      : (judge && judge.effectiveEffort),
    provider: options.provider || (judge && judge.provider),
    harness: options.harness || options.harnessAdapter,
    env: options.env
  });

  return {
    prompt: prependRoleBrief(lines.join('\n'), identity),
    criteriaText: criteriaBlock(acs) + '\n',
    criticity: criticityLevel,
    judgeMeta,
    totalAcs: total,
    diffBytes: diff.bytes,
    diffTruncated: diff.truncated,
    diffFiles: diff.files,
    diffFileName,
    uncappedDiffFileName
  };
}

const SUBSET_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function subsetArtifactNames(label) {
  return {
    criteriaFileName: `step-5-judge-subset-${label}.criteria.txt`,
    diffFileName: `step-5-judge-subset-${label}.diff.txt`,
    promptFileName: `step-5-judge-subset-${label}.prompt.md`,
    verdictFileName: `step-5-judge-subset-${label}.verdict.json`
  };
}

function normalizeDiffInput(diff) {
  if (typeof diff === 'string') {
    return { text: diff, files: diffFilesInText(diff), bytes: Buffer.byteLength(diff, 'utf8'), truncated: null };
  }
  if (diff && typeof diff === 'object') {
    const text = typeof diff.text === 'string' ? diff.text : '';
    return {
      text,
      files: Array.isArray(diff.files) && diff.files.length > 0 ? diff.files.map(f => String(f)) : diffFilesInText(text),
      bytes: typeof diff.bytes === 'number' ? diff.bytes : Buffer.byteLength(text, 'utf8'),
      truncated: diff.truncated === undefined ? null : Boolean(diff.truncated)
    };
  }
  return { text: '', files: [], bytes: 0, truncated: null };
}

/**
 * Builds the supplementary split-judge dispatch prompt (Spec 00119 round 2).
 * The two subset data files (criteria + diff) carry criteria and hunks only;
 * this prompt restates the verdict output contract and the criticity rubric
 * for the supplementary fresh-context judge, because the primary Step 5
 * prompt guidance never reaches that judge.
 */
function buildSupplementaryJudgePrompt(options) {
  const opts = options || {};
  const slug = opts.slug || 'spec';
  const label = opts.label || 'subset';
  const acs = Array.isArray(opts.acs) ? opts.acs : [];
  const criticityLevel = CRITICITY_LEVELS.includes(opts.criticity) ? opts.criticity : DEFAULT_CRITICITY;
  const diff = capDiffInput(normalizeDiffInput(opts.diff));
  const truncated = Boolean(diff.truncated) || /\[diff truncated at \d+ bytes\]/.test(diff.text);
  const names = subsetArtifactNames(label);

  const rolePhrase = label === 'primary'
    ? 'a fresh-context judge for the primary (head) subset'
    : 'a supplementary fresh-context judge';
  const lines = [];
  lines.push(`# Conformance judge (split-judge subset) — ${slug} (${label})`);
  lines.push('');
  lines.push(`You are ${rolePhrase} for one disjoint criterion subset of a truncated Step 5 diff. Decide, for every criterion supplied below, whether the provided subset diff satisfies it. Judge only the criteria and the subset diff supplied to you.`);
  lines.push('');
  const fenceOpts = sandboxFenceFor(opts);
  if (fenceOpts) {
    lines.push(fenceOpts.fenceText);
  }
  lines.push(WORKER_ENVIRONMENT_BLOCK);
  lines.push('');
  lines.push(`## Criticity: ${criticityLevel}`);
  lines.push(CRITICITY_RUBRIC[criticityLevel]);
  lines.push('');
  lines.push(`## Acceptance criteria (${acs.length}, subset ${label} only)`);
  lines.push(criteriaBlock(acs));
  lines.push('');
  lines.push(`## Code diff (subset diff, ${diff.files.length} file(s), ${diff.bytes} byte(s)${truncated ? ', TRUNCATED' : ''})`);
  if (diff.files.length > 0) {
    lines.push('');
    lines.push('### Touched files');
    diff.files.forEach(f => lines.push(`- ${f}`));
  }
  lines.push('');
  lines.push('```diff');
  lines.push(diff.text || '(empty diff)');
  lines.push('```');
  lines.push('');
  const resolvedSkillsRoot = opts.skillsRoot || 'skills';
  lines.push(renderTemplate('judge-qualitative-instructions', { SKILLS_ROOT: resolvedSkillsRoot }));
  lines.push('Assess these dimensions for this subset only.');
  lines.push('');
  const exampleId = acs.length > 0 ? String(acs[0].id).trim() : 'AC1';
  lines.push(renderTemplate('judge-output-contract', {
    INTRO_TAIL: ', written to the subset verdict file',
    EXAMPLE_ID: exampleId,
    NOTES_TEXT: `split-judge subset ${label}: ...`
  }));
  lines.push('');
  lines.push(renderTemplate('supplementary-judge-rules', {
    AC_COUNT: acs.length,
    LABEL: label,
    TRUNCATED_LINE: truncated ? '- The subset diff supplied to you is truncated: judge only what is visible and say so in `notes`.\n' : ''
  }));
  lines.push('');

  const briefRole = typeof opts.role === 'string' && opts.role.trim() ? opts.role.trim() : 'conformance_judge';
  const identity = resolveDispatchIdentity(briefRole, {
    config: opts.config,
    llmConfig: opts.llmConfig,
    model: opts.model,
    effort: opts.effort,
    requestedEffort: opts.requestedEffort,
    effectiveEffort: opts.effectiveEffort,
    provider: opts.provider,
    harness: opts.harness || opts.harnessAdapter,
    env: opts.env
  });

  return {
    prompt: prependRoleBrief(lines.join('\n'), identity),
    criteriaText: criteriaBlock(acs) + '\n',
    criticity: criticityLevel,
    totalAcs: acs.length,
    acIds: acs.map(ac => String(ac.id).trim()),
    label,
    diffBytes: diff.bytes,
    diffTruncated: truncated,
    diffFiles: diff.files,
    verdictFileName: names.verdictFileName
  };
}

/**
 * Deterministically emits one split-judge subset (criteria text, subset diff
 * carved from an uncapped full diff, and the supplementary dispatch prompt)
 * for a labelled disjoint criterion subset. Criterion order follows the
 * specification order regardless of the order ids were listed in. Unknown
 * or duplicate ids, an unsafe label, an empty uncapped diff, or a requested
 * file absent from the uncapped diff fail closed with `data: null`. A carve
 * larger than DIFF_BYTE_LIMIT is emitted capped with the truncation marker
 * (`diffTruncated: true`, `diffBytes` records the pre-cap size, `diffFiles`
 * lists only files visible in the capped text) so the subset prompt never
 * presents an over-cap window as complete.
 */
function buildSplitSubsetArtifacts(options) {
  const fail = (errors) => ({ valid: false, errors, data: null });
  const opts = options || {};
  const errors = [];
  const label = typeof opts.label === 'string' ? opts.label.trim() : '';
  if (!SUBSET_LABEL_PATTERN.test(label)) {
    errors.push(`subset label "${label}" must match ${SUBSET_LABEL_PATTERN} (stable slug without path separators).`);
  }
  const acs = Array.isArray(opts.acs) ? opts.acs : [];
  const byId = new Map();
  for (const ac of acs) {
    const id = ac && typeof ac.id === 'string' ? ac.id.trim() : '';
    if (id) byId.set(id, ac);
  }
  const idsRaw = Array.isArray(opts.criterionIds) ? opts.criterionIds : [];
  const ids = [];
  const seenIds = new Set();
  idsRaw.forEach(rawId => {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id) {
      errors.push('subset criterion ids must be non-empty strings.');
    } else if (seenIds.has(id)) {
      errors.push(`subset criterion id "${id}" appears more than once (duplicate).`);
    } else if (!byId.has(id)) {
      errors.push(`subset criterion id "${id}" is not an acceptance criterion of this specification.`);
    }
    seenIds.add(id);
    ids.push(id);
  });
  if (ids.length === 0) {
    errors.push('subset requires at least one criterion id.');
  }
  const uncappedDiffText = typeof opts.uncappedDiffText === 'string' ? opts.uncappedDiffText : '';
  if (!uncappedDiffText.trim()) {
    errors.push('subset requires a non-empty uncapped full diff as its carve source; never carve from the capped step-5-judge.diff.txt.');
  }
  if (opts.files !== undefined && !Array.isArray(opts.files)) {
    errors.push('subset files must be an array of file paths when present (omit the option to carve the whole uncapped diff).');
  }
  if (errors.length > 0) return fail(errors);

  const wanted = new Set(ids);
  const subsetAcs = acs.filter(ac => wanted.has(String(ac.id).trim()));
  const carved = carveSubsetDiff(uncappedDiffText, opts.files);
  if (carved.missingFiles.length > 0) {
    return fail([`subset file(s) not present in the uncapped diff: ${carved.missingFiles.join(', ')} (provenance: carve from the uncapped full diff, never the capped judge diff).`]);
  }
  // The carve itself can exceed the judge cap (one whole oversized file
  // section, or many files whose sections sum past the cap): cap it so the
  // emitted diff artifact, the prompt header/marker, and the merge
  // provenance flag all describe the same visible window.
  const cappedSubset = capSubsetDiff(carved.text);
  const visibleFileSet = new Set();
  for (const section of parseDiffSections(cappedSubset.text)) {
    visibleFileSet.add(section.file);
    visibleFileSet.add(section.aFile);
  }
  const visibleFiles = cappedSubset.truncated && visibleFileSet.size > 0
    ? carved.files.filter(f => visibleFileSet.has(f))
    : carved.files;
  const bundle = buildSupplementaryJudgePrompt({
    slug: opts.slug || 'spec',
    label,
    acs: subsetAcs,
    diff: { text: cappedSubset.text, files: visibleFiles, bytes: cappedSubset.bytes, truncated: cappedSubset.truncated },
    criticity: opts.criticity,
    skillsRoot: opts.skillsRoot,
    role: typeof opts.role === 'string' && opts.role.trim() ? opts.role.trim() : 'split_judge',
    config: opts.config,
    llmConfig: opts.llmConfig,
    model: opts.model,
    effort: opts.effort,
    requestedEffort: opts.requestedEffort,
    effectiveEffort: opts.effectiveEffort,
    provider: opts.provider,
    harness: opts.harness || opts.harnessAdapter,
    env: opts.env,
    ...((opts.fenceRoot || opts.cloneRoot || opts.sandboxRoot) ? { fenceRoot: opts.fenceRoot, cloneRoot: opts.cloneRoot, sandboxRoot: opts.sandboxRoot, sourceRoot: opts.sourceRoot } : {})
  });
  const names = subsetArtifactNames(label);
  return {
    valid: true,
    errors: [],
    data: {
      label,
      acIds: subsetAcs.map(ac => String(ac.id).trim()),
      criteriaText: bundle.criteriaText,
      diffText: cappedSubset.text,
      diffFiles: visibleFiles,
      diffBytes: cappedSubset.bytes,
      diffTruncated: cappedSubset.truncated,
      prompt: bundle.prompt,
      ...names
    }
  };
}

/**
 * Slices a full-coverage verdict to the listed criterion ids (Spec 00119
 * round 3): the primary Step 5 verdict covers every criterion, so before it
 * can be merged beside supplementary subset parts the entries those parts
 * supplied must be dropped from it. Slicing only removes entries, in source
 * order; it never edits a verdict value, evidence, or any other field, and
 * the deep-cloned remainder (notes, qualitativeFindings, score) carries
 * through the merge unchanged. Unknown, duplicate, or absent ids, duplicate
 * ids inside the source verdict, and malformed shapes fail closed with
 * `data: null`.
 */
function sliceVerdictToIds(verdict, criterionIds) {
  const fail = (errors) => ({ valid: false, errors, data: null });
  if (!verdict || typeof verdict !== 'object' || Array.isArray(verdict)) {
    return fail(['sliceVerdictToIds requires a verdict object with a verdicts array.']);
  }
  if (!Array.isArray(verdict.verdicts) || verdict.verdicts.length === 0) {
    return fail(['sliceVerdictToIds requires a verdict with a non-empty verdicts array.']);
  }
  const errors = [];
  const sourceIds = new Set();
  verdict.verdicts.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`verdicts[${index}] must be an object.`);
      return;
    }
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!id) {
      errors.push(`verdicts[${index}].id must be a non-empty acceptance criterion id.`);
    } else if (sourceIds.has(id)) {
      errors.push(`verdicts[${index}] (${id}) judges ${id} more than once (duplicate) in the source verdict.`);
    }
    sourceIds.add(id);
  });
  const wanted = new Set();
  const ids = Array.isArray(criterionIds) ? criterionIds : [];
  if (ids.length === 0) {
    errors.push('sliceVerdictToIds requires at least one criterion id to keep.');
  }
  ids.forEach(rawId => {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id) {
      errors.push('slice criterion ids must be non-empty strings.');
    } else if (wanted.has(id)) {
      errors.push(`slice criterion id "${id}" appears more than once (duplicate).`);
    } else if (!sourceIds.has(id)) {
      errors.push(`slice criterion id "${id}" is not present in the source verdict.`);
    }
    wanted.add(id);
  });
  if (errors.length > 0) return fail(errors);
  const data = JSON.parse(JSON.stringify(verdict));
  data.verdicts = data.verdicts.filter(entry => wanted.has(String(entry.id).trim()));
  return { valid: true, errors: [], data };
}

/**
 * Validates a judge verdict against the specification criteria (Spec 027 AC7, AC10).
 */
function validateVerdict(raw, options) {
  const acs = (options && options.acs) || [];
  const errors = [];
  const knownIds = new Set(acs.map(ac => ac.id.trim()));

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, errors: ['Verdict must be a JSON object of the shape {"score": <0-10>, "verdicts": [...]}.'], data: null };
  }

  const score = raw.score;
  if (!Number.isInteger(score) || score < 0 || score > 10) {
    errors.push(`Verdict "score" must be an integer between 0 and 10 (received: ${JSON.stringify(score)}).`);
  }

  const verdicts = raw.verdicts;
  if (!Array.isArray(verdicts) || verdicts.length === 0) {
    errors.push('Verdict "verdicts" must be a non-empty array.');
  } else {
    const seen = new Set();
    verdicts.forEach((entry, index) => {
      const label = `verdicts[${index}]`;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        errors.push(`${label} must be an object.`);
        return;
      }
      const id = typeof entry.id === 'string' ? entry.id.trim() : '';
      if (!id) {
        errors.push(`${label}.id must be a non-empty acceptance criterion id.`);
        return;
      }
      if (!knownIds.has(id)) {
        errors.push(`${label}.id "${id}" is not an acceptance criterion of this specification.`);
        return;
      }
      if (seen.has(id)) {
        errors.push(`${label}.id "${id}" appears more than once.`);
      }
      seen.add(id);
      const verdict = typeof entry.verdict === 'string' ? entry.verdict.trim().toLowerCase() : '';
      if (!VERDICT_VALUES.includes(verdict)) {
        errors.push(`${label}.verdict must be one of: ${VERDICT_VALUES.join(', ')} (received: ${JSON.stringify(entry.verdict)}).`);
      }
      const evidence = typeof entry.evidence === 'string' ? entry.evidence.trim() : '';
      if (!evidence) {
        errors.push(`${label}.evidence must be a non-empty string citing the diff or the missing behaviour.`);
      }
    });
    for (const ac of acs) {
      const id = ac.id.trim();
      if (!seen.has(id)) {
        errors.push(`Missing verdict for acceptance criterion ${id}.`);
      }
    }
  }

  if (raw.notes !== undefined && raw.notes !== null && typeof raw.notes !== 'string') {
    errors.push('Verdict "notes" must be a string when present.');
  }

  if (raw.qualitativeFindings !== undefined && raw.qualitativeFindings !== null) {
    if (typeof raw.qualitativeFindings !== 'object' || Array.isArray(raw.qualitativeFindings)) {
      errors.push('Verdict "qualitativeFindings" must be an object when present.');
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    data: errors.length === 0 ? {
      score,
      verdicts: raw.verdicts.map(entry => ({
        id: entry.id.trim(),
        verdict: String(entry.verdict).trim().toLowerCase(),
        evidence: entry.evidence.trim()
      })),
      qualitativeFindings: (raw.qualitativeFindings && typeof raw.qualitativeFindings === 'object' && !Array.isArray(raw.qualitativeFindings))
        ? raw.qualitativeFindings
        : null,
      notes: typeof raw.notes === 'string' ? raw.notes : null
    } : null
  };
}

/**
 * Mechanically merges disjoint split-judge subset verdicts into one verdict
 * for `score submit` (Spec 00119): each criterion judged exactly once by a
 * fresh judge, score derived from the merged verdicts, split recorded in
 * `notes`. Derived score through production code only; overlaps, missing or
 * unknown criteria, and malformed entries fail closed with `data: null`.
 * Legacy parts carrying only `verdicts` (no score, no notes) merge the same way.
 *
 * Carry-through semantics for every other Step 5 contract field, pinned
 * deterministically (CR-001): part `score` values are ignored and the score
 * is derived from the merged verdicts; non-empty `notes` are trimmed and
 * joined in part order after the split marker; per-criterion `evidence` is
 * trimmed and the merged verdicts are emitted in criterion order.
 * `qualitativeFindings` merge per dimension over the union of dimension
 * names (trimmed) from all parts, in part order: differing non-empty string
 * assessments for one dimension join with ` | `, exact duplicates collapse
 * to one, empty-string/null/missing dimensions contribute nothing, unknown
 * dimensions are preserved, and no non-empty findings anywhere yields
 * `qualitativeFindings: null`. A non-string dimension value or an empty
 * dimension name is malformed and fails closed. Unknown top-level part and
 * verdict-entry fields are dropped (the merged verdict is rebuilt from the
 * contract fields only).
 *
 * Coverage-by-provenance guard (Spec 00119 round 2, optional
 * `options.visibleDiffs`): when the host supplies the exact diff text each
 * part judge saw (one entry per part, a string or `{ text, truncated?,
 * criterionIds? }`), a part verdict only counts for a criterion it was
 * supplied (`criterionIds`, when present, must match the part verdict ids
 * exactly), and a `verified` verdict whose evidence cites no file visible
 * in that part diff (or cites no file at all when that diff is truncated
 * or empty, or cites a line outside the visible hunks of a truncated diff)
 * fails closed. Visible hunks are the new-side lines actually present in
 * that part's diff text, so a line inside a partially shown hunk header's
 * declared range but past the truncation cut (or in a file whose hunks are
 * not shown at all) is beyond truncation. A `failed` verdict citing only
 * hunks beyond truncation in
 * that visible diff (truncation marker, or a cited file whose section
 * starts at or beyond DIFF_BYTE_LIMIT in `options.uncappedDiffText`)
 * likewise fails closed instead of silently counting an invisibility
 * failure. A `failed` verdict with no file citation, or citing a file
 * absent from a non-truncated subset diff, still counts (fail-closed
 * direction). Without `visibleDiffs` the legacy id-only merge is unchanged.
 */

function citedPathsFromEvidence(evidence) {
  const cited = [];
  const seen = new Set();
  const tokens = String(evidence || '').split(/[\s"'`[\](){},;]+/).filter(Boolean);
  for (let token of tokens) {
    token = token.replace(/^[([{]+/, '').replace(/[.:;]+$/, '');
    if (!token || token.startsWith('http://') || token.startsWith('https://')) continue;
    let line = null;
    const lineMatch = /^(.+?):(\d+)(?::\d+)?$/.exec(token);
    let rawPath = token;
    if (lineMatch) {
      rawPath = lineMatch[1];
      line = Number(lineMatch[2]);
    }
    const p = normalizeDiffPath(rawPath).replace(/^\/+/, '');
    const pathlike = p.includes('/') || /\.[A-Za-z0-9]{1,10}$/.test(p);
    if (!p || !pathlike) continue;
    const key = `${p}:${line === null ? '' : line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    cited.push({ path: p, line });
  }
  return cited;
}

function visibleLineRanges(diffText) {
  const ranges = new Map();
  let currentFiles = [];
  let hunk = null;
  const flushHunk = () => {
    if (!hunk) return;
    // A capped diff can cut a hunk body short: the visible range ends at
    // the last new-side line actually present in the text, never past the
    // truncation cut inside the header's declared count.
    const presentEnd = hunk.present > 0 ? hunk.start + hunk.present - 1 : hunk.start - 1;
    const end = Math.min(hunk.declaredEnd, presentEnd);
    for (const currentFile of hunk.files) {
      if (!ranges.has(currentFile)) ranges.set(currentFile, []);
      ranges.get(currentFile).push({ start: hunk.start, end });
    }
    hunk = null;
  };
  for (const line of String(diffText || '').split('\n')) {
    const header = /^diff --git a\/(.*) b\/(.*)$/.exec(line.trimEnd());
    if (header) {
      flushHunk();
      currentFiles = [normalizeDiffPath(header[1]), normalizeDiffPath(header[2])];
      continue;
    }
    const headerMatch = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (headerMatch && currentFiles.length > 0) {
      flushHunk();
      const start = Number(headerMatch[1]);
      const count = headerMatch[2] === undefined ? 1 : Number(headerMatch[2]);
      hunk = {
        files: currentFiles,
        start,
        declaredEnd: count === 0 ? start - 1 : start + count - 1,
        present: 0
      };
      continue;
    }
    if (hunk && (line.startsWith('+') || line.startsWith(' '))) hunk.present += 1;
  }
  flushHunk();
  return ranges;
}

function normalizeVisibleDiffs(visibleDiffs, parts, knownIds) {
  const errors = [];
  if (!Array.isArray(visibleDiffs) || visibleDiffs.length !== parts.length) {
    return {
      errors: [`options.visibleDiffs must be an array with exactly one entry per part (${parts.length} part(s) supplied).`],
      provenance: null
    };
  }
  const provenance = visibleDiffs.map((entry, index) => {
    const label = `options.visibleDiffs[${index}]`;
    let text = null;
    let truncatedFlag = undefined;
    let criterionIds = null;
    if (typeof entry === 'string') {
      text = entry;
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      if (typeof entry.text === 'string') text = entry.text;
      else if (typeof entry.diffText === 'string') text = entry.diffText;
      else errors.push(`${label} must carry the diff text that part saw as a string (.text or the entry itself).`);
      if (entry.truncated !== undefined && typeof entry.truncated !== 'boolean') {
        errors.push(`${label}.truncated must be a boolean when present.`);
      } else {
        truncatedFlag = entry.truncated;
      }
      if (entry.criterionIds !== undefined) {
        if (!Array.isArray(entry.criterionIds) || entry.criterionIds.length === 0) {
          errors.push(`${label}.criterionIds must be a non-empty array of criterion ids when present.`);
        } else {
          criterionIds = [];
          const seen = new Set();
          entry.criterionIds.forEach(rawId => {
            const id = typeof rawId === 'string' ? rawId.trim() : '';
            if (!id) errors.push(`${label}.criterionIds must contain only non-empty string ids.`);
            else if (seen.has(id)) errors.push(`${label}.criterionIds contains "${id}" more than once (duplicate).`);
            else if (!knownIds.has(id)) errors.push(`${label}.criterionIds contains unknown criterion "${id}".`);
            seen.add(id);
            criterionIds.push(id);
          });
        }
      }
    } else {
      errors.push(`${label} must be a diff string or an object carrying the diff text that part saw.`);
    }
    const safeText = typeof text === 'string' ? text : '';
    const markerTruncated = /\[diff truncated at \d+ bytes\]/.test(safeText);
    return {
      text: safeText,
      truncated: Boolean(truncatedFlag) || markerTruncated,
      criterionIds,
      files: new Set(diffFilesInText(safeText).map(f => normalizeDiffPath(f).replace(/^\/+/, ''))),
      lineRanges: visibleLineRanges(safeText)
    };
  });
  return { errors, provenance: errors.length > 0 ? null : provenance };
}
function mergeSplitVerdicts(parts, options) {
  const fail = (errors) => ({ valid: false, errors, data: null });
  const acs = options && options.acs;
  if (!Array.isArray(acs) || acs.length === 0) {
    return fail(['mergeSplitVerdicts requires options.acs: a non-empty array of acceptance criteria.']);
  }
  const acIds = [];
  const knownIds = new Set();
  for (const ac of acs) {
    const id = ac && typeof ac.id === 'string' ? ac.id.trim() : '';
    if (!id) {
      return fail(['mergeSplitVerdicts requires every criterion in options.acs to carry a non-empty string id.']);
    }
    if (knownIds.has(id)) {
      return fail([`mergeSplitVerdicts requires unique criteria in options.acs: "${id}" appears more than once (duplicate).`]);
    }
    knownIds.add(id);
    acIds.push(id);
  }
  if (!Array.isArray(parts) || parts.length === 0) {
    return fail(['mergeSplitVerdicts requires parts: a non-empty array of subset verdicts, each with a non-empty verdicts array.']);
  }

  let provenance = null;
  let uncappedSections = [];
  if (options.visibleDiffs !== undefined) {
    const normalized = normalizeVisibleDiffs(options.visibleDiffs, parts, knownIds);
    if (normalized.errors.length > 0) return fail(normalized.errors);
    provenance = normalized.provenance;
    if (options.uncappedDiffText !== undefined && typeof options.uncappedDiffText !== 'string') {
      return fail(['options.uncappedDiffText must be a string (the full uncapped diff) when present.']);
    }
    if (typeof options.uncappedDiffText === 'string') {
      uncappedSections = parseDiffSections(options.uncappedDiffText);
    }
  } else if (options.uncappedDiffText !== undefined && typeof options.uncappedDiffText !== 'string') {
    return fail(['options.uncappedDiffText must be a string (the full uncapped diff) when present.']);
  }
  const byteOffsetInUncapped = (file) => {
    const section = uncappedSections.find(s => s.file === file || s.aFile === file);
    if (!section) return null;
    return Buffer.byteLength(options.uncappedDiffText.slice(0, section.index), 'utf8');
  };

  const errors = [];
  const byId = new Map();
  const partNotes = [];
  const partFindings = [];
  parts.forEach((part, partIndex) => {
    const label = `parts[${partIndex}]`;
    if (!part || typeof part !== 'object' || Array.isArray(part)) {
      errors.push(`${label} must be an object with a verdicts array.`);
      return;
    }
    if (part.notes !== undefined && part.notes !== null && typeof part.notes !== 'string') {
      errors.push(`${label}.notes must be a string when present.`);
    }
    if (part.qualitativeFindings !== undefined && part.qualitativeFindings !== null
      && (typeof part.qualitativeFindings !== 'object' || Array.isArray(part.qualitativeFindings))) {
      errors.push(`${label}.qualitativeFindings must be an object when present.`);
    } else if (part.qualitativeFindings && typeof part.qualitativeFindings === 'object') {
      for (const [dimension, value] of Object.entries(part.qualitativeFindings)) {
        if (!dimension.trim()) {
          errors.push(`${label}.qualitativeFindings dimension names must be non-empty.`);
        } else if (value !== undefined && value !== null && typeof value !== 'string') {
          errors.push(`${label}.qualitativeFindings.${dimension.trim()} must be a string when present.`);
        }
      }
    }
    if (!Array.isArray(part.verdicts) || part.verdicts.length === 0) {
      errors.push(`${label}.verdicts must be a non-empty array of verdict entries.`);
      return;
    }
    const partProvenance = provenance ? provenance[partIndex] : null;
    if (partProvenance && partProvenance.criterionIds) {
      const partIds = part.verdicts
        .map(entry => (entry && typeof entry === 'object' && typeof entry.id === 'string') ? entry.id.trim() : '')
        .filter(Boolean);
      const partIdSet = new Set(partIds);
      const suppliedSet = new Set(partProvenance.criterionIds);
      for (const suppliedId of partProvenance.criterionIds) {
        if (!partIdSet.has(suppliedId)) {
          errors.push(`${label} (provenance criterionIds) was supplied ${suppliedId} but carries no verdict for ${suppliedId}: coverage must come from the part that was supplied the criterion.`);
        }
      }
      for (const judgedId of partIdSet) {
        if (!suppliedSet.has(judgedId)) {
          errors.push(`${label} (${judgedId}) judges ${judgedId} outside the criteria supplied to that part (provenance criterionIds): a part verdict only counts for a criterion its judge was supplied.`);
        }
      }
    }
    if (typeof part.notes === 'string' && part.notes.trim()) partNotes.push(part.notes.trim());
    if (part.qualitativeFindings && typeof part.qualitativeFindings === 'object' && !Array.isArray(part.qualitativeFindings)) {
      partFindings.push(part.qualitativeFindings);
    }
    part.verdicts.forEach((entry, entryIndex) => {
      const entryLabel = `${label}.verdicts[${entryIndex}]`;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        errors.push(`${entryLabel} must be an object.`);
        return;
      }
      const id = typeof entry.id === 'string' ? entry.id.trim() : '';
      if (!id) {
        errors.push(`${entryLabel}.id must be a non-empty acceptance criterion id.`);
        return;
      }
      const named = `${entryLabel} (${id})`;
      if (!knownIds.has(id)) {
        errors.push(`${named}.id "${id}" is not an acceptance criterion of this specification.`);
      } else if (byId.has(id)) {
        errors.push(`${named} judges ${id} more than once (duplicate): each criterion must be judged exactly once across the split subsets.`);
      } else {
        byId.set(id, entry);
      }
      const verdict = typeof entry.verdict === 'string' ? entry.verdict.trim().toLowerCase() : '';
      if (!VERDICT_VALUES.includes(verdict)) {
        errors.push(`${named}.verdict must be one of: ${VERDICT_VALUES.join(', ')} (received: ${JSON.stringify(entry.verdict)}).`);
      }
      const evidence = typeof entry.evidence === 'string' ? entry.evidence.trim() : '';
      if (!evidence) {
        errors.push(`${named}.evidence must be a non-empty string citing the diff or the missing behaviour.`);
      }
      if (partProvenance && evidence && VERDICT_VALUES.includes(verdict)) {
        const cited = citedPathsFromEvidence(evidence);
        const matchVisibleFile = (p) => {
          if (partProvenance.files.has(p)) return p;
          for (const f of partProvenance.files) {
            if (p.endsWith(`/${f}`) || f.endsWith(`/${p}`)) return f;
          }
          return null;
        };
        const invisibleCited = cited.filter(c => !matchVisibleFile(c.path));
        let lineOutsideTruncated = false;
        if (partProvenance.truncated) {
          for (const c of cited) {
            if (c.line === null) continue;
            const visibleFile = matchVisibleFile(c.path);
            if (!visibleFile) continue;
            const ranges = partProvenance.lineRanges.get(visibleFile);
            if (!ranges || ranges.length === 0 || !ranges.some(r => c.line >= r.start && c.line <= r.end)) {
              lineOutsideTruncated = true;
            }
          }
        }
        if (verdict === 'verified') {
          if (partProvenance.files.size === 0) {
            errors.push(`${named} is verified but its visible diff contains no hunks (provenance: empty visible diff): a verified verdict must cite hunks visible in the diff that part saw.`);
          } else if (invisibleCited.length > 0) {
            errors.push(`${named} is verified but its evidence cites ${invisibleCited.map(c => c.path).join(', ')} outside the visible diff that part saw (provenance: beyond truncation or outside the subset diff).`);
          } else if (cited.length === 0 && partProvenance.truncated) {
            errors.push(`${named} is verified but its evidence cites no file visible in that part's truncated visible diff (provenance: beyond truncation).`);
          } else if (lineOutsideTruncated) {
            errors.push(`${named} is verified but its evidence cites a line outside the visible hunks of that part's truncated visible diff (provenance: beyond truncation).`);
          }
        } else if (verdict === 'failed') {
          const beyondTruncation = invisibleCited.some(c => {
            const offset = byteOffsetInUncapped(c.path);
            return partProvenance.truncated || (offset !== null && offset >= DIFF_BYTE_LIMIT);
          }) || lineOutsideTruncated;
          if (beyondTruncation) {
            errors.push(`${named} is failed on hunks beyond truncation in the visible diff that part saw (provenance): the criterion must be judged by a part whose visible diff contains those hunks, not counted from an invisibility failure.`);
          }
        }
      }
    });
  });
  for (const id of acIds) {
    if (!byId.has(id)) {
      errors.push(`Missing verdict for acceptance criterion ${id}: ${id} is missing from every split subset.`);
    }
  }
  if (errors.length > 0) return fail(errors);

  const verdicts = acIds.map(id => {
    const entry = byId.get(id);
    return {
      id,
      verdict: String(entry.verdict).trim().toLowerCase(),
      evidence: entry.evidence.trim()
    };
  });
  const verifiedCount = verdicts.filter(v => v.verdict === 'verified').length;
  const score = Math.max(0, Math.min(10, Math.round((verifiedCount / acIds.length) * 10)));
  const notes = ['split-judge merge: disjoint subset verdicts merged mechanically, each criterion judged exactly once by a fresh judge',
    ...partNotes].join(' | ');
  const findingsByDimension = new Map();
  for (const findings of partFindings) {
    for (const [rawDimension, rawValue] of Object.entries(findings)) {
      const dimension = rawDimension.trim();
      const value = typeof rawValue === 'string' ? rawValue.trim() : '';
      if (!dimension || !value) continue;
      if (!findingsByDimension.has(dimension)) findingsByDimension.set(dimension, []);
      const values = findingsByDimension.get(dimension);
      if (!values.includes(value)) values.push(value);
    }
  }
  const qualitativeFindings = findingsByDimension.size === 0
    ? null
    : Object.fromEntries(Array.from(findingsByDimension.entries(), ([dimension, values]) => [dimension, values.join(' | ')]));
  return {
    valid: true,
    errors: [],
    data: { score, verdicts, qualitativeFindings, notes }
  };
}

/**
 * Applies a validated verdict to produce the Step 5 score report (Spec 027 AC7, AC9).
 * The score is derived from the per-criterion verdicts so it stays deterministic;
 * a divergent judge-reported score is recorded instead of trusted.
 */
function applyVerdict(verdict, options) {
  const acs = (options && options.acs) || [];
  const minScore = options && options.minScore !== undefined ? options.minScore : 9;
  const judgeMeta = (options && options.judge) || {};

  const byId = {};
  for (const entry of verdict.verdicts) {
    byId[entry.id] = entry;
  }

  const verifiedAcs = [];
  const failingAcs = [];
  for (const ac of acs) {
    const id = ac.id.trim();
    const entry = byId[id];
    if (entry && entry.verdict === 'verified') {
      verifiedAcs.push({ id, text: ac.text, evidence: entry.evidence });
    } else {
      failingAcs.push({
        id,
        text: ac.text,
        reason: entry && entry.verdict === 'failed' ? entry.evidence : 'No verdict produced for this criterion.'
      });
    }
  }

  const totalAcs = acs.length;
  const verifiedCount = verifiedAcs.length;
  const score = totalAcs === 0 ? 0 : Math.max(0, Math.min(10, Math.round((verifiedCount / totalAcs) * 10)));
  const passed = totalAcs > 0 && score >= minScore;

  let feedback;
  if (totalAcs === 0) {
    feedback = 'Specification has no acceptance criteria. Fails closed with score 0/10.';
  } else if (!passed) {
    feedback = `Conformance score is ${score}/10 (minimum required: ${minScore}/10).\n` +
      `The following acceptance criteria were judged unmet:\n` +
      failingAcs.map(f => `- ${f.id}: ${f.text}\n  Reason: ${f.reason}`).join('\n') +
      `\nAddress the reasons above and re-run the workflow.`;
  } else {
    feedback = `Conformance score is ${score}/10 (meets or exceeds required threshold ${minScore}/10). ${verifiedCount}/${totalAcs} acceptance criteria judged verified against the diff.`;
  }

  return {
    score,
    passed,
    minScore,
    totalAcs,
    verifiedCount,
    failingCount: failingAcs.length,
    verifiedAcs,
    failingAcs,
    touchedFiles: options && Array.isArray(options.touchedFiles) ? options.touchedFiles : [],
    evidenceLinks: {},
    judge: {
      mode: judgeMeta.mode || 'agent',
      criticity: judgeMeta.criticity || DEFAULT_CRITICITY,
      model: judgeMeta.model || null,
      provider: judgeMeta.provider || null,
      effort: judgeMeta.effort || null,
      apiEndpoint: judgeMeta.apiEndpoint || null,
      reportedScore: verdict.score,
      scoreMismatch: verdict.score !== score,
      notes: verdict.notes || null,
      diffBytes: judgeMeta.diffBytes !== undefined ? judgeMeta.diffBytes : null,
      diffTruncated: Boolean(judgeMeta.diffTruncated)
    },
    feedback
  };
}

/**
 * Executes a configured judge command (Spec 027 AC4).
 * Tokens: {promptFile}, {verdictFile}, {diffFile}, {criteriaFile}, {slug}, {targetRoot}.
 */
function runJudgeCommand(options) {
  const config = options.config || {};
  const judge = options.judge || resolveJudgeConfig(config);
  if (!judge.command) {
    return { success: false, exitCode: 1, error: 'No scoring.judgeCommand configured.' };
  }

  const quote = (value) => {
    const str = String(value);
    if (process.platform === 'win32') {
      if (/["\r\n]/.test(str)) throw new Error(`Unsafe path for judge command substitution: ${str}`);
      return `"${str}"`;
    }
    return `'${str.replace(/'/g, "'\\''")}'`;
  };

  const substituted = judge.command
    .replace(/\{promptFile\}/g, quote(options.promptFileAbs))
    .replace(/\{verdictFile\}/g, quote(options.verdictFileAbs))
    .replace(/\{diffFile\}/g, quote(options.diffFileAbs))
    .replace(/\{criteriaFile\}/g, quote(options.criteriaFileAbs))
    .replace(/\{slug\}/g, options.slug)
    .replace(/\{targetRoot\}/g, quote(options.targetRoot));

  const allowlist = (config.implementation && Array.isArray(config.implementation.envAllowlist) && config.implementation.envAllowlist.length > 0)
    ? config.implementation.envAllowlist
    : DEFAULT_ENV_ALLOWLIST;
  const filteredEnv = {};
  for (const key of allowlist) {
    const foundKey = Object.keys(process.env).find(k => k.toUpperCase() === String(key).toUpperCase());
    if (foundKey) filteredEnv[key] = process.env[foundKey];
  }
  filteredEnv.SDW_JUDGE_PROMPT = options.promptFileAbs;
  filteredEnv.SDW_JUDGE_VERDICT = options.verdictFileAbs;
  filteredEnv.SDW_JUDGE_DIFF = options.diffFileAbs;
  filteredEnv.SDW_JUDGE_CRITERIA = options.criteriaFileAbs;
  filteredEnv.SDW_SPEC_SLUG = options.slug;
  filteredEnv.SDW_TARGET_ROOT = options.targetRoot;
  // AC4: command mode records the model key without changing dispatch. The
  // "current" sentinel is not a concrete harness model id, so it must never
  // leak into the external command environment (before llmConfig, model was
  // null here and the variable stayed unset).
  if (judge.model && judge.model !== 'current') filteredEnv.SDW_JUDGE_MODEL = judge.model;
  if (judge.provider) filteredEnv.SDW_JUDGE_PROVIDER = judge.provider;
  if (judge.effort) filteredEnv.SDW_JUDGE_EFFORT = judge.effort;
  if (judge.apiEndpoint) filteredEnv.SDW_JUDGE_API_ENDPOINT = judge.apiEndpoint;

  const judgeTimeoutMs = judge.timeoutMs || JUDGE_TIMEOUT_MS;

  const proc = spawnSync(substituted, {
    cwd: options.targetRoot,
    shell: true,
    env: filteredEnv,
    timeout: judgeTimeoutMs,
    encoding: 'utf8'
  });

  if (proc.error && proc.error.code === 'ETIMEDOUT') {
    return { success: false, timedOut: true, exitCode: 1, error: `Judge command timed out after ${judgeTimeoutMs}ms.` };
  }
  if (proc.status !== 0) {
    const stderr = proc.stderr ? String(proc.stderr).trim() : '';
    return { success: false, exitCode: proc.status || 1, error: stderr || `Judge command exited with status ${proc.status}.` };
  }
  return { success: true, exitCode: 0, stdout: proc.stdout };
}

/**
 * Reads and parses a verdict file.
 */
function readVerdictFile(verdictFileAbs) {
  if (!fs.existsSync(verdictFileAbs)) {
    return { ok: false, error: `Verdict file not found: "${normalizePath(verdictFileAbs)}".` };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(verdictFileAbs, 'utf8'));
  } catch (err) {
    return { ok: false, error: `Verdict file "${normalizePath(verdictFileAbs)}" is not valid JSON: ${err.message}` };
  }
  return { ok: true, verdict: parsed };
}

const MERGE_CLI_USAGE = 'Usage: node skills/sdw-run/scripts/score_evaluator.cjs merge --spec <specFile> --parts <a.json>,<b.json> [--parts <c.json>] [--diffs <a.diff.txt>,<b.diff.txt> [--uncapped-diff <uncapped.diff.txt>]] --out <verdictFile>';
const SUBSET_CLI_USAGE = 'Usage: node skills/sdw-run/scripts/score_evaluator.cjs subset --spec <specFile> --uncapped <uncapped.diff.txt> --label <slug> --ids <AC1,AC2> [--files <f1,f2>] [--criticity <level>] [--skills-root <dir>] --out-dir <dir>';
const SLICE_CLI_USAGE = 'Usage: node skills/sdw-run/scripts/score_evaluator.cjs slice --in <verdict.json> --ids <AC1,AC2> --out <subset-verdict.json>';

function scanLastFlagValue(args, flag) {
  let value = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && args[i + 1] && !String(args[i + 1]).startsWith('--')) value = args[i + 1];
  }
  return value;
}

function removeStaleFile(file, context) {
  if (!file) return;
  try {
    const stat = fs.statSync(file);
    if (stat.isDirectory()) {
      console.error(`${context}: could not remove stale output "${file}": path is a directory (gate submission on the exit code).`);
      return;
    }
    fs.unlinkSync(file);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error(`${context}: could not remove stale output "${file}": ${err.message} (gate submission on the exit code).`);
    }
  }
}

function parseFlagArgs(args, allowedFlags) {
  const values = new Map();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!allowedFlags.includes(arg)) return { error: `Unknown argument "${arg}".` };
    const value = args[++i];
    if (!value || String(value).startsWith('--')) return { error: `Missing value for ${arg}.` };
    if (!values.has(arg)) values.set(arg, []);
    values.get(arg).push(value);
  }
  return { values };
}

function lastFlag(values, flag) {
  const list = values.get(flag);
  return list && list.length > 0 ? list[list.length - 1] : null;
}

function allFlagValues(values, flag) {
  const out = [];
  for (const value of values.get(flag) || []) {
    out.push(...value.split(',').map(s => s.trim()).filter(Boolean));
  }
  return out;
}

// Loads the effective project config for the CLI subset emitter (spec 00174
// CR-002) and resolves the split-judge dispatch identity from it, so the
// emitted prompt carries the same provider/model/effort/harness as the
// configured judge rather than unresolved markers. Missing or unreadable
// config degrades to no identity fields, keeping unresolved fallbacks honest.
function resolveSubsetCliIdentity(specFile) {
  try {
    const sdwConfig = require('../../sdw-config/scripts/sdw_config.cjs');
    if (!sdwConfig || typeof sdwConfig.loadConfig !== 'function') return {};
    const findRoot = typeof sdwConfig.findProjectRoot === 'function'
      ? sdwConfig.findProjectRoot
      : (dir) => path.resolve(dir);
    const roots = [];
    if (specFile) roots.push(findRoot(path.dirname(path.resolve(specFile))));
    roots.push(findRoot(process.cwd()));
    const projectRoot = roots.find(root => fs.existsSync(path.join(root, '.sdw', 'config.json')));
    if (!projectRoot) return {};
    const config = sdwConfig.loadConfig(projectRoot);
    const llmConfig = config.llmConfig;
    const identity = resolveDispatchIdentity('split_judge', {
      config,
      llmConfig,
      env: process.env
    });
    return {
      config,
      llmConfig,
      model: identity.model,
      effort: identity.effectiveEffort,
      requestedEffort: identity.requestedEffort,
      effectiveEffort: identity.effectiveEffort,
      provider: identity.provider,
      harness: identity.harness
    };
  } catch (_) {
    return {};
  }
}

/**
 * Deterministic subset emitter (Spec 00119 round 2): carves one labelled
 * subset criteria/diff/prompt artifact set from an uncapped full diff.
 * Exit codes: 0 written, 1 subset rejected (unknown/duplicate ids, unsafe
 * label, requested file absent from the uncapped diff), 2 usage or
 * unreadable input. On any failure after the label/out-dir are known the
 * stale subset artifacts for that label are removed, including the
 * judge-written verdict file, so a previous iteration's judged part cannot
 * survive a rejected re-emit into a later merge. A successful (re-)emit
 * likewise removes that previous verdict file: the fresh artifacts start a
 * new judging round, and only a verdict written for them may merge.
 */
function subsetCliMain(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const knownLabel = scanLastFlagValue(args, '--label');
  const knownOutDir = scanLastFlagValue(args, '--out-dir');
  const knownInputs = [scanLastFlagValue(args, '--spec'), scanLastFlagValue(args, '--uncapped')]
    .filter(Boolean)
    .map(p => path.resolve(p));
  const removeStaleArtifacts = () => {
    if (!knownLabel || !knownOutDir || !SUBSET_LABEL_PATTERN.test(knownLabel)) return;
    const names = subsetArtifactNames(knownLabel);
    // The verdict file is judge-written, not emitter-written, but it is a
    // stale artifact of this label exactly like the other three: the merge
    // has no freshness anchor for part verdicts, so a rejected re-emit must
    // not leave a previous iteration's verdict behind to be merged.
    for (const name of [names.criteriaFileName, names.diffFileName, names.promptFileName, names.verdictFileName]) {
      const artifactPath = path.join(knownOutDir, name);
      // An artifact path that is also an input (host pointed --uncapped or
      // --spec at a previously emitted artifact) is never deleted before
      // the invocation has consumed it; the exit code still gates reuse.
      if (knownInputs.includes(path.resolve(artifactPath))) continue;
      removeStaleFile(artifactPath, 'subset');
    }
  };
  const removeStaleVerdict = () => {
    if (!knownLabel || !knownOutDir || !SUBSET_LABEL_PATTERN.test(knownLabel)) return;
    const names = subsetArtifactNames(knownLabel);
    const verdictPath = path.join(knownOutDir, names.verdictFileName);
    if (knownInputs.includes(path.resolve(verdictPath))) return;
    removeStaleFile(verdictPath, 'subset');
  };
  const failWith = (code, message) => {
    if (message) console.error(message);
    removeStaleArtifacts();
    return code;
  };
  const parsed = parseFlagArgs(args.slice(1), ['--spec', '--uncapped', '--label', '--ids', '--files', '--criticity', '--skills-root', '--out-dir']);
  if (parsed.error) return failWith(2, `${parsed.error} ${SUBSET_CLI_USAGE}`);
  const values = parsed.values;
  const specFile = lastFlag(values, '--spec');
  const uncappedFile = lastFlag(values, '--uncapped');
  const label = lastFlag(values, '--label');
  const outDir = lastFlag(values, '--out-dir');
  if (!specFile || !uncappedFile || !label || !outDir || !lastFlag(values, '--ids')) {
    return failWith(2, SUBSET_CLI_USAGE);
  }
  const criticity = lastFlag(values, '--criticity');
  if (criticity !== null && !CRITICITY_LEVELS.includes(criticity)) {
    return failWith(2, `subset: unknown criticity "${criticity}". ${SUBSET_CLI_USAGE}`);
  }
  let specText;
  let uncappedDiffText;
  try {
    specText = fs.readFileSync(specFile, 'utf8');
    uncappedDiffText = fs.readFileSync(uncappedFile, 'utf8');
  } catch (err) {
    return failWith(2, `subset: ${err.message}`);
  }
  const slugMatch = /^slug:\s*"?([^"\n]+)"?\s*$/m.exec(specText);
  const built = buildSplitSubsetArtifacts({
    slug: slugMatch ? slugMatch[1].trim() : 'spec',
    label,
    acs: parseAcceptanceCriteria(specText),
    criterionIds: allFlagValues(values, '--ids'),
    uncappedDiffText,
    files: allFlagValues(values, '--files'),
    criticity: criticity || undefined,
    skillsRoot: lastFlag(values, '--skills-root') || undefined,
    ...resolveSubsetCliIdentity(specFile)
  });
  if (!built.valid) return failWith(1, built.errors.join('\n'));
  try {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, built.data.criteriaFileName), built.data.criteriaText, 'utf8');
    fs.writeFileSync(path.join(outDir, built.data.diffFileName), built.data.diffText, 'utf8');
    fs.writeFileSync(path.join(outDir, built.data.promptFileName), built.data.prompt, 'utf8');
  } catch (err) {
    return failWith(2, `subset: ${err.message}`);
  }
  // The emitter writes no verdict, so a previous round's verdict for this
  // label would otherwise survive beside the fresh artifacts and could be
  // merged as if the fresh judge had written it.
  removeStaleVerdict();
  console.log(`Wrote split-judge subset ${label} (${built.data.acIds.join(', ')}) to ${outDir}: ${built.data.criteriaFileName}, ${built.data.diffFileName}, ${built.data.promptFileName}.`);
  return 0;
}

/**
 * Deterministic host anchor for slicing a full-coverage verdict to a
 * disjoint subset (Spec 00119 round 3): reads one verdict JSON, drops every
 * entry whose criterion id is not listed in `--ids`, and writes the sliced
 * verdict for the merge CLI. Verdict values and evidence are never edited.
 * Exit codes: 0 written, 1 slice rejected (unknown/duplicate/absent ids or
 * a malformed verdict shape), 2 usage, unreadable input, or malformed JSON.
 * On any failure a pre-existing `--out` file is removed (unless it aliases
 * the `--in` input and the input has not been read yet), so a stale sliced
 * verdict never survives a rejected re-slice.
 */
function sliceCliMain(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const knownOut = scanLastFlagValue(args, '--out');
  const knownIn = scanLastFlagValue(args, '--in');
  let inputsRead = false;
  const removeKnownOut = () => {
    if (!knownOut) return;
    if (!inputsRead && knownIn && path.resolve(knownOut) === path.resolve(knownIn)) return;
    removeStaleFile(knownOut, 'slice');
  };
  const failWith = (code, message) => {
    if (message) console.error(message);
    removeKnownOut();
    return code;
  };
  const parsed = parseFlagArgs(args.slice(1), ['--in', '--ids', '--out']);
  if (parsed.error) return failWith(2, `${parsed.error} ${SLICE_CLI_USAGE}`);
  const values = parsed.values;
  const inFile = lastFlag(values, '--in');
  const outFile = lastFlag(values, '--out');
  const ids = allFlagValues(values, '--ids');
  if (!inFile || !outFile || ids.length === 0) {
    return failWith(2, SLICE_CLI_USAGE);
  }
  let verdict;
  try {
    verdict = JSON.parse(fs.readFileSync(inFile, 'utf8'));
  } catch (err) {
    return failWith(2, `slice: ${err.message}`);
  }
  inputsRead = true;
  const sliced = sliceVerdictToIds(verdict, ids);
  if (!sliced.valid) {
    return failWith(1, sliced.errors.join('\n'));
  }
  try {
    fs.writeFileSync(outFile, JSON.stringify(sliced.data, null, 2) + '\n');
  } catch (err) {
    return failWith(2, `slice: ${err.message}`);
  }
  console.log(`Sliced verdict to ${sliced.data.verdicts.map(v => String(v.id).trim()).join(', ')} in ${outFile}.`);
  return 0;
}

/**
 * Deterministic host anchor for merging split-judge subset verdicts
 * (CR-003, round 2 provenance): reads the spec criteria and every subset
 * verdict JSON file, merges mechanically, and writes the merged verdict
 * for `score submit`. `--diffs` (one diff file per part, in `--parts`
 * order) plus an optional `--uncapped-diff` source enable the
 * coverage-by-provenance guard in mergeSplitVerdicts.
 * Exit codes: 0 merged and written, 1 merge rejected (errors on stderr),
 * 2 usage / unreadable input / malformed JSON. On any failure the
 * pre-existing `--out` file (when known) is removed, so a stale merged
 * verdict never survives a rejected or malformed re-merge; hosts must
 * still gate submission on the exit code.
 */
function mergeCliMain(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const knownOut = scanLastFlagValue(args, '--out');
  let inputsRead = false;
  const scannedInputs = [];
  for (const flag of ['--spec', '--parts', '--diffs', '--uncapped-diff']) {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === flag && args[i + 1] && !String(args[i + 1]).startsWith('--')) {
        scannedInputs.push(...String(args[i + 1]).split(',').map(s => path.resolve(s.trim())).filter(Boolean));
      }
    }
  }
  const removeKnownOut = () => {
    if (!knownOut) return;
    // Before the inputs have been read, an --out path that aliases an
    // input path cannot be told apart from that input: preserve it.
    // Once inputs are in memory a failure removes it like any stale
    // output (a successful merge would have overwritten it anyway).
    if (!inputsRead && scannedInputs.includes(path.resolve(knownOut))) return;
    removeStaleFile(knownOut, 'merge');
  };
  const failWith = (code, message) => {
    if (message) console.error(message);
    removeKnownOut();
    return code;
  };
  if (args[0] === 'subset') return subsetCliMain(args);
  if (args[0] === 'slice') return sliceCliMain(args);
  if (args[0] !== 'merge') {
    return failWith(2, `${MERGE_CLI_USAGE}\n${SUBSET_CLI_USAGE}\n${SLICE_CLI_USAGE}`);
  }
  const parsed = parseFlagArgs(args.slice(1), ['--spec', '--parts', '--out', '--diffs', '--uncapped-diff']);
  if (parsed.error) return failWith(2, `${parsed.error} ${MERGE_CLI_USAGE}`);
  const values = parsed.values;
  const specFile = lastFlag(values, '--spec');
  const outFile = lastFlag(values, '--out');
  const partFiles = allFlagValues(values, '--parts');
  const diffFiles = allFlagValues(values, '--diffs');
  const uncappedDiffFile = lastFlag(values, '--uncapped-diff');
  if (!specFile || !outFile || partFiles.length === 0) {
    return failWith(2, MERGE_CLI_USAGE);
  }
  if (diffFiles.length > 0 && diffFiles.length !== partFiles.length) {
    return failWith(2, `merge: --diffs must supply exactly one diff file per part (${partFiles.length} part(s), ${diffFiles.length} diff(s) supplied). ${MERGE_CLI_USAGE}`);
  }
  if (uncappedDiffFile && diffFiles.length === 0) {
    return failWith(2, `merge: --uncapped-diff requires --diffs so each part carries its visible diff provenance. ${MERGE_CLI_USAGE}`);
  }
  let acs;
  let parts;
  let visibleDiffs;
  let uncappedDiffText;
  try {
    acs = parseAcceptanceCriteria(fs.readFileSync(specFile, 'utf8'));
    parts = partFiles.map(f => JSON.parse(fs.readFileSync(f, 'utf8')));
    if (diffFiles.length > 0) visibleDiffs = diffFiles.map(f => fs.readFileSync(f, 'utf8'));
    if (uncappedDiffFile) uncappedDiffText = fs.readFileSync(uncappedDiffFile, 'utf8');
  } catch (err) {
    return failWith(2, `merge: ${err.message}`);
  }
  inputsRead = true;
  const merged = mergeSplitVerdicts(parts, {
    acs,
    ...(visibleDiffs ? { visibleDiffs } : {}),
    ...(uncappedDiffText !== undefined ? { uncappedDiffText } : {})
  });
  if (!merged.valid) {
    return failWith(1, merged.errors.join('\n'));
  }
  try {
    fs.writeFileSync(outFile, JSON.stringify(merged.data, null, 2) + '\n');
  } catch (err) {
    return failWith(2, `merge: ${err.message}`);
  }
  console.log(`Merged ${parts.length} subset verdict(s) into ${outFile} (score ${merged.data.score}/10).`);
  return 0;
}

module.exports = {
  CRITICITY_LEVELS,
  DEFAULT_CRITICITY,
  VERDICT_VALUES,
  DIFF_BYTE_LIMIT,
  CRITICITY_RUBRIC,
  getTouchedFiles,
  resolveJudgeConfig,
  resolveJudgePaths,
  buildJudgeEnvelope,
  collectDiff,
  collectUncappedDiff,
  collectRawDiff,
  parseDiffSections,
  carveSubsetDiff,
  buildJudgePrompt,
  buildSupplementaryJudgePrompt,
  buildSplitSubsetArtifacts,
  subsetArtifactNames,
  sliceVerdictToIds,
  validateVerdict,
  mergeSplitVerdicts,
  mergeCliMain,
  subsetCliMain,
  sliceCliMain,
  cliMain: mergeCliMain,
  applyVerdict,
  runJudgeCommand,
  readVerdictFile,
  parseAcceptanceCriteria
};

if (require.main === module) {
  process.exitCode = mergeCliMain(process.argv.slice(2));
}

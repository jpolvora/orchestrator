'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const sandbox = require('./sandbox.cjs');

const VALID_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'default'];
const EFFORT_RANK = ['low', 'medium', 'high', 'xhigh', 'max'];

// One declarative adapter registry (spec 00133): canonical ids in precedence
// order (most specific first; generic is the fallback), registered aliases,
// and env prefixes per adapter. VALID_ADAPTERS, alias resolution, and
// detection all read this table.
const ADAPTER_REGISTRY = [
  { id: 'antigravity', aliases: ['agy'], envPrefixes: ['ANTIGRAVITY_', 'AGY_'] },
  { id: 'dsh', aliases: ['deepseek-harness'], envPrefixes: [] },
  { id: 'claude-code', aliases: ['claude'], envPrefixes: ['CLAUDE_'] },
  { id: 'cursor-sdk', aliases: ['cursor-sdk-engine'], envPrefixes: ['CURSOR_SDK_'] },
  { id: 'cursor', aliases: ['cursor-cli', 'grok'], envPrefixes: ['CURSOR_', 'GROK_'] },
  { id: 'opencode', aliases: ['opencode2'], envPrefixes: ['OPENCODE_'] },
  { id: 'muse', aliases: ['meta-muse'], envPrefixes: ['MUSE_'] },
  { id: 'generic', aliases: ['unknown'], envPrefixes: [] }
];
const CANONICAL_ADAPTERS = ADAPTER_REGISTRY.map((entry) => entry.id);
const ADAPTER_ALIASES = {};
for (const entry of ADAPTER_REGISTRY) {
  for (const alias of entry.aliases) ADAPTER_ALIASES[alias] = entry.id;
}
const VALID_ADAPTERS = [
  'auto',
  ...CANONICAL_ADAPTERS,
  ...ADAPTER_REGISTRY.flatMap((entry) => entry.aliases)
];

function resolveCanonicalAdapter(name) {
  if (typeof name !== 'string') return null;
  if (name === 'auto') return 'auto';
  if (CANONICAL_ADAPTERS.includes(name)) return name;
  return ADAPTER_ALIASES[name] || null;
}

// Single sandbox-root flag shared by every follow-up command emitter
// (sdw_run, score_evaluator, review_evaluator). Emits --root only when
// root is a sandbox clone (CR-002: one copy, no drift).
function followUpRootFlag(root) {
  try {
    return root && sandbox.readMarker(root) ? ` --root "${sandbox.normalizePath(path.resolve(root))}"` : '';
  } catch (_) {
    return '';
  }
}

function fsExists(targetPath) {
  try {
    return fs.existsSync(targetPath);
  } catch (_) {
    return false;
  }
}

// A session identifier (OPENCODE_SESSION_ID, AGY_SESSION_ID, ...) is direct
// evidence of the harness running this session. Ambient env markers and
// filesystem markers only show that a harness is installed.
function isSessionEvidence(marker) {
  return /^[A-Z][A-Z0-9_]*SESSION_ID$/.test(marker);
}

// Collects every adapter whose markers match, ordered by evidence strength:
// session identifiers first, then the remaining markers in registry
// (precedence) order. Detection is a pure function of the passed env/homedir.
function collectHarnessMatches(env, options = {}) {
  if (!env || typeof env !== 'object') {
    return [];
  }
  const homedir = options.homedir || (env === process.env ? os.homedir() : (env.HOME || env.USERPROFILE));
  const sessionMatches = [];
  const otherMatches = [];
  for (const entry of ADAPTER_REGISTRY) {
    if (entry.id === 'generic') continue;
    const markers = [];
    if (entry.id === 'dsh') {
      if (typeof env.DSH_USER_AGENT_SUFFIX === 'string' && env.DSH_USER_AGENT_SUFFIX.startsWith('dsh-profile/')) {
        markers.push('DSH_USER_AGENT_SUFFIX');
      }
      if (typeof env.DSH_HOME === 'string' && env.DSH_HOME) {
        markers.push('DSH_HOME');
      }
    } else if (entry.envPrefixes.length > 0) {
      for (const key of Object.keys(env)) {
        if (!env[key]) continue;
        // CURSOR_SDK_* belongs to cursor-sdk, not the broader CURSOR_* prefix.
        if (entry.id === 'cursor' && key.startsWith('CURSOR_SDK_')) continue;
        if (entry.envPrefixes.some((prefix) => key.startsWith(prefix))) {
          markers.push(key);
        }
      }
    }
    if (homedir) {
      if (entry.id === 'antigravity' && fsExists(path.join(homedir, '.gemini', 'antigravity'))) {
        markers.push('~/.gemini/antigravity');
      }
      if (entry.id === 'dsh' && fsExists(path.join(homedir, '.dsh', 'profiles'))) {
        markers.push('~/.dsh/profiles');
      }
      if (entry.id === 'muse' && fsExists(path.join(homedir, '.config', 'muse'))) {
        markers.push('~/.config/muse');
      }
    }
    if (entry.id === 'dsh' && typeof env.DSH_HOME === 'string' && env.DSH_HOME
      && fsExists(path.join(env.DSH_HOME, 'profiles'))) {
      markers.push('$DSH_HOME/profiles');
    }
    if (entry.id === 'muse' && typeof env.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME
      && fsExists(path.join(env.XDG_CONFIG_HOME, 'muse'))) {
      markers.push('$XDG_CONFIG_HOME/muse');
    }
    if (markers.length > 0) {
      const match = { adapter: entry.id, markers };
      (markers.some(isSessionEvidence) ? sessionMatches : otherMatches).push(match);
    }
  }
  return sessionMatches.concat(otherMatches);
}

// Every marker detection inspects, derived from the registry prefixes plus
// the special env/fs markers collectHarnessMatches checks per adapter.
function inspectedHarnessMarkers() {
  const markers = [];
  for (const entry of ADAPTER_REGISTRY) {
    if (entry.id === 'generic') continue;
    for (const prefix of entry.envPrefixes) markers.push(`${prefix}*`);
    if (entry.id === 'antigravity') markers.push('~/.gemini/antigravity');
    if (entry.id === 'dsh') {
      markers.push('DSH_USER_AGENT_SUFFIX', 'DSH_HOME', '~/.dsh/profiles', '$DSH_HOME/profiles');
    }
    if (entry.id === 'muse') markers.push('~/.config/muse', '$XDG_CONFIG_HOME/muse');
  }
  return markers;
}

/**
 * Diagnoses harness detection (spec 00133 AC3/AC4/AC5): the resolved adapter,
 * every matching adapter with its matched markers in precedence order, every
 * marker detection inspected, the winner's first matched marker (null when
 * generic), and, when options.taskContext is given, the dispatch envelope
 * formatDispatch emits for that adapter and task context. Reads the same
 * registry/matches as detectHarness, so the winner can never diverge from
 * detection.
 *
 * @param {object} [env=process.env]
 * @param {object} [options={}]
 * @param {object} [options.taskContext] - Task context to emit dispatch for (AC5)
 * @returns {{adapter: string, matches: Array<{adapter: string, markers: string[]}>, inspectedMarkers: string[], marker: string|null, dispatch?: object}}
 */
function diagnoseHarness(env = process.env, options = {}) {
  const matches = collectHarnessMatches(env, options);
  const adapter = matches.length > 0 ? matches[0].adapter : 'generic';
  const diagnostics = {
    adapter,
    matches,
    inspectedMarkers: inspectedHarnessMarkers(),
    marker: matches.length > 0 ? matches[0].markers[0] : null
  };
  if (options.taskContext) {
    const { taskContext, ...dispatchOptions } = options;
    diagnostics.dispatch = formatDispatch(adapter, taskContext, { ...dispatchOptions, env });
  }
  return diagnostics;
}

/**
 * Detects the active runtime agent harness by inspecting environment variables and process markers (AC2).
 *
 * @param {object} [env=process.env]
 * @param {object} [options={}]
 * @returns {string} One of the canonical adapter ids in ADAPTER_REGISTRY
 */
function detectHarness(env = process.env, options = {}) {
  return diagnoseHarness(env, options).adapter;
}

// Spec 00080 AC3: map dispatch task roles to llmConfig roles.
function taskRoleToLlmRole(role) {
  if (!role || typeof role !== 'string') return null;
  const normalized = role.trim().toLowerCase();
  if (normalized === 'implementation' || normalized === 'implement' || normalized === 'implementation worker' || normalized === 'implementation_worker') return 'implement';
  if (normalized === 'test_author' || normalized === 'test' || normalized === 'test author') return 'test';
  if (normalized === 'conformance_judge' || normalized === 'judge' || normalized === 'conformance judge') return 'judge';
  if (normalized === 'code_reviewer' || normalized === 'reviewer' || normalized === 'code reviewer') return 'reviewer';
  if (normalized === 'review_fixer' || normalized === 'fixer' || normalized === 'fix' || normalized === 'review fixer') return 'fixer';
  const known = ['orch', 'implement', 'test', 'judge', 'reviewer', 'fixer', 'ship', 'retro', 'refine'];
  if (known.includes(normalized)) return normalized;
  return null;
}

function effortVariantList(model, config) {
  const variantsMap = config && config.harness && config.harness.effortVariants;
  if (!variantsMap || typeof variantsMap !== 'object' || Array.isArray(variantsMap)) return [];
  const modelKey = typeof model === 'string' ? model.trim() : '';
  if (!modelKey || !Object.prototype.hasOwnProperty.call(variantsMap, modelKey)) return [];
  const rawList = variantsMap[modelKey];
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const list = [];
  for (const raw of rawList) {
    if (typeof raw !== 'string') continue;
    const value = raw.trim().toLowerCase();
    if (!VALID_EFFORTS.includes(value) || list.includes(value)) continue;
    list.push(value);
  }
  return list;
}

/**
 * Resolves the effective dispatch effort for a model against
 * harness.effortVariants. Requested efforts absent from the model's supported
 * list clamp to the highest supported effort ranked below them
 * (low < medium < high < xhigh < max), or the lowest supported effort when
 * none is below. `default` is the provider-default sentinel and is never
 * clamped; unknown models, absent maps, and empty lists leave the effort
 * unchanged. Never throws.
 */
function resolveEffectiveEffort(requestedEffort, model, config) {
  const rawRequested = requestedEffort === null || requestedEffort === undefined
    ? null
    : String(requestedEffort).trim();
  const requested = rawRequested || null;
  const unchanged = () => ({
    requestedEffort: requested,
    effectiveEffort: requested,
    deviated: false
  });
  if (!requested) return unchanged();
  const requestedLower = requested.toLowerCase();
  if (requestedLower === 'default' || !EFFORT_RANK.includes(requestedLower)) return unchanged();
  const variants = effortVariantList(model, config);
  if (variants.length === 0) return unchanged();
  if (variants.includes(requestedLower)) return unchanged();
  const requestedRank = EFFORT_RANK.indexOf(requestedLower);
  const ranked = variants.filter((value) => EFFORT_RANK.includes(value));
  const below = ranked.filter((value) => EFFORT_RANK.indexOf(value) < requestedRank);
  let effective;
  if (below.length > 0) {
    effective = below.reduce((best, value) => (
      EFFORT_RANK.indexOf(value) > EFFORT_RANK.indexOf(best) ? value : best
    ));
  } else if (ranked.length > 0) {
    effective = ranked.reduce((lowest, value) => (
      EFFORT_RANK.indexOf(value) < EFFORT_RANK.indexOf(lowest) ? value : lowest
    ));
  } else {
    effective = variants[0];
  }
  return {
    requestedEffort: requested,
    effectiveEffort: effective,
    deviated: effective.toLowerCase() !== requestedLower
  };
}

function resolveDispatchModel(taskContext = {}, options = {}) {
  const subagentDefaults = (options.config && options.config.harness && options.config.harness.subagent) || {};
  const llmRole = taskRoleToLlmRole(taskContext.role);
  let resolvedModel = null;
  let resolvedEffort = null;
  if (llmRole) {
    try {
      const llmMod = require('../../sdw-config/scripts/llm_config.cjs');
      if (llmMod && typeof llmMod.resolveLlmConfig === 'function') {
        const res = llmMod.resolveLlmConfig(options.config || {}, llmRole);
        if (res) {
          resolvedModel = res.model;
          resolvedEffort = res.effort;
          // Spec 00080 AC8: unavailable configured model falls back to "current".
          const available = options.availableModels
            || (options.config && options.config.availableModels);
          if (llmMod && typeof llmMod.applyModelFallback === 'function' && Array.isArray(available) && available.length > 0) {
            const fb = llmMod.applyModelFallback(llmRole, { model: resolvedModel, effort: resolvedEffort, source: res.source }, available);
            if (fb) {
              resolvedModel = fb.model;
              resolvedEffort = fb.effort;
            }
          }
        }
      }
    } catch (_) {
      // fall through to defaults
    }
  }
  // Precedence: explicit taskContext value > resolved llmConfig/legacy/current > harness defaults > built-in.
  // Legacy knobs remain supported overrides below an explicit llmConfig value.
  const model = taskContext.model || resolvedModel || subagentDefaults.defaultModel || 'flash';
  const requestedEffort = taskContext.requestedEffort
    || taskContext.effort
    || resolvedEffort
    || subagentDefaults.defaultEffort
    || 'low';
  const resolved = resolveEffectiveEffort(requestedEffort, model, options.config || {});
  return {
    model,
    effort: resolved.effectiveEffort,
    requestedEffort: resolved.requestedEffort,
    effectiveEffort: resolved.effectiveEffort,
    llmRole
  };
}

/**
 * Formats a task dispatch envelope or command tailored to the targeted harness adapter (AC3, AC4, AC5).
 *
 * @param {string} adapterName - Configured or detected adapter name
 * @param {object} taskContext - Task metadata (taskId, title, role, promptFile, promptContent, model, effort)
 * @param {object} [options={}] - Additional execution options
 * @returns {object} Dispatch envelope
 */
function formatDispatch(adapterName, taskContext = {}, options = {}) {
  let target = adapterName;
  if (!target || target === 'auto') {
    target = detectHarness(options.env || process.env, options);
  }

  const canonical = resolveCanonicalAdapter(target);
  if (!canonical || canonical === 'auto') {
    console.warn(`[sdw-harness] Warning: Unrecognized harness adapter "${target}". Falling back to generic.`);
    target = 'generic';
  } else {
    target = canonical;
  }

  const promptFile = taskContext.promptFile || '';
  const promptText = promptFile
    ? `Read ${promptFile} and execute it exactly as written, then report back per its report contract.`
    : (taskContext.promptContent || '');
  const { model, effort, requestedEffort, effectiveEffort } = resolveDispatchModel(taskContext, options);
  // Escape order matters: backslash first, then the characters that stay
  // shell-active inside double quotes (" $ `), so the quoted argument is inert.
  const escapedPromptText = promptText
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$')
    .replace(/`/g, '\\`');
  // "current" is an inherit marker, not a harness model id: omit it so the
  // harness keeps its own model.
  const modelFlagValue = model && model !== 'current' ? model : null;
  const effortFlagValue = VALID_EFFORTS.includes(effort) ? effort : null;

  switch (target) {
    case 'antigravity': {
      const command = `agy -p "${escapedPromptText}"`
        + (modelFlagValue ? ` --model ${modelFlagValue}` : '')
        + (effortFlagValue ? ` --effort ${effortFlagValue}` : '');
      return {
        harness: 'antigravity',
        mode: 'cli',
        command,
        model,
        effort,
        requestedEffort,
        effectiveEffort
      };
    }

    case 'opencode': {
      const command = 'opencode run'
        + (modelFlagValue ? ` -m ${modelFlagValue}` : '')
        + (effortFlagValue ? ` --variant ${effortFlagValue}` : '')
        + ` "${escapedPromptText}"`;
      return {
        harness: 'opencode',
        mode: 'cli',
        command,
        model,
        effort,
        requestedEffort,
        effectiveEffort
      };
    }

    case 'dsh': {
      const command = `dsh headless "${escapedPromptText}"`;
      return {
        harness: 'dsh',
        mode: 'cli',
        command,
        model,
        effort,
        requestedEffort,
        effectiveEffort
      };
    }

    case 'claude-code': {
      const command = `claude -p "${escapedPromptText}"`
        + (modelFlagValue ? ` --model ${modelFlagValue}` : '');
      return {
        harness: 'claude-code',
        mode: 'cli',
        command,
        model,
        effort,
        requestedEffort,
        effectiveEffort
      };
    }

    case 'cursor': {
      const command = 'agent -p --trust --force'
        + (modelFlagValue ? ` --model ${modelFlagValue}` : '')
        + ` "${escapedPromptText}"`;
      return {
        harness: 'cursor',
        mode: 'cli',
        command,
        model,
        effort,
        requestedEffort,
        effectiveEffort
      };
    }

    case 'muse': {
      const command = 'muse exec'
        + (modelFlagValue ? ` --model ${modelFlagValue}` : '')
        + (effortFlagValue ? ` --reasoning-effort ${effortFlagValue}` : '')
        + ` "${escapedPromptText}"`;
      return {
        harness: 'muse',
        mode: 'cli',
        command,
        model,
        effort,
        requestedEffort,
        effectiveEffort
      };
    }

    case 'cursor-sdk': {
      const instruction = promptFile
        ? `Read ${promptFile} and execute it exactly as written, then report back per its report contract.`
        : (promptText || `Execute task: ${taskContext.taskId || 'unspecified'}`);
      return {
        harness: 'cursor-sdk',
        mode: 'instruction',
        instruction,
        promptFile,
        model,
        effort,
        requestedEffort,
        effectiveEffort
      };
    }

    case 'generic':
    default: {
      const instruction = promptFile
        ? `Read ${promptFile} and execute it exactly as written, then report back per its report contract.`
        : (promptText || `Execute task: ${taskContext.taskId || 'unspecified'}`);
      return {
        harness: 'generic',
        mode: 'instruction',
        instruction,
        promptFile,
        model,
        effort,
        requestedEffort,
        effectiveEffort
      };
    }
  }
}

/**
 * Returns user confirmation modality based on harness adapter (AC9).
 *
 * @param {string} adapterName
 * @param {object} [promptContext={}]
 * @param {object} [options={}]
 * @returns {object}
 */
function formatConfirmation(adapterName, promptContext = {}, options = {}) {
  let target = adapterName;
  if (!target || target === 'auto') {
    target = detectHarness(options.env || process.env, options);
  } else {
    const canonical = resolveCanonicalAdapter(target);
    if (!canonical || canonical === 'auto') {
      return {
        harness: 'generic',
        modality: 'default'
      };
    }
    target = canonical;
  }

  if (target === 'antigravity') {
    return {
      harness: 'antigravity',
      modality: 'ask_question',
      question: promptContext.question,
      options: promptContext.options
    };
  }

  return {
    harness: target,
    modality: 'readline',
    prompt: promptContext.question
  };
}

module.exports = {
  VALID_ADAPTERS,
  VALID_EFFORTS,
  ADAPTER_REGISTRY,
  CANONICAL_ADAPTERS,
  ADAPTER_ALIASES,
  resolveCanonicalAdapter,
  resolveEffectiveEffort,
  resolveDispatchModel,
  detectHarness,
  diagnoseHarness,
  formatDispatch,
  formatConfirmation,
  followUpRootFlag
};

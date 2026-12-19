'use strict';

const fs = require('fs');
const path = require('path');

// Spec 00127 (candidate F): dispatch prompt texts live as section fragments
// under skills/sdw-run/templates/ and are loaded at render time. Builders keep
// conditionals, loops, and ordering; this module only resolves fragment text.
// Loading fails closed: a missing or unreadable template throws naming the
// file instead of emitting a partial prompt, and no embedded fallback exists.

const TEMPLATE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const PLACEHOLDER_PATTERN = /\{\{[A-Z][A-Z0-9_]*\}\}/;
const cache = new Map();
const ROLE_BRIEF_PATH = path.join(__dirname, '..', 'references', 'role_briefs.md');
let roleBriefCache = null;

function templatePath(name, ext) {
  return path.join(__dirname, '..', 'templates', `${name}.${ext}`);
}

function assertValidName(name, ext) {
  if (typeof name !== 'string' || !TEMPLATE_NAME_PATTERN.test(name)) {
    throw new Error(
      `sdw-run prompt template invalid name: ${String(name)} ` +
      `(expected templates/<name>.${ext} with a lowercase-hyphen name)`);
  }
}

function loadTemplateFile(name, ext) {
  assertValidName(name, ext);
  const key = `${name}.${ext}`;
  if (cache.has(key)) return cache.get(key);
  let raw;
  try {
    raw = fs.readFileSync(templatePath(name, ext), 'utf8');
  } catch (err) {
    throw new Error(
      `sdw-run prompt template missing or unreadable: templates/${key} (${err.code || err.message})`);
  }
  const text = raw.replace(/\r\n/g, '\n').replace(/\n$/, '');
  cache.set(key, text);
  return text;
}

function loadTemplate(name) {
  return loadTemplateFile(name, 'md');
}

function loadJsonTemplate(name) {
  const text = loadTemplateFile(name, 'json');
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`sdw-run prompt template invalid JSON: templates/${name}.json (${err.message})`);
  }
}

function renderTemplate(name, values = {}) {
  let text = loadTemplate(name);
  for (const [key, value] of Object.entries(values)) {
    text = text.split(`{{${key}}}`).join(value === null || value === undefined ? '' : String(value));
  }
  const leftover = text.match(PLACEHOLDER_PATTERN);
  if (leftover) {
    throw new Error(`sdw-run prompt template templates/${name}.md has unresolved placeholder ${leftover[0]}`);
  }
  return text;
}

function parseRoleBriefCatalog(text) {
  const briefs = Object.create(null);
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  let currentId = null;
  let body = [];
  const flush = () => {
    if (!currentId) return;
    const brief = body.join('\n').trim();
    if (brief) briefs[currentId] = brief;
  };
  for (const line of lines) {
    const heading = line.match(/^##\s+`?([a-z0-9_]+)`?\s*$/);
    if (heading) {
      flush();
      currentId = heading[1];
      body = [];
    } else if (currentId) {
      body.push(line);
    }
  }
  flush();
  return briefs;
}

function loadRoleBriefs() {
  if (roleBriefCache) return roleBriefCache;
  try {
    roleBriefCache = parseRoleBriefCatalog(fs.readFileSync(ROLE_BRIEF_PATH, 'utf8'));
  } catch (_) {
    roleBriefCache = Object.create(null);
  }
  return roleBriefCache;
}

function resolvedIdentityValue(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text || /^unresolved$/i.test(text)) return null;
  return text;
}

function renderDispatchIdentity(options = {}) {
  const opts = options || {};
  const provider = resolvedIdentityValue(opts.provider);
  const model = resolvedIdentityValue(opts.model);
  const harness = resolvedIdentityValue(opts.harness);
  const requestedEffort = resolvedIdentityValue(opts.requestedEffort);
  const effectiveEffort = resolvedIdentityValue(
    opts.effectiveEffort !== undefined ? opts.effectiveEffort : opts.effort);
  const lines = [
    '## Dispatch Identity',
    `- Provider: ${provider || 'unresolved'}`,
    `- Model: ${model || 'unresolved'}`,
    `- Effective effort: ${effectiveEffort || 'unresolved'}`,
    `- Harness: ${harness || 'unresolved'}`
  ];
  if (requestedEffort && effectiveEffort
    && requestedEffort.toLowerCase() !== effectiveEffort.toLowerCase()) {
    lines.push(`- Effort deviation: requested ${requestedEffort}, effective ${effectiveEffort}`);
  }
  return lines.join('\n');
}

function renderRoleBriefBlock(options = {}) {
  const opts = options || {};
  const rawRole = opts.role !== undefined ? opts.role : opts.roleId;
  const roleId = typeof rawRole === 'string' ? rawRole.trim() : '';
  const briefs = loadRoleBriefs();
  const brief = roleId && briefs[roleId] ? briefs[roleId] : null;
  const lines = [];
  if (brief) {
    lines.push(`## Role Brief: ${roleId}`, '', brief);
  } else {
    const missing = roleId ? `role "${roleId}"` : 'no role id supplied';
    lines.push('## Role Brief', '', `- unresolved role brief: ${missing} is not present in skills/sdw-run/references/role_briefs.md`);
  }
  lines.push('', renderDispatchIdentity(opts));
  return lines.join('\n');
}

function prependRoleBrief(promptBody, options = {}) {
  const block = renderRoleBriefBlock(options);
  const body = promptBody === null || promptBody === undefined ? '' : String(promptBody);
  return body ? `${block}\n\n${body}` : block;
}

// Prompt role ids map onto the llmConfig role keys used by sdw-config.
const ROLE_LLM_ROLES = Object.freeze({
  planner: 'orch',
  test_author: 'test',
  implementation: 'implement',
  conformance_judge: 'judge',
  split_judge: 'judge',
  code_reviewer: 'reviewer',
  review_fixer: 'fixer',
  ship: 'ship',
  retro: 'retro',
  refiner: 'refine'
});

function identityOption(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text ? text : null;
}

function firstIdentityOption(...values) {
  for (const value of values) {
    const text = identityOption(value);
    if (text) return text;
  }
  return null;
}

function hasConfigSource(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * Resolves the dispatch identity for one prompt render from explicit options
 * and configured role values. Missing or invalid values stay null so the
 * renderer can emit its named `unresolved` markers instead of throwing.
 */
function resolveDispatchIdentity(role, options = {}) {
  const opts = options || {};
  const roleId = identityOption(role !== undefined && role !== null ? role : opts.role);
  const effectiveConfig = {};
  if (hasConfigSource(opts.config)) Object.assign(effectiveConfig, opts.config);
  if (hasConfigSource(opts.llmConfig)) effectiveConfig.llmConfig = opts.llmConfig;
  const configProvided = hasConfigSource(opts.config) || hasConfigSource(opts.llmConfig);

  let cfgModel = null;
  let cfgEffort = null;
  const llmRole = roleId ? ROLE_LLM_ROLES[roleId] : null;
  if (configProvided && llmRole) {
    try {
      const llmMod = require('../../sdw-config/scripts/llm_config.cjs');
      if (llmMod && typeof llmMod.resolveLlmConfig === 'function') {
        const resolved = llmMod.resolveLlmConfig(effectiveConfig, llmRole);
        if (resolved) {
          if (resolved.source !== 'current') {
            cfgModel = identityOption(resolved.model);
            cfgEffort = identityOption(resolved.effort);
          } else if (resolved.model && resolved.model !== 'current') {
            cfgModel = identityOption(resolved.model);
            cfgEffort = identityOption(resolved.effort);
          } else {
            // The unconfigured 'current' sentinel is not a resolved model;
            // a legacy effort knob may still be present.
            cfgEffort = identityOption(resolved.effort);
          }
        }
      }
    } catch (_) {
      // unresolved identity must never fail a dispatch
    }
  }

  const judge = hasConfigSource(opts.judge) ? opts.judge : null;
  const reviewConfig = hasConfigSource(opts.reviewConfig) ? opts.reviewConfig : null;
  const model = firstIdentityOption(
    opts.model,
    judge && judge.model,
    reviewConfig && reviewConfig.model,
    cfgModel
  );
  const configuredEffort = firstIdentityOption(
    cfgEffort,
    judge && judge.requestedEffort,
    judge && judge.effort,
    reviewConfig && reviewConfig.requestedEffort,
    reviewConfig && reviewConfig.effort
  );
  const requestedEffort = firstIdentityOption(
    opts.requestedEffort,
    configuredEffort,
    opts.effort
  );
  let effectiveEffort;
  if (opts.effectiveEffort !== undefined) {
    effectiveEffort = identityOption(opts.effectiveEffort);
  } else {
    const dispatchEffortInput = identityOption(opts.effort) || requestedEffort;
    if (!dispatchEffortInput) {
      effectiveEffort = null;
    } else {
      try {
        const harnessMod = require('./harness_adapters.cjs');
        if (harnessMod && typeof harnessMod.resolveEffectiveEffort === 'function') {
          const resolvedEffort = harnessMod.resolveEffectiveEffort(dispatchEffortInput, model, effectiveConfig);
          effectiveEffort = identityOption(resolvedEffort && resolvedEffort.effectiveEffort);
        } else {
          effectiveEffort = dispatchEffortInput;
        }
      } catch (_) {
        effectiveEffort = dispatchEffortInput;
      }
    }
  }

  let provider = firstIdentityOption(
    opts.provider,
    judge && judge.provider,
    reviewConfig && reviewConfig.provider
  );
  if (!provider && (roleId === 'conformance_judge' || roleId === 'split_judge')
    && hasConfigSource(effectiveConfig.scoring)) {
    provider = identityOption(effectiveConfig.scoring.judgeProvider);
  }
  if (!provider && model && model.includes('/')) {
    provider = identityOption(model.slice(0, model.indexOf('/')));
  }

  let harness = firstIdentityOption(opts.harness, opts.harnessAdapter);
  if (!harness && hasConfigSource(effectiveConfig.harness)) {
    const adapterName = identityOption(effectiveConfig.harness.adapter);
    if (adapterName) {
      try {
        const harnessMod = require('./harness_adapters.cjs');
        if (harnessMod && typeof harnessMod.resolveCanonicalAdapter === 'function') {
          let target = adapterName;
          if (target === 'auto') {
            target = typeof harnessMod.detectHarness === 'function'
              ? harnessMod.detectHarness(opts.env || process.env)
              : 'generic';
          }
          const canonical = harnessMod.resolveCanonicalAdapter(target);
          harness = canonical && canonical !== 'auto' ? canonical : null;
        } else {
          harness = adapterName === 'auto' ? null : adapterName;
        }
      } catch (_) {
        harness = adapterName === 'auto' ? null : adapterName;
      }
    }
  }

  return {
    role: roleId,
    provider,
    model,
    requestedEffort,
    effectiveEffort,
    harness
  };
}

module.exports = {
  loadTemplate,
  loadJsonTemplate,
  renderTemplate,
  ROLE_BRIEF_PATH,
  ROLE_LLM_ROLES,
  loadRoleBriefs,
  resolveDispatchIdentity,
  renderDispatchIdentity,
  renderRoleBriefBlock,
  prependRoleBrief
};

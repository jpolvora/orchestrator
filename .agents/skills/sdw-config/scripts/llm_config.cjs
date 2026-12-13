'use strict';

const LLM_ROLES = ['orch', 'implement', 'test', 'judge', 'reviewer', 'fixer', 'ship', 'retro', 'refine'];
const VALID_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'default'];

function normStr(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function getLegacyModel(config, role) {
  if (!config || typeof config !== 'object') return null;
  if (role === 'judge') {
    return normStr(config.scoring && config.scoring.judgeModel);
  }
  if (role === 'reviewer') {
    return normStr(config.codeReview && config.codeReview.model);
  }
  if (role === 'implement' || role === 'test') {
    return normStr(config.harness && config.harness.subagent && config.harness.subagent.defaultModel);
  }
  return null;
}

function getLegacyEffort(config, role) {
  if (!config || typeof config !== 'object') return null;
  if (role === 'judge') {
    return normStr(config.scoring && config.scoring.judgeEffort);
  }
  if (role === 'reviewer') {
    return normStr(config.codeReview && config.codeReview.effort);
  }
  if (role === 'implement' || role === 'test') {
    return normStr(config.harness && config.harness.subagent && config.harness.subagent.defaultEffort);
  }
  return null;
}

// Supports both (config, role) and (role, config) argument orders.
function resolveLlmConfig(a, b) {
  let config;
  let role;
  if (typeof a === 'string' && b && typeof b === 'object' && !Array.isArray(b)) {
    role = a;
    config = b;
  } else if (a && typeof a === 'object' && !Array.isArray(a) && typeof b === 'string') {
    config = a;
    role = b;
  } else if (typeof a === 'string' && (b === undefined || b === null)) {
    role = a;
    config = {};
  } else if (a && typeof a === 'object' && (b === undefined || b === null)) {
    throw new Error('resolveLlmConfig requires a role string (config, role) or (role, config).');
  } else {
    throw new Error('resolveLlmConfig requires (config, role) or (role, config).');
  }

  const normalizedRole = String(role).trim();
  if (!LLM_ROLES.includes(normalizedRole)) {
    // Unknown roles fall back to current rather than throwing, so envelopes stay observable.
    return { model: 'current', effort: null, source: 'current' };
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    config = {};
  }

  const llmSection = (config.llmConfig && typeof config.llmConfig === 'object' && !Array.isArray(config.llmConfig))
    ? config.llmConfig
    : {};
  const hasExplicit = Object.prototype.hasOwnProperty.call(llmSection, normalizedRole);
  const explicit = hasExplicit ? llmSection[normalizedRole] : undefined;

  const legacyModel = getLegacyModel(config, normalizedRole);
  const legacyEffort = getLegacyEffort(config, normalizedRole);

  if (typeof explicit === 'string') {
    const trimmed = explicit.trim();
    if (trimmed.length > 0) {
      return { model: trimmed, effort: legacyEffort || null, source: 'llmConfig' };
    }
    // Empty string is invalid; fall through to legacy for observability (validation fails elsewhere).
  } else if (explicit && typeof explicit === 'object' && !Array.isArray(explicit)) {
    const model = normStr(explicit.model);
    if (model) {
      const rawEffort = explicit.effort;
      const effort = (typeof rawEffort === 'string' && VALID_EFFORTS.includes(rawEffort))
        ? rawEffort
        : (legacyEffort || null);
      return { model, effort, source: 'llmConfig' };
    }
    // Object without a usable model falls through (validation fails elsewhere).
  } else if (explicit !== undefined && explicit !== null) {
    // Non-string, non-object, non-null explicit values are invalid; fall through (validation fails elsewhere).
  }

  // No usable explicit value: legacy knob wins when present.
  if (legacyModel) {
    return { model: legacyModel, effort: legacyEffort || null, source: 'legacy' };
  }

  return { model: 'current', effort: legacyEffort || null, source: 'current' };
}

// Spec 00080 AC8: fall back to "current" when the resolved model is unavailable
// in the active harness. Logs role, requested model, and fallback source;
// never throws and never fails the run.
function applyModelFallback(role, resolved, availableModels) {
  if (!resolved || typeof resolved.model !== 'string') return resolved;
  if (!Array.isArray(availableModels) || availableModels.length === 0) return resolved;
  const requested = resolved.model;
  if (!requested || requested === 'current') return resolved;
  if (availableModels.includes(requested)) return resolved;
  const label = typeof role === 'string' && role.trim() ? role.trim() : 'unknown';
  console.warn(
    `[sdw-llm] Fallback: role "${label}" requested model "${requested}" unavailable in active harness; using fallback source "current".`
  );
  return { model: 'current', effort: resolved.effort || null, source: 'fallback' };
}

module.exports = {
  LLM_ROLES,
  VALID_EFFORTS,
  resolveLlmConfig,
  applyModelFallback
};

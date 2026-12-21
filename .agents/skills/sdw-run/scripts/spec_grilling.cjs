'use strict';

const fs = require('fs');
const path = require('path');
const { isTestFile } = require('./evidence_validator.cjs');
const { splitCanonical } = require('../../sdw-spec/scripts/validate_spec.cjs');

const DECISION_DIMENSIONS = [
  {
    name: 'input_validation',
    question: 'How should invalid or malformed inputs be handled?',
    check: (content) => /invalid|malformed|bounds|validation|sanitiz/i.test(content),
    options: [
      '(Recommended) Fail-fast with descriptive error message and non-zero exit code',
      'Ignore invalid input and continue with safe defaults',
      'Prompt user interactively to correct the input'
    ]
  },
  {
    name: 'error_recovery',
    question: 'What strategy should be used when an unrecoverable failure occurs in a task?',
    check: (content) => /unrecoverable|failure|fallback|abort|rollback/i.test(content),
    options: [
      '(Recommended) Persist failure state to run state file and halt execution immediately',
      'Roll back changes to base commit and exit',
      'Skip the failing task and proceed to next task'
    ]
  },
  {
    name: 'concurrency_and_ordering',
    question: 'How should task execution ordering be scheduled?',
    check: (content) => /concurrency|parallel|paralel|sequential|ordering|dependency|single execution unit/i.test(content),
    options: [
      '(Recommended) Execute sequentially by default, parallelizing only independent DAG tasks',
      'Execute all tasks sequentially without parallelization',
      'Execute all tasks concurrently with independent workers'
    ]
  },
  {
    name: 'state_persistence',
    question: 'Where should session state be persisted across runs?',
    check: (content) => /\.sdw\/state|state file|session state|\.state\.json/i.test(content),
    options: [
      '(Recommended) Persist to .sdw/state/{runId}.state.json',
      'Store ephemeral state in memory without writing to disk',
      'Persist state to repo root .state.json'
    ]
  }
];

function looksLikeProjectPath(rawToken) {
  const token = String(rawToken || '').replace(/^[("'`\[]+/, '').replace(/[)"'`\],.;:]+$/, '');
  if (!token) return null;
  if (/\s/.test(token)) return null;
  if (token.includes('*') || token.includes('{') || token.includes('<') || token.includes('>')) return null;
  if (/^(https?:|git@)/i.test(token)) return null;
  if (/^[a-zA-Z]:[\\/]/.test(token)) return null;
  if (token.startsWith('/') || token.startsWith('-') || token.startsWith('~')) return null;
  const normalized = token.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized.includes('/')) return null;
  if (!/\.[a-zA-Z0-9]{1,6}$/.test(normalized)) return null;
  if (normalized.split('/').includes('..')) return null;
  return normalized;
}

// Command-like spans name paths to execute, not to edit (spec 00176 AC5).
// The starter set mirrors the DAG planner's ordered-step command starters so
// both classifiers agree on what a command span is.
const COMMAND_SPAN_STARTERS = new Set(['node', 'npm', 'npx', 'yarn', 'pnpm', 'bash', 'sh', 'git', 'gh', 'az', 'curl', 'jq']);

function isCommandLikeSpan(span) {
  const trimmed = String(span || '').trim();
  if (!trimmed) return false;
  const firstToken = trimmed.split(/\s+/)[0].toLowerCase().replace(/^[("'`\[]+/, '');
  return COMMAND_SPAN_STARTERS.has(firstToken) || /(^|\s)--/.test(trimmed);
}

// A specification file is read-only input, so the generic scan never seeds
// `.sdw/specs/*.md` as a target. It counts only when an Exact-files
// declaration names it, which the planner resolves separately.
function isSpecFilePath(candidate) {
  return /^\.sdw\/specs\/[^/]+\.md$/i.test(candidate);
}

/**
 * Extracts project-relative file paths named in backticked spans or fenced
 * blocks. Command-like spans are skipped by default (spec 00176 AC5: their
 * arguments are executed, not edited), so declared-target consumers count
 * only the paths a specification declares. Planning surfaces that resolve the
 * files a step or blueprint names pass includeCommandSpans: true.
 */
function extractTargetFiles(specContent, options = {}) {
  if (!specContent) return [];
  const includeCommandSpans = Boolean(options.includeCommandSpans);
  const files = new Set();
  const push = (raw) => {
    const candidate = looksLikeProjectPath(raw);
    if (candidate && !isSpecFilePath(candidate)) files.add(candidate);
  };

  // Backticked spans hold either one path or a command line that names paths.
  // Command-like spans are skipped whole unless the planning scan asks for
  // them: their arguments are validation or regeneration inputs.
  for (const match of specContent.matchAll(/`([^`\n]+)`/g)) {
    const span = match[1].trim();
    if (!includeCommandSpans && isCommandLikeSpan(span)) continue;
    push(span);
    for (const token of span.split(/\s+/)) push(token);
  }
  // Fenced code blocks hold CLI contracts and path templates.
  for (const match of specContent.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) {
    for (const token of match[1].split(/\s+/)) push(token);
  }
  return Array.from(files);
}

/**
 * A `New files` note declares paths the author intends to create. The
 * declaration is a promise, not a check: the path is carried into the plan even
 * though it does not exist yet.
 */
function extractDeclaredNewFiles(specContent) {
  const files = new Set();
  const collect = (text) => {
    for (const match of String(text || '').matchAll(/`([^`\n]+)`/g)) {
      for (const token of match[1].trim().split(/\s+/)) {
        const candidate = looksLikeProjectPath(token);
        if (candidate) files.add(candidate);
      }
    }
  };
  let mode = null;
  for (const line of String(specContent || '').split(/\r?\n/)) {
    const heading = line.match(/^\s{0,3}#{1,6}\s+(.+)$/);
    if (heading) {
      mode = /^new files\b/i.test(heading[1].trim()) ? 'section' : null;
      if (mode) collect(line);
      continue;
    }
    if (/^\s*(?:[-*+]\s+)?New files\b/i.test(line)) {
      mode = 'inline';
      collect(line);
      continue;
    }
    if (mode === 'section') {
      collect(line);
      continue;
    }
    if (mode === 'inline') {
      if (!line.trim()) {
        mode = null;
      } else if (/^\s*(?:[-*+]\s+|\d+\.\s+)/.test(line) || /^\s+\S/.test(line)) {
        collect(line);
      } else {
        mode = null;
      }
    }
  }
  return [...files];
}

// Spec 00166 canonical format: the human area is between the H1 title and
// `## Implementation Plan`, and the agent area is everything after that
// heading. The canonical parser is the single format authority.
function dualLayerAreas(content) {
  const split = splitCanonical(content);
  if (!split.h1 || split.planOffset < 0 || split.planCount !== 1) return null;
  if (split.legacyHeadings.length > 0 || split.malformedHeadings.length > 0) return null;
  return {
    area1: split.humanBody,
    area2: split.planBody
  };
}

function firstProseLine(text) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim().replace(/^[-*+]\s+/, '').trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('|')) continue;
    return trimmed;
  }
  return null;
}

function extractArchitecturalApproach(specContent) {
  if (!specContent) return 'Implement canonical architecture conforming strictly to specification acceptance criteria.';
  const dual = dualLayerAreas(specContent);
  if (dual) {
    const goalLine = dual.area1.split(/\r?\n/).map((line) => line.trim().replace(/^[-*+]\s+/, '').trim())
      .find((line) => /^goal\s*:/i.test(line));
    const approach = goalLine || firstProseLine(dual.area1);
    if (approach) return approach;
  }
  return 'Implement canonical architecture conforming strictly to specification acceptance criteria.';
}

function extractTestPlan(specContent) {
  if (!specContent) return 'Execute native automated test suite verifying all acceptance criteria and negative failure scenarios.';
  const dual = dualLayerAreas(specContent);
  if (dual) {
    const lines = dual.area2.split(/\r?\n/);
    const headingIndex = lines.findIndex((line) => /^\s*#{2,6}\s+Negative\b/i.test(line));
    if (headingIndex >= 0) {
      for (let i = headingIndex + 1; i < lines.length; i++) {
        if (/^\s*#{1,6}\s+/.test(lines[i])) break;
        const text = lines[i].trim().replace(/^[-*+]\s+/, '').trim();
        if (text) return text;
      }
    }
  }
  return 'Execute native automated test suite verifying all acceptance criteria and negative failure scenarios.';
}

function generateRefinementBlueprint(specContent, options = {}) {
  const enableTestingFeatures = options.enableTestingFeatures !== undefined
    ? Boolean(options.enableTestingFeatures)
    : (options.config && options.config.enableTestingFeatures !== undefined
        ? Boolean(options.config.enableTestingFeatures)
        : true);

  const testPatterns = (options.testPatterns && Array.isArray(options.testPatterns))
    ? options.testPatterns
    : ((options.config && options.config.implementation && Array.isArray(options.config.implementation.testPatterns))
      ? options.config.implementation.testPatterns
      : undefined);

  // Only paths the specification names, plus the files it declares new. A
  // pathless specification resolves no target file here: the planner falls back
  // to a verified bucket or refuses, and never synthesizes `skills/<slug>/...`
  // from the slug.
  let targetFiles = options.targetFiles || extractTargetFiles(specContent, { includeCommandSpans: true });
  if (!targetFiles || targetFiles.length === 0) {
    targetFiles = extractDeclaredNewFiles(specContent);
  }

  if (!enableTestingFeatures && targetFiles && targetFiles.length > 0) {
    targetFiles = targetFiles.filter(f => !isTestFile(f, testPatterns));
  }

  return {
    targetFiles,
    architecturalApproach: extractArchitecturalApproach(specContent),
    testPlan: enableTestingFeatures ? extractTestPlan(specContent) : null
  };
}

function analyzeSpecificationGaps(specContent, options = {}) {
  const gaps = [];

  for (const dim of DECISION_DIMENSIONS) {
    const covered = dim.check(specContent);
    if (!covered) {
      gaps.push({
        dimension: dim.name,
        question: dim.question,
        options: dim.options,
        defaultChoice: dim.options[0]
      });
    }
  }

  const blueprint = generateRefinementBlueprint(specContent, options);

  return {
    hasGaps: gaps.length > 0,
    gapsCount: gaps.length,
    gaps,
    blueprint,
    decisionTreeWalk: {
      totalDimensionsChecked: DECISION_DIMENSIONS.length,
      coveredDimensions: DECISION_DIMENSIONS.length - gaps.length
    }
  };
}

function applyDecision(specContent, dimension, chosenOption) {
  const decisionNote = `\n<!-- Decision Gate: [${dimension}] -> ${chosenOption} -->\n`;
  if (specContent.includes('## Assumptions & Open Questions')) {
    return specContent.replace(
      '## Assumptions & Open Questions',
      `## Assumptions & Open Questions\n| ${dimension} | ${chosenOption.replace(/^\(Recommended\)\s*/, '')} | Grilling decision confirmed | y |\n`
    );
  }
  return specContent + decisionNote;
}

/**
 * Loads project instruction markdown files (AGENTS.md, CLAUDE.md) or config instructions (Spec 00076 AC5).
 *
 * @param {string} targetRoot
 * @param {object} [config={}]
 * @returns {string}
 */
function loadProjectInstructions(targetRoot, config = {}) {
  if (config && typeof config.instructions === 'string' && config.instructions.trim()) {
    return config.instructions.trim();
  }
  const root = targetRoot || process.cwd();
  const candidates = ['AGENTS.md', path.join('.agents', 'AGENTS.md'), 'CLAUDE.md'];
  for (const c of candidates) {
    const full = path.join(root, c);
    try {
      if (fs.existsSync(full)) {
        const content = fs.readFileSync(full, 'utf8').trim();
        if (content) return content;
      }
    } catch (_) {}
  }
  return '';
}

module.exports = {
  DECISION_DIMENSIONS,
  analyzeSpecificationGaps,
  applyDecision,
  generateRefinementBlueprint,
  extractDeclaredNewFiles,
  extractTargetFiles,
  loadProjectInstructions,
  looksLikeProjectPath
};

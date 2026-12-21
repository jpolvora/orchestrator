'use strict';

const fs = require('fs');
const path = require('path');
const specGrilling = require('./spec_grilling.cjs');
const { isTestFile, DEFAULT_TEST_PATTERNS } = require('./evidence_validator.cjs');

// A plan that resolves no target file promises nothing, so it is refused and
// the author is told the declaration the specification must add.
const NO_TARGET_FILES_DECLARATION = 'name the implementation files in backticks, or declare the files this work creates under a `New files` note';

// The only remaining fallback: a known real-file bucket, named by the skill it
// describes. A bucket file the repository lacks refuses the plan instead of
// dispatching a slice that cannot exist.
const FALLBACK_RULES = [
  {
    rule: 'run',
    matches: (slug) => slug.includes('sdw-run') || slug.includes('implement'),
    files: [
      'skills/sdw-run/scripts/sdw_run.cjs',
      'skills/sdw-run/scripts/state_manager.cjs',
      'skills/sdw-run/scripts/spec_derivation.cjs',
      'skills/sdw-run/scripts/spec_grilling.cjs',
      'skills/sdw-run/scripts/dag_planner.cjs',
      'skills/sdw-run/scripts/score_evaluator.cjs',
      'skills/sdw-code-review/scripts/sdw_code_review.cjs'
    ]
  },
  {
    rule: 'config',
    matches: (slug) => slug.includes('sdw-config'),
    files: ['skills/sdw-config/scripts/sdw_config.cjs']
  },
  {
    rule: 'router',
    matches: (slug) => slug.includes('sdw-router'),
    files: [
      'skills/sdw-router/SKILL.md',
      'skills/sdw-router/references/routing_table.md',
      'skills/sdw-router/references/consumer_agents_setup.md',
      'skills/sdw-router/scripts/sdw_router.cjs'
    ]
  },
  {
    rule: 'spec',
    matches: (slug) => slug.includes('sdw-spec'),
    files: [
      'skills/sdw-spec/SKILL.md',
      'skills/sdw-spec/scripts/sdw_spec.cjs',
      'skills/sdw-spec/scripts/validate_spec.cjs',
      'skills/sdw-spec/scripts/spec_index.cjs',
      'skills/sdw-spec/scripts/spec_creator.cjs',
      'skills/sdw-spec/scripts/scm_provider_contract.cjs',
      'skills/sdw-spec/scripts/spec_sync.cjs',
      'skills/sdw-spec/references/spec_standard.md',
      'skills/sdw-spec/references/scm_contract.md'
    ]
  }
];

/** Resolves the fallback bucket for a slug, or null when no bucket matches. */
function inferFallbackTargetFiles(slug) {
  const value = String(slug || '');
  const bucket = FALLBACK_RULES.find((candidate) => candidate.matches(value));
  if (!bucket) return null;
  return { rule: bucket.rule, targetFiles: bucket.files.slice() };
}

/** Files from the resolved fallback bucket that the target repository lacks. */
function findMissingFallbackFiles(fallback, targetRoot) {
  return fallback.targetFiles.filter((file) => !fs.existsSync(path.join(targetRoot, file)));
}

/**
 * The declared new files reach the plan through the Step 2 blueprint; a caller
 * that already resolved them passes them directly, and a caller that passes
 * neither gets the specification's own declaration.
 */
function readDeclaredNewFiles(opts, specContent) {
  if (opts.blueprint && Array.isArray(opts.blueprint.declaredNewFiles)) {
    return opts.blueprint.declaredNewFiles.slice();
  }
  if (Array.isArray(opts.declaredNewFiles)) return opts.declaredNewFiles.slice();
  return specGrilling.extractDeclaredNewFiles(specContent);
}

/**
 * Files an acceptance criterion names outright: slash paths named inside a
 * criterion, plus root-level documentation files named by one. Slash paths
 * elsewhere in the specification (Evidence, examples, fenced blocks) never
 * seed this union. Root docs such as `AGENTS.md` carry no directory prefix,
 * so the path extractor misses them; a doc file is planned only when a
 * criterion names it, never invented. A candidate whose governing clause
 * prohibits the edit ("shall not modify `src/legacy.js`", "shall not
 * duplicate it in `AGENTS.md`") names the file to leave alone.
 */
function extractSpecNamedTargetFiles(specContent, targetRoot) {
  const text = String(specContent || '');
  const files = new Set();
  for (const ac of parseAcceptanceCriteria(text)) {
    for (const match of ac.text.matchAll(/`([^`\n]+)`/g)) {
      if (isProhibitedByClause(ac.text, match.index, match.index + match[0].length)) continue;
      for (const candidate of specGrilling.extractTargetFiles(match[0])) files.add(candidate);
      for (const token of match[1].trim().split(/\s+/)) {
        const candidate = token.replace(/^[("'`\[]+/, '').replace(/[)"'`\],.;:]+$/, '');
        // A bare `.md` name is ambiguous: it names a root doc only when that doc
        // exists and the clause mandates updating it.
        if (/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/i.test(candidate)
          && fs.existsSync(path.join(targetRoot, candidate))) files.add(candidate);
      }
    }
  }
  return [...files];
}

/**
 * True when the clause governing the token negates the edit, before or after it.
 * Commas do not open a clause, so a negated list ("shall not update `AGENTS.md`,
 * `README.md`") governs every item; semicolons, sentence periods, and coordinating
 * modal clauses ("and shall update ...", also ", and shall ...") reset it. A
 * comma or fronted file ("and `README.md` shall ...") opens a new clause only
 * when the clause so far already carries a modal, otherwise it continues the
 * current one (a fronted list's shared predicate, "`README.md`, shall not ..."
 * after a fronted subject).
 */
function isProhibitedByClause(text, tokenIndex, tokenEnd) {
  const modal = /\b(?:shall|must|will|should)\b/i;
  const boundaries = [0];
  for (const match of text.matchAll(/;/g)) boundaries.push(match.index + 1);
  // Requiring trailing whitespace keeps the dot in a `README.md` token from
  // opening a clause.
  for (const match of text.matchAll(/\.\s+/g)) boundaries.push(match.index + match[0].length);
  for (const match of text.matchAll(/\b(?:and|but)\s*,?\s+(?:the\s+system\s+)?(?:shall|must|will|should)\b/gi)) {
    boundaries.push(match.index);
  }
  const priorModal = (index) => {
    const prior = Math.max(...boundaries.filter((boundary) => boundary <= index));
    return modal.test(text.slice(prior, index));
  };
  for (const match of text.matchAll(/,\s+(?:the\s+system\s+)?(?:shall|must|will|should)\b/gi)) {
    if (priorModal(match.index)) boundaries.push(match.index);
  }
  for (const match of text.matchAll(/\b(?:and|but)\s*,?\s+`[^`\n]+`\s+(?:the\s+system\s+)?(?:shall|must|will|should)\b/gi)) {
    if (priorModal(match.index)) boundaries.push(match.index);
  }
  boundaries.sort((a, b) => a - b);
  let start = 0;
  let end = text.length;
  for (const boundary of boundaries) {
    if (boundary <= tokenIndex) start = boundary;
    else { end = boundary; break; }
  }

  const before = text.slice(start, tokenIndex);
  // Only a directly negated modal prohibits the token. A bare negation
  // negating another phrase ("shall, without exposing secrets, update
  // `README.md`") leaves the token's own edit mandated.
  if (/\b(?:shall|must|will|should)\s+(?:not|never)\b/i.test(before)) return true;
  if (tokenEnd === undefined) return false;

  // A fronted subject ("`README.md` shall not be updated") carries its negation
  // after the token, so inspect the rest of its clause.
  const after = text.slice(tokenEnd, end);
  if (/^\s*,?\s*(?:the\s+system\s+)?(?:shall|must|will|should)\s+(?:not|never)\b/i.test(after)) return true;
  // Without a modal before the token it is a fronted subject, so a later
  // "not be" negates it; an object token is already governed by its own modal.
  return !modal.test(before) && /\b(?:not|never)\s+be\b/i.test(after);
}

/**
 * Declared target resolution for the turbo synthetic task (spec 00142,
 * narrowed by spec 00176 AC4): only files the specification declares as
 * targets count: files acceptance criteria name outright, Exact-file
 * declarations, ordered-step deliverables, and declared new files, plus any
 * explicit caller-supplied targets. Validation-command arguments,
 * regeneration script paths, and the specification file itself are never
 * counted unless a declaration above names them. The Step 2 blueprint is a
 * whole-specification scan, not a declaration, so it never seeds this set.
 * Declared new files count before they exist; no existence check applies.
 * No slug fallback bucket is ever consulted.
 */
function resolveDeclaredTargetFiles(specContent, options) {
  const opts = options || {};
  const targetRoot = path.resolve(opts.targetRoot || '.');
  const text = specContent || '';
  const slugMatch = text ? text.match(/slug:\s*([^\r\n]+)/) : null;
  const slug = opts.slug || (slugMatch ? slugMatch[1].trim() : 'task');
  const seen = new Set();
  const resolved = [];
  const add = (file) => {
    const normalized = String(file || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    resolved.push(normalized);
  };
  if (Array.isArray(opts.targetFiles)) opts.targetFiles.forEach(add);
  extractSpecReferencedTargetFiles(text, targetRoot).forEach(add);
  extractExactFiles(text, { targetRoot }).forEach(add);
  for (const step of parseOrderedSteps(text)) {
    extractOrderedStepFiles(step, { slug, targetRoot }).targetFiles.forEach(add);
  }
  readDeclaredNewFiles(opts, text).forEach(add);
  return resolved;
}

/**
 * Normative-section scan (spec 00194 AC1/AC2): every project-relative path the
 * specification names in a normative section, including endpoint, schema, and
 * test-file references, enters the resolved target-file union. Acceptance
 * criteria are scanned first (via extractSpecNamedTargetFiles, which keeps
 * clause-level prohibition handling), then backticked project paths from every
 * other normative section are added, reusing specGrilling.extractTargetFiles.
 * Non-normative sections (Evidence, Why, Description, Out of scope, Negative
 * scenarios, Memory Reconciliation, Validation commands), fenced examples,
 * command-like spans, the specification's own path, and `.sdw/state` paths are
 * excluded. Prohibited clauses ("shall not modify ...") are honored.
 */
function extractSpecReferencedTargetFiles(specContent, targetRoot) {
  const text = String(specContent || '');
  const root = path.resolve(targetRoot || '.');
  const files = new Set();
  for (const f of extractSpecNamedTargetFiles(text, root)) files.add(f);

  const NON_NORMATIVE = new Set([
    'evidence', 'why', 'description', 'out of scope', 'negative scenarios',
    'negative scenario', 'memory reconciliation', 'validation commands',
    'validation command', 'out of scope'
  ]);
  const isNonNormativeHeading = (title) => {
    const normalized = String(title || '').toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!normalized) return false;
    if (normalized === 'ordered steps' || normalized.startsWith('ordered steps ')) return true;
    if (normalized === 'exact files and symbols' || normalized.startsWith('exact files and symbols')) return true;
    if (NON_NORMATIVE.has(normalized)) return true;
    for (const key of NON_NORMATIVE) {
      if (normalized === key || normalized.startsWith(key + ' ') || normalized.startsWith(key + ':')) return true;
    }
    return false;
  };

  // Split into sections by headings.
  const lines = text.split(/\r?\n/);
  const sections = [];
  let current = { title: '', lines: [] };
  for (const line of lines) {
    const heading = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*$/);
    if (heading) {
      sections.push(current);
      current = { title: heading[1].trim(), lines: [] };
      continue;
    }
    current.lines.push(line);
  }
  sections.push(current);

  for (const section of sections) {
    if (isNonNormativeHeading(section.title)) continue;
    // Remove fenced code blocks (illustrative examples) before scanning.
    const cleanedLines = [];
    let inFence = false;
    for (const line of section.lines) {
      if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
      if (inFence) continue;
      if (/^\s*(?:[-*]\s*)?Exact files and symbols:/i.test(line)) continue;
      cleanedLines.push(line);
    }
    const sectionText = cleanedLines.join('\n');
    if (!sectionText.trim()) continue;

    // Scan backticks with clause-level prohibition handling.
    for (const match of sectionText.matchAll(/\`([^\`\n]+)\`/g)) {
      if (isProhibitedByClause(sectionText, match.index, match.index + match[0].length)) continue;
      for (const candidate of specGrilling.extractTargetFiles(match[0])) {
        if (/^\.sdw\/state\//.test(candidate)) continue;
        files.add(candidate);
      }
      for (const token of match[1].trim().split(/\s+/)) {
        const candidate = token.replace(/^[("'`\[]+/, '').replace(/[)"'`\],.;:]+$/, '');
        if (/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/i.test(candidate)
          && fs.existsSync(path.join(root, candidate))) files.add(candidate);
      }
    }
  }

  // Filter .sdw/state paths and spec's own path already handled; ensure no state paths.
  const exactSet = new Set(extractExactFiles(text, { targetRoot: root }));
  for (const f of [...files]) {
    if (f.startsWith('.sdw/state/') || f.startsWith('.sdw/state')) files.delete(f);
    if (exactSet.has(f)) files.delete(f);
  }
  return [...files];
}

function parseAcceptanceCriteria(specContent) {
  const matches = [...specContent.matchAll(/^- (AC\d+):\s*(.+)$/gm)];
  return matches.map(m => ({
    id: m[1],
    text: m[2].trim()
  }));
}

// Ordered steps (spec 00176 AC1/AC2): numbered entries under an
// `### Ordered steps` heading. A step's deliverable text travels whole into
// the owning task brief; only the clause before `Done when:` names files a
// worker must be fenced to edit, so validation commands in the gate clause
// never seed a write set. Command spans (`node ...`, `npm ...`) name paths
// to execute, not to edit, so their tokens are recorded as named but never
// assignable.
const ORDERED_STEP_COMMAND_STARTERS = new Set(['node', 'npm', 'npx', 'yarn', 'pnpm', 'bash', 'sh', 'git', 'gh', 'az', 'curl', 'jq']);

// The site island regenerated by `scripts/build-site.cjs` lives in this
// generated asset; a documentation step that regenerates the site must be
// fenced to write it. It is added only beside assignable files the step
// itself names, never invented for a command-only step.
const SITE_ISLAND_ASSET = 'docs/index.html';

function parseOrderedSteps(specContent) {
  const steps = [];
  let inSection = false;
  let current = null;
  const flush = () => {
    if (current) steps.push({ number: current.number, text: current.lines.join(' ') });
    current = null;
  };
  for (const line of String(specContent || '').split(/\r?\n/)) {
    const heading = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*$/);
    if (heading) {
      flush();
      inSection = /^ordered steps$/i.test(heading[1].trim());
      continue;
    }
    if (!inSection) continue;
    const start = line.match(/^\s{0,3}(\d+)[.)]\s+(.*)$/);
    if (start) {
      flush();
      current = { number: parseInt(start[1], 10), lines: [start[2].trim()] };
    } else if (current && line.trim()) {
      current.lines.push(line.trim());
    }
  }
  flush();
  return steps;
}

function extractOrderedStepFiles(step, options) {
  const opts = options || {};
  const targetRoot = path.resolve(opts.targetRoot || '.');
  const mainText = String(step.text || '').split(/\s+Done when:/i)[0].trim();
  const namedFiles = new Set();
  const targetFiles = new Set();
  for (const match of mainText.matchAll(/`([^`\n]+)`/g)) {
    const span = match[1].trim();
    const tokens = span.split(/\s+/);
    const isCommand = ORDERED_STEP_COMMAND_STARTERS.has((tokens[0] || '').toLowerCase()) || /\s--/.test(span);
    const paths = specGrilling.extractTargetFiles(match[0]);
    for (const filePath of paths) namedFiles.add(filePath);
    // `extractTargetFiles` excludes command arguments and specification
    // paths from assignable targets (spec 00176 AC5); coverage still needs
    // every path the step names to tell an unassignable deliverable (for
    // example a regeneration command with no editable file) from a
    // pathless step, so record the span's path tokens as named only.
    for (const token of tokens) {
      const named = specGrilling.looksLikeProjectPath(token);
      if (named) namedFiles.add(named);
    }
    if (isCommand) continue;
    for (const filePath of paths) targetFiles.add(filePath);
    // A bare root file (`FEATURES.md`) carries no slash for the path
    // extractor; it is assignable only when the repository has that file.
    for (const token of tokens) {
      const candidate = token.replace(/^[("'`\[]+/, '').replace(/[)"'`\],.;:]+$/, '');
      if (/^[A-Za-z0-9][A-Za-z0-9._-]*\.[A-Za-z0-9]{1,6}$/.test(candidate)
        && fs.existsSync(path.join(targetRoot, candidate))) {
        targetFiles.add(candidate);
        namedFiles.add(candidate);
      }
    }
  }
  const ownSpecFile = opts.slug ? `.sdw/specs/${opts.slug}.md` : null;
  if (ownSpecFile && targetFiles.has(ownSpecFile)) targetFiles.delete(ownSpecFile);
  if (targetFiles.size > 0
    && /regenerat/i.test(mainText)
    && /(site|skills-data|island)/i.test(mainText)
    && fs.existsSync(path.join(targetRoot, SITE_ISLAND_ASSET))) {
    targetFiles.add(SITE_ISLAND_ASSET);
  }
  return {
    number: step.number,
    text: step.text,
    mainText,
    targetFiles: [...targetFiles],
    namedFiles: [...namedFiles]
  };
}

// A step refuses planning only when it promises an output deliverable
// (regenerating, refreshing, publishing a generated artifact) yet names no
// assignable file to edit. Pure validation steps ("Run the site tests...") and
// steps naming no path at all keep the pre-existing plan: checks are executed
// by gates, not fenced to a worker write set. A command-led step is not
// exempt: "Run `node ...` to regenerate the skills-data island..." promises
// the same output deliverable as a step opening with the output verb, so the
// output verb governs wherever it leads the step or follows a purpose clause.
// Detection is anchored to the action (leading verb or `to <verb>` purpose
// clause), never to a word anywhere in the text: the adjective "generated"
// in "verify the generated skills data island" is not an output promise.
// `build`, `sync`, and `emit` join the directive set so a command-only step
// such as "Build the site island with `node scripts/build-site.cjs`" refuses
// even though its only named path is a command to execute (00176 AC2).
const ORDERED_OUTPUT_VERBS = 'regenerat\\w*|refresh\\w*|rebuild\\w*|build\\w*|sync\\w*|emit\\w*|publish\\w*|generate\\w*|update\\w*|create\\w*|write\\w*|produce\\w*';
const ORDERED_LEAD_OUTPUT = new RegExp(`^(?:${ORDERED_OUTPUT_VERBS})\\b`, 'i');
const ORDERED_PURPOSE_OUTPUT = new RegExp(`\\bto\\s+(?:${ORDERED_OUTPUT_VERBS})\\b`, 'i');
// Verbs that are only ever actions, never the adjective "generated", may
// still appear mid-text after a neutral lead ("Run the checks. Regenerate the
// site island."). `generate` is deliberately absent.
const ORDERED_ANYWHERE_OUTPUT = /\b(?:regenerat\w*|refresh\w*|rebuild\w*|publish\w*)\b/i;

function isUnassignableOrderedStep(info) {
  if (!info || info.namedFiles.length === 0 || info.targetFiles.length > 0) return false;
  const mainText = info.mainText || '';
  // A bold label ("**Build the island.**") precedes the action; strip its
  // opening markers so the leading-verb check reads the action, not the
  // label's markup, while staying anchored to the start of the step.
  if (ORDERED_LEAD_OUTPUT.test(mainText.replace(/^\s*\*+\s*/, ''))) return true;
  if (ORDERED_PURPOSE_OUTPUT.test(mainText)) return true;
  return ORDERED_ANYWHERE_OUTPUT.test(mainText);
}

// Ordered-step coverage (spec 00176 AC3): one entry per ordered step mapping
// it to its covering task, or to the `unmapped-ordered-step` notice when the
// step names no assignable file. The record rides on the Step 3 plan so judge
// scoring and Step 7 review are never the first detectors of a dropped step.
function normalizeCoveragePath(file) {
  return String(file || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function orderedCoverageFromTasks(orderedStepInfos, tasks) {
  const taskFiles = tasks.map((task) => ({
    task,
    files: new Set((task.targetFiles || []).map(normalizeCoveragePath))
  }));
  return (orderedStepInfos || []).map((info) => {
    if (isUnassignableOrderedStep(info)) {
      return { step: info.number, reason: 'unmapped-ordered-step', targetFiles: info.targetFiles || [], deliverable: info.text };
    }
    const wanted = (info.targetFiles || []).map(normalizeCoveragePath);
    if (wanted.length === 0) {
      // Pathless and validation-only steps name no write set to contain; they
      // ride on the first implementation unit, never on a bogus file owner.
      const fallback = taskFiles.find((entry) => entry.task.role !== 'test_author') || taskFiles[0] || null;
      if (fallback) {
        return { step: info.number, taskId: fallback.task.id, targetFiles: info.targetFiles || [] };
      }
      return { step: info.number, reason: 'unmapped-ordered-step', targetFiles: info.targetFiles || [], deliverable: info.text };
    }
    // Truthful coverage: a step is covered only by the ordered-step unit
    // created for it, by one task owning every wanted file, or (split units)
    // by a task owning part of a wanted set that tasks collectively own.
    // Anything else is the refusal notice, never a task with no such files.
    let match = taskFiles.find((entry) => entry.task.orderedStepNumber === info.number) || null;
    if (!match) {
      match = taskFiles.find((entry) => wanted.every((file) => entry.files.has(file))) || null;
    }
    if (!match) {
      const union = new Set(taskFiles.flatMap((entry) => [...entry.files]));
      if (wanted.every((file) => union.has(file))) {
        match = taskFiles.find((entry) => entry.task.role !== 'test_author' && wanted.some((file) => entry.files.has(file)))
          || taskFiles.find((entry) => wanted.some((file) => entry.files.has(file)))
          || null;
      }
    }
    if (match) {
      return { step: info.number, taskId: match.task.id, targetFiles: info.targetFiles || [] };
    }
    return { step: info.number, reason: 'unmapped-ordered-step', targetFiles: info.targetFiles || [], deliverable: info.text };
  });
}

// Coverage for the refused plan, computed before any task exists: covered
// steps name the first acceptance-criterion unit, uncovered steps name the
// ordered-step unit they would have received after the AC units, and an
// unassignable step carries the refusal notice.
function predictedOrderedCoverage(orderedStepInfos, options) {
  const opts = options || {};
  const assigned = opts.assignedTargetFiles || new Set();
  const acUnitCount = opts.acUnitCount || 1;
  const firstAcTaskId = opts.segregateTests ? 'task-1-impl' : 'task-1';
  let uncoveredIndex = 0;
  return (orderedStepInfos || []).map((info) => {
    if (isUnassignableOrderedStep(info)) {
      return { step: info.number, reason: 'unmapped-ordered-step', targetFiles: info.targetFiles || [], deliverable: info.text };
    }
    const wanted = (info.targetFiles || []).map(normalizeCoveragePath);
    if (wanted.length === 0 || wanted.every((file) => assigned.has(file))) {
      return { step: info.number, taskId: firstAcTaskId, targetFiles: info.targetFiles || [] };
    }
    const unitNumber = acUnitCount + uncoveredIndex + 1;
    uncoveredIndex += 1;
    return {
      step: info.number,
      taskId: opts.segregateTests ? `task-${unitNumber}-impl` : `task-${unitNumber}`,
      targetFiles: info.targetFiles || []
    };
  });
}

function normalizeExactFilePath(raw) {
  const trimmed = String(raw || '').trim()
    .replace(/^[("'`\[]+/, '')
    .replace(/[)"'`\],.;:]+$/, '');
  if (!trimmed || /\s/.test(trimmed) || /[()<>"']/.test(trimmed)) return '';
  const normalized = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized) return '';
  if (!normalized.includes('/') && !/\.[A-Za-z0-9]+$/.test(normalized)) return '';
  return normalized;
}

/**
 * Extracts the specification's declared Exact files in declaration order.
 * Reads three declaration formats: an inline `Exact files and symbols:` line,
 * an `### Exact files and symbols` heading whose following paragraph names
 * the files in backticks, and the canonical refined shape of a plain
 * `Exact files and symbols:` label followed by a bullet or numbered list
 * (spec 00196).
 * Parenthetical symbol hints are stripped and paths are normalized (forward
 * slashes, no leading `./`). A specification with none of those forms declares
 * none. A heading section or label list stops at the next heading, and a label
 * list also stops at the first non-blank non-list line, so Validation commands
 * and other sections never seed the set.
 */
function extractExactFiles(specContent, options) {
  const text = String(specContent || '');
  const targetRoot = path.resolve((options && options.targetRoot) || '.');
  const seen = new Set();
  const files = [];
  const add = (raw) => {
    const normalized = normalizeExactFilePath(raw);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    files.push(normalized);
  };
  // A bare root file (`package.json`, `GLOSSARY.md`) has no slash for
  // looksLikeProjectPath. Count it in a heading paragraph only when the
  // repository actually has it, mirroring the ordered-step root-file handling,
  // so symbol tokens (`DEFAULT_SCHEMA.retro`) and command spans stay excluded.
  const looksLikeRootFile = (token) => {
    const candidate = String(token || '').trim()
      .replace(/^[("'`\[]+/, '')
      .replace(/[)"'`\],.;:]+$/, '');
    return /^[A-Za-z0-9][A-Za-z0-9._-]*\.[A-Za-z0-9]{1,6}$/.test(candidate)
      && fs.existsSync(path.join(targetRoot, candidate));
  };
  const addFromSegment = (segment, fileLikeOnly) => {
    const stripped = String(segment || '').replace(/\([^)]*\)/g, ' ');
    const withoutBackticks = stripped.replace(/`([^`\n]+)`/g, (full, token) => {
      // A heading paragraph also names symbols ("— `DEFAULT_SCHEMA.retro`"),
      // so only backticked spans that look like project paths are files there.
      // The inline line keeps its original, more permissive handling.
      if (!fileLikeOnly || specGrilling.looksLikeProjectPath(token) || looksLikeRootFile(token)) add(token);
      return ' ';
    });
    for (const bare of withoutBackticks.matchAll(/(?:^|[\s,;:])((?:\.{0,2}\/)?(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]+)(?=$|[\s,;:.])/g)) {
      add(bare[1]);
    }
  };
  const HEADING_RE = /^\s{0,3}#{1,6}\s+(.+?)\s*$/;
  const LABEL_RE = /^[ \t]*(?:[-*]\s*)?Exact files and symbols:[ \t]*([^\r\n]*)$/i;
  const LIST_ITEM_RE = /^\s*(?:[-*]|\d+[.)])\s+(.*)$/;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const heading = line.match(HEADING_RE);
    if (heading && /^exact files and symbols\b/i.test(heading[1].trim())) {
      let endedAtNextHeading = false;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (HEADING_RE.test(lines[j])) {
          i = j - 1;
          endedAtNextHeading = true;
          break;
        }
        if (lines[j].trim()) addFromSegment(lines[j], true);
      }
      if (!endedAtNextHeading) i = lines.length - 1;
      continue;
    }
    const label = line.match(LABEL_RE);
    if (!label) continue;
    const remainder = (label[1] || '').trim();
    if (remainder) {
      addFromSegment(remainder);
      continue;
    }
    // Canonical refined shape (spec 00196): label line, optional blank lines,
    // then bullet or numbered list items until a heading or non-list block.
    let j = i + 1;
    let sawItem = false;
    while (j < lines.length) {
      const candidate = lines[j];
      if (HEADING_RE.test(candidate)) break;
      if (!candidate.trim()) {
        j += 1;
        continue;
      }
      const item = candidate.match(LIST_ITEM_RE);
      if (!item) break;
      addFromSegment(item[1], true);
      sawItem = true;
      j += 1;
    }
    if (sawItem) i = j - 1;
  }
  return files;
}

function analyzeComplexity(specContent) {
  const acs = parseAcceptanceCriteria(specContent);
  const touchpoints = [];

  if (/cli|command|subcommand|flags/i.test(specContent)) touchpoints.push('cli');
  if (/state|persistence|json|database|store/i.test(specContent)) touchpoints.push('state');
  if (/git|commit|review|diff/i.test(specContent)) touchpoints.push('vcs');
  if (/pr|pull request|comments/i.test(specContent)) touchpoints.push('pr');
  if (/ui|view|frontend|component/i.test(specContent)) touchpoints.push('ui');

  // Three-tier classifier (spec 00097 AC1-AC6): four or fewer criteria are
  // low, five to ten are standard, and more than ten are complex. The
  // touchpoint escalation needs seven or more criteria at three or more
  // touchpoints, so a six-criterion multi-touchpoint spec stays standard.
  const isComplex = acs.length > 10 || (acs.length >= 7 && touchpoints.length >= 3);
  return {
    acCount: acs.length,
    touchpoints,
    level: isComplex ? 'complex' : (acs.length >= 5 ? 'standard' : 'low'),
    isComplex
  };
}

// Defaults while the `dag` config object is absent (spec 00162 AC1): the
// decomposition the planner shipped before the thresholds became configurable.
const DEFAULT_DAG_THRESHOLDS = { maxUnits: 5, maxAcsPerUnit: 5, maxFilesPerUnit: 3 };

// Default small-work threshold (spec 00161 AC11/AC12): an absent or invalid
// config value resolves to 6, and a configured non-negative integer moves the
// boundary without code change.
const DEFAULT_PARALLEL_DAG_MIN_ACS = 6;

function resolveParallelDagMinAcs(options) {
  const opts = options || {};
  const candidates = [opts.parallelDagMinAcs, opts.config && opts.config.parallelDagMinAcs];
  const value = candidates.find((candidate) => Number.isInteger(candidate) && candidate >= 0);
  return value === undefined ? DEFAULT_PARALLEL_DAG_MIN_ACS : value;
}

/**
 * Resolves the DAG decomposition thresholds per key: an explicit scalar
 * option wins, then `opts.dag`, then `opts.config.dag` (the shape sdw_run.cjs
 * forwards), each falling back to the default. A partial `dag` object never
 * erases sibling defaults, and a non-positive-integer value resolves to the
 * default instead of throwing (config validation rejects such values before
 * a run starts; the planner stays total for direct callers).
 */
function resolveDagThresholds(opts) {
  const options = opts || {};
  const resolved = {};
  for (const key of Object.keys(DEFAULT_DAG_THRESHOLDS)) {
    const candidates = [options[key], options.dag && options.dag[key], options.config && options.config.dag && options.config.dag[key]];
    const value = candidates.find((candidate) => Number.isInteger(candidate) && candidate > 0);
    resolved[key] = value === undefined ? DEFAULT_DAG_THRESHOLDS[key] : value;
  }
  return resolved;
}

function generateDagPlan(specContent, options) {
  const opts = options || {};
  const dagThresholds = resolveDagThresholds(opts);
  const { maxUnits, maxAcsPerUnit, maxFilesPerUnit } = dagThresholds;
  const targetRoot = path.resolve(opts.targetRoot || '.');
  const complexity = analyzeComplexity(specContent);
  const acs = parseAcceptanceCriteria(specContent);
  const slugMatch = specContent ? specContent.match(/slug:\s*([^\r\n]+)/) : null;
  const slug = opts.slug || (slugMatch ? slugMatch[1].trim() : 'task');
  const orderedStepInfos = parseOrderedSteps(specContent || '')
    .map((step) => extractOrderedStepFiles(step, { slug, targetRoot }));

  const tasks = [];

  // Ingest technical blueprint from Step 2 (AC3)
  let defaultTargetFiles = [];
  let architecturalApproach = null;
  let testPlan = null;
  const declaredNewFiles = readDeclaredNewFiles(opts, specContent);

  if (opts.blueprint && Array.isArray(opts.blueprint.targetFiles) && opts.blueprint.targetFiles.length > 0) {
    defaultTargetFiles = opts.blueprint.targetFiles.slice();
    architecturalApproach = opts.blueprint.architecturalApproach;
    testPlan = opts.blueprint.testPlan;
  } else if (Array.isArray(opts.targetFiles) && opts.targetFiles.length > 0) {
    defaultTargetFiles = opts.targetFiles.slice();
  } else {
    // Missing blueprint or pathless specification: fall back to the paths the
    // specification names, then to a known real-file bucket used only when every
    // file it names exists. A missing bucket file refuses the plan instead of
    // planning it.
    console.warn('[Step 3: DAG Generation] Warning: Step 2 refinement blueprint missing or has no targetFiles; falling back to heuristic file inference.');
    const fallback = inferFallbackTargetFiles(slug);
    if (fallback) {
      const missingFiles = findMissingFallbackFiles(fallback, targetRoot);
      if (missingFiles.length > 0) {
        return {
          refused: true,
          reason: 'missing-target-file',
          fallbackRule: fallback.rule,
          missingFiles,
          specSlug: slug,
          complexity,
          totalTasks: 0,
          tasks: []
        };
      }
      defaultTargetFiles = fallback.targetFiles.slice();
    } else {
      // The specification's own named paths (or the files it declares new) are
      // still its promise, so a path-naming specification is planned instead of
      // being refused as pathless.
      const namedFiles = specGrilling.extractTargetFiles(specContent || '', { includeCommandSpans: true });
      defaultTargetFiles = [...new Set([...namedFiles, ...declaredNewFiles])];
    }
  }

  // Heuristic, blueprint, and fallback-bucket targets union with the files
  // the specification itself names, so an explicitly named production file or
  // a documentation file a doc AC requires is never omitted from the fence.
  const specNamedFiles = extractSpecNamedTargetFiles(specContent || '', targetRoot);
  const specReferencedFiles = extractSpecReferencedTargetFiles(specContent || '', targetRoot);
  if (specReferencedFiles.length > 0) {
    defaultTargetFiles = [...new Set([...defaultTargetFiles, ...specReferencedFiles])];
  }

  // A specification that names no path and declares no new file plans no file
  // fence: the warning is recorded and the slice stays runnable, but no path is
  // ever synthesized from the slug.
  if (defaultTargetFiles.length === 0) {
    console.warn('[Step 3: DAG Generation] Warning: the specification names no target file and declares no new file; the plan carries no file fence.');
  }

  const hasTestingConfig = (opts.enableTestingFeatures !== undefined) ||
    (opts.config && opts.config.enableTestingFeatures !== undefined);

  const enableTestingFeatures = hasTestingConfig
    ? (opts.enableTestingFeatures !== undefined
      ? Boolean(opts.enableTestingFeatures)
      : Boolean(opts.config.enableTestingFeatures))
    : true;

  if (!enableTestingFeatures) {
    if (!opts.quiet) {
      console.log('[Step 3: DAG Generation] Testing features disabled (enableTestingFeatures: false); skipping test task generation.');
    }
  }

  const rawSegregate = opts.segregateTests !== undefined
    ? Boolean(opts.segregateTests)
    : (opts.config && opts.config.implementation && opts.config.implementation.segregateTests !== undefined
      ? Boolean(opts.config.implementation.segregateTests)
      : true);

  const segregateTests = enableTestingFeatures && rawSegregate;

  const testPatterns = (Array.isArray(opts.testPatterns) && opts.testPatterns.length > 0)
    ? opts.testPatterns
    : ((opts.config && opts.config.implementation && Array.isArray(opts.config.implementation.testPatterns))
      ? opts.config.implementation.testPatterns
      : DEFAULT_TEST_PATTERNS);

  if (!enableTestingFeatures && defaultTargetFiles && defaultTargetFiles.length > 0) {
    defaultTargetFiles = defaultTargetFiles.filter(f => !isTestFile(f, testPatterns));
  }

  const testTargetFiles = defaultTargetFiles.filter(f => isTestFile(f, testPatterns));
  const prodTargetFiles = defaultTargetFiles.filter(f => !isTestFile(f, testPatterns));

  // Ordered-step coverage decision (spec 00176 AC1/AC2, fail-closed): an
  // ordered-step deliverable naming no assignable file refuses the plan
  // here, before any Step 4 dispatch. Deliverables naming files no
  // acceptance-criterion unit covers get their own task unit below. Coverage
  // is judged against the files the acceptance criteria themselves name plus
  // Exact-file declarations, never against defaultTargetFiles: the Step 2
  // blueprint scans the whole specification, so a step file it already swept
  // in would otherwise look AC-covered while its deliverable text never
  // reaches any task brief.
  const normalizePlanPath = (file) => String(file || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const acDerivedTargetFiles = new Set(
    [...specNamedFiles, ...extractExactFiles(specContent || '', { targetRoot })].map(normalizePlanPath)
  );
  const unassignableStep = orderedStepInfos.find((info) => isUnassignableOrderedStep(info));
  if (unassignableStep) {
    const acUnitCount = complexity.level === 'complex'
      ? Math.max(3, Math.ceil(acs.length / maxAcsPerUnit), Math.ceil(prodTargetFiles.length / maxFilesPerUnit))
      : (complexity.level === 'standard' ? 2 : 1);
    return {
      refused: true,
      reason: 'unmapped-ordered-step',
      error: `unmapped-ordered-step: ordered step ${unassignableStep.number} deliverable cannot be assigned to a DAG task unit: ${unassignableStep.text}`,
      declaration: 'assign a concrete target file to the ordered-step deliverable or split the specification',
      stepNumber: unassignableStep.number,
      step: unassignableStep.number,
      deliverable: unassignableStep.text,
      orderedStep: { number: unassignableStep.number, text: unassignableStep.text },
      orderedStepCoverage: predictedOrderedCoverage(orderedStepInfos, {
        assignedTargetFiles: acDerivedTargetFiles,
        acUnitCount,
        segregateTests
      }),
      specSlug: slug,
      complexity,
      totalTasks: 0,
      tasks: []
    };
  }
  const orderedStepUnits = orderedStepInfos
    .map((info) => ({
      ...info,
      uncoveredFiles: info.targetFiles.filter((file) => !acDerivedTargetFiles.has(normalizePlanPath(file)))
    }))
    .filter((info) => info.uncoveredFiles.length > 0);

  // Complexity-gated decomposition (spec 00097 AC7-AC13, thresholds from
  // spec 00162): low emits one execution unit, standard two
  // foundation-plus-integration units, and complex at least three units
  // chunked by at most maxAcsPerUnit criteria and maxFilesPerUnit production
  // files. A decomposition needing more than maxUnits units is refused
  // instead of merging criteria into coarse tasks.
  const units = [];
  if (complexity.level === 'complex') {
    const acUnitCount = Math.ceil(acs.length / maxAcsPerUnit);
    const fileUnitCount = Math.ceil(prodTargetFiles.length / maxFilesPerUnit);
    const unitCount = Math.max(3, acUnitCount, fileUnitCount);
    if (unitCount > maxUnits) {
      const partitionFiles = prodTargetFiles.length > 0 ? prodTargetFiles : defaultTargetFiles;
      const acSplit = Math.ceil(acs.length / 2);
      const fileSplit = Math.ceil(partitionFiles.length / 2);
      const splitProposal = [
        { slug: `${slug}-a`, acIds: acs.slice(0, acSplit).map(a => a.id), targetFiles: partitionFiles.slice(0, fileSplit) },
        { slug: `${slug}-b`, acIds: acs.slice(acSplit).map(a => a.id), targetFiles: partitionFiles.slice(fileSplit) }
      ];
      return {
        refused: true,
        reason: 'cap-exceeded',
        error: `split-required tasks-needed=${unitCount} cap=${maxUnits}: decomposition exceeds the cap of ${maxUnits} execution units; split the specification`,
        declaration: `split the specification into focused specifications within the ${maxUnits}-unit cap`,
        specSlug: slug,
        complexity,
        tasksNeeded: unitCount,
        cap: maxUnits,
        splitProposal,
        totalTasks: 0,
        tasks: []
      };
    }
    const acChunks = [];
    if (unitCount === acUnitCount) {
      for (let i = 0; i < acs.length; i += maxAcsPerUnit) acChunks.push(acs.slice(i, i + maxAcsPerUnit));
    } else {
      let offset = 0;
      for (let u = 0; u < unitCount; u += 1) {
        const take = Math.ceil((acs.length - offset) / (unitCount - u));
        acChunks.push(acs.slice(offset, offset + take));
        offset += take;
      }
    }
    let fileOffset = 0;
    for (let u = 0; u < unitCount; u += 1) {
      const remaining = prodTargetFiles.slice(fileOffset);
      const take = remaining.length === 0 ? 0 : Math.min(maxFilesPerUnit, Math.max(1, remaining.length - (unitCount - u - 1)));
      units.push({ acs: acChunks[u] || [], prodFiles: remaining.slice(0, take) });
      fileOffset += take;
    }
  } else if (complexity.level === 'standard') {
    const split = Math.ceil(acs.length / 2);
    units.push({ acs: acs.slice(0, split), prodFiles: prodTargetFiles });
    units.push({ acs: acs.slice(split), prodFiles: prodTargetFiles });
  } else {
    units.push({ acs, prodFiles: prodTargetFiles });
  }

  const acLines = (list) => list.map(a => `- ${a.id}: ${a.text}`).join('\n');
  const withBlueprint = (prompt) => {
    if (architecturalApproach) prompt += `\n\nArchitectural Approach:\n${architecturalApproach}`;
    if (testPlan) prompt += `\n\nTest Plan:\n${testPlan}`;
    return prompt;
  };
  const unitLabel = (index) => {
    if (index === 0) return 'Core Logic & Foundation';
    if (index === 1) return 'Workflows & Integration';
    return `Task ${index + 1}`;
  };

  let previousTaskId = null;
  units.forEach((unit, index) => {
    const n = index + 1;
    const unitAcIds = unit.acs.map(a => a.id);
    if (segregateTests) {
      const testId = `task-${n}-test`;
      const implId = `task-${n}-impl`;
      const testPrompt = units.length === 1
        ? `You are authoring tests for the feature "${slug}". Write failing tests strictly asserting assigned acceptance criteria without modifying production code:\n${acLines(unit.acs)}`
        : `You are authoring tests for Task ${n} of "${slug}". Write failing tests strictly asserting assigned acceptance criteria without modifying production code:\n${acLines(unit.acs)}`;
      tasks.push({
        id: testId,
        role: 'test_author',
        title: units.length === 1 ? `Author Tests for ${slug}` : `${slug} — Test Authoring (${unitLabel(index)})`,
        description: 'Write failing tests strictly asserting assigned acceptance criteria without modifying production code.',
        coveredAcs: unitAcIds,
        level: index,
        parallelizable: false,
        dependencies: previousTaskId ? [previousTaskId] : [],
        status: 'pending',
        targetFiles: testTargetFiles,
        testPatterns,
        architecturalApproach: architecturalApproach || undefined,
        testPlan: testPlan || undefined,
        contextPrompt: withBlueprint(testPrompt)
      });

      const implPrompt = units.length === 1
        ? `You are implementing the feature "${slug}". Satisfy the existing test suite for the following acceptance criteria without modifying test files:\n${acLines(unit.acs)}`
        : `You are implementing Task ${n} for "${slug}". Satisfy the existing test suite without modifying test files. Focus strictly on:\n${acLines(unit.acs)}`;
      tasks.push({
        id: implId,
        role: 'implementation',
        title: units.length === 1 ? `Implement ${slug}` : `${slug} — ${unitLabel(index)}`,
        description: 'Execute implementation to satisfy the test suite for assigned acceptance criteria without modifying test files.',
        coveredAcs: unitAcIds,
        level: index,
        parallelizable: false,
        dependencies: [testId],
        status: 'pending',
        targetFiles: unit.prodFiles,
        testPatterns,
        architecturalApproach: architecturalApproach || undefined,
        testPlan: testPlan || undefined,
        contextPrompt: withBlueprint(implPrompt)
      });
      previousTaskId = implId;
    } else {
      const id = `task-${n}`;
      const prompt = units.length === 1
        ? `You are implementing the feature "${slug}". Focus strictly on the following acceptance criteria:\n${acLines(unit.acs)}`
        : `You are implementing Task ${n} for "${slug}". Focus strictly on:\n${acLines(unit.acs)}`;
      tasks.push({
        id,
        title: units.length === 1 ? `Implement ${slug}` : `${slug} — ${unitLabel(index)}`,
        description: 'Execute implementation for assigned acceptance criteria in an isolated unit.',
        coveredAcs: unitAcIds,
        level: index,
        parallelizable: false,
        dependencies: previousTaskId ? [previousTaskId] : [],
        status: 'pending',
        targetFiles: complexity.level === 'complex' ? unit.prodFiles : defaultTargetFiles,
        architecturalApproach: architecturalApproach || undefined,
        testPlan: testPlan || undefined,
        contextPrompt: withBlueprint(prompt)
      });
      previousTaskId = id;
    }
  });

  // Spec 00161: parallel DAG planning is opt-in through enableParallelDAG.
  // When absent or false, task levels, dependencies, parallelizable flags,
  // execMode, and wave levels stay exactly as before (sequential).
  const parallelDAGEnabled = opts.enableParallelDAG !== undefined
    ? opts.enableParallelDAG === true
    : Boolean(opts.config && opts.config.enableParallelDAG === true);

  let execMode = 'sequential';
  let fallbackReason;
  let waveLevels = units.map((_, index) => tasks.filter((task) => task.level === index).map((task) => task.id));

  if (parallelDAGEnabled) {
    const minAcs = resolveParallelDagMinAcs(opts);
    if (acs.length < minAcs) {
      // Below the small-work threshold the planner skips parallel calculation
      // entirely and keeps the sequential plan (every task non-parallelizable).
      for (const task of tasks) task.parallelizable = false;
      fallbackReason = 'small-work';
    } else {
    const generatedIndexFiles = new Set(['.sdw/specs/index.specs.md']);
    const tasksAreIndependent = (a, b) => {
      if (!a || !b || a.id === b.id) return false;
      const aTest = a.role === 'test_author' || a.id.endsWith('-test');
      const bTest = b.role === 'test_author' || b.id.endsWith('-test');
      const aImpl = a.role === 'implementation' || a.id.endsWith('-impl');
      const bImpl = b.role === 'implementation' || b.id.endsWith('-impl');
      if ((aTest && bImpl) || (aImpl && bTest)) return false;
      const aFiles = new Set(a.targetFiles || []);
      const bFiles = b.targetFiles || [];
      if (bFiles.some((file) => aFiles.has(file))) return false;
      if ((a.targetFiles || []).some((file) => generatedIndexFiles.has(file))
        && bFiles.some((file) => generatedIndexFiles.has(file))) return false;
      const aAcs = new Set(a.coveredAcs || []);
      if ((b.coveredAcs || []).some((id) => aAcs.has(id))) return false;
      return true;
    };

    for (const task of tasks) {
      task.dependencies = [];
      if (segregateTests && task.role === 'implementation') {
        const testTask = tasks.find((other) => other.level === task.level && other.role === 'test_author');
        if (testTask) task.dependencies = [testTask.id];
      }
    }

    const realDepsByTask = new Map(tasks.map((task) => [task.id, task.dependencies.slice()]));
    const waves = [];
    for (const task of tasks) {
      const depWaves = realDepsByTask.get(task.id)
        .map((depId) => tasks.find((other) => other.id === depId))
        .filter(Boolean)
        .map((other) => other.level || 0);
      let waveIndex = depWaves.length > 0 ? Math.max(...depWaves) + 1 : 0;
      for (;;) {
        const wave = waves[waveIndex] || [];
        if (wave.every((other) => tasksAreIndependent(task, other))) break;
        waveIndex += 1;
      }
      if (!waves[waveIndex]) waves[waveIndex] = [];
      waves[waveIndex].push(task);
      task.level = waveIndex;
    }
    for (let index = 1; index < waves.length; index += 1) {
      const previousIds = (waves[index - 1] || []).map((task) => task.id);
      for (const task of waves[index] || []) {
        for (const depId of previousIds) {
          if (!task.dependencies.includes(depId)) task.dependencies.push(depId);
        }
      }
    }
    for (const wave of waves) {
      const parallelizable = wave.length > 1;
      for (const task of wave) task.parallelizable = parallelizable;
    }
    waveLevels = waves.map((wave) => wave.map((task) => task.id));
    execMode = waves.some((wave) => wave.length > 1) ? 'parallel' : 'sequential';
    }
  }

  // Ordered-step units follow the acceptance-criterion units in step order
  // (spec 00176 AC1): each carries every file the step names in its write set
  // and the whole step text in the brief, chained after the previous task.
  // Owning the AC-covered files too keeps the coverage record truthful: the
  // unit named for the step owns the step's whole deliverable.
  for (const [orderedIndex, info] of orderedStepUnits.entries()) {
    const unitNumber = units.length + orderedIndex + 1;
    const id = segregateTests ? `task-${unitNumber}-impl` : `task-${unitNumber}`;
    const level = waveLevels.length;
    const prompt = `You are implementing ordered step ${info.number} for "${slug}". Satisfy the ordered-step deliverable without modifying test files:\n\nOrdered-step deliverable (step ${info.number}): ${info.text}`;
    tasks.push({
      id,
      ...(segregateTests ? { role: 'implementation' } : {}),
      title: `${slug} — Ordered Step ${info.number}`,
      description: 'Execute the ordered-step deliverable assigned to this task unit.',
      coveredAcs: [],
      orderedStepNumber: info.number,
      level,
      parallelizable: false,
      dependencies: previousTaskId ? [previousTaskId] : [],
      status: 'pending',
      targetFiles: info.targetFiles.slice(),
      ...(segregateTests ? { testPatterns } : {}),
      architecturalApproach: architecturalApproach || undefined,
      testPlan: testPlan || undefined,
      contextPrompt: withBlueprint(prompt)
    });
    waveLevels.push([id]);
    previousTaskId = id;
  }

  // File disjointness across unit pairs (spec 00097 AC15): standard units
  // share the production files, complex units slice them disjointly.
  // Execution stays sequential unless enableParallelDAG admitted a wave.
  const disjointPairs = [];
  const overlappingPairs = [];
  // Pair entries name real task ids (the unit's implementation task), never
  // synthesized unit ids that segregated plans do not carry as tasks.
  const unitRepresentativeIds = units.map((_, index) => {
    const impl = tasks.find((t) => t.level === index && t.role !== 'test_author');
    const anyTask = impl || tasks.find((t) => t.level === index);
    return anyTask ? anyTask.id : `task-${index + 1}`;
  });
  units.forEach((unit, i) => {
    units.slice(i + 1).forEach((other, offset) => {
      const pair = [unitRepresentativeIds[i], unitRepresentativeIds[i + 1 + offset]];
      const shared = unit.prodFiles.filter((file) => other.prodFiles.includes(file));
      (shared.length > 0 ? overlappingPairs : disjointPairs).push(pair);
    });
  });
  const fileDisjointness = {
    disjoint: overlappingPairs.length === 0,
    disjointPairs,
    overlappingPairs
  };
  // Task-level record (CR-005): segregated test-author tasks share the
  // test files, so the unit production record above does not cover them.
  const taskDisjointPairs = [];
  const taskOverlappingPairs = [];
  tasks.forEach((task, i) => {
    tasks.slice(i + 1).forEach((other) => {
      const shared = (task.targetFiles || []).filter((file) => (other.targetFiles || []).includes(file));
      (shared.length > 0 ? taskOverlappingPairs : taskDisjointPairs).push([task.id, other.id]);
    });
  });
  const taskFileDisjointness = {
    disjoint: taskOverlappingPairs.length === 0,
    disjointPairs: taskDisjointPairs,
    overlappingPairs: taskOverlappingPairs
  };

  // Step 3 Exact-files coverage decision (AC2, fail-closed posture): every
  // declared Exact path must be assigned to a task write set. An unassigned
  // path refuses the plan instead of dispatching an omitted fence; Step 3 has
  // no live waiver or advisory branch.
  const exactFiles = extractExactFiles(specContent || '', { targetRoot });
  const assignedByPath = new Map();
  for (const task of tasks) {
    for (const file of (task.targetFiles || [])) {
      const normalized = normalizeExactFilePath(file);
      if (!normalized) continue;
      if (!assignedByPath.has(normalized)) assignedByPath.set(normalized, []);
      if (!assignedByPath.get(normalized).includes(task.id)) assignedByPath.get(normalized).push(task.id);
    }
  }
  const exactFileEntries = exactFiles.map((filePath) => {
    const assignedTasks = assignedByPath.get(filePath) || [];
    return {
      path: filePath,
      tasks: assignedTasks,
      status: assignedTasks.length > 0 ? 'assigned' : 'uncovered'
    };
  });
  const uncoveredExactFiles = exactFileEntries.filter((entry) => entry.status === 'uncovered').map((entry) => entry.path);
  const exactFileCoverage = {
    exactFiles,
    entries: exactFileEntries,
    uncovered: uncoveredExactFiles,
    ...(exactFiles.length === 0 ? { note: 'n/a: no Exact files declared' } : {})
  };
  const orderedStepCoverage = orderedCoverageFromTasks(orderedStepInfos, tasks);
  if (uncoveredExactFiles.length > 0) {
    return {
      refused: true,
      reason: 'exact-files-uncovered',
      error: `Exact files in no task write set: ${uncoveredExactFiles.join(', ')}`,
      declaration: 'assign each Exact path to a task write set or split the specification',
      missingExactFiles: uncoveredExactFiles,
      exactFileCoverage,
      orderedStepCoverage,
      specSlug: slug,
      complexity,
      taskCount: units.length,
      totalTasks: tasks.length,
      tasks: []
    };
  }

  return {
    complexity,
    execMode,
    ...(fallbackReason ? { fallbackReason } : {}),
    taskCount: units.length,
    totalTasks: tasks.length,
    levels: waveLevels,
    fileDisjointness,
    taskFileDisjointness,
    exactFileCoverage,
    orderedStepCoverage,
    tasks
  };
}

module.exports = {
  NO_TARGET_FILES_DECLARATION,
  FALLBACK_RULES,
  inferFallbackTargetFiles,
  findMissingFallbackFiles,
  readDeclaredNewFiles,
  resolveDeclaredTargetFiles,
  extractExactFiles,
  extractSpecNamedTargetFiles,
  extractSpecReferencedTargetFiles,
  parseAcceptanceCriteria,
  parseOrderedSteps,
  extractOrderedStepFiles,
  isUnassignableOrderedStep,
  analyzeComplexity,
  DEFAULT_DAG_THRESHOLDS,
  resolveDagThresholds,
  DEFAULT_PARALLEL_DAG_MIN_ACS,
  resolveParallelDagMinAcs,
  generateDagPlan
};

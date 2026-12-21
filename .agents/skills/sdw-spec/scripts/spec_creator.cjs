'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { resolvePaths, registerSpec, readIndex, parseFrontmatter, findSpecGroupFiles, versionedFilename } = require('./spec_index.cjs');
const { createScmProvider, resolveScmProvider, checkScmCapability, extractAcceptanceCriteria } = require('./scm_provider_contract.cjs');
const { validate, dualLayerFindings, validateFile, splitCanonical, SPEC_TYPES, DEFAULT_TYPE, normalizeType, PLAN_HEADING } = require('./validate_spec.cjs');

function getNextPrefix(specsDir) {
  if (!fs.existsSync(specsDir)) {
    return '00001';
  }

  const files = fs.readdirSync(specsDir);
  const prefixes = [];

  for (const f of files) {
    const m = f.match(/^(\d{5})-.*\.md$/);
    if (m) {
      prefixes.push(parseInt(m[1], 10));
    }
  }

  if (prefixes.length === 0) {
    return '00001';
  }

  const highest = Math.max(...prefixes);
  return String(highest + 1).padStart(5, '0');
}

function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'spec';
}

// Spec 00131: preparation preserves each source checklist item verbatim in
// the Acceptance sketch. Turning checklist text into EARS criteria is
// authoring work for the configured refine model, never string synthesis:
// strip only the list marker (bullet, numbered, checkbox, AC-number prefix)
// a provider or free-text input may carry, and keep the item text itself
// untouched. This is the single place markers are stripped, so the `new`
// and import surfaces render the same checklist identically.
function sketchItems(acceptanceCriteria) {
  if (!Array.isArray(acceptanceCriteria)) return [];
  const items = [];
  for (const entry of acceptanceCriteria) {
    if (entry === null || entry === undefined) continue;
    for (const line of String(entry).split('\n')) {
      const trimmed = line.trim();
      const hadBullet = /^[-*+]\s+/.test(trimmed);
      let item = trimmed.replace(/^[-*+]\s+/, '');
      const hadNumbered = /^\d+[.)]\s+/.test(item);
      item = item.replace(/^\d+[.)]\s+/, '');
      // A checkbox marker is list syntax only after a bullet or number
      // ("- [ ] ..." / "1. [ ] ..."); a bare "[ ] ..." item is source text
      // and stays verbatim.
      if (hadBullet || hadNumbered) item = item.replace(/^\[[ xX]\]\s+/, '');
      item = item.replace(/^AC\d+:\s*/i, '').trim();
      if (item) items.push(item);
    }
  }
  return items;
}

// Spec 00139 AC1: a tracker body may carry its own acceptance-criteria
// section, which the SCM providers already extract into acceptanceCriteria
// via extractAcceptanceCriteria (providers/base.cjs). Preparation must not
// embed that same section again in the Description. The heading and
// next-heading boundary below mirror that extractor exactly, so import and
// extraction cannot disagree about what the section is; the extractor
// itself is reused to lift the items when no explicit criteria were given.
const TRACKER_AC_HEADING_RE = /^#+\s*acceptance\s*criteria\b/i;
const TRACKER_NEXT_HEADING_RE = /^#+\s+[a-z0-9]/i;

function hasTrackerAcSection(text) {
  return String(text || '').split('\n').some((line) => TRACKER_AC_HEADING_RE.test(line.trim()));
}

function stripTrackerAcSection(description) {
  const text = String(description || '');
  if (!hasTrackerAcSection(text)) return text;
  const kept = [];
  let inAcSection = false;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (TRACKER_AC_HEADING_RE.test(trimmed)) {
      inAcSection = true;
      continue;
    }
    if (inAcSection && TRACKER_NEXT_HEADING_RE.test(trimmed)) inAcSection = false;
    if (!inAcSection) kept.push(line);
  }
  return kept.join('\n').trim();
}

// Spec 00105 AC5: retro invariant/consumer hints are optional arrays of
// non-empty strings; anything else contributes no hint lines.
function hintLines(value, label) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => typeof item === 'string' && item.trim() !== '')
    .map((item) => `- ${label}: ${item.trim()}`);
}

// Spec 00195: shared authoring-clean gate. A prepared scaffold is returned
// only when its authoring-mode findings are the named pending set; any
// other finding is a generator defect refused before any caller writes.
const SCAFFOLD_PENDING_AUTHORING_CODES = ['area2-acceptance-criteria', 'acceptance-criteria'];
const SCAFFOLD_ALLOWED_WARNINGS = ['invariants-scaffold'];

function assertAuthoringClean(content, { allowedCodes = [], allowedWarnings = [] } = {}) {
  const result = validate(content, { mode: 'authoring' });
  const allowedErrorCodes = new Set(allowedCodes);
  const allowedWarningCodes = new Set(allowedWarnings);
  const offendingErrors = (result.errors || []).filter((e) => !allowedErrorCodes.has(e.code));
  const offendingWarnings = (result.warnings || []).filter((w) => !allowedWarningCodes.has(w.code));
  if (offendingErrors.length || offendingWarnings.length) {
    const codes = [...offendingErrors, ...offendingWarnings].map((e) => e.code);
    const messages = [...offendingErrors, ...offendingWarnings].map((e) => e.message);
    throw new Error(`Generated specification is not authoring-clean [${codes.join(', ')}]: ${messages.join(' ')}`);
  }
}

function synthesizeCanonicalSpec(options) {
  const {
    id = null,
    slug,
    title,
    source = 'local',
    sourceIssue = null,
    sourceRepo = null,
    sourceOrg = null,
    sourceProject = null,
    sourceUrl = null,
    type = 'feature',
    specDate = new Date().toISOString().slice(0, 10),
    description = '',
    acceptanceCriteria = [],
    invariantsTouched = [],
    knownConsumers = [],
    isTracker = false
  } = options;

  // Spec 00172 AC1 (round 2): when options carry complete structured remote
  // content (Part 1 narrative fields, ordered steps, invariants, negative
  // scenarios, validation commands, files) or the remote-issue create path
  // flags the call, this same scaffold renders the full authoring-valid
  // body directly: caller narrative/steps verbatim, EARS criteria numbered
  // in Part 2, and substantive boilerplate sections. Default callers
  // (local new/import, no structured remote fields) fall through to the
  // sketch scaffold below byte-for-byte unchanged. Core authored content
  // (EARS criteria) is never invented for a caller that engaged structured
  // mode, so incomplete input fails authoring validation naming the
  // missing criteria instead of silently passing.
  const structuredRemoteKeys = [
    'area1', 'goal', 'why', 'userVisibleChange', 'scope', 'outOfScope',
    'humanOwnedDecisions', 'steps', 'invariants', 'invariantsAndEdgeCases',
    'negativeScenarios', 'negative', 'validationCommands', 'files',
    'exactFiles', 'designIntent',
  ];
  const hasStructuredRemoteContent = options.remoteIssue === true
    || structuredRemoteKeys.some((k) => options[k] !== undefined);
  if (hasStructuredRemoteContent) {
    const remoteTitle = String(title || 'SCM issue').replace(/\s+/g, ' ').trim() || 'SCM issue';
    const remoteSlug = slug || slugify(remoteTitle);
    const remoteSource = remoteIssueSource(options);
    const allStructuredKeys = [...structuredRemoteKeys, 'description', 'acceptanceCriteria'];
    const hasAnyStructuredField = allStructuredKeys.some((k) => options[k] !== undefined);
    const remoteDescription = stripTrackerAcSection(
      String(description || '').trim() || `Implementation and lifecycle specification for ${remoteTitle}.`
    ) || `Implementation and lifecycle specification for ${remoteTitle}.`;
    const area1Input = options.area1 && typeof options.area1 === 'object' ? options.area1 : {};
    const pickRemote = (keys, fallback) => {
      for (const k of keys) {
        if (typeof area1Input[k] === 'string' && area1Input[k].trim()) return area1Input[k].trim();
        if (typeof options[k] === 'string' && options[k].trim()) return options[k].trim();
      }
      return fallback;
    };
    const remoteArea1Body = (typeof options.area1 === 'string' && options.area1.trim())
      ? options.area1.trim()
      : [
        `Goal: ${pickRemote(['goal', 'objective'], `Deliver ${remoteTitle} as described in this specification.`)}`,
        `Why: ${pickRemote(['why'], `${remoteTitle} needs a clear specification that a reviewer can decide on quickly.`)}`,
        `User-visible change: ${pickRemote(['userVisibleChange', 'user_visible_change', 'userVisible'], 'Reviewers read the Area 1 prose first; implementers follow Area 2 below.')}`,
        `Scope: ${pickRemote(['scope'], 'The work described in ## Description and the Area 2 steps below.')}`,
        `Out of scope: ${pickRemote(['outOfScope', 'out_of_scope'], `topics outside ${remoteSlug}`)}`,
        `Human-owned decisions: ${pickRemote(['humanOwnedDecisions', 'humanOwnedDecision', 'human_owned_decisions'], 'Confirm the scope boundaries and any open questions marked for a human decision below.')}`,
      ].join('\n');
    const remoteSteps = normalizeRemoteSteps(options.steps);
    const remoteStepsBody = remoteSteps.map((s, i) => `${i + 1}. ${s.text}\n   Done when: ${s.doneWhen}`).join('\n');
    let remoteAcItems;
    if (options.acceptanceCriteria === undefined && !hasAnyStructuredField) {
      // CR-002: a bare title carries no authored criteria; leave the section
      // empty so authoring validation refuses the create before the provider
      // call instead of publishing an invented self-referential criterion.
      remoteAcItems = [];
    } else {
      const rawRemoteAcs = Array.isArray(options.acceptanceCriteria)
        ? options.acceptanceCriteria
        : (typeof options.acceptanceCriteria === 'string' ? [options.acceptanceCriteria] : []);
      remoteAcItems = sketchItems(rawRemoteAcs);
    }
    const remoteAcBody = remoteAcItems.map((item, i) => `- AC${i + 1}: ${item}`).join('\n');
    const remoteInvariantsItems = listSectionValue(options.invariants ?? options.invariantsAndEdgeCases)
      ?? [
        'Producers: createRemoteIssue() in skills/sdw-spec/scripts/spec_creator.cjs produces the remote issue body and item.',
        'Consumers: sdw-spec import consumes the authored issue body; validate_spec.cjs consumes the same body in authoring mode.',
        'Ordering keys: acceptance criteria keep their Part 2 checklist order through creation and import.',
        'Legacy data: legacy single-layer specs and free-form issues keep their current import behavior.',
        'Multi-attempt and failure-after-success sequences: a refused create leaves no remote item and can be retried.',
      ];
    const remoteNegativeItems = listSectionValue(options.negativeScenarios ?? options.negative)
      ?? [
        'A malformed or partial two-layer body is refused with the existing dual-layer validation error before any remote call.',
        'An incomplete structured input without EARS acceptance criteria is refused before the provider create call runs.',
      ];
    const remoteValidationItems = listSectionValue(options.validationCommands ?? options.validation)
      ?? ['`node skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring <spec>`'];
    const remoteValidationBody = remoteValidationItems.map((item) => (item.startsWith('- ') ? item : `- ${item}`)).join('\n');
    const remoteFilesRaw = options.files ?? options.exactFiles;
    const remoteFilesLine = Array.isArray(remoteFilesRaw)
      ? (remoteFilesRaw.map((f) => String(f).trim()).filter(Boolean).join(', ') || 'No files named in the originating request.')
      : (typeof remoteFilesRaw === 'string' && remoteFilesRaw.trim()
        ? remoteFilesRaw.trim()
        : 'No files named in the originating request.');
    const remoteDesignIntent = String(options.designIntent || '').trim()
      || `Establish deterministic architectural standards, test criteria, and automated verification boundaries for ${remoteTitle}.`;
    const remoteSourceLines = [`source: ${remoteSource}`];
    if (sourceIssue !== null && sourceIssue !== undefined && sourceIssue !== '') remoteSourceLines.push(`sourceIssue: ${sourceIssue}`);
    if (sourceRepo) remoteSourceLines.push(`sourceRepo: ${sourceRepo}`);
    if (sourceOrg) remoteSourceLines.push(`sourceOrg: ${sourceOrg}`);
    if (sourceProject) remoteSourceLines.push(`sourceProject: ${sourceProject}`);
    if (sourceUrl) remoteSourceLines.push(`sourceUrl: ${sourceUrl}`);
    const remoteInvariantsBody = bulletLines(remoteInvariantsItems).join('\n');
    const remoteNegativeBody = bulletLines(remoteNegativeItems).join('\n');
    const remoteOutOfScopeText = String(pickRemote(['outOfScope', 'out_of_scope'], `topics outside ${remoteSlug}`)).replace(/\|/g, '/');

    const structuredBody = `---
id: ${id !== null ? JSON.stringify(id) : 'null'}
slug: ${remoteSlug}
title: ${JSON.stringify(remoteTitle)}
${remoteSourceLines.join('\n')}
type: ${type}
status: draft
specDate: ${specDate}
---

# ${remoteTitle}

${remoteArea1Body}

## Description

${remoteDescription}

### Design Intent

${remoteDesignIntent}

${PLAN_HEADING}

### Prior Work Sweep

Reviewed existing workspace implementations and tracker references prior to specification formulation.

### Steps

${remoteStepsBody}

Exact files and symbols: ${remoteFilesLine}

### Acceptance Criteria

${remoteAcBody}

## Invariants & Edge Cases

${remoteInvariantsBody}

### Negative scenarios

${remoteNegativeBody}

### Validation commands

${remoteValidationBody}

## Out of Scope

| Feature | Reason |
|---------|--------|
| ${remoteOutOfScopeText} | Scope is bounded to this issue |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Dual-layer reuse | Reuse the existing two-layer spec format | One shared format avoids rework after import | y |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Specification schema | YAML frontmatter and EARS acceptance criteria valid | Run validate_spec.cjs in authoring mode |
| Directory layout | Target workspace directories exist and are writable | File system check |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Deterministic command execution logs and structured console progress reports.
- Non-zero exit codes returned upon validation or verification failures.

### Negative & Failing Test Scenarios

${remoteNegativeBody}

## Memory Reconciliation

- Consulted: the existing dual-layer spec authoring standard in skills/sdw-spec/scripts/validate_spec.cjs.
- Fixed by this spec: n/a because this body is a newly authored SCM issue.
- Not fixed: n/a because no defect is asserted by this issue body.
`;
    assertAuthoringClean(structuredBody, { allowedCodes: [], allowedWarnings: [] });
    return structuredBody;
  }

  // Spec 00139 AC1: the tracker list's one canonical home at preparation
  // time is the Acceptance sketch. Strip the body's own acceptance section
  // from the embedded Description so the list is not duplicated there; when
  // no explicit criteria were supplied, lift the section's items into the
  // sketch with the shared extractor instead of losing them with the strip.
  const rawDescription = description || `Implementation and lifecycle specification for ${title}.`;
  const embeddedDescription = stripTrackerAcSection(rawDescription);
  const explicitSketch = sketchItems(acceptanceCriteria);
  const sketchSource = explicitSketch.length > 0 || !hasTrackerAcSection(rawDescription)
    ? explicitSketch
    : sketchItems(extractAcceptanceCriteria(rawDescription));
  const sketchLines = sketchSource.map((item) => `- ${item}`);

  const priorWorkSweep = isTracker
    ? `\n### Prior Work Sweep\n\nReviewed existing workspace implementations and tracker references prior to specification formulation.\n`
    : '';

  // Spec 00105 AC1: imported specs scaffold the Invariants & Edge Cases
  // section with a prompt per topic. The scaffold sentinel lets authoring
  // validation flag a section that still holds only untouched prompts
  // (CR-002) instead of treating the prompt wording as filled facts.
  // Spec 00105 AC5: retro hints lift verbatim into the section, after the
  // per-topic prompts, so hint-free imports keep the AC1 template unchanged.
  const retroHintLines = [
    ...hintLines(invariantsTouched, 'Invariants touched (retro hint)'),
    ...hintLines(knownConsumers, 'Known consumers (retro hint)')
  ];
  const invariantsSection = isTracker
    ? `
## Invariants & Edge Cases

<!-- sdw-spec-import-scaffold: replace each prompt below with filled facts, or state n/a because <reason> -->
- Producers: name every known producer of each touched field, symbol, or state file (including other skills), or state \`n/a because ...\` when none applies.
- Consumers: name every known consumer of each touched field, symbol, or state file (including other skills), or state \`n/a because ...\` when none applies.
- Ordering keys: name the ordering keys selection logic depends on (timestamps, mtimes, sequence fields) and how ties or stale values are handled, or state \`n/a because ...\`.
- Legacy data: describe legacy on-disk data written before this change and how it is read or handled, or state \`n/a because ...\`.
- Multi-attempt and failure-after-success sequences: describe multi-attempt sequences, failure after success/completion, and read-only inputs, or state \`n/a because ...\`.
${retroHintLines.length > 0 ? retroHintLines.join('\n') + '\n' : ''}`
    : '';

  // Spec 00051 AC2: an imported specification names its source item in Notes.
  const importNote = id !== null && source && source !== 'local'
    ? `- Imported from ${source} as item #${id}.\n`
    : '';

  // Spec 00080 AC1, AC2, AC3: imported items persist the coordinates the closing
  // reference needs. The keys sit immediately after `source` because
  // resolveIssueLink() and getSpecTitle() read only the first 25 lines.
  const sourceLines = [`source: ${source}`];
  if (sourceIssue !== null && sourceIssue !== undefined && sourceIssue !== '') sourceLines.push(`sourceIssue: ${sourceIssue}`);
  if (sourceRepo) sourceLines.push(`sourceRepo: ${sourceRepo}`);
  if (sourceOrg) sourceLines.push(`sourceOrg: ${sourceOrg}`);
  if (sourceProject) sourceLines.push(`sourceProject: ${sourceProject}`);
  if (sourceUrl) sourceLines.push(`sourceUrl: ${sourceUrl}`);

  const sketchBody = `---
id: ${id !== null ? JSON.stringify(id) : 'null'}
slug: ${slug}
title: ${JSON.stringify(title)}
${sourceLines.join('\n')}
type: ${type}
status: draft
specDate: ${specDate}
---

# ${title}

Goal: Deliver ${title} as described in this specification.
Why: ${title} needs a clear specification that a reviewer can decide on quickly.
User-visible change: Reviewers read the human prose first; implementers follow the Implementation Plan below.
Scope: The work described in ## Description and the Implementation Plan steps below.
Out of scope: topics outside ${slug}.
Human-owned decisions: Confirm the scope boundaries and any open questions marked for a human decision below.

## Description

${embeddedDescription || `Implementation and lifecycle specification for ${title}.`}

### Design Intent

Establish deterministic architectural standards, test criteria, and automated verification boundaries for ${title}.

${PLAN_HEADING}
${priorWorkSweep}
### Steps

1. Author the Area 1 prose and Area 2 brief from the Acceptance sketch below, keeping normative criteria only in Area 2.
   Done when: \`node skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring <spec>\` passes after refine authoring.
2. Replace the Acceptance sketch with EARS criteria under ## Acceptance Criteria.
   Done when: authoring validation passes with the authored criteria in place.

Exact files and symbols: skills/sdw-spec/scripts/validate_spec.cjs \`validate()\`, skills/sdw-spec/scripts/spec_creator.cjs \`synthesizeCanonicalSpec()\`, skills/sdw-spec/references/spec_standard.md section 3.

Invariants & Edge Cases: cover producers, consumers, ordering keys, legacy data, and multi-attempt sequences in the sections below, or state n/a because <reason> where a topic does not apply.
Negative scenarios: cover failing and rejected cases under ## Validation & Observation Notes below.
Validation commands:

- \`node skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring <spec>\`

## Acceptance sketch

${sketchLines.length > 0 ? sketchLines.join('\n') + '\n' : ''}
## Acceptance Criteria
${invariantsSection}
## Notes

${importNote}- All helper scripts and tooling anchors must use Node.js CommonJS (.cjs) using standard library modules only.
- Adhere strictly to the 3-Tier skill authoring standard and EARS acceptance criteria conventions.

## Out of Scope

| Feature | Reason |
|---------|--------|
| Unrelated architecture refactoring | Scope is strictly bounded to the requirements of ${slug} |

## Assumptions & Open Questions

| Assumption | Chosen default | Rationale | Confirmed |
|------------|----------------|-----------|-----------|
| Workspace directory standards | Follow canonical .sdw workspace guidelines | Consistent developer ergonomics across projects | y |

## Definition of Ready (DoR)

| Readiness Item | Requirement | Verification Method |
|----------------|-------------|---------------------|
| Specification schema | YAML frontmatter and EARS acceptance criteria valid | Run validate_spec.cjs in authoring mode |
| Directory layout | Target workspace directories exist and are writable | File system check |

## Validation & Observation Notes

### Telemetry & Observable Signals

- Deterministic command execution logs and structured console progress reports.
- Non-zero exit codes returned upon validation or verification failures.

### Negative & Failing Test Scenarios

- Input rejection test case: the system must reject invalid inputs or malformed options with descriptive error messages.

## Memory Reconciliation

- Consulted: name the memory traps consulted while authoring this specification, or state \`n/a because <reason>\` when none applies.
- Fixed by this spec: name each consulted trap this specification fixes and will forget at delivery on run evidence, or state \`n/a because <reason>\` when none applies.
- Not fixed: name each consulted trap this specification does not fix, or state \`n/a because <reason>\` when none applies.
`;
  const allowedCodes = isTracker ? SCAFFOLD_PENDING_AUTHORING_CODES : SCAFFOLD_PENDING_AUTHORING_CODES;
  const allowedWarnings = isTracker ? SCAFFOLD_ALLOWED_WARNINGS : [];
  assertAuthoringClean(sketchBody, { allowedCodes, allowedWarnings });
  return sketchBody;
}

function createNewSpec(inputText, options = {}) {
  const { specsDir } = resolvePaths(options.root);
  if (!fs.existsSync(specsDir)) {
    fs.mkdirSync(specsDir, { recursive: true });
  }

  const prefix = getNextPrefix(specsDir);
  const text = String(inputText || options.text || '').trim();
  if (!text) {
    throw new Error('Input text or requirements description is required to create a new specification.');
  }

  // Derive title from options or first line of text
  const firstLine = text.split('\n')[0].replace(/^#+\s*/, '').trim();
  const title = options.title || firstLine || `Feature ${prefix}`;
  const rawSlug = options.slug || slugify(title);
  const slug = `${prefix}-${rawSlug.replace(/^\d{5}-/, '')}`;

  // Extract raw list items if present. Markers are stripped later, in one
  // place, by sketchItems (shared with the import surface).
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const bullets = lines.filter(l => /^[-*+]\s+/.test(l) || /^\d+[.)]\s+/.test(l) || /^AC\d+:\s*/i.test(l));

  const criteria = bullets.length > 0 ? bullets : [firstLine];

  const specType = options.type ? String(options.type).trim().toLowerCase() : DEFAULT_TYPE;
  if (options.type && !SPEC_TYPES.includes(specType)) {
    throw new Error(`Unrecognized specification type "${options.type}". Allowed types: ${SPEC_TYPES.join(', ')}.`);
  }

  const specContent = synthesizeCanonicalSpec({
    id: null,
    slug,
    title,
    source: 'local',
    type: specType,
    description: text,
    acceptanceCriteria: criteria,
    isTracker: false
  });

  const targetFile = path.join(specsDir, `${slug}.md`);
  if (fs.existsSync(targetFile) && !options.force) {
    throw new Error(`Specification file already exists at ${targetFile}. Use --force to overwrite.`);
  }

  fs.writeFileSync(targetFile, specContent, 'utf8');

  // Register in index.specs.md (AC12). Spec 00131: a prepared draft carries
  // no authored criteria yet, so it registers FAIL; PASS is earned only
  // after refine authoring passes authoring validation (see spec_sync).
  registerSpec({
    prefix,
    slug,
    title,
    type: specType,
    status: 'pending',
    source: 'local',
    specDate: new Date().toISOString().slice(0, 10),
    validation: 'FAIL'
  }, options);

  return {
    filePath: targetFile,
    prefix,
    slug,
    title,
    type: specType,
    content: specContent
  };
}

function areaReplacementBody(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${label} rewrite requires a non-empty string body.`);
  }
  return value.trim();
}

// Replace only the plan-area body (everything after ## Implementation Plan).
// The prefix through the H1 and the plan heading is preserved byte for byte.
function replaceArea2Body(content, area2Body) {
  const text = String(content || '').replace(/\r\n?/g, '\n');
  const split = splitCanonical(text);
  if (split.planOffset < 0) {
    throw new Error(`plan-area rewrite requires a specification with the exact heading "${PLAN_HEADING}".`);
  }
  const body = areaReplacementBody(area2Body, 'plan-area');
  return `${text.slice(0, split.planOffset + PLAN_HEADING.length)}\n\n${body}\n`;
}

// Replace only the human prose body (between the H1 title and the plan
// heading). The H1 and the plan heading onward are preserved byte for byte.
function replaceArea1Body(content, area1Body) {
  const text = String(content || '').replace(/\r\n?/g, '\n');
  const split = splitCanonical(text);
  if (!split.h1 || split.planOffset < 0 || split.planOffset < split.h1.endOffset) {
    throw new Error(`human-area rewrite requires an H1 title followed by the exact heading "${PLAN_HEADING}".`);
  }
  const body = areaReplacementBody(area1Body, 'human-area');
  return `${text.slice(0, split.h1.endOffset)}\n\n${body}\n\n${text.slice(split.planOffset)}`;
}

// Apply the explicit area replacement options in composition order. Throws
// before any file is written on invalid input.
function applyRevisionAreaOptions(content, options = {}) {
  let next = String(content || '');
  if (options.area1 !== undefined) next = replaceArea1Body(next, options.area1);
  if (options.area2 !== undefined) next = replaceArea2Body(next, options.area2);
  return next;
}

// Write a new versioned revision (`000NN-vNN-slug.md`) for an existing spec.
// The original file (and all prior revisions) stay untouched on disk; the
// registry row is repointed at the new latest file. With `force`, the latest
// file is overwritten in place instead of writing a new revision.
function createSpecRevision(key, options = {}) {
  const { specsDir } = resolvePaths(options.root);
  const group = findSpecGroupFiles(specsDir, key);
  if (!group) {
    throw new Error(`Specification not found for "${key}". No matching spec file on disk.`);
  }
  const latest = group.files[group.files.length - 1];

  if (options.force) {
    if (options.area1 !== undefined || options.area2 !== undefined) {
      const current = fs.readFileSync(latest.fullPath, 'utf8');
      fs.writeFileSync(latest.fullPath, applyRevisionAreaOptions(current, options), 'utf8');
    }
    let validation = 'PASS';
    try {
      validation = validateFile(latest.fullPath, { mode: 'authoring' }).ok ? 'PASS' : 'FAIL';
    } catch (e) {
      validation = 'FAIL';
    }
    // An in-place overwrite must refresh only the validation state and the
    // latest-file pointer. Lifecycle and descriptive fields (title, status,
    // source, specDate, archivalDate) belong to the registry row and are
    // carried over untouched, otherwise `--force` would silently reset a
    // completed row to pending and replace its title with the slug.
    const { entries } = readIndex(options);
    const existing = entries.find(e => e.prefix === group.prefix || e.slug === latest.slug) || {};
    const preserved = {};
    for (const key of ['title', 'status', 'source', 'specDate', 'archivalDate']) {
      if (existing[key] !== undefined && existing[key] !== null && existing[key] !== '') {
        preserved[key] = existing[key];
      }
    }
    registerSpec({
      prefix: group.prefix,
      slug: latest.slug,
      ...preserved,
      validation
    }, options);
    return {
      filePath: latest.fullPath,
      prefix: group.prefix,
      slug: latest.slug,
      version: latest.version,
      overwritten: true
    };
  }

  const nextVersion = latest.version + 1;
  const newFilename = versionedFilename(group.prefix, nextVersion, group.baseSlug);
  const newSlug = newFilename.replace(/\.md$/, '');
  const targetFile = path.join(specsDir, newFilename);
  if (fs.existsSync(targetFile)) {
    throw new Error(`Revision file already exists at ${targetFile}.`);
  }

  const latestContent = fs.readFileSync(latest.fullPath, 'utf8');
  // Repoint the copied frontmatter at the new versioned slug so the index
  // and validators resolve this file as the latest revision.
  const revisedContent = latestContent.replace(
    /^---\s*\n([\s\S]*?)\n---\s*\n?/,
    (block, fmBody) => {
      const nextBody = /^slug:\s*.*$/m.test(fmBody)
        ? fmBody.replace(/^slug:\s*.*$/m, `slug: ${newSlug}`)
        : `slug: ${newSlug}\n${fmBody}`;
      return `---\n${nextBody}\n---\n`;
    }
  );
  const nextContent = applyRevisionAreaOptions(revisedContent, options);
  fs.writeFileSync(targetFile, nextContent, 'utf8');

  const fm = parseFrontmatter(nextContent);
  let validation = 'PASS';
  try {
    validation = validateFile(targetFile, { mode: 'authoring' }).ok ? 'PASS' : 'FAIL';
  } catch (e) {
    validation = 'FAIL';
  }

  // Preserve the lifecycle status already recorded for this spec group.
  let status = 'pending';
  try {
    const { entries } = readIndex(options);
    const existing = entries.find(e => e.slug === latest.slug || e.prefix === group.prefix);
    if (existing && existing.status) status = existing.status;
  } catch (e) {}

  registerSpec({
    prefix: group.prefix,
    slug: newSlug,
    title: fm.title || newSlug,
    status,
    source: fm.source || 'local',
    specDate: fm.specDate || new Date().toISOString().slice(0, 10),
    validation
  }, options);

  return {
    filePath: targetFile,
    prefix: group.prefix,
    slug: newSlug,
    title: fm.title || newSlug,
    version: nextVersion,
    baseSlug: group.baseSlug,
    previousFile: latest.fullPath,
    overwritten: false
  };
}

// Spec 00172 AC1/AC2 (remediation): remote-only SCM issue creation goes
// through this single shared path. The body is the existing two-layer spec
// format (no new issue template): either the caller supplies an authored
// dual-layer body verbatim, or structured caller content (Part 1 narrative
// fields, ordered steps, EARS acceptance criteria, invariants, negative
// scenarios, validation commands) is rendered by synthesizeCanonicalSpec().
// Both paths are validated in authoring mode before any provider call, so
// malformed/partial area markers and incomplete structured input fail
// closed with the existing dual-layer codes (area-malformed, area-missing,
// area1-content, area2-acceptance-criteria, acceptance-criteria, ...).
// Nothing is written locally: no spec file, registry row, or run state.
function remoteIssueSource(options) {
  const raw = String(
    options.source
    || (typeof options.provider === 'string' ? options.provider : '')
    || (typeof options.scmProvider === 'string' ? options.scmProvider : '')
    || 'github'
  ).trim().toLowerCase();
  if (raw === 'gh' || raw === 'github') return 'github';
  if (['ado', 'az', 'azure-devops', 'azure_devops'].includes(raw)) return 'azure-devops';
  if (raw === 'local') return 'local';
  return raw;
}

function listSectionValue(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    return value.split('\n').map((l) => l.trim()).filter(Boolean);
  }
  if (Array.isArray(value)) {
    const out = [];
    for (const entry of value) {
      if (entry === null || entry === undefined) continue;
      for (const line of String(entry).split('\n')) {
        const t = line.trim().replace(/^[-*+]\s+/, '');
        if (t) out.push(t);
      }
    }
    return out;
  }
  return [String(value).trim()].filter(Boolean);
}

function bulletLines(items) {
  return (items || []).map((item) => `- ${item}`);
}

function normalizeRemoteSteps(value) {
  if (value === undefined || value === null) {
    return [
      {
        text: 'Render the issue body through the shared two-layer scaffold in spec_creator.cjs.',
        doneWhen: 'both pinned area headings are present in order and authoring validation passes.',
      },
      {
        text: 'Validate the rendered body in authoring mode before any remote create call.',
        doneWhen: 'a malformed or partial body is refused, and a complete body passes authoring validation.',
      },
    ];
  }
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    if (entry && typeof entry === 'object') {
      const text = String(entry.text || entry.step || entry.description || entry.title || '').trim()
        .replace(/^[-*+]\s+/, '').replace(/^\d+[.)]\s+/, '');
      const doneRaw = String(entry.doneWhen || entry.done_when || entry.gate || entry.done || '').trim()
        .replace(/^Done when:\s*/i, '');
      if (text) out.push({ text, doneWhen: doneRaw || 'authoring validation passes on the rendered issue body.' });
    } else if (entry !== null && entry !== undefined) {
      const text = String(entry).trim().replace(/^[-*+]\s+/, '').replace(/^\d+[.)]\s+/, '');
      if (text) out.push({ text, doneWhen: 'authoring validation passes on the rendered issue body.' });
    }
  }
  return out;
}

function assertValidDualLayerIssueBody(body) {
  const errors = [];
  const seen = new Set();
  const push = (e) => {
    const key = `${e.code}:${e.message}`;
    if (!seen.has(key)) { seen.add(key); errors.push(e); }
  };
  const dual = dualLayerFindings(body, 'authoring');
  dual.errors.forEach(push);
  // Full authoring validation applies when the body carries spec frontmatter
  // (the scaffolded/authored spec shape); a bare issue body is gated by the
  // structural canonical findings above, which carry the same codes.
  if (/^---[ \t]*\r?\n/.test(String(body || '').trimStart())) {
    validate(body, { mode: 'authoring' }).errors.forEach(push);
  }
  if (errors.length > 0) {
    const codes = [...new Set(errors.map((e) => e.code))].join(', ');
    throw new Error(`SCM issue creation refused before provider call [${codes}]: ${errors.map((e) => e.message).join(' ')}`);
  }
}

// Spec 00172 line 107 (CR-003/CR-004): when a remote item is created but its
// URL reporting fails, a retry for the identical title+body must return the
// recorded normalized item instead of creating a duplicate. Records are keyed
// by provider + title + body (so one provider never reuses another provider's
// item) and carry createdAt. CR-002 (round 9): a COMPLETED record is reused
// only briefly (24h) and reports created:false/reused:true, so a deliberate
// re-request shortly afterwards is not reported as a new creation; after
// expiry a fresh create proceeds and overwrites it. A PENDING record keeps
// the 30-day reconcile retention: it is written before the provider call so
// an unparsed create can be reconciled by a title-scoped all-states query
// instead of duplicating on retry. Records live only under
// {stateDir}/scm-created (runtime state), never under specsDir or the registry.
const REMOTE_ISSUE_RECORD_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const REMOTE_ISSUE_COMPLETED_TTL_MS = 24 * 60 * 60 * 1000;

function normalizeRemoteProviderLabel(value) {
  const raw = String(value || 'custom').trim().toLowerCase();
  if (raw === 'gh' || raw === 'github') return 'github';
  if (raw === 'ado' || raw === 'az' || raw === 'azure-devops' || raw === 'azure_devops') return 'ado';
  return raw || 'custom';
}

function remoteIssueRecordPath(stateDir, providerLabel, title, body) {
  const key = crypto.createHash('sha256').update(`${providerLabel}\n${title}\n${body}`).digest('hex');
  return path.join(stateDir, 'scm-created', `${key}.json`);
}

function readRecordedRemoteIssue(recordPath, providerLabel, title, body, now = Date.now()) {
  try {
    if (!fs.existsSync(recordPath)) return null;
    const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    if (!record || record.title !== title || record.body !== body) return null;
    if (normalizeRemoteProviderLabel(record.provider) !== providerLabel) return null;
    const createdAt = Date.parse(record.createdAt || '');
    if (!Number.isFinite(createdAt)) return null;
    const ttlMs = record.status === 'pending' ? REMOTE_ISSUE_RECORD_TTL_MS : REMOTE_ISSUE_COMPLETED_TTL_MS;
    if (now - createdAt > ttlMs) return null;
    return record;
  } catch (e) {
    return null;
  }
}

function writeRecordedRemoteIssue(recordPath, record) {
  fs.mkdirSync(path.dirname(recordPath), { recursive: true });
  fs.writeFileSync(recordPath, JSON.stringify(record, null, 2), 'utf8');
}

function removeRecordedRemoteIssue(recordPath) {
  const recordDir = path.dirname(recordPath);
  try { fs.unlinkSync(recordPath); } catch (e) {}
  try {
    if (fs.existsSync(recordDir) && fs.readdirSync(recordDir).length === 0) fs.rmdirSync(recordDir);
  } catch (e) {}
}

function recordedItemFromRecord(record, fallbackTitle) {
  if (!record || record.status === 'pending') return null;
  if (record.id === undefined || record.id === null || record.id === '') return null;
  return {
    id: String(record.id),
    title: record.itemTitle || record.title || fallbackTitle,
    url: record.url || '',
    state: record.state || ''
  };
}

function finalizeRecordedRemoteIssue(recordPath, baseRecord, providerLabel, title, body, item) {
  writeRecordedRemoteIssue(recordPath, {
    version: 2,
    provider: providerLabel,
    title,
    body,
    status: 'created',
    itemTitle: item.title || title,
    id: String(item.id),
    url: item.url || '',
    state: item.state || '',
    createdAt: new Date().toISOString()
  });
}

// CR-001 (round 9): a provider query counts as a complete title-scoped
// all-states search only when the provider declares that capability
// (supportsTitleScopedQuery) or is the GitHub provider, whose
// queryWorkItems threads title+state into `gh issue list --search
// 'in:title "<title>"' --state all`. A plain newest-100 listing that never
// mentions the title can never prove absence: a closed or older created
// item would be missed and a retry would duplicate it.
function providerSupportsTitleScopedQuery(provider) {
  if (!provider) return false;
  if (provider.supportsTitleScopedQuery === true || provider.titleScopedQuery === true) return true;
  if (typeof provider.supportsTitleScopedQuery === 'function') {
    try { return provider.supportsTitleScopedQuery() === true; } catch (e) { return false; }
  }
  return Boolean(provider.constructor && provider.constructor.name === 'GitHubProvider');
}

// Reconcile a pending (or unparsed) create by querying the provider for the
// exact title across ALL states. Adoption requires BOTH an exact title and an
// exact body match: a title-only match with a different body is someone else's
// item and must never be adopted or reported as ours. `provenAbsent` is true
// only when a completed title-scoped all-states search returns zero
// exact-title candidates (no title-only ambiguity); query errors, an unscoped
// provider, or title-only candidates with other bodies keep the pending record
// so a retry reports outcome unknown instead of creating a duplicate.
// Among exact-title body matches, choose the newest item.
async function recoverRemoteIssueByTitle(provider, title, body) {
  if (!provider || typeof provider.queryWorkItems !== 'function') {
    return { found: null, provenAbsent: false };
  }
  let items;
  try {
    items = await provider.queryWorkItems({
      title,
      body: String(body),
      state: 'all',
      search: `in:title "${title}"`,
      titleScoped: true,
      limit: 100
    });
  } catch (err) {
    return { found: null, provenAbsent: false, error: err };
  }
  if (!Array.isArray(items)) return { found: null, provenAbsent: false };
  const titleMatches = items.filter((item) => item && String(item.title || '') === title);
  if (titleMatches.length === 0) {
    return { found: null, provenAbsent: providerSupportsTitleScopedQuery(provider) };
  }
  const matchesBody = (item) => {
    const candidate = item.description !== undefined ? item.description : item.body;
    if (typeof candidate !== 'string') return false;
    return candidate === String(body) || candidate.trim() === String(body || '').trim();
  };
  const newestFirst = (a, b) => {
    const timeOf = (item) => {
      const parsed = Date.parse(item.createdAt || item.created_at || item.updatedAt || item.updated_at || '');
      if (Number.isFinite(parsed)) return parsed;
      const numericId = Number(item.id);
      return Number.isFinite(numericId) ? numericId : 0;
    };
    return timeOf(b) - timeOf(a);
  };
  const bodyMatches = titleMatches.filter(matchesBody);
  // Title-only candidates with another body neither prove absence nor belong
  // to this request; keep the pending record (outcome unknown).
  if (bodyMatches.length === 0) return { found: null, provenAbsent: false };
  const chosen = bodyMatches.slice().sort(newestFirst)
    .find((item) => item.id !== undefined && item.id !== null && String(item.id) !== '');
  if (!chosen) return { found: null, provenAbsent: false };
  return {
    found: {
      id: String(chosen.id),
      title: chosen.title || title,
      url: chosen.url || '',
      state: chosen.state || ''
    },
    provenAbsent: false
  };
}

// Spec 00185: the body-file create path has no explicit title; the first H1
// line of the body is the real subject. Only an H1 qualifies (a deeper heading
// is not promoted), and its text is trimmed.
function deriveTitleFromBody(body) {
  if (typeof body !== 'string') return null;
  const h1 = body.match(/^#\s+(.+)$/m);
  if (!h1) return null;
  const derived = String(h1[1]).replace(/\s+/g, ' ').trim();
  return derived || null;
}

async function createRemoteIssue(options = {}) {
  const explicitTitle = String(options.title || '').replace(/\s+/g, ' ').trim();
  const derivedTitle = explicitTitle || deriveTitleFromBody(options.body);
  const title = String(derivedTitle || 'SCM issue').replace(/\s+/g, ' ').trim() || 'SCM issue';
  let body = (typeof options.body === 'string' && options.body.trim()) ? options.body : null;
  if (!body) {
    body = synthesizeCanonicalSpec({
      ...options,
      remoteIssue: true,
      slug: options.slug || slugify(title),
    });
  }

  // Fail closed before any remote call (AC2); validation is read-only.
  assertValidDualLayerIssueBody(body);

  const { root, stateDir } = resolvePaths(options.root);

  let provider = null;
  let providerLabel = typeof options.provider === 'string'
    ? options.provider
    : (typeof options.scmProvider === 'string' ? options.scmProvider : 'custom');
  for (const candidate of [options.scmProvider, options.provider]) {
    if (candidate && typeof candidate === 'object' && typeof candidate.createWorkItem === 'function') {
      provider = candidate;
      break;
    }
  }
  if (!provider) {
    let config = options.config;
    if (!config) {
      const cfgPath = path.join(root, '.sdw', 'config.json');
      if (fs.existsSync(cfgPath)) {
        try { config = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (e) {}
      }
    }
    const explicit = typeof options.provider === 'string' ? options.provider
      : (typeof options.scmProvider === 'string' ? options.scmProvider : undefined);
    const resolution = resolveScmProvider({ config, explicit });
    if (resolution.disabled || resolution.provider === 'none') {
      throw new Error('SCM issue creation refused: unsupported provider "none" - set scmProvider to "github" or "ado" in .sdw/config.json or pass --provider <github|ado>.');
    }
    const capability = checkScmCapability(resolution.provider, options);
    if (!capability.installed) {
      throw new Error(`SCM issue creation refused: Provider CLI "${capability.bin}" is not installed or not found on PATH. Please install "${capability.bin}" to enable ${resolution.provider} issue creation.`);
    }
    if (!capability.authenticated) {
      throw new Error(`SCM issue creation refused: Provider CLI "${capability.bin}" is not authenticated. Detail: ${capability.error}`);
    }
    providerLabel = resolution.provider;
    provider = createScmProvider(resolution.provider, options);
  }
  if (!provider || typeof provider.createWorkItem !== 'function') {
    throw new Error('SCM issue creation refused: unsupported provider - the resolved provider does not implement createWorkItem.');
  }

  providerLabel = normalizeRemoteProviderLabel(providerLabel);
  const recordPath = remoteIssueRecordPath(stateDir, providerLabel, title, body);
  const recorded = readRecordedRemoteIssue(recordPath, providerLabel, title, body);
  if (recorded) {
    const recordedItem = recordedItemFromRecord(recorded, title);
    if (recordedItem) {
      return { ...recordedItem, body, created: false, reused: true };
    }
    if (recorded.status === 'pending') {
      const recovery = await recoverRemoteIssueByTitle(provider, title, body);
      if (recovery.found) {
        finalizeRecordedRemoteIssue(recordPath, recorded, providerLabel, title, body, recovery.found);
        return { ...recovery.found, body, created: false, reused: true };
      }
      if (!recovery.provenAbsent) {
        throw new Error(`SCM issue creation outcome unknown: a pending create record exists for "${title}" and recovery could not prove the item is absent; retry reconciles by querying the provider before creating.`);
      }
    }
  }

  const createOptions = { title, body };
  if (options.labels !== undefined) createOptions.labels = options.labels;
  if (options.label !== undefined) createOptions.label = options.label;
  if (options.type !== undefined) createOptions.type = options.type;
  // Pending record before the provider call: if the item is created but the
  // provider output is unparseable, a retry reconciles instead of duplicating.
  const pendingRecord = {
    version: 2,
    provider: providerLabel,
    title,
    body,
    status: 'pending',
    createdAt: new Date().toISOString()
  };
  writeRecordedRemoteIssue(recordPath, pendingRecord);
  let created;
  try {
    created = await provider.createWorkItem(createOptions);
  } catch (err) {
    // An explicit provider failure proves no item was created; drop pending.
    removeRecordedRemoteIssue(recordPath);
    throw err;
  }
  let normalized = null;
  let recoveredExisting = false;
  if (created && created.id !== undefined && created.id !== null && created.id !== '') {
    normalized = {
      id: String(created.id),
      title: created.title || title,
      url: created.url || '',
      state: created.state || ''
    };
  } else {
    const recovery = await recoverRemoteIssueByTitle(provider, title, body);
    if (recovery.found) {
      normalized = recovery.found;
      // Recovered by query: the item may pre-exist (for example a closed
      // same-title issue), so never report it as freshly created.
      recoveredExisting = true;
    } else {
      // Keep the pending record; retry queries before any further create.
      throw new Error(`SCM issue creation outcome unknown: provider returned no parseable item id or URL for "${title}"; a pending record is kept and retry reconciles by querying the provider before creating.`);
    }
  }
  // Persist the finalized dedupe record before returning/reporting the item.
  finalizeRecordedRemoteIssue(recordPath, pendingRecord, providerLabel, title, body, normalized);
  return { ...normalized, body, created: !recoveredExisting, reused: recoveredExisting };
}

function stripLeadingFrontmatter(text) {
  const value = String(text || '');
  const match = value.match(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n?/);
  return match ? value.slice(match[0].length) : value;
}

function isPreservableDualLayerBody(text) {
  const split = splitCanonical(text);
  return Boolean(split.h1 && split.planOffset >= split.h1.endOffset);
}

// Spec 00172 AC3: an already-dual-layer issue body imports verbatim behind
// only the normal import envelope (frontmatter; the registry row is added by
// importRemoteSpec as usual), preserving the Part 1 narrative and the Part 2
// acceptance criteria count, order, and wording.
function dualLayerImportContent(item, { slug, title, providerName, options = {} }) {
  const source = item.source || providerName;
  const sourceLines = [`source: ${source}`];
  if (/^\d+$/.test(String(item.id))) sourceLines.push(`sourceIssue: ${String(item.id)}`);
  if (item.repo) sourceLines.push(`sourceRepo: ${item.repo}`);
  if (item.org) sourceLines.push(`sourceOrg: ${item.org}`);
  if (item.project) sourceLines.push(`sourceProject: ${item.project}`);
  if (item.url) sourceLines.push(`sourceUrl: ${item.url}`);
  const envelope = `---\nid: ${JSON.stringify(String(item.id))}\nslug: ${slug}\ntitle: ${JSON.stringify(title)}\n${sourceLines.join('\n')}\ntype: ${options.type || 'feature'}\nstatus: draft\nspecDate: ${options.specDate || new Date().toISOString().slice(0, 10)}\n---\n`;
  const bodyText = stripLeadingFrontmatter(item.description || '').replace(/^\n+/, '');
  return `${envelope}\n${bodyText}${bodyText.endsWith('\n') ? '' : '\n'}`;
}

async function importRemoteSpec(options = {}) {
  const { root, specsDir } = resolvePaths(options.root);
  if (!fs.existsSync(specsDir)) {
    fs.mkdirSync(specsDir, { recursive: true });
  }

  const itemId = options.id;
  if (!itemId) {
    throw new Error('Item identifier (--id <itemId>) is required for import.');
  }

  // Load project config if not supplied
  let config = options.config;
  if (!config) {
    const cfgPath = path.join(root, '.sdw', 'config.json');
    if (fs.existsSync(cfgPath)) {
      try {
        config = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      } catch (e) {}
    }
  }

  // Resolve provider from explicit argument or config (AC7, AC8, AC9)
  const resolution = resolveScmProvider({ config, explicit: options.provider });
  if (resolution.disabled || resolution.provider === 'none') {
    throw new Error('SCM import disabled: set scmProvider to "github" or "ado" in .sdw/config.json or pass --provider <github|ado>.');
  }

  const providerName = resolution.provider;

  // Check capability: CLI must be installed and authenticated (AC10, AC11)
  if (!options.scmProvider) {
    const capability = checkScmCapability(providerName, options);
    if (!capability.installed) {
      throw new Error(`SCM Import Failed: Provider CLI "${capability.bin}" is not installed or not found on PATH. Please install "${capability.bin}" to enable ${providerName} imports.`);
    }
    if (!capability.authenticated) {
      throw new Error(`SCM Import Failed: Provider CLI "${capability.bin}" is not authenticated. Detail: ${capability.error}`);
    }
  }

  const provider = options.scmProvider || createScmProvider(providerName, options);

  // Retrieve remote work item using SCM provider contract (AC14, AC16)
  let item;
  try {
    item = await provider.fetchWorkItem(itemId);
  } catch (err) {
    throw new Error(`SCM Import Failed: Unable to retrieve work item #${itemId} from ${providerName}. Detail: ${err.message}`);
  }

  if (!item || !item.id) {
    throw new Error(`SCM Import Failed: Provider returned empty or invalid data for item #${itemId}.`);
  }

  // Check if a spec already exists for this remote work item (AC17).
  // Only frontmatter counts, and only when its source matches this provider:
  // local specs carry sequential string ids (e.g. id: "47" on a 00047-... file)
  // that must not collide with tracker item numbers from the provider.
  const existingFiles = fs.readdirSync(specsDir).filter(f => f.endsWith('.md') && f !== 'index.specs.md');
  for (const f of existingFiles) {
    const fullPath = path.join(specsDir, f);
    const content = fs.readFileSync(fullPath, 'utf8');
    const fmMatch = content.match(/^---\s*\n([\s\S]*?)\n---/);
    if (!fmMatch) continue;
    const idMatch = fmMatch[1].match(/^id:\s*(["']?[^"'\r\n]+["']?)\s*$/m);
    const sourceMatch = fmMatch[1].match(/^source:\s*(\S+)\s*$/m);
    if (!idMatch) continue;
    const existingId = idMatch[1].replace(/['"]/g, '').trim();
    const existingSource = sourceMatch ? sourceMatch[1].replace(/['"]/g, '').trim() : null;
    if (existingId === String(item.id) && existingSource === providerName) {
      if (!options.force) {
        throw new Error(`Specification for remote work item #${item.id} already exists on disk (${f}). Overwrite rejected without --force.`);
      }
    }
  }

  const prefix = getNextPrefix(specsDir);
  const title = options.title || item.title || `Work Item ${item.id}`;
  const cleanTitleSlug = slugify(item.title || `us-${item.id}`);
  const slug = `${prefix}-us-${item.id}-${cleanTitleSlug}`.slice(0, 45).replace(/-+$/, '');

  // Spec 00131: no checklist on the source means an empty sketch, never a
  // fabricated default criterion.
  const acceptanceCriteria = Array.isArray(item.acceptanceCriteria) ? item.acceptanceCriteria : [];

  // Spec 00105 AC5: lift retro hints from the retro candidate, the fetched
  // work item, or explicit import options, whichever source carries them.
  const dedupeHints = (...sources) => [...new Set(
    sources.flatMap((value) => (Array.isArray(value) ? value : []))
      .filter((entry) => typeof entry === 'string' && entry.trim() !== '')
      .map((entry) => entry.trim())
  )];
  const candidateHints = (options.candidate && typeof options.candidate === 'object') ? options.candidate : {};
  const invariantsTouched = dedupeHints(candidateHints.invariantsTouched, item.invariantsTouched, options.invariantsTouched);
  const knownConsumers = dedupeHints(candidateHints.knownConsumers, item.knownConsumers, options.knownConsumers);

  // Spec 00172 AC3: an authored dual-layer body is preserved verbatim behind
  // the import envelope; every other body keeps the existing scaffold path.
  const preservedDualLayer = isPreservableDualLayerBody(item.description);
  const specContent = preservedDualLayer
    ? dualLayerImportContent(item, { slug, title, providerName, options })
    : synthesizeCanonicalSpec({
      id: String(item.id),
      slug,
      title,
      source: item.source,
      sourceIssue: /^\d+$/.test(String(item.id)) ? String(item.id) : null,
      sourceRepo: item.repo || null,
      sourceOrg: item.org || null,
      sourceProject: item.project || null,
      sourceUrl: item.url || null,
      description: item.description || `Imported remote item #${item.id} from ${item.source}.`,
      acceptanceCriteria,
      invariantsTouched,
      knownConsumers,
      isTracker: true
    });

  const targetFile = path.join(specsDir, `${slug}.md`);
  fs.writeFileSync(targetFile, specContent, 'utf8');

  // Register in index.specs.md (AC12). Spec 00131: a prepared draft carries
  // no authored criteria yet, so it registers FAIL; PASS is earned only
  // after refine authoring passes authoring validation (see spec_sync).
  // A preserved dual-layer body registers PASS only when it already passes
  // authoring validation; scaffolded drafts keep the FAIL-until-refined rule.
  let validation = 'FAIL';
  if (preservedDualLayer) {
    try { validation = validate(specContent, { mode: 'authoring' }).ok ? 'PASS' : 'FAIL'; } catch (e) {}
  }
  registerSpec({
    prefix,
    slug,
    title,
    status: 'pending',
    source: item.source,
    specDate: new Date().toISOString().slice(0, 10),
    validation
  }, options);

  return {
    filePath: targetFile,
    prefix,
    slug,
    title,
    item,
    content: specContent
  };
}

module.exports = {
  getNextPrefix,
  slugify,
  synthesizeCanonicalSpec,
  createNewSpec,
  createSpecRevision,
  replaceArea1Body,
  replaceArea2Body,
  applyRevisionAreaOptions,
  createRemoteIssue,
  createScmIssue: createRemoteIssue,
  authorRemoteIssue: createRemoteIssue,
  importRemoteSpec
};

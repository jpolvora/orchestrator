'use strict';

const fs = require('fs');
const path = require('path');
const { resolvePaths, registerSpec, readIndex, parseFrontmatter, findSpecGroupFiles, versionedFilename } = require('./spec_index.cjs');
const { createScmProvider, resolveScmProvider, checkScmCapability } = require('./scm_provider_contract.cjs');
const { validateFile, SPEC_TYPES, DEFAULT_TYPE, normalizeType } = require('./validate_spec.cjs');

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

// Spec 00105 AC5: retro invariant/consumer hints are optional arrays of
// non-empty strings; anything else contributes no hint lines.
function hintLines(value, label) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => typeof item === 'string' && item.trim() !== '')
    .map((item) => `- ${label}: ${item.trim()}`);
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

  const sketchLines = sketchItems(acceptanceCriteria).map((item) => `- ${item}`);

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

  return `---
id: ${id !== null ? JSON.stringify(id) : 'null'}
slug: ${slug}
title: ${JSON.stringify(title)}
${sourceLines.join('\n')}
type: ${type}
status: draft
specDate: ${specDate}
---

# Specification — ${title}

## Description

${description || `Implementation and lifecycle specification for ${title}.`}

### Design Intent

Establish deterministic architectural standards, test criteria, and automated verification boundaries for ${title}.
${priorWorkSweep}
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
`;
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
  fs.writeFileSync(targetFile, revisedContent, 'utf8');

  const fm = parseFrontmatter(revisedContent);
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

  const specContent = synthesizeCanonicalSpec({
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
  registerSpec({
    prefix,
    slug,
    title,
    status: 'pending',
    source: item.source,
    specDate: new Date().toISOString().slice(0, 10),
    validation: 'FAIL'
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
  importRemoteSpec
};

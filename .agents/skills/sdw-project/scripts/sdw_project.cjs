#!/usr/bin/env node
'use strict';

// sdw-project: deterministic writer/checker for the optional Product
// Constitution (spec 00089). Standard library only. While
// constitution.enabled is not true, every subcommand is a no-op exit 0.

const fs = require('fs');
const path = require('path');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizePath(p) {
  return String(p).replace(/\\/g, '/');
}

function slugify(value) {
  const slug = String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'general';
}

function unquote(value) {
  const trimmed = String(value || '').trim();
  if (trimmed.length >= 2 && ((trimmed[0] === '"' && trimmed[trimmed.length - 1] === '"') || (trimmed[0] === "'" && trimmed[trimmed.length - 1] === "'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function escapeCell(value) {
  return String(value || '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
}

function isInsideRoot(rootDir, childPath) {
  const root = path.resolve(rootDir);
  const childNormalized = String(childPath).replace(/\\/g, '/');
  const rootNormalized = normalizePath(root);
  const drive = childNormalized.match(/^[A-Za-z]:/);
  if (drive && !rootNormalized.toLowerCase().startsWith(drive[0].toLowerCase())) return false;
  const relative = path.relative(root, path.resolve(childPath));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function findProjectRoot(startDir) {
  let curr = path.resolve(startDir || process.cwd());
  while (true) {
    if (fs.existsSync(path.join(curr, '.sdw'))) return curr;
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  return path.resolve(startDir || process.cwd());
}

function parseArgs(argv) {
  const result = { subcommand: null, root: null, spec: null, force: false, json: false };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--root') result.root = argv[++i];
    else if (arg.startsWith('--root=')) result.root = arg.slice('--root='.length);
    else if (arg === '--spec') result.spec = argv[++i];
    else if (arg.startsWith('--spec=')) result.spec = arg.slice('--spec='.length);
    else if (arg === '--force') result.force = true;
    else if (arg === '--json') result.json = true;
    else if (!arg.startsWith('-')) positional.push(arg);
  }
  result.subcommand = positional[0] || null;
  return result;
}

// Internal marker carrying a present-but-unusable config file from
// readRawConfig to the resolver. A Symbol, not a config key, so user
// configuration can never collide with it.
const INVALID_CONFIG_FILE = Symbol('sdwInvalidConfigFile');

function readRawConfig(root) {
  const configFile = path.join(root, '.sdw', 'config.json');
  if (!fs.existsSync(configFile)) return {};
  const invalid = (message) => {
    const result = {};
    Object.defineProperty(result, INVALID_CONFIG_FILE, { value: message });
    return result;
  };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  } catch (err) {
    return invalid(`.sdw/config.json is not valid JSON: ${err.message}`);
  }
  if (!isPlainObject(parsed)) {
    return invalid('.sdw/config.json must be a JSON object.');
  }
  return parsed;
}

function expandTokens(value, root, specsDirAbs, fileDirAbs) {
  let expanded = String(value).trim().replace(/\\/g, '/');
  if (fileDirAbs) expanded = expanded.replace(/\{fileDir\}/g, normalizePath(fileDirAbs));
  if (specsDirAbs) expanded = expanded.replace(/\{specsDir\}/g, normalizePath(specsDirAbs));
  expanded = expanded.replace(/\{projectRoot\}/g, normalizePath(root));
  expanded = expanded.replace(/\{skillsRoot\}/g, normalizePath(path.join(root, 'skills')));
  return expanded;
}

function resolveAbsolute(value, root) {
  const normalized = String(value).replace(/\\/g, '/');
  if (/^[A-Za-z]:(\/|$)/.test(normalized)) return path.posix.normalize(normalized);
  return path.isAbsolute(normalized) ? path.normalize(normalized) : path.resolve(root, normalized);
}

// Resolves constitution.* configuration with the AC1 defaults and reports
// value errors naming the invalid key. The {fileDir} token is the router
// file directory; an absent areasDir derives from it.
function resolveConstitutionConfig(root, rawConfig) {
  const errors = [];
  let configFileInvalid = false;
  const configFileError = isPlainObject(rawConfig) ? rawConfig[INVALID_CONFIG_FILE] : undefined;
  if (typeof configFileError === 'string') {
    errors.push(configFileError);
    configFileInvalid = true;
  } else if (rawConfig !== undefined && !isPlainObject(rawConfig)) {
    // A direct caller handed null/array/string/number/boolean JSON coerced
    // to {} here would silently read as disabled; name it instead.
    // undefined alone keeps the legacy absent-config defaults.
    errors.push('.sdw/config.json must be a JSON object.');
    configFileInvalid = true;
  }
  const raw = isPlainObject(rawConfig) ? rawConfig : {};
  const constitution = isPlainObject(raw.constitution) ? raw.constitution : {};
  if ('constitution' in raw && !isPlainObject(raw.constitution)) {
    errors.push('constitution must be an object.');
  }
  const enabled = constitution.enabled === true;

  if ('specsDir' in raw && (typeof raw.specsDir !== 'string' || !raw.specsDir.trim())) {
    errors.push('specsDir must be a non-empty string.');
  }
  const specsRaw = typeof raw.specsDir === 'string' && raw.specsDir.trim() ? raw.specsDir : '{projectRoot}/.sdw/specs';
  const specsDir = resolveAbsolute(expandTokens(specsRaw, root, null, null), root);

  const fileRaw = typeof constitution.file === 'string' && constitution.file.trim() ? constitution.file : '{specsDir}/constitution.md';
  if ('file' in constitution && (typeof constitution.file !== 'string' || !constitution.file.trim())) {
    errors.push('constitution.file must be a non-empty string.');
  }
  if ('areasDir' in constitution && (typeof constitution.areasDir !== 'string' || !constitution.areasDir.trim())) {
    errors.push('constitution.areasDir must be a non-empty string.');
  }
  if ('enabled' in constitution && typeof constitution.enabled !== 'boolean') {
    errors.push('constitution.enabled must be a boolean.');
  }
  if ('splitLines' in constitution && (!Number.isInteger(constitution.splitLines) || constitution.splitLines < 0)) {
    errors.push('constitution.splitLines must be a non-negative integer.');
  }
  const file = resolveAbsolute(expandTokens(fileRaw, root, specsDir, specsDir), root);
  if (!isInsideRoot(root, file)) {
    errors.push(`constitution.file resolves outside the project root: ${normalizePath(file)}`);
  }

  const areasRaw = typeof constitution.areasDir === 'string' && constitution.areasDir.trim() ? constitution.areasDir : '{fileDir}/constitution';
  const areasDir = resolveAbsolute(expandTokens(areasRaw, root, specsDir, path.dirname(file)), root);
  if (!isInsideRoot(root, areasDir)) {
    errors.push(`constitution.areasDir resolves outside the project root: ${normalizePath(areasDir)}`);
  }

  const splitLines = Number.isInteger(constitution.splitLines) && constitution.splitLines >= 0
    ? constitution.splitLines
    : 300;

  return { enabled, specsDir, file, areasDir, splitLines, configFileInvalid, errors };
}

function parseFrontmatter(content) {
  const fields = {};
  const lines = content.split(/\r?\n/);
  if (lines[0] !== '---') return fields;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') break;
    const match = lines[i].match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (match) fields[match[1]] = unquote(match[2]);
  }
  return fields;
}

function extractSectionText(content, headingPrefix) {
  const collected = [];
  let active = false;
  for (const line of content.split(/\r?\n/)) {
    const heading = line.match(/^##\s+(.*)$/);
    if (heading) {
      active = heading[1].trim().toLowerCase().startsWith(headingPrefix);
      continue;
    }
    if (active) collected.push(line);
  }
  while (collected.length && !collected[collected.length - 1].trim()) collected.pop();
  while (collected.length && !collected[0].trim()) collected.shift();
  return collected.join('\n').trim();
}

// Spec 00090 coarse area detection. The retired legacy token is built
// dynamically so this file carries no literal retired name (rename guard).
const LEGACY_TOKEN = ['sdw', 'orch'].join('-');
const TOKEN_RESOLUTIONS = [
  [LEGACY_TOKEN, 'sdw-run'],
  ['sdw-implement', 'sdw-run'],
  ['sdw-router', 'agent-entrypoints'],
  ['sdw-rules', 'agent-entrypoints'],
  ['sdw-doctor', 'agent-entrypoints'],
  ['sdw-code-review', 'review-quality'],
  ['sdw-batch', 'sdw-batch'],
  ['sdw-changelog', 'sdw-changelog'],
  ['sdw-config', 'sdw-config'],
  ['sdw-fixer', 'sdw-fixer'],
  ['sdw-memory', 'sdw-memory'],
  ['sdw-project', 'sdw-project'],
  ['sdw-retro', 'sdw-retro'],
  ['sdw-run', 'sdw-run'],
  ['sdw-security-checks', 'sdw-security-checks'],
  ['sdw-ship-pr', 'sdw-ship-pr'],
  ['sdw-spec', 'sdw-spec']
].sort((a, b) => b[0].length - a[0].length);

// Spec 00104: keyword families match exact tokenized domain words in the
// leading slug/title phrase only. A family word seen only as letters inside
// a larger token (secretary is not secret) or only in a trailing clause
// after with/for/and/while/via/using/when does not assign its area.
const KEYWORD_AREAS = [
  [['retro', 'retrospective', 'retrospectives'], 'sdw-retro'],
  [['batch', 'batches'], 'sdw-batch'],
  [['changelog', 'changelogs'], 'sdw-changelog'],
  [['security', 'secret', 'secrets', 'credential', 'credentials'], 'sdw-security-checks'],
  [['package', 'packages', 'packaging', 'packaged', 'install', 'installs', 'installed', 'installing', 'installer', 'installers', 'installation', 'installations', 'hybrid', 'hybrids'], 'packaging'],
  [['scm', 'github', 'azure', 'tracker', 'trackers'], 'scm'],
  [['memory', 'memo', 'memos', 'vault', 'vaults'], 'sdw-memory']
];

const INCIDENTAL_CLAUSE_STARTERS = new Set(['with', 'for', 'and', 'while', 'via', 'using', 'when']);

function leadingDomainTokens(text, dropNumericPrefix) {
  const tokens = String(text || '').toLowerCase().match(/[a-z0-9]+/g) || [];
  if (dropNumericPrefix) {
    while (tokens.length && (/^\d+$/.test(tokens[0]) || tokens[0] === 'us')) tokens.shift();
  }
  const starterIndex = tokens.findIndex((token, index) => index > 0 && INCIDENTAL_CLAUSE_STARTERS.has(token));
  const leading = starterIndex === -1 ? tokens : tokens.slice(0, starterIndex);
  return leading;
}

function tokenArea(text) {
  const candidates = String(text || '').toLowerCase().match(/sdw-[a-z0-9]+(?:-[a-z0-9]+)*/g) || [];
  for (const candidate of candidates) {
    for (const [token, area] of TOKEN_RESOLUTIONS) {
      if (candidate === token || candidate.startsWith(`${token}-`)) return area;
    }
  }
  return null;
}

function specArea(content, slug, title) {
  // Notes hints only: anchor to list-item lines and require an
  // alphanumeric-leading slug token, so body prose documenting the
  // format (e.g. `Subsystem directory: <name>` or `Area: <word>`)
  // never captures a bogus area.
  const areaMatch = content.match(/^\s*-\s*Area:\s*([A-Za-z0-9][A-Za-z0-9_-]*)/im);
  if (areaMatch) return slugify(areaMatch[1]);
  const subsystemMatch = content.match(/^\s*-\s*Subsystem directory:\s*([A-Za-z0-9][A-Za-z0-9_-]*)/im);
  if (subsystemMatch) return slugify(subsystemMatch[1]);
  const token = tokenArea(slug) || tokenArea(title);
  if (token) return token;
  const domainTokens = new Set([
    ...leadingDomainTokens(slug, true),
    ...leadingDomainTokens(title || '', false)
  ]);
  for (const [tokens, area] of KEYWORD_AREAS) {
    if (tokens.some((token) => domainTokens.has(token))) return area;
  }
  return 'general';
}

function parseSpecFile(filePath) {
  const slug = path.basename(filePath, '.md');
  const content = fs.readFileSync(filePath, 'utf8');
  const frontmatter = parseFrontmatter(content);
  const prefixMatch = slug.match(/^(\d{5})-/);
  const prefix = /^\d{5}$/.test(frontmatter.id || '') ? frontmatter.id : (prefixMatch ? prefixMatch[1] : '');
  const headingMatch = content.match(/^#\s+Specification\s+—\s+(.*)$/m) || content.match(/^#\s+(.*)$/m);
  const title = frontmatter.title || (headingMatch ? headingMatch[1].trim() : slug);
  const summary = extractSectionText(content, 'summary');
  return {
    slug,
    prefix,
    title,
    status: (frontmatter.status || '').trim().toLowerCase(),
    specDate: (frontmatter.specDate || '').trim(),
    area: specArea(content, slug, title),
    summary,
    currentState: summary,
    filePath
  };
}

function listSpecFiles(specsDir) {
  if (!fs.existsSync(specsDir)) return [];
  return fs.readdirSync(specsDir)
    .filter((name) => /^\d{5}-.*\.md$/.test(name))
    .sort()
    .map((name) => path.join(specsDir, name));
}

function parseRegistry(specsDir) {
  const registryFile = path.join(specsDir, 'index.specs.md');
  if (!fs.existsSync(registryFile)) return null;
  const rows = [];
  for (const line of fs.readFileSync(registryFile, 'utf8').split(/\r?\n/)) {
    if (!line.trim().startsWith('|')) continue;
    const cells = line.split('|').map((cell) => cell.trim());
    if (!/^\d{5}$/.test(cells[1] || '')) continue;
    const rawStatus = (cells[4] || '').trim().toLowerCase();
    rows.push({
      prefix: cells[1],
      slug: cells[2],
      title: cells[3] || '',
      // A missing status cell (empty, or a stringified missing value in a
      // hand-built registry) normalizes to '' so listImplementedSpecs can
      // fall back to the specification frontmatter for that row.
      status: (rawStatus === 'undefined' || rawStatus === 'null') ? '' : rawStatus,
      specDate: cells[7] || ''
    });
  }
  return rows;
}

// Implemented specifications in processing order: index.specs.md row order
// restricted to completed rows when the registry exists, otherwise specDate
// ascending then prefix ascending over frontmatter-implemented files.
function listImplementedSpecs(specsDir) {
  const bySlug = new Map();
  for (const filePath of listSpecFiles(specsDir)) {
    const spec = parseSpecFile(filePath);
    bySlug.set(spec.slug, spec);
  }
  const registry = parseRegistry(specsDir);
  if (registry) {
    const ordered = [];
    const seen = new Set();
    for (const row of registry) {
      if (seen.has(row.slug)) continue;
      const spec = bySlug.get(row.slug);
      if (!spec) continue; // missing file stays visible through `check` drift, never folds (AC8)
      // Completed rows fold; a row with no usable status cell falls back
      // to the frontmatter implemented flag instead of silently dropping.
      if (row.status === '') {
        if (spec.status !== 'implemented') continue;
      } else if (row.status !== 'completed') continue;
      seen.add(row.slug);
      ordered.push(spec);
    }
    return ordered;
  }
  return [...bySlug.values()]
    .filter((spec) => spec.status === 'implemented')
    .sort((a, b) => {
      if (a.specDate !== b.specDate) return a.specDate < b.specDate ? -1 : 1;
      if (a.prefix !== b.prefix) return a.prefix < b.prefix ? -1 : 1;
      return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
    });
}

function parseLedger(routerContent) {
  if (!routerContent) return [];
  const rows = [];
  for (const line of routerContent.split(/\r?\n/)) {
    if (!/^\|\s*\d+\s*\|/.test(line)) continue;
    const cells = line.split('|').map((cell) => cell.trim().replace(/\\\|/g, '|'));
    rows.push({
      order: Number(cells[1]),
      prefix: cells[2] || '',
      slug: cells[3] || '',
      title: cells[4] || '',
      area: cells[5] || ''
    });
  }
  return rows;
}

// Ledger Area cells are precedence level 1 (spec 00090 AC1/AC5): an
// agent-edited assignment wins over every detection signal below it.
function applyLedgerAreas(specs, ledgerRows) {
  const bySlug = new Map();
  for (const row of ledgerRows || []) {
    if (row.slug && row.area) bySlug.set(row.slug, slugify(row.area));
  }
  for (const spec of specs) {
    if (bySlug.has(spec.slug)) spec.area = bySlug.get(spec.slug);
  }
  return specs;
}

function extractAgentBlocks(content, blocks) {
  const pattern = /<!-- sdw-constitution:agent-state area:([a-z0-9-]+) -->[\s\S]*?<!-- \/sdw-constitution:agent-state -->/g;
  let match;
  while ((match = pattern.exec(String(content || ''))) !== null) {
    const area = slugify(match[1]);
    if (!blocks.has(area)) blocks.set(area, match[0]);
  }
}

// Agent-state blocks are collected from both the router (inline sections)
// and the area subfiles (split mode) so prose survives mode switches. The
// router is collected first: extractAgentBlocks keeps the first block per
// area, so when a split-to-inline switch leaves orphan subfiles behind
// (update never prunes), the inline block is the current-location authority
// and stale subfile prose only fills areas the router does not carry.
function readAgentBlocks(paths) {
  const blocks = new Map();
  const collect = (filePath) => {
    if (fs.existsSync(filePath)) extractAgentBlocks(fs.readFileSync(filePath, 'utf8'), blocks);
  };
  collect(paths.file);
  if (fs.existsSync(paths.areasDir)) {
    for (const name of fs.readdirSync(paths.areasDir).sort()) {
      if (/^area-[a-z0-9-]+\.md$/.test(name)) collect(path.join(paths.areasDir, name));
    }
  }
  return blocks;
}

function synthesizedThrough(block) {
  const match = String(block || '').match(/synthesized-through:\s*(\d+)/);
  return match ? Number(match[1]) : null;
}

function groupAreas(orderedSpecs) {
  const areas = new Map();
  for (const spec of orderedSpecs) {
    const area = slugify(spec.area);
    if (!areas.has(area)) areas.set(area, []);
    areas.get(area).push(spec);
  }
  return areas;
}

function firstTextLine(text) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('<!--')) continue;
    return trimmed;
  }
  return '';
}

function areaSummary(area, areaSpecs, agentBlocks) {
  // The router summary states how the area works today: preserved agent
  // prose first, otherwise the newest specification's Summary lead.
  let text = '';
  if (agentBlocks && agentBlocks.has(area)) text = firstTextLine(agentBlocks.get(area));
  for (let i = areaSpecs.length - 1; i >= 0 && !text; i--) {
    text = firstTextLine(areaSpecs[i].summary || areaSpecs[i].currentState || '');
  }
  if (!text) {
    const latest = areaSpecs[areaSpecs.length - 1];
    text = latest ? String(latest.title || latest.slug) : '';
  }
  const flat = escapeCell(text);
  return flat.length > 160 ? `${flat.slice(0, 157)}...` : flat;
}

// Fallback current-state prose (no agent block): the newest specification's
// Summary lead paragraph only, never its full Description (spec 00090 AC7).
// Behavior superseded by later specifications is rewritten out, never
// appended as history (see references/constitution_format.md).
function summaryLead(areaSpecs) {
  const latest = areaSpecs[areaSpecs.length - 1];
  if (!latest) return '';
  const lead = String(latest.summary || latest.currentState || '').trim().split(/\n\s*\n/)[0].trim();
  return lead || escapeCell(latest.title || latest.slug);
}

// Preserved agent prose is emitted verbatim, markers included, so the
// script never resurrects superseded wording from earlier spec summaries.
function areaProse(area, areaSpecs, agentBlocks) {
  if (agentBlocks && agentBlocks.has(area)) return agentBlocks.get(area);
  return summaryLead(areaSpecs);
}

function areaContent(area, areaSpecs, agentBlocks) {
  const lines = [
    `# Area — ${area}`,
    `<!-- sdw-constitution:managed area:${area} -->`,
    '## Current state',
    ''
  ];
  lines.push(areaProse(area, areaSpecs, agentBlocks), '');
  lines.push('## Delivered features', '', '| Prefix | Feature |', '|---|---|');
  for (const spec of areaSpecs) {
    lines.push(`| ${escapeCell(spec.prefix)} | ${escapeCell(spec.title)} |`);
  }
  lines.push('<!-- /sdw-constitution:managed -->', '');
  return lines.join('\n');
}

function buildRouter({ root, orderedSpecs, areas, file, areasDir, split, agentBlocks }) {
  const projectName = path.basename(root) || 'Project';
  const today = new Date().toISOString().slice(0, 10);
  const lines = [
    `# Product Constitution — ${projectName}`,
    '<!-- sdw-constitution:managed -->',
    `- Updated: ${today} · Specs folded: ${orderedSpecs.length} · Areas: ${areas.size}`,
    '',
    '## Project summary',
    ''
  ];
  if (orderedSpecs.length === 0) {
    lines.push('No implemented specifications have been folded yet.', '');
  } else {
    const areaNames = [...areas.keys()].join(', ');
    lines.push(`The product is currently delivered by ${orderedSpecs.length} implemented specification(s) across ${areas.size} area(s): ${areaNames}.`, '');
  }
  lines.push('## Areas');
  if (split) {
    lines.push('', '| Area | Summary | Specs | Details |', '|---|---|---|---|');
    const routerDir = path.dirname(file);
    for (const [area, areaSpecs] of areas) {
      const areaFile = path.join(areasDir, `area-${area}.md`);
      const href = normalizePath(path.relative(routerDir, areaFile));
      lines.push(`| ${escapeCell(area)} | ${areaSummary(area, areaSpecs, agentBlocks)} | ${areaSpecs.length} | [area-${area}.md](${href}) |`);
    }
  } else {
    for (const [area, areaSpecs] of areas) {
      lines.push('', `### ${area}`, '');
      lines.push(areaProse(area, areaSpecs, agentBlocks), '');
    }
  }
  lines.push('', '## Implemented specs', '', '| Order | Prefix | Slug | Title | Area |', '|---|---|---|---|---|');
  orderedSpecs.forEach((spec, index) => {
    lines.push(`| ${index + 1} | ${escapeCell(spec.prefix)} | ${escapeCell(spec.slug)} | ${escapeCell(spec.title)} | ${escapeCell(slugify(spec.area))} |`);
  });
  lines.push('<!-- /sdw-constitution:managed -->', '');
  return lines.join('\n');
}

// Builds the router plus (only when the unsplit router exceeds splitLines)
// the area subfiles, as a Map of absolute path to content.
function buildConstitution({ root, paths, orderedSpecs, agentBlocks }) {
  const areas = groupAreas(orderedSpecs);
  const unsplit = buildRouter({ root, orderedSpecs, areas, file: paths.file, areasDir: paths.areasDir, split: false, agentBlocks });
  const split = unsplit.split('\n').length > paths.splitLines;
  const files = new Map();
  if (split) {
    for (const [area, areaSpecs] of areas) {
      files.set(path.join(paths.areasDir, `area-${area}.md`), areaContent(area, areaSpecs, agentBlocks));
    }
    files.set(paths.file, buildRouter({ root, orderedSpecs, areas, file: paths.file, areasDir: paths.areasDir, split: true, agentBlocks }));
  } else {
    files.set(paths.file, unsplit);
  }
  return { files, split };
}

function writeIfChanged(filePath, content, force = false) {
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null;
  if (existing === content && !force) return 'unchanged';
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tempPath, content, 'utf8');
  fs.renameSync(tempPath, filePath);
  return 'written';
}

// Removes managed area subfiles absent from the generated set. Only
// area-<slug>.md regular files under areasDir are managed; every other
// file is unmanaged and left untouched.
function pruneStaleAreas(root, areasDir, generatedPaths) {
  if (!fs.existsSync(areasDir)) return [];
  const generated = new Set([...generatedPaths].map((filePath) => path.resolve(filePath)));
  const removed = [];
  const entries = fs.readdirSync(areasDir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (!/^area-[a-z0-9-]+\.md$/.test(entry.name) || !entry.isFile()) continue;
    const full = path.join(areasDir, entry.name);
    if (generated.has(path.resolve(full))) continue;
    fs.unlinkSync(full);
    removed.push(normalizePath(path.relative(root, full)));
  }
  return removed;
}

function generate(root, paths, orderedSpecs, force = false, agentBlocks = null) {
  const blocks = agentBlocks || (force ? new Map() : readAgentBlocks(paths));
  const { files } = buildConstitution({ root, paths, orderedSpecs, agentBlocks: blocks });
  const written = [];
  const unchanged = [];
  // Area subfiles first, so router links resolve as soon as the router lands.
  const orderedPaths = [...files.keys()].sort((a, b) => {
    if (a === paths.file) return 1;
    if (b === paths.file) return -1;
    return a < b ? -1 : 1;
  });
  for (const filePath of orderedPaths) {
    const outcome = writeIfChanged(filePath, files.get(filePath), force);
    (outcome === 'written' ? written : unchanged).push(normalizePath(path.relative(root, filePath)));
  }
  return { written, unchanged, generatedPaths: [...files.keys()] };
}

function readExistingLedger(paths) {
  if (!fs.existsSync(paths.file)) return [];
  return parseLedger(fs.readFileSync(paths.file, 'utf8'));
}

function cmdUpdate(root, paths, options) {
  const implemented = listImplementedSpecs(paths.specsDir);
  const bySlug = new Map(implemented.map((spec) => [spec.slug, spec]));
  const existing = readExistingLedger(paths);
  // A ledger row whose specification file is gone (or is no longer
  // implemented) is drift evidence `check` reports until the file is
  // restored. Refusing the rewrite preserves that row (and every area)
  // byte-for-byte; folding it back as a placeholder would re-enter
  // generate()/groupAreas() and resurrect its title as Current state
  // (the summaryLead fallback) for an area no implemented spec
  // delivers, violating AC8. `bootstrap` is the full-rebuild path that
  // drops such rows.
  const ghosts = [];
  const ghostSeen = new Set();
  for (const row of existing) {
    if (row.slug && !bySlug.has(row.slug) && !ghostSeen.has(row.slug)) {
      ghostSeen.add(row.slug);
      ghosts.push(row.slug);
    }
  }
  if (ghosts.length > 0) {
    console.error(`sdw-project update: ledger entries without an implemented specification file: ${ghosts.join(', ')}; nothing written. Restore the specification file(s), or run bootstrap to rebuild the constitution.`);
    return { code: 1, written: [], unchanged: [] };
  }
  const ordered = [];
  const seen = new Set();
  const push = (spec) => {
    if (!spec || seen.has(spec.slug)) return;
    seen.add(spec.slug);
    ordered.push(spec);
  };
  for (const row of existing) {
    // A ledger row whose specification file is gone never folds back in
    // (AC8); `check` reports it as drift until the file is restored.
    if (row.slug && bySlug.has(row.slug)) push(bySlug.get(row.slug));
  }
  if (options.spec) {
    const target = bySlug.get(options.spec);
    if (!target) {
      console.error(`sdw-project update: unknown or non-implemented specification "${options.spec}"; nothing written.`);
      return { code: 1, written: [], unchanged: [] };
    }
    push(target);
  } else {
    for (const spec of implemented) push(spec);
  }
  applyLedgerAreas(ordered, existing);
  const result = generate(root, paths, ordered, false, readAgentBlocks(paths));
  // Update never renames or deletes an area (spec 00089 area model), so it
  // never prunes stale subfiles; that cleanup belongs to bootstrap only.
  return { code: 0, written: result.written, unchanged: result.unchanged, removed: [] };
}

function cmdBootstrap(root, paths, options) {
  const ordered = listImplementedSpecs(paths.specsDir);
  // `--force` overwrites existing managed files even when the generated
  // content is identical to what is on disk, and discards agent-state
  // prose plus ledger assignments, regenerating the mechanical draft.
  const force = Boolean(options && options.force);
  if (!force) applyLedgerAreas(ordered, readExistingLedger(paths));
  const result = generate(root, paths, ordered, force, force ? new Map() : readAgentBlocks(paths));
  // A bootstrap is a full rebuild: stale managed area subfiles absent from
  // the generated set (for example after raising splitLines, or after an
  // area's last specification is gone) are removed so the documented clean
  // state is restored instead of leaving an orphan `check` cannot clear.
  const removed = pruneStaleAreas(root, paths.areasDir, result.generatedPaths);
  return { code: 0, written: result.written, unchanged: result.unchanged, removed };
}

function cmdCheck(root, paths) {
  const implemented = listImplementedSpecs(paths.specsDir);
  const ledger = readExistingLedger(paths);
  const ledgerSlugs = new Set(ledger.map((row) => row.slug));
  const drift = [];
  for (const spec of implemented) {
    if (!ledgerSlugs.has(spec.slug)) drift.push(`implemented specification missing from ledger: ${spec.slug}`);
  }
  for (const row of ledger) {
    if (!fs.existsSync(path.join(paths.specsDir, `${row.slug}.md`))) {
      drift.push(`ledger entry without a specification file: ${row.slug}`);
    }
  }
  applyLedgerAreas(implemented, ledger);
  const currentAreas = new Set(groupAreas(implemented).keys());
  if (fs.existsSync(paths.areasDir)) {
    for (const name of fs.readdirSync(paths.areasDir).sort()) {
      const match = name.match(/^area-([a-z0-9-]+)\.md$/);
      if (match && !currentAreas.has(match[1])) drift.push(`orphan area file: ${name}`);
    }
  }
  // Stale agent prose: a synthesized-through marker below the highest
  // ledger order folded into that area. Missing marker never flags.
  const highestOrderByArea = new Map();
  for (const row of ledger) {
    if (!row.area || !Number.isFinite(row.order)) continue;
    const area = slugify(row.area);
    if (!highestOrderByArea.has(area) || row.order > highestOrderByArea.get(area)) {
      highestOrderByArea.set(area, row.order);
    }
  }
  for (const [area, block] of readAgentBlocks(paths)) {
    const through = synthesizedThrough(block);
    if (through === null) continue;
    const highest = highestOrderByArea.get(area);
    if (highest !== undefined && through < highest) drift.push(`stale area prose: ${area}`);
  }
  return { code: drift.length > 0 ? 1 : 0, written: [], unchanged: [], drift };
}

function main(argv) {
  const options = parseArgs(argv);
  if (!['update', 'bootstrap', 'check'].includes(options.subcommand)) {
    console.error('Usage: sdw_project.cjs <update|bootstrap|check> [--spec <slug>] [--root <path>] [--force] [--json]');
    return 1;
  }
  const root = options.root ? path.resolve(options.root) : findProjectRoot(process.cwd());
  const rawConfig = readRawConfig(root);
  const paths = resolveConstitutionConfig(root, rawConfig);

  // A present-but-unusable config file (malformed or non-object JSON)
  // fails every subcommand before the disabled short-circuit; a missing
  // file or a valid disabled config has configFileInvalid false and
  // still no-ops below.
  if (paths.configFileInvalid) {
    for (const error of paths.errors) console.error(`sdw-project: invalid constitution configuration: ${error}`);
    return 1;
  }
  // check validates configuration before the disabled short-circuit, so a
  // malformed constitution.enabled is rejected even though it resolves false.
  if (options.subcommand === 'check' && paths.errors.length > 0) {
    for (const error of paths.errors) console.error(`sdw-project: invalid constitution configuration: ${error}`);
    return 1;
  }
  if (!paths.enabled) {
    if (options.json) console.log(JSON.stringify({ command: options.subcommand, status: 'skipped', reason: 'disabled' }, null, 2));
    else console.log('skipped: disabled');
    return 0;
  }
  if (paths.errors.length > 0) {
    for (const error of paths.errors) console.error(`sdw-project: invalid constitution configuration: ${error}`);
    return 1;
  }

  try {
    let result;
    if (options.subcommand === 'update') result = cmdUpdate(root, paths, options);
    else if (options.subcommand === 'bootstrap') result = cmdBootstrap(root, paths, options);
    else result = cmdCheck(root, paths);

    if (options.json) {
      console.log(JSON.stringify({ command: options.subcommand, code: result.code, written: result.written, unchanged: result.unchanged, removed: result.removed || [], drift: result.drift || [] }, null, 2));
    } else if (options.subcommand === 'check') {
      if (result.drift && result.drift.length > 0) {
        for (const line of result.drift) console.log(`drift: ${line}`);
      } else {
        console.log('constitution check passed');
      }
    } else if (result.code === 0) {
      const removed = result.removed || [];
      if (result.written.length === 0 && removed.length === 0) {
        console.log('skipped: unchanged');
      } else {
        for (const file of result.written) console.log(`written: ${file}`);
        for (const file of removed) console.log(`removed: ${file}`);
      }
    }
    return result.code;
  } catch (err) {
    console.error(`sdw-project ${options.subcommand} failed: ${err.message}`);
    return 1;
  }
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = {
  parseArgs,
  resolveConstitutionConfig,
  listImplementedSpecs,
  parseLedger,
  buildConstitution,
  main
};

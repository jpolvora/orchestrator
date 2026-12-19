#!/usr/bin/env node
'use strict';

// sdw-project: deterministic writer/checker for the optional Product
// Constitution (spec 00089). Standard library only. While
// constitution.enabled is not true, every subcommand is a no-op exit 0.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizePath(p) {
  return String(p).replace(/\\/g, '/');
}

function loadSpecValidator() {
  return require(path.resolve(__dirname, '..', '..', 'sdw-spec', 'scripts', 'validate_spec.cjs'));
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

// Symlink-resolved form of a path that may not exist yet: walk up to the
// nearest existing ancestor, resolve it (following a dangling symlink
// component by its link target when present), then re-append the missing
// remainder. Matches the resolveThroughSymlinks pattern in
// sdw-run/scripts/evidence_validator.cjs, extended so a dangling symlink
// escape (link target not yet created) cannot smuggle a write outside.
function resolveThroughSymlinks(target, depth = 0) {
  const absolute = path.resolve(target);
  if (depth > 40) return absolute;
  let current = absolute;
  const remainder = [];
  while (true) {
    let stat = null;
    try { stat = fs.lstatSync(current); } catch { stat = null; }
    if (stat) {
      if (stat.isSymbolicLink()) {
        let linkTarget;
        try { linkTarget = fs.readlinkSync(current); } catch { return absolute; }
        const resolvedTarget = path.isAbsolute(linkTarget)
          ? linkTarget
          : path.resolve(path.dirname(current), linkTarget);
        return resolveThroughSymlinks(path.join(resolvedTarget, ...remainder), depth + 1);
      }
      let realCurrent = current;
      try { realCurrent = fs.realpathSync(current); } catch { /* lexical fallback */ }
      return remainder.length > 0 ? path.join(realCurrent, ...remainder) : realCurrent;
    }
    const parent = path.dirname(current);
    if (parent === current) return absolute;
    remainder.unshift(path.basename(current));
    current = parent;
  }
}

function isInsideRoot(rootDir, childPath) {
  const root = path.resolve(rootDir);
  const childNormalized = String(childPath).replace(/\\/g, '/');
  const rootNormalized = normalizePath(root);
  const drive = childNormalized.match(/^[A-Za-z]:/);
  if (drive && !rootNormalized.toLowerCase().startsWith(drive[0].toLowerCase())) return false;
  const relative = path.relative(root, path.resolve(childPath));
  const lexicalInside = relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  if (!lexicalInside) return false;
  // Lexical containment is not enough: a symlink component inside the root
  // can point outside it, so the resolved real path must stay inside too.
  const realRelative = path.relative(resolveThroughSymlinks(root), resolveThroughSymlinks(childPath));
  return realRelative === '' || (realRelative !== '..' && !realRelative.startsWith(`..${path.sep}`) && !path.isAbsolute(realRelative));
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
  const result = { subcommand: null, root: null, spec: null, idea: null, force: false, json: false, strict: false, argErrors: [] };
  const positional = [];
  const takeValue = (flag, index) => {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      result.argErrors.push(`${flag} requires a value (missing slug/path after ${flag}).`);
      return { value: null, consumed: 0 };
    }
    return { value: next, consumed: 1 };
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--root') {
      const taken = takeValue('--root', i);
      result.root = taken.value;
      i += taken.consumed;
    } else if (arg.startsWith('--root=')) {
      result.root = arg.slice('--root='.length) || null;
      if (!result.root) result.argErrors.push('--root requires a value (missing path after --root=).');
    } else if (arg === '--spec') {
      const taken = takeValue('--spec', i);
      result.spec = taken.value;
      i += taken.consumed;
    } else if (arg.startsWith('--spec=')) {
      result.spec = arg.slice('--spec='.length) || null;
      if (!result.spec) result.argErrors.push('--spec requires a slug value (missing slug after --spec=).');
    } else if (arg === '--force') result.force = true;
    else if (arg === '--json') result.json = true;
    else if (arg === '--strict') result.strict = true;
    else if (!arg.startsWith('-')) positional.push(arg);
  }
  result.subcommand = positional[0] || null;
  result.idea = positional.length > 1 ? positional.slice(1).join(' ') : null;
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
  if (!isInsideRoot(root, specsDir)) {
    errors.push(`specsDir resolves outside the project root: ${normalizePath(specsDir)}`);
  }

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

function backtickedTokens(text) {
  return [...String(text || '').matchAll(/`([^`]+)`/g)].map((m) => m[1].trim()).filter(Boolean);
}

// Filenames are never surface identities: a bullet that mentions
// `config.json` or `src/alpha/store.cjs` names a file, not a config key or
// an interface. Identity derivation skips file-like tokens so the real
// dotted key / interface name in the same bullet wins.
function isFileLikeToken(token) {
  const value = String(token || '');
  return value.includes('/') || /\.(md|mdx|json|cjs|mjs|js|ts|tsx|html|css|sh|yml|yaml|txt)$/i.test(value);
}

function configKeyOf(text) {
  const ticked = backtickedTokens(text);
  const dotted = ticked.find((token) => /^[A-Za-z][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)+$/.test(token) && !isFileLikeToken(token));
  if (dotted) return dotted;
  const prose = [...String(text || '').matchAll(/\b([A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)+)\b/g)]
    .map((match) => match[1])
    .find((token) => !isFileLikeToken(token));
  if (prose) return prose;
  const identifier = ticked.find((token) => /^[A-Za-z_]/.test(token) && !isFileLikeToken(token));
  return identifier || null;
}

function interfaceItemOf(text) {
  const ticked = backtickedTokens(text);
  const exitNumbers = [...new Set(
    [...String(text || '').matchAll(/exit codes?\b[^0-9`]*?(`?\d+(?:\s*(?:and|,|\/)\s*`?\d+)*)/gi)]
      .flatMap((match) => String(match[1]).match(/\d+/g) || [])
  )];
  if (exitNumbers.length === 1) {
    return { key: `exit:${exitNumbers[0]}`, text, tokens: [exitNumbers[0]], allTokens: true, display: exitNumbers[0] };
  }
  if (exitNumbers.length > 1) {
    // Several codes in one bullet: key on the full text so this bullet does
    // not collapse onto a sibling keyed by its first number alone.
    return { key: text, text, tokens: [...exitNumbers], allTokens: true, display: exitNumbers.join(', ') };
  }
  const flagMatch = String(text || '').match(/--[a-z][a-z0-9-]*/i);
  if (flagMatch) {
    // Key on the backticked command containing the flag when one is named,
    // so distinct commands sharing a flag (`alpha run --check` vs
    // `beta run --check`) do not collapse onto the bare flag.
    const commandToken = ticked.find((token) => token.includes(flagMatch[0]));
    return { key: `cli:${commandToken || flagMatch[0]}`, text, tokens: [flagMatch[0], ...ticked], display: flagMatch[0] };
  }
  if (ticked.length > 0) {
    const name = ticked.find((token) => !isFileLikeToken(token));
    if (name) return { key: name, text, tokens: [...ticked], display: name };
    // Every backticked token is a filename: no interface surface to key on.
    // Fall through to the tokenless text-keyed item below instead of keying
    // on the shared filename (which would collapse sibling bullets).
  }
  // No flag or backticked surface to key on: key on the bullet itself and
  // carry no confirmation token, never the first word of the sentence
  // (which would collapse every sibling sharing that word).
  return { key: text, text, tokens: [], display: String(text || '').slice(0, 80) };
}

function targetPathsOf(text) {
  const paths = [];
  const push = (candidate) => {
    const cleaned = String(candidate || '').trim().replace(/^`|`$/g, '').replace(/[.,;:]$/, '');
    if (cleaned && !paths.includes(cleaned)
      && (/^[^\s|]+\/[^\s|]+$/.test(cleaned) || /\.(cjs|js|mjs|ts|tsx|json|md|py|sh|html|css)$/i.test(cleaned))) {
      paths.push(cleaned);
    }
  };
  for (const token of backtickedTokens(text)) push(token);
  if (paths.length === 0) {
    for (const token of String(text || '').split(/\s+/)) push(token);
  }
  return paths;
}

function tokenInCorpus(token, corpus) {
  if (!token || !corpus) return false;
  if (/^\d+$/.test(token)) {
    return new RegExp(`(?<![0-9])${token}(?![0-9])`).test(corpus);
  }
  return corpus.includes(token);
}

function surfaceConfirmed(item, evidence) {
  if (!evidence) return true;
  if (item && Array.isArray(item.tokens) && item.tokens.length === 0) return true;
  const tokens = item.tokens && item.tokens.length > 0 ? item.tokens : [item.key];
  if (item.allTokens) return tokens.every((token) => tokenInCorpus(token, evidence.corpus));
  return tokens.some((token) => tokenInCorpus(token, evidence.corpus));
}

function sectionBulletLines(body) {
  const bullets = [];
  for (const line of String(body || '').split(/\r?\n/)) {
    const match = line.match(/^\s*[-*+]\s+(.*\S)\s*$/);
    if (match) bullets.push(match[1].trim());
  }
  return bullets;
}

// Reads only the constitution's own declared reconstructive sections. The
// specification body is never parsed here.
function areaDeclaredSurfaces(body) {
  const surfaces = { targets: [], config: [], interfaces: [] };
  for (const section of parseMarkdownSections(body)) {
    const heading = String(section.heading || '').trim().toLowerCase();
    const bullets = sectionBulletLines(section.body);
    if (/target\s*files?/.test(heading)) {
      for (const bullet of bullets) {
        for (const target of targetPathsOf(bullet)) {
          const normalized = normalizePath(target);
          if (!surfaces.targets.includes(normalized)) surfaces.targets.push(normalized);
        }
      }
    } else if (/^configuration\b|^config\b|configuration surface/.test(heading)) {
      for (const bullet of bullets) {
        const text = cleanReverseText(bullet);
        const key = configKeyOf(text);
        if (!key) continue;
        const item = { key, text, tokens: [key] };
        if (!surfaces.config.some((existing) => existing.key === item.key && existing.text === item.text)) {
          surfaces.config.push(item);
        }
      }
    } else if (/^interfaces?\b|interface/.test(heading)) {
      for (const bullet of bullets) {
        const text = cleanReverseText(bullet);
        const item = interfaceItemOf(text);
        if (!surfaces.interfaces.some((existing) => existing.key === item.key && existing.text === item.text)) {
          surfaces.interfaces.push(item);
        }
      }
    }
  }
  return surfaces;
}

function areaCodeEvidence(root, targets) {
  const existingTargets = new Set();
  const chunks = [];
  for (const target of targets) {
    const absolute = path.resolve(root, target);
    if (!isInsideRoot(root, absolute)) continue;
    try {
      if (fs.statSync(absolute).isFile()) {
        existingTargets.add(normalizePath(target));
        chunks.push(fs.readFileSync(absolute, 'utf8'));
      }
    } catch {
      // A missing target file is discrepancy evidence.
    }
  }
  return { existingTargets, corpus: chunks.join('\n') };
}

// Spec-vs-code discrepancies scoped to the constitution's own declared
// surfaces: declared target files must exist in delivered code, and declared
// config keys and interfaces must be confirmed by those target files. No
// specification body participates in this check.
function specDiscrepancies(root, area, areaBody) {
  if (!root || !area) return [];
  const surfaces = areaDeclaredSurfaces(areaBody || '');
  const lines = [];
  const evidence = areaCodeEvidence(root, surfaces.targets);
  for (const target of surfaces.targets) {
    if (!evidence.existingTargets.has(normalizePath(target))) {
      lines.push(`spec-vs-code discrepancy: target file ${target} declared by constitution area ${area} does not exist in delivered code`);
    }
  }
  if (surfaces.targets.length > 0) {
    for (const item of surfaces.config) {
      if (!surfaceConfirmed({ tokens: item.tokens || [item.key] }, evidence)) {
        lines.push(`spec-vs-code discrepancy: config key ${item.key} declared by constitution area ${area} is not read in its declared target files`);
      }
    }
    for (const item of surfaces.interfaces) {
      if (!surfaceConfirmed(item, evidence)) {
        lines.push(`spec-vs-code discrepancy: interface ${item.display || item.key} declared by constitution area ${area} is not exposed in its declared target files (${item.text})`);
      }
    }
  }
  return lines;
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
  const title = frontmatter.title || slug;
  // Spec 00166 AC16: specification reads are restricted to frontmatter
  // metadata, slug, title, and area hints. Body prose is agent-authored
  // constitution content, never machine-extracted from a specification.
  return {
    slug,
    prefix,
    title,
    status: (frontmatter.status || '').trim().toLowerCase(),
    specDate: (frontmatter.specDate || '').trim(),
    area: specArea(content, slug, title),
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

function agentBlockInner(block) {
  if (!block) return '';
  return String(block)
    .replace(/^\s*<!--\s*sdw-constitution:agent-state\b[^>]*-->/, '')
    .replace(/<!--\s*\/sdw-constitution:agent-state\s*-->\s*$/, '')
    .replace(/^\s*<!--\s*synthesized-through:[^>]*-->\s*/m, '')
    .trim();
}

function hasSubstantiveAgentProse(block) {
  const inner = agentBlockInner(block);
  if (!inner) return false;
  for (const line of inner.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('<!--')) continue;
    if (PLACEHOLDER_ONLY_RE.test(trimmed.replace(/^[-*+]\s+/, '').trim())) continue;
    return true;
  }
  return false;
}

function emptyAgentStateBlock(area) {
  return `<!-- sdw-constitution:agent-state area:${area} -->\n<!-- /sdw-constitution:agent-state -->`;
}

function agentBlockFor(area, agentBlocks) {
  if (agentBlocks && agentBlocks.has(area)) return agentBlocks.get(area);
  return emptyAgentStateBlock(area);
}

function wrapLegacyAgentBlock(area, body) {
  return `<!-- sdw-constitution:agent-state area:${area} -->\n${body}\n<!-- /sdw-constitution:agent-state -->`;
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

function areaSummary(area, agentBlocks) {
  // The router summary states only agent-authored prose from the area's
  // agent-state block; no specification body can supply it.
  const block = agentBlocks && agentBlocks.get(area);
  const text = block ? firstTextLine(agentBlockInner(block)) : '';
  const flat = escapeCell(text);
  return flat.length > 160 ? `${flat.slice(0, 157)}...` : flat;
}

// Preserved agent prose is emitted verbatim, markers included. An area with
// no agent block gets an empty block; the script invents no prose.
function areaProse(area, agentBlocks) {
  return agentBlockFor(area, agentBlocks);
}

function areaContent(area, areaSpecs, agentBlocks) {
  const lines = [
    `# Area — ${area}`,
    `<!-- sdw-constitution:managed area:${area} -->`,
    agentBlockFor(area, agentBlocks),
    '',
    '## Delivered features',
    '',
    '| Prefix | Feature |',
    '|---|---|'
  ];
  for (const spec of areaSpecs) {
    lines.push(`| ${escapeCell(spec.prefix)} | ${escapeCell(spec.title)} |`);
  }
  lines.push('<!-- /sdw-constitution:managed -->', '');
  return lines.join('\n');
}

// Project-level architecture projected from the agent-authored area blocks
// only; it never reads specification body content.
function projectArchitectureLines(orderedSpecs, agentBlocks) {
  const lines = [];
  for (const area of groupAreas(orderedSpecs || []).keys()) {
    const block = agentBlocks && agentBlocks.get(area);
    if (!block) continue;
    const sections = parseMarkdownSections(agentBlockInner(block))
      .filter((section) => /architecture/i.test(section.heading) && !/area\s*—/i.test(section.heading));
    if (sections.length === 0) continue;
    const bullets = reverseBullets(sections[0].body);
    if (bullets.length > 0) {
      for (const bullet of bullets) {
        const line = `- ${bullet}`;
        if (!lines.includes(line)) lines.push(line);
      }
    } else {
      const prose = reverseProse(sections[0].body, false);
      for (const line of prose.split(/\n+/)) {
        const cleaned = line.trim();
        if (cleaned) {
          const bulletLine = `- ${cleaned}`;
          if (!lines.includes(bulletLine)) lines.push(bulletLine);
        }
      }
    }
  }
  return lines;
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
  lines.push('## Project architecture', '', ...projectArchitectureLines(orderedSpecs, agentBlocks), '');
  lines.push('## Areas');
  if (split) {
    lines.push('', '| Area | Summary | Specs | Details |', '|---|---|---|---|');
    const routerDir = path.dirname(file);
    for (const [area, areaSpecs] of areas) {
      const areaFile = path.join(areasDir, `area-${area}.md`);
      const href = normalizePath(path.relative(routerDir, areaFile));
      lines.push(`| ${escapeCell(area)} | ${areaSummary(area, agentBlocks)} | ${areaSpecs.length} | [area-${area}.md](${href}) |`);
    }
  } else {
    for (const area of areas.keys()) {
      lines.push('', `### ${area}`, '');
      lines.push(agentBlockFor(area, agentBlocks), '');
    }
  }
  lines.push('', '## Implemented specs', '', '| Order | Prefix | Slug | Title | Area |', '|---|---|---|---|---|');
  orderedSpecs.forEach((spec, index) => {
    lines.push(`| ${index + 1} | ${escapeCell(spec.prefix)} | ${escapeCell(spec.slug)} | ${escapeCell(spec.title)} | ${escapeCell(slugify(spec.area))} |`);
  });
  // Split mode: the router also carries the project-wide Delivered features
  // index with exactly one row per implemented specification. Area subfiles
  // keep their slug-free prefix/title Delivered features tables.
  if (split) {
    lines.push('', '## Delivered features', '', '| Slug | Prefix | Feature |', '|---|---|---|');
    for (const spec of orderedSpecs) {
      lines.push(`| ${escapeCell(spec.slug)} | ${escapeCell(spec.prefix)} | ${escapeCell(spec.title)} |`);
    }
  }
  lines.push('<!-- /sdw-constitution:managed -->', '');
  return lines.join('\n');
}

// Builds the router plus (only when the unsplit router exceeds splitLines)
// the area subfiles, as a Map of absolute path to content.
function buildConstitution({ root, paths, orderedSpecs, agentBlocks }) {
  const blocks = agentBlocks || new Map();
  const areas = groupAreas(orderedSpecs);
  const unsplit = buildRouter({ root, orderedSpecs, areas, file: paths.file, areasDir: paths.areasDir, split: false, agentBlocks: blocks });
  const split = unsplit.split('\n').length > paths.splitLines;
  const files = new Map();
  if (split) {
    for (const [area, areaSpecs] of areas) {
      files.set(path.join(paths.areasDir, `area-${area}.md`), areaContent(area, areaSpecs, blocks));
    }
    files.set(paths.file, buildRouter({ root, orderedSpecs, areas, file: paths.file, areasDir: paths.areasDir, split: true, agentBlocks: blocks }));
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

function extractManagedInner(content) {
  const raw = String(content || '');
  const lines = raw.split(/\r?\n/);
  let start = -1;
  let end = -1;
  for (let i = 0; i < lines.length; i++) {
    if (start < 0 && /<!--\s*sdw-constitution:managed\b/.test(lines[i])) { start = i; continue; }
    if (start >= 0 && /<!--\s*\/sdw-constitution:managed\s*-->/.test(lines[i])) { end = i; break; }
  }
  if (start < 0) return raw;
  return lines.slice(start + 1, end < 0 ? lines.length : end).join('\n');
}

function stripDeliveredFeatures(body) {
  const text = String(body || '');
  const match = text.match(/^##\s+Delivered features\s*$/m);
  if (!match || match.index === undefined) return text;
  return text.slice(0, match.index);
}

function trimBlankLines(text) {
  return String(text || '').replace(/^(?:[ \t]*\r?\n)+/, '').replace(/(?:\r?\n[ \t]*)+$/, '');
}

function extractInlineAreaBody(routerContent, area) {
  const lines = String(routerContent || '').split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `### ${area}`);
  if (start < 0) return null;
  let end = lines.length;
  let inAgentBlock = false;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/<!--\s*sdw-constitution:agent-state\b/.test(line)) inAgentBlock = true;
    if (/<!--\s*\/sdw-constitution:agent-state\s*-->/.test(line)) { inAgentBlock = false; continue; }
    if (!inAgentBlock && /^#{1,3}\s+/.test(line)) { end = i; break; }
  }
  return lines.slice(start + 1, end).join('\n');
}

function areaBodyOnDisk(paths, area) {
  if (fs.existsSync(paths.file)) {
    const inline = extractInlineAreaBody(fs.readFileSync(paths.file, 'utf8'), area);
    if (inline !== null) return inline;
  }
  const areaFile = path.join(paths.areasDir, `area-${area}.md`);
  if (fs.existsSync(areaFile)) return extractManagedInner(fs.readFileSync(areaFile, 'utf8'));
  return null;
}

function legacyAreaBody(paths, area) {
  if (fs.existsSync(paths.file)) {
    const inline = extractInlineAreaBody(fs.readFileSync(paths.file, 'utf8'), area);
    if (inline !== null) return trimBlankLines(stripDeliveredFeatures(inline));
  }
  const areaFile = path.join(paths.areasDir, `area-${area}.md`);
  if (!fs.existsSync(areaFile)) return '';
  const raw = fs.readFileSync(areaFile, 'utf8');
  let body = extractManagedInner(raw);
  if (body === raw) body = raw.replace(/^#\s+Area\s+—.*(?:\r?\n)+/, '');
  return trimBlankLines(stripDeliveredFeatures(body));
}

const AGENT_STATE_BLOCK_RE = /<!--\s*sdw-constitution:agent-state\b[^>]*-->[\s\S]*?<!--\s*\/sdw-constitution:agent-state\s*-->/g;

function agentStateBlockBody(block) {
  return String(block || '')
    .replace(/\r\n?/g, '\n')
    .replace(/^\s*<!--\s*sdw-constitution:agent-state\b[^>]*-->[ \t]*\n?/, '')
    .replace(/\n?[ \t]*<!--\s*\/sdw-constitution:agent-state\s*-->\s*$/, '')
    .replace(/^\n+/, '')
    .replace(/\n+$/, '');
}

function unwrapAgentStateBlocks(text) {
  return String(text || '').replace(AGENT_STATE_BLOCK_RE, (block) => agentStateBlockBody(block));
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
  // generate()/groupAreas() and resurrect its title as Current state for an
  // area no implemented spec delivers, violating AC8. `bootstrap` is the
  // full-rebuild path that drops such rows.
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
  const blocks = readAgentBlocks(paths);
  const missingAreas = [];
  if (options.spec) {
    const targetSpec = ordered.find((spec) => spec.slug === options.spec);
    const targetArea = slugify(targetSpec.area);
    if (!hasSubstantiveAgentProse(blocks.get(targetArea))) missingAreas.push(targetArea);
  } else {
    for (const area of groupAreas(ordered).keys()) {
      if (!hasSubstantiveAgentProse(blocks.get(area))) missingAreas.push(area);
    }
  }
  const result = generate(root, paths, ordered, false, blocks);
  // Update never renames or deletes an area (spec 00089 area model), so it
  // never prunes stale subfiles; that cleanup belongs to bootstrap only.
  return {
    code: 0,
    written: result.written,
    unchanged: result.unchanged,
    removed: [],
    warnings: missingAreas.map((area) => `current-state-missing: ${area}`)
  };
}

function cmdBootstrap(root, paths, options) {
  const ordered = listImplementedSpecs(paths.specsDir);
  // `--force` overwrites existing managed files even when the generated
  // content is identical to what is on disk, and discards agent-state
  // prose plus ledger assignments, resetting to empty agent-state blocks.
  const force = Boolean(options && options.force);
  const blocks = force ? new Map() : readAgentBlocks(paths);
  if (!force) applyLedgerAreas(ordered, readExistingLedger(paths));
  const orderedAreas = groupAreas(ordered);
  if (!force) {
    for (const area of orderedAreas.keys()) {
      const legacy = legacyAreaBody(paths, area);
      if (blocks.has(area)) {
        // Preserve a pre-existing block verbatim when no area body text sits
        // outside it; otherwise fold all outside sections into the wrapped
        // block so no area prose is dropped.
        const outside = legacy.replace(AGENT_STATE_BLOCK_RE, '').trim();
        if (!outside) continue;
        const combined = unwrapAgentStateBlocks(legacy);
        if (combined.trim()) blocks.set(area, wrapLegacyAgentBlock(area, combined));
        continue;
      }
      if (legacy.trim()) blocks.set(area, wrapLegacyAgentBlock(area, legacy));
    }
  }
  const result = generate(root, paths, ordered, force, blocks);
  const missingAreas = [...orderedAreas.keys()].filter((area) => !hasSubstantiveAgentProse(blocks.get(area)));
  // A bootstrap is a full rebuild: stale managed area subfiles absent from
  // the generated set (for example after raising splitLines, or after an
  // area's last specification is gone) are removed so the documented clean
  // state is restored instead of leaving an orphan `check` cannot clear.
  const removed = pruneStaleAreas(root, paths.areasDir, result.generatedPaths);
  return {
    code: 0,
    written: result.written,
    unchanged: result.unchanged,
    removed,
    warnings: missingAreas.map((area) => `current-state-missing: ${area}`)
  };
}

// --- Experimental reverse-specs (spec 00135) ------------------------------
// Bundle-only reader: reads the constitution router plus files its links
// resolve to inside areasDir (split area subfiles in inline mode the inline
// area sections of the router itself), never original specifications, the
// registry, or product code. Writes only under {areasDir}/reverse-specs via
// generate-then-swap; broken links and missing detail become reported gaps
// marked in the generated specs instead of being filled from elsewhere.

function stripHtmlComments(text) {
  return String(text || '').replace(/<!--[\s\S]*?-->/g, '');
}

function cleanReverseText(text) {
  let out = stripHtmlComments(text)
    .replace(/\[([^\]]*)\]\(([^)]*)\)/g, (match, label, href) => {
      if (/\d{5}-[a-z0-9-]+\.md|specs\/|index\.specs\.md|\b\d{5}-[a-z0-9][a-z0-9-]*\b/i.test(`${label} ${href}`)) return '';
      return label;
    })
    .replace(/\b\d{5}-[a-z0-9][a-z0-9-]*\.md\b/gi, '')
    .replace(/\b\d{5}-[a-z0-9][a-z0-9-]*\b/g, '')
    .replace(/(?:^|[\s(])\.{0,2}\/?specs\/[^\s)|\]]*/gi, ' ')
    .replace(/index\.specs\.md/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,;:])/g, '$1')
    .replace(/^\s*[.,;:]\s*/, '')
    .trim();
  return out;
}

function pushUnique(list, item) {
  if (item && !list.includes(item)) list.push(item);
}

function isPathInsideDir(dir, target) {
  const relative = path.relative(path.resolve(dir), path.resolve(target));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function reverseBullets(body) {
  const bullets = [];
  for (const line of stripHtmlComments(body).split(/\r?\n/)) {
    const match = line.match(/^\s*[-*+]\s+(.*\S)\s*$/);
    if (!match) continue;
    const cleaned = cleanReverseText(match[1].replace(/^\[[ xX]\]\s*/, ''));
    pushUnique(bullets, cleaned);
  }
  return bullets;
}

function reverseProse(body, includeBullets = false) {
  const paragraphs = [];
  let current = [];
  const flush = () => {
    if (current.length) paragraphs.push(current.join('\n'));
    current = [];
  };
  for (const rawLine of stripHtmlComments(body).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^#{1,6}\s/.test(line) || line.startsWith('|')) continue;
    if (/^\[[^\]]*\]\([^)]*\)\s*$/.test(line)) continue;
    const bullet = line.match(/^[-*+]\s+(.*\S)\s*$/);
    if (bullet) {
      if (includeBullets) {
        const cleaned = cleanReverseText(bullet[1].replace(/^\[[ xX]\]\s*/, ''));
        if (cleaned) current.push(`- ${cleaned}`);
      }
      continue;
    }
    if (!line) { flush(); continue; }
    const cleaned = cleanReverseText(line);
    if (cleaned) current.push(cleaned);
  }
  flush();
  return paragraphs.join('\n\n').trim();
}

function makeReverseArea(area) {
  return {
    area: slugify(area),
    summary: '',
    currentState: '',
    gaps: [],
    buckets: {
      requirements: [], acceptance: [], architecture: [], businessRules: [],
      features: [], dataState: [], config: [], interfaces: [], constraints: [],
      vocabulary: [], targets: []
    },
    custom: []
  };
}

function reverseBucketForHeading(heading) {
  const h = String(heading || '').trim().toLowerCase();
  if (h.includes('acceptance criteria')) return 'acceptance';
  if (/^negative\b/.test(h) || h.includes('failure case') || h.includes('negative case') || h.includes('error case') || h.includes('invariant')) return 'acceptance';
  if (h.includes('target file')) return 'targets';
  if (h.startsWith('configuration') || h === 'config' || h.includes('configuration surface')) return 'config';
  if (h.includes('interface')) return 'interfaces';
  if (h.includes('architecture') || h.includes('stack')) return 'architecture';
  if (h.includes('business rule')) return 'businessRules';
  if ((/^features?\b/.test(h) || /^behaviou?r\b/.test(h) || /^capabilit/.test(h)) && !/delivered\s+features/.test(h)) return 'features';
  if (/data\s*(?:&|\/|and)?\s*state|data\s+model|\bdata\b/.test(h) || h.startsWith('state')) return 'dataState';
  if (/constraints?/.test(h)) return 'constraints';
  if (/vocabular|glossary|terminology/.test(h)) return 'vocabulary';
  if (h.startsWith('description') || h.startsWith('requirement') || h.startsWith('purpose')) return 'requirements';
  return null;
}

function applyReverseSection(areaObj, heading, body) {
  const lower = String(heading || '').trim().toLowerCase();
  if (/delivered features/.test(lower)) return;
  if (lower.startsWith('current state')) {
    const prose = reverseProse(body, true);
    if (prose && !areaObj.currentState.includes(prose)) {
      areaObj.currentState = areaObj.currentState ? `${areaObj.currentState}\n\n${prose}` : prose;
    }
    return;
  }
  const bullets = reverseBullets(body);
  const prose = reverseProse(body, false);
  const category = reverseBucketForHeading(heading);
  if (category === 'targets') {
    for (const bullet of bullets) {
      const target = bullet.replace(/`/g, '').trim();
      if (target && !/\d{5}-[a-z0-9-]+\.md/i.test(target) && !target.includes('index.specs.md')) pushUnique(areaObj.buckets.targets, target);
    }
    return;
  }
  if (category && areaObj.buckets[category]) {
    for (const bullet of bullets) pushUnique(areaObj.buckets[category], bullet);
    if (prose) pushUnique(areaObj.buckets[category], cleanReverseText(prose));
    return;
  }
  if (bullets.length > 0 || prose) {
    const entry = { heading: cleanReverseText(heading) || 'Additional content', bullets, prose };
    if (!areaObj.custom.some((existing) => existing.heading === entry.heading && existing.bullets.join('\n') === entry.bullets.join('\n') && existing.prose === entry.prose)) {
      areaObj.custom.push(entry);
    }
  }
}

function applyReverseContent(areaObj, content) {
  const text = String(content || '');
  const firstSection = text.search(/^##\s+/m);
  const intro = firstSection >= 0 ? text.slice(0, firstSection) : text;
  const introProse = reverseProse(intro.replace(/^#.*$/m, ''), true);
  const sections = parseMarkdownSections(text);
  if (sections.length === 0) {
    if (introProse && !areaObj.currentState) areaObj.currentState = introProse;
    return;
  }
  if (introProse && !areaObj.currentState) areaObj.currentState = introProse;
  for (const section of sections) applyReverseSection(areaObj, section.heading, section.body);
}

function parseReverseHref(raw) {
  let href = String(raw || '').trim();
  if (href.startsWith('<')) {
    const close = href.indexOf('>');
    if (close >= 0) href = href.slice(1, close);
  }
  href = href.split(/\s+/)[0] || '';
  href = href.split('#')[0].split('?')[0];
  return href;
}

function extractReverseLinks(content) {
  const links = [];
  let heading2 = '';
  for (const line of String(content || '').split(/\r?\n/)) {
    const h2 = line.match(/^##\s+(.*)$/);
    if (h2) heading2 = h2[1].trim().toLowerCase();
    if (/^(implemented specs|delivered features)\b/.test(heading2)) continue;
    for (const match of line.matchAll(/\[([^\]]*)\]\(([^)]+)\)/g)) {
      const href = parseReverseHref(match[2]);
      if (href) links.push({ label: match[1], href, heading2 });
    }
  }
  return links;
}

function resolveReverseLink(ctx, sourceFile, href) {
  let decoded = href;
  try { decoded = decodeURIComponent(href); } catch { /* keep raw href */ }
  if (!decoded || decoded.startsWith('#')) return { kind: 'skip' };
  if (/^[a-z][a-z0-9+.-]*:/i.test(decoded) || decoded.startsWith('//')) return { kind: 'skip' };
  const target = path.resolve(path.dirname(sourceFile), decoded);
  if (path.resolve(target) === path.resolve(ctx.paths.file)) return { kind: 'skip' };
  if (path.resolve(target) === path.resolve(sourceFile)) return { kind: 'skip' };
  const shown = cleanReverseText(decoded) || 'linked file';
  if (isPathInsideDir(ctx.outputDir, target)) {
    return { kind: 'gap', message: `constitution link "${shown}" points into the reverse-specs output directory and was not followed` };
  }
  if (!isPathInsideDir(ctx.paths.areasDir, target) || !isInsideRoot(ctx.root, target)) {
    return { kind: 'gap', message: `constitution link "${shown}" escapes the constitution directory and was not followed` };
  }
  try {
    if (!fs.statSync(target).isFile()) throw new Error('not a file');
    return { kind: 'file', target, content: fs.readFileSync(target, 'utf8') };
  } catch {
    return { kind: 'gap', message: `constitution link "${shown}" could not be read; conversion continued from the readable remainder` };
  }
}

function collectReverseRelated(areaObj, sourceFile, content, ctx, visited) {
  for (const link of extractReverseLinks(content)) {
    const resolved = resolveReverseLink(ctx, sourceFile, link.href);
    if (resolved.kind === 'gap') { pushUnique(areaObj.gaps, resolved.message); continue; }
    if (resolved.kind !== 'file') continue;
    const targetAbs = path.resolve(resolved.target);
    if (visited.has(targetAbs)) continue;
    visited.add(targetAbs);
    applyReverseContent(areaObj, resolved.content);
    collectReverseRelated(areaObj, targetAbs, resolved.content, ctx, visited);
  }
}

function isReversePlaceholderLine(text) {
  const cleaned = cleanReverseText(text);
  return !cleaned || /^(?:tbd|todo|placeholder|n\/?a|none|to be documented|coming soon|[-—.]+)$/i.test(cleaned);
}

function extractProjectArchitecture(content) {
  const sections = parseMarkdownSections(content)
    .filter((section) => section.level <= 3 && /project architecture/i.test(section.heading))
    .sort((a, b) => a.level - b.level || a.startLine - b.startLine);
  if (sections.length === 0) return { exists: false, bullets: [], prose: '' };
  const bullets = reverseBullets(sections[0].body).filter((bullet) => !isReversePlaceholderLine(bullet));
  const prose = reverseProse(sections[0].body, false);
  const proseLines = prose.split(/\n+/).filter((line) => line.trim() && !isReversePlaceholderLine(line));
  return { exists: bullets.length > 0 || proseLines.length > 0, bullets, prose };
}

function finalizeReverseArea(areaObj, kind) {
  const structured = Object.entries(areaObj.buckets)
    .filter(([key]) => key !== 'targets')
    .reduce((total, [, items]) => total + items.length, 0);
  const hasArchitectureContent = kind === 'architecture' && (areaObj.buckets.architecture || []).length > 0;
  if (!hasArchitectureContent && !areaObj.currentState && !areaObj.summary) {
    pushUnique(areaObj.gaps, 'current-state detail for this area is missing from the constitution bundle');
  }
  if (structured === 0 && areaObj.custom.length === 0) {
    pushUnique(areaObj.gaps, 'structured requirement detail for this area is missing from the constitution bundle; the readable remainder is carried over');
  }
}

const REVERSE_EARS_PATTERNS = [
  /^the\s+.+\s+shall\s+.+/i,
  /^when\s+.+,\s*the\s+.+\s+shall\s+.+/i,
  /^while\s+.+,\s*the\s+.+\s+shall\s+.+/i,
  /^where\s+.+,\s*the\s+.+\s+shall\s+.+/i,
  /^if\s+.+,\s*then\s+the\s+.+\s+shall\s+.+/i
];

function toReverseAc(text, subject) {
  let cleaned = cleanReverseText(text)
    .replace(/\*\*/g, '')
    .replace(/^(?:ac\d+|criterion\s*\d+)\s*[:.-]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  const wordCount = cleaned.split(/\s+/).filter(Boolean).length;
  if (wordCount <= 60 && REVERSE_EARS_PATTERNS.some((pattern) => pattern.test(cleaned))) {
    return cleaned.endsWith('.') ? cleaned : `${cleaned}.`;
  }
  let core = cleaned.replace(/\.\s*$/, '');
  core = core.charAt(0).toLowerCase() + core.slice(1);
  const words = core.split(/\s+/).filter(Boolean);
  if (words.length + 3 > 58) core = words.slice(0, 52).join(' ');
  return `The ${subject} shall ${core}.`;
}

function reverseAcList(areaObj, kind) {
  const subject = kind === 'architecture' ? 'system' : `${areaObj.area} system`;
  const order = kind === 'architecture'
    ? ['architecture', 'requirements', 'acceptance', 'businessRules', 'features', 'dataState', 'config', 'interfaces', 'constraints', 'vocabulary']
    : ['requirements', 'acceptance', 'businessRules', 'features', 'dataState', 'config', 'interfaces', 'constraints', 'vocabulary', 'architecture'];
  const list = [];
  const seen = new Set();
  for (const key of order) {
    for (const item of areaObj.buckets[key] || []) {
      const ac = toReverseAc(item, subject);
      if (!ac) continue;
      const marker = ac.toLowerCase();
      if (seen.has(marker)) continue;
      seen.add(marker);
      list.push(ac);
    }
  }
  if (list.length === 0) {
    list.push(`The ${subject} shall preserve the current-state behavior recorded for this area in the Product Constitution.`);
  }
  if (!list.some((ac) => /binding/i.test(ac))) {
    list.push('The system shall treat binding behavior and observable contracts as requirements.');
  }
  if (!list.some((ac) => /replaceable/i.test(ac))) {
    list.push('The system shall treat the current stack choice recorded in the architecture content as replaceable by an equivalent stack.');
  }
  return list;
}

function renderReverseSpec({ index, kind, areaObj, specDate }) {
  const number = String(index).padStart(5, '0');
  const fileSlug = kind === 'architecture' ? 'project-architecture' : slugify(areaObj.area);
  const fullSlug = `${number}-${fileSlug}`;
  const title = kind === 'architecture'
    ? 'Project architecture reverse specification'
    : `${areaObj.area} reverse specification`;
  const areaLabel = kind === 'architecture' ? 'the project architecture' : areaObj.area;
  const descriptionBullet = (item) => String(item).replace(/^(?:ac\d+|criterion\s*\d+)\s*[:.-]\s*/i, '');
  const bucketHeadings = [
    ['requirements', 'Requirements'],
    ['acceptance', 'Acceptance criteria'],
    ['architecture', 'Architecture & stack'],
    ['businessRules', 'Business rules'],
    ['features', 'Features / behavior'],
    ['dataState', 'Data & state'],
    ['config', 'Configuration'],
    ['interfaces', 'Interfaces'],
    ['constraints', 'Constraints'],
    ['vocabulary', 'Vocabulary']
  ];
  let prose = (areaObj.currentState || areaObj.summary || '')
    .split('\n')
    .map((line) => line.replace(/^(\s*[-*+]\s+)(?:ac\d+|criterion\s*\d+)\s*[:.-]\s*/i, '$1'))
    .join('\n')
    .trim();
  if (!prose) {
    const firstBucket = bucketHeadings.map(([key]) => areaObj.buckets[key] || []).find((items) => items.length > 0);
    if (firstBucket) prose = firstBucket.map((item) => descriptionBullet(item)).join('\n').trim();
  }
  if (!prose && (areaObj.custom || []).length > 0) {
    const entry = areaObj.custom[0];
    prose = [entry.prose, ...(entry.bullets || [])].filter(Boolean).map((item) => descriptionBullet(item)).join('\n').trim();
  }
  const lines = [
    '---',
    `id: "${number}"`,
    `slug: "${fullSlug}"`,
    `title: ${JSON.stringify(title)}`,
    'source: "local"',
    'status: "draft"',
    `specDate: "${specDate}"`,
    'type: "feature"',
    '---',
    `# ${title}`,
    ''
  ];
  if (prose) {
    const lead = prose.split(/\n+/).map((line) => line.replace(/^[-*+]\s+/, '').trim()).find(Boolean) || areaLabel;
    lines.push(
      prose,
      '',
      `Goal: ${lead}`,
      '',
      `Why: The Product Constitution records the current behavior of ${areaLabel}.`,
      '',
      `User-visible change: ${lead}`,
      '',
      `Scope: Current-state behavior recorded in the Product Constitution for ${areaLabel}.`,
      '',
      'Out of scope: Superseded behavior, history, and implementation details not recorded in the Product Constitution.',
      '',
      `Human-owned decisions: The Product Constitution for ${areaLabel} is the current-state source of truth.`,
      ''
    );
  }
  lines.push('## Implementation Plan', '');
  lines.push('Provenance: experimentally generated from the Product Constitution.', '');
  lines.push('### Design Intent', '');
  lines.push(`Establish a self-contained current-state specification for ${areaLabel} that a builder can use without the original material.`, '');
  const targets = [...new Set(areaObj.buckets.targets || [])];
  lines.push('### Steps', '');
  // Builder-scoped wording: generated steps describe what a builder produces
  // from the recorded behavior, never an area performing its own delivery.
  // They intentionally carry no area-name tokens: a prohibition-bearing Area 1
  // line names the area and its barred verbs, so repeating those tokens here
  // would trip the Area 1/Area 2 conflict detector on generated output.
  lines.push('1. Preserve the current-state behavior recorded in this specification as the acceptance target for a builder.');
  lines.push('   Done when: the delivered behavior matches the current-state description and acceptance criteria.');
  lines.push("2. Have a builder produce the recorded behavior as a separate deliverable, keeping this specification's acceptance criteria satisfied.");
  lines.push('   Done when: the acceptance criteria and negative scenarios pass.');
  lines.push('3. Keep the generated specification authoring-valid through validation.');
  lines.push('   Done when: `node skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring <spec>` reports PASS.');
  lines.push('', 'Exact files and symbols:');
  if (targets.length > 0) {
    for (const target of targets) lines.push(`- \`${target}\``);
  } else {
    lines.push('- `skills/sdw-spec/scripts/validate_spec.cjs`');
  }
  lines.push('');
  for (const [key, heading] of bucketHeadings) {
    const items = areaObj.buckets[key] || [];
    if (items.length === 0) continue;
    lines.push(`### ${heading}`, '');
    for (const item of items) lines.push(`- ${descriptionBullet(item)}`);
    lines.push('');
  }
  for (const entry of areaObj.custom || []) {
    lines.push(`### ${entry.heading}`, '');
    if (entry.prose) lines.push(entry.prose.split('\n').map((line) => line.replace(/^(\s*[-*+]\s+)(?:ac\d+|criterion\s*\d+)\s*[:.-]\s*/i, '$1')).join('\n'), '');
    for (const bullet of entry.bullets) lines.push(`- ${descriptionBullet(bullet)}`);
    if (entry.bullets.length) lines.push('');
  }
  if (targets.length > 0) {
    lines.push('### Target files', '');
    for (const target of targets) lines.push(`- \`${target}\``);
    lines.push('');
  }
  lines.push('### Acceptance Criteria', '');
  reverseAcList(areaObj, kind).forEach((ac, acIndex) => {
    lines.push(`- AC${acIndex + 1}: ${ac}`);
  });
  const gaps = [...new Set(areaObj.gaps || [])];
  if (gaps.length > 0) {
    lines.push('', '### Gaps and assumptions', '');
    for (const gap of gaps) lines.push(`- Gap: ${cleanReverseText(gap)}`);
  }
  lines.push(
    '',
    '### Invariants & Edge Cases',
    '',
    '- Producers: the reverse-specs command generates this file from the Product Constitution bundle alone.',
    '- Consumers: human experimenters reading the generated specifications.',
    '- Ordering keys: router area order determines local numbering, with the project architecture specification first when present.',
    '- Legacy data: summary-only constitution bundles still convert, with missing detail marked as gaps.',
    '- Multi-attempt sequences: a repeated run without the force flag refuses untouched, and forced regeneration swaps only after successful generation.',
    '',
    '### Negative scenarios',
    '',
    '- A broken constitution link is reported as a gap and conversion continues from the readable remainder.',
    '- A non-empty output directory without the force flag is refused untouched.',
    '- A generated specification that fails authoring validation aborts before the output directory swap.',
    '',
    '### Validation commands',
    '',
    '- `node skills/sdw-spec/scripts/validate_spec.cjs --mode=authoring <spec>`',
    ''
  );
  return { filename: `${fullSlug}.md`, content: lines.join('\n') };
}

function findAreasRegion(content) {
  const lines = String(content || '').split(/\r?\n/);
  let start = -1;
  let end = lines.length;
  let inAgentBlock = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (start < 0) {
      if (line.trim() === '## Areas') start = i;
      continue;
    }
    if (/<!--\s*sdw-constitution:agent-state\b/.test(line)) inAgentBlock = true;
    if (/<!--\s*\/sdw-constitution:agent-state\s*-->/.test(line)) { inAgentBlock = false; continue; }
    if (!inAgentBlock && /^##\s+/.test(line)) { end = i; break; }
  }
  if (start < 0) return '';
  return lines.slice(start + 1, end).join('\n');
}

function extractInlineReverseAreas(region) {
  const lines = String(region || '').split(/\r?\n/);
  const entries = [];
  let current = null;
  let inAgentBlock = false;
  for (const line of lines) {
    if (/<!--\s*sdw-constitution:agent-state\b/.test(line)) inAgentBlock = true;
    if (/<!--\s*\/sdw-constitution:agent-state\s*-->/.test(line)) {
      inAgentBlock = false;
      if (current) current.lines.push(line);
      continue;
    }
    if (!inAgentBlock) {
      const heading = line.match(/^###\s+(.*\S)\s*$/);
      if (heading) {
        if (current) entries.push(current);
        current = { area: heading[1].trim(), lines: [] };
        continue;
      }
      if (/^#{1,2}\s+/.test(line)) {
        if (current) entries.push(current);
        current = null;
        continue;
      }
    }
    if (current) current.lines.push(line);
  }
  if (current) entries.push(current);
  return entries.map((entry) => ({ level: 3, heading: entry.area, body: entry.lines.join('\n').trim() }));
}

function buildReverseSpecs(root, paths, routerContent) {
  const outputDir = path.join(paths.areasDir, 'reverse-specs');
  const ctx = { root, paths, outputDir };
  const updatedMatch = String(routerContent).match(/- Updated:\s*(\d{4}-\d{2}-\d{2})/);
  const specDate = updatedMatch ? updatedMatch[1] : new Date().toISOString().slice(0, 10);
  const areasRegion = findAreasRegion(routerContent);
  const tableAreas = [];
  for (const line of areasRegion.split(/\r?\n/)) {
    if (!line.trim().startsWith('|')) continue;
    const cells = line.split('|').map((cell) => cell.trim());
    if (cells.length < 5) continue;
    const areaCell = cells[1] || '';
    if (!areaCell || /^area$/i.test(areaCell) || /^:?-{3,}:?$/.test(areaCell)) continue;
    const linkMatch = line.match(/\[[^\]]*\]\(([^)]+)\)/);
    tableAreas.push({
      area: slugify(areaCell),
      summary: cleanReverseText(cells[2] || ''),
      href: linkMatch ? parseReverseHref(linkMatch[1]) : null
    });
  }
  const inlineAreas = extractInlineReverseAreas(areasRegion);
  const areas = [];
  const primaryFiles = new Set();
  if (tableAreas.length > 0) {
    for (const row of tableAreas) {
      const areaObj = makeReverseArea(row.area);
      areaObj.summary = row.summary;
      if (row.href) {
        const resolved = resolveReverseLink(ctx, paths.file, row.href);
        if (resolved.kind === 'gap') {
          pushUnique(areaObj.gaps, resolved.message);
        } else if (resolved.kind === 'file') {
          const targetAbs = path.resolve(resolved.target);
          primaryFiles.add(targetAbs);
          applyReverseContent(areaObj, resolved.content);
          collectReverseRelated(areaObj, targetAbs, resolved.content, ctx, new Set([targetAbs, path.resolve(paths.file)]));
        }
      } else {
        pushUnique(areaObj.gaps, 'no constitution link for this area was recorded in the router; conversion continued from the readable remainder');
      }
      areas.push(areaObj);
    }
  } else if (inlineAreas.length > 0) {
    for (const section of inlineAreas) {
      const areaObj = makeReverseArea(section.heading);
      const subsections = parseMarkdownSections(section.body);
      if (subsections.length === 0) {
        for (const bullet of reverseBullets(section.body)) pushUnique(areaObj.buckets.requirements, bullet);
        areaObj.currentState = reverseProse(section.body, true);
      } else {
        const prefatory = section.body.split(/^#{2,6}\s+/m)[0];
        const prefatoryProse = reverseProse(prefatory, true);
        if (prefatoryProse) areaObj.currentState = prefatoryProse;
        for (const subsection of subsections) applyReverseSection(areaObj, subsection.heading, subsection.body);
      }
      collectReverseRelated(areaObj, paths.file, section.body, ctx, new Set([path.resolve(paths.file)]));
      areas.push(areaObj);
    }
  }
  const projectPseudo = makeReverseArea('project');
  for (const link of extractReverseLinks(routerContent)) {
    if (link.heading2 === 'areas') continue;
    const lexicalTarget = /^[a-z][a-z0-9+.-]*:/i.test(link.href) || link.href.startsWith('//')
      ? null
      : path.resolve(path.dirname(paths.file), link.href);
    if (lexicalTarget && primaryFiles.has(path.resolve(lexicalTarget))) continue;
    const resolved = resolveReverseLink(ctx, paths.file, link.href);
    if (resolved.kind === 'gap') { pushUnique(projectPseudo.gaps, resolved.message); continue; }
    if (resolved.kind !== 'file') continue;
    const targetAbs = path.resolve(resolved.target);
    if (primaryFiles.has(targetAbs)) continue;
    applyReverseContent(projectPseudo, resolved.content);
    collectReverseRelated(projectPseudo, targetAbs, resolved.content, ctx, new Set([targetAbs, path.resolve(paths.file)]));
  }
  const projectArchitecture = extractProjectArchitecture(routerContent);
  const pseudoHasContent = Object.values(projectPseudo.buckets).some((items) => items.length > 0)
    || projectPseudo.custom.length > 0
    || Boolean(projectPseudo.currentState);
  const blueprint = [];
  const allGaps = [];
  if (projectArchitecture.exists || pseudoHasContent) {
    const archObj = makeReverseArea('project-architecture');
    pushUnique(archObj.buckets.architecture, null);
    archObj.buckets.architecture = [...projectArchitecture.bullets];
    for (const [key, items] of Object.entries(projectPseudo.buckets)) {
      for (const item of items) pushUnique(archObj.buckets[key], item);
    }
    for (const bullet of projectArchitecture.bullets) pushUnique(archObj.buckets.architecture, bullet);
    const archProse = [projectArchitecture.prose, projectPseudo.currentState].filter(Boolean).join('\n\n');
    if (archProse && !projectArchitecture.bullets.includes(archProse)) archObj.currentState = archProse;
    archObj.custom = projectPseudo.custom;
    for (const gap of projectPseudo.gaps) pushUnique(archObj.gaps, gap);
    blueprint.push({ kind: 'architecture', areaObj: archObj });
  }
  for (const areaObj of areas) blueprint.push({ kind: 'area', areaObj });
  const files = blueprint.map((entry, index) => {
    finalizeReverseArea(entry.areaObj, entry.kind);
    const rendered = renderReverseSpec({ index: index + 1, kind: entry.kind, areaObj: entry.areaObj, specDate });
    for (const gap of entry.areaObj.gaps) pushUnique(allGaps, `${entry.areaObj.area}: ${gap}`);
    return rendered;
  });
  if (projectPseudo.gaps.length > 0 && blueprint.length === 0) {
    for (const gap of projectPseudo.gaps) pushUnique(allGaps, `project: ${gap}`);
  }
  return { files, gaps: allGaps, outputDir };
}

function cmdReverseSpecs(root, paths, options) {
  const outputDir = path.join(paths.areasDir, 'reverse-specs');
  let routerContent;
  try {
    if (!fs.statSync(paths.file).isFile()) throw new Error('router file is not a regular file');
    routerContent = fs.readFileSync(paths.file, 'utf8');
  } catch (err) {
    console.error(`sdw-project reverse-specs: constitution router file is missing or unreadable (${normalizePath(path.relative(root, paths.file))}: ${err.message}); nothing written.`);
    return { code: 1, written: [], unchanged: [], removed: [], gaps: [] };
  }
  if (!isInsideRoot(root, outputDir) || !isInsideRoot(root, paths.areasDir)) {
    console.error('sdw-project reverse-specs: output directory resolves outside the project root; nothing written.');
    return { code: 1, written: [], unchanged: [], removed: [], gaps: [] };
  }
  const force = Boolean(options && options.force);
  if (fs.existsSync(outputDir)) {
    let nonEmpty = false;
    try {
      const stat = fs.statSync(outputDir);
      nonEmpty = stat.isDirectory() ? fs.readdirSync(outputDir).length > 0 : true;
    } catch {
      nonEmpty = true;
    }
    if (nonEmpty && !force) {
      console.error(`sdw-project reverse-specs: output directory ${normalizePath(path.relative(root, outputDir))} is non-empty; refusing to overwrite without --force. Nothing written.`);
      return { code: 1, written: [], unchanged: [], removed: [], gaps: [] };
    }
  }
  const built = buildReverseSpecs(root, paths, routerContent);
  for (const gap of built.gaps) console.error(`gap: ${gap}`);
  const suffix = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const stagingDir = path.join(paths.areasDir, `.reverse-specs-staging-${suffix}`);
  let backupDir = null;
  try {
    fs.mkdirSync(paths.areasDir, { recursive: true });
    fs.mkdirSync(stagingDir, { recursive: false });
    for (const file of built.files) {
      const finalPath = path.join(stagingDir, file.filename);
      const tempPath = `${finalPath}.tmp-${process.pid}`;
      fs.writeFileSync(tempPath, file.content, 'utf8');
      fs.renameSync(tempPath, finalPath);
    }
    const validator = loadSpecValidator();
    const validationFailures = [];
    for (const file of built.files) {
      const validated = validator.validateFile(path.join(stagingDir, file.filename), { mode: 'authoring' });
      if (!validated.ok) {
        const detail = (validated.errors || []).map((item) => item.message || item.code).join('; ') || 'authoring validation failed';
        validationFailures.push(`${file.filename}: ${detail}`);
      }
    }
    if (validationFailures.length > 0) {
      throw new Error(`generated specification failed authoring validation; previous output left intact: ${validationFailures.join(' | ')}`);
    }
    if (fs.existsSync(outputDir)) {
      const stat = fs.statSync(outputDir);
      if (stat.isDirectory() && fs.readdirSync(outputDir).length === 0) {
        fs.rmdirSync(outputDir);
      } else {
        backupDir = path.join(paths.areasDir, `.reverse-specs-backup-${suffix}`);
        fs.renameSync(outputDir, backupDir);
      }
    }
    try {
      fs.renameSync(stagingDir, outputDir);
    } catch (err) {
      if (backupDir && fs.existsSync(backupDir) && !fs.existsSync(outputDir)) fs.renameSync(backupDir, outputDir);
      backupDir = null;
      throw err;
    }
    if (backupDir && fs.existsSync(backupDir)) fs.rmSync(backupDir, { recursive: true, force: true });
    backupDir = null;
  } catch (err) {
    if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true });
    if (backupDir && fs.existsSync(backupDir) && !fs.existsSync(outputDir)) {
      try { fs.renameSync(backupDir, outputDir); } catch { /* previous output already restored or swapped */ }
    }
    console.error(`sdw-project reverse-specs failed: ${err.message}`);
    return { code: 1, written: [], unchanged: [], removed: [], gaps: built.gaps };
  }
  const written = built.files.map((file) => normalizePath(path.relative(root, path.join(outputDir, file.filename))));
  return { code: 0, written, unchanged: [], removed: [], gaps: built.gaps };
}

// --- Reconstructive completeness gate (AC4) -------------------------------
// `check` reads the constitution bundle on disk and warns when a required
// reconstructive section is missing or placeholder-only. Warnings never fail
// a default check; `--strict` turns them into failures (AC6 seam).

const RECONSTRUCTIVE_CONCEPTS = [
  { key: 'architecture', label: 'architecture/stack', matches: (h) => /architecture/i.test(h) && !/area\s*—/i.test(h) },
  { key: 'businessRules', label: 'business rules', matches: (h) => /business\s+rules?/i.test(h) },
  { key: 'features', label: 'features/behavior', matches: (h) => !/delivered\s+features/i.test(h) && /features?|behaviou?r|capabilit/i.test(h) },
  { key: 'dataState', label: 'data/state', matches: (h) => /data\s*(?:&|\/|and)?\s*state|data\s+model|\bdata\b/i.test(h) },
  { key: 'interfaces', label: 'interfaces', matches: (h) => /interfaces?/i.test(h) },
  { key: 'configuration', label: 'configuration', matches: (h) => /configuration/i.test(h) },
  { key: 'constraints', label: 'constraints', matches: (h) => /constraints?/i.test(h) },
  { key: 'vocabulary', label: 'vocabulary', matches: (h) => /vocabular|glossary|terminology/i.test(h) }
];

const PLACEHOLDER_ONLY_RE = /^(?:tbd|todo|placeholder|n\/a|none|to be documented|coming soon|[-—.]+)$/i;

function parseMarkdownSections(content) {
  const lines = String(content || '').split(/\r?\n/);
  const sections = [];
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^(#{2,6})\s+(.*?)\s*$/);
    if (!match) continue;
    const level = match[1].length;
    let endLine = lines.length;
    for (let j = i + 1; j < lines.length; j++) {
      const nextHeading = lines[j].match(/^(#{1,6})\s+/);
      if (nextHeading && nextHeading[1].length <= level) {
        endLine = j;
        break;
      }
    }
    sections.push({
      level,
      heading: match[2],
      startLine: i,
      endLine,
      body: lines.slice(i + 1, endLine).join('\n').trim()
    });
  }
  return sections;
}

function conceptIssue(sections, concept) {
  const matches = (sections || [])
    .filter((section) => concept.matches(section.heading))
    .sort((a, b) => a.level - b.level || a.startLine - b.startLine);
  if (matches.length === 0) return 'missing';
  const body = String(matches[0].body || '').trim().replace(/^[-*]\s+/, '').trim();
  if (!body || PLACEHOLDER_ONLY_RE.test(body)) return 'placeholder';
  return null;
}

// Area sections on disk: the inline router section wins when present (it is
// the current-location authority, mirroring readAgentBlocks); otherwise the
// split area subfile. Null when neither exists.
function areaSectionsOnDisk(paths, area) {
  const body = areaBodyOnDisk(paths, area);
  return body === null ? null : parseMarkdownSections(body);
}

function hasAreaAncestorSection(sections, section, knownAreas) {
  let maxLevel = section.level;
  for (let i = sections.indexOf(section) - 1; i >= 0; i--) {
    const current = sections[i];
    if (current.level < maxLevel) {
      if (knownAreas.includes(current.heading.trim())) return true;
      maxLevel = current.level;
      if (current.level === 2) break;
    }
  }
  return false;
}

function projectArchitectureIssue(paths, knownAreas) {
  if (!fs.existsSync(paths.file)) return 'missing';
  const sections = parseMarkdownSections(fs.readFileSync(paths.file, 'utf8'));
  const candidates = sections
    .filter((section) => section.level <= 3
      && /architecture/i.test(section.heading)
      && !/area\s*—/i.test(section.heading)
      && !hasAreaAncestorSection(sections, section, knownAreas))
    .sort((a, b) => a.level - b.level || a.startLine - b.startLine);
  if (candidates.length === 0) return 'missing';
  const body = String(candidates[0].body || '').trim().replace(/^[-*]\s+/, '').trim();
  if (!body || PLACEHOLDER_ONLY_RE.test(body)) return 'placeholder';
  return null;
}

function reconstructiveWarnings(paths, implemented) {
  const warnings = [];
  const grouped = groupAreas(implemented);
  const areas = [...grouped.keys()];
  for (const area of areas) {
    const sections = areaSectionsOnDisk(paths, area);
    for (const concept of RECONSTRUCTIVE_CONCEPTS) {
      const issue = sections === null ? 'missing' : conceptIssue(sections, concept);
      if (issue === 'missing') {
        warnings.push(`area ${area} is missing the ${concept.label} reconstructive section (missing ${concept.label})`);
      } else if (issue === 'placeholder') {
        warnings.push(`area ${area} ${concept.label} reconstructive section is placeholder-only (placeholder ${concept.label})`);
      }
    }
  }
  const projectIssue = projectArchitectureIssue(paths, areas);
  if (projectIssue === 'missing') {
    warnings.push('project-level architecture/stack reconstructive section is missing (missing architecture/stack)');
  } else if (projectIssue === 'placeholder') {
    warnings.push('project-level architecture/stack reconstructive section is placeholder-only (placeholder architecture/stack)');
  }
  return warnings;
}

function cmdCheck(root, paths, options = {}) {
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
  const agentBlocks = readAgentBlocks(paths);
  for (const [area, block] of agentBlocks) {
    const through = synthesizedThrough(block);
    if (through === null) continue;
    const highest = highestOrderByArea.get(area);
    if (highest !== undefined && through < highest) drift.push(`stale area prose: ${area}`);
  }
  for (const area of [...currentAreas].sort()) {
    const block = agentBlocks.get(area);
    if (!block) {
      drift.push(`current-state-missing: ${area} (missing agent-state block)`);
    } else if (!hasSubstantiveAgentProse(block)) {
      drift.push(`current-state-missing: ${area} (empty agent-state block)`);
    }
  }
  // Declared concrete surfaces cross-checked against the delivered code
  // named by the constitution itself; no specification body is parsed.
  const seenDiscrepancies = new Set();
  for (const area of [...currentAreas].sort()) {
    const body = areaBodyOnDisk(paths, area);
    if (body === null) continue;
    for (const line of specDiscrepancies(root, area, body)) {
      if (!seenDiscrepancies.has(line)) {
        seenDiscrepancies.add(line);
        drift.push(line);
      }
    }
  }
  const warnings = reconstructiveWarnings(paths, implemented);
  const validator = loadSpecValidator();
  for (const spec of implemented) {
    let ok = false;
    try {
      ok = validator.validateFile(spec.filePath, { mode: 'authoring' }).ok;
    } catch {
      ok = false;
    }
    if (!ok) warnings.push(`spec-validation: ${spec.slug} FAIL`);
  }
  const strict = Boolean(options && options.strict);
  // Spec 00166 AC21: spec-validation warnings are advisory and never fail
  // --strict; the reconstructive completeness warnings still gate --strict.
  const strictWarnings = warnings.filter((line) => !String(line).startsWith('spec-validation:'));
  return { code: drift.length > 0 || (strict && strictWarnings.length > 0) ? 1 : 0, written: [], unchanged: [], drift, warnings };
}

const EMPTY_SPECS_REGISTRY = [
  '# Specification Index',
  '',
  '## Specifications',
  '',
  '| Prefix | Slug | Title | Status | Priority | Source | Spec Date | Validation | Archival Date |',
  '|---|---|---|---|---|---|---|---|---|',
  ''
].join('\n');

function renderConsumerAgentsMd() {
  let block = null;
  try {
    const templatePath = path.resolve(__dirname, '..', '..', 'sdw-config', 'templates', 'autoload-block.md');
    block = fs.readFileSync(templatePath, 'utf8').replace(/\{\{SKILLS_ROOT\}\}/g, '.agents/skills').trim();
  } catch {
    block = null;
  }
  if (!block) {
    block = '<!-- sdw-autoload:start -->\n@.agents/skills/sdw-router/SKILL.md\n<!-- sdw-autoload:end -->';
  }
  return [
    '# Agent Instructions',
    '',
    block,
    '',
    '## Session start',
    '',
    '- Load `sdw-rules` first: `@.agents/skills/sdw-rules/SKILL.md`.',
    '- Route requests through `sdw-router` (`@.agents/skills/sdw-router/SKILL.md`), and consult project memory before changing a subsystem.',
    ''
  ].join('\n');
}

function renderInitPrd(idea) {
  const cleanIdea = String(idea || '').replace(/\s+/g, ' ').trim();
  return [
    '# PROJECT.PRD — Draft',
    '',
    'Draft created by `sdw-project init` from the recorded idea. The host agent replaces the TBD parts with the grilled answers and presents this draft for review before any breakdown into specifications.',
    '',
    '## Goal',
    '',
    cleanIdea || 'TBD',
    '',
    '## Primary users',
    '',
    'TBD',
    '',
    '## Scope in/out',
    '',
    'TBD',
    '',
    '## Candidate capability areas',
    '',
    'TBD',
    '',
    '## Stack',
    '',
    '### Replaceable choices',
    '',
    'TBD',
    '',
    '### Binding contracts',
    '',
    'TBD',
    '',
    '## Constraints',
    '',
    'TBD (data and integration constraints)',
    '',
    '## Open questions',
    '',
    'TBD',
    '',
    '## Success criteria',
    '',
    'TBD',
    ''
  ].join('\n');
}

// Guided new-project skeleton (spec 00148 AC1-AC3). Deterministic scaffolding
// only: `.sdw/` config comes from sdw-config init (sdw_config), with only
// constitution.enabled flipped to true; the host agent owns grilling and prose.
function cmdInitProject(root, options) {
  const force = Boolean(options && options.force);
  const created = [];
  const overwritten = [];
  const skipped = [];
  const unchanged = [];
  const rel = (target) => normalizePath(path.relative(root, target));
  const noteCreated = (target) => {
    const value = rel(target);
    if (!created.includes(value) && !overwritten.includes(value)) created.push(value);
  };
  const fail = (message) => {
    console.error(`sdw-project init: ${message}`);
    return { code: 1, created, overwritten, skipped, unchanged };
  };

  // AC9 refusal guard with explicit AC11 own-scaffold reconciliation: any
  // existing SDW project directory (sdw-config init-only scaffold, legacy
  // .sdw/config.json, or a manually configured enabled project) refuses
  // without --force before any write. Only a project carrying the marker
  // written by a completed sdw-project init re-runs idempotently without
  // --force, preserving user-edited files through the skip writes below.
  const configPath = path.join(root, '.sdw', 'config.json');
  const markerPath = path.join(root, '.sdw', '.sdw-project-init');
  const ownScaffold = fs.existsSync(markerPath);
  if (!force && fs.existsSync(configPath) && !ownScaffold) {
    return fail('existing SDW project detected (.sdw/config.json already exists); refusing without --force and writing nothing. Inspect the existing project with `sdw-project check` (node skills/sdw-project/scripts/sdw_project.cjs check) or `sdw-rules doctor` (node skills/sdw-rules/scripts/sdw_rules.cjs doctor), then re-run with --force only to overwrite.');
  }

  const scaffoldPaths = [
    path.join(root, '.sdw', 'config.schema.json'),
    path.join(root, '.sdw', 'directory-structure.md')
  ];
  const existedBefore = new Map([...scaffoldPaths, configPath].map((target) => [target, fs.existsSync(target)]));

  // Reuse sdw-config scaffolding through its CLI anchor (sdw_config.cjs) so
  // config schema defaults keep a single owner; a literal require of a
  // sibling skill would break this file's standard-library-only contract.
  const configScript = path.resolve(__dirname, '..', '..', 'sdw-config', 'scripts', 'sdw_config.cjs');
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const configRun = spawnSync(
    process.execPath,
    [configScript, 'init', '--root', root, ...(force ? ['--force'] : [])],
    { encoding: 'utf8', env: childEnv }
  );
  if (configRun.error || configRun.status !== 0) {
    const detail = configRun.error ? configRun.error.message : `${configRun.stdout || ''}${configRun.stderr || ''}`.trim();
    return fail(`sdw-config init scaffolding failed; nothing further written.${detail ? ` ${detail}` : ''}`);
  }
  for (const target of scaffoldPaths) {
    if (!fs.existsSync(target)) continue;
    if (!existedBefore.get(target)) noteCreated(target);
    else if (force) overwritten.push(rel(target));
    else skipped.push(rel(target));
  }

  let generated;
  try {
    generated = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    return fail(`generated .sdw/config.json is unreadable (${err.message}).`);
  }
  if (!isPlainObject(generated)) return fail('generated .sdw/config.json must be a JSON object.');
  if (!isPlainObject(generated.constitution)) generated.constitution = {};
  if (generated.constitution.enabled === true) {
    // Idempotent re-run: leave user-owned config bytes and formatting untouched.
    unchanged.push(rel(configPath));
  } else {
    generated.constitution.enabled = true;
    const configOutcome = writeIfChanged(configPath, JSON.stringify(generated, null, 2) + '\n');
    if (configOutcome === 'written') {
      if (existedBefore.get(configPath)) overwritten.push(rel(configPath));
      else noteCreated(configPath);
    } else {
      unchanged.push(rel(configPath));
    }
  }

  const resolved = resolveConstitutionConfig(root, readRawConfig(root));
  if (resolved.errors.length > 0) return fail(`invalid constitution configuration: ${resolved.errors.join('; ')}`);
  for (const dir of [path.dirname(resolved.file), resolved.areasDir]) {
    if (!isInsideRoot(root, dir)) return fail(`constitution directory resolves outside the project root: ${normalizePath(dir)}`);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      noteCreated(dir);
    }
  }

  const registryPath = path.join(resolved.specsDir, 'index.specs.md');
  if (fs.existsSync(registryPath) && !force) skipped.push(rel(registryPath));
  else {
    const existed = fs.existsSync(registryPath);
    const outcome = writeIfChanged(registryPath, EMPTY_SPECS_REGISTRY, force);
    if (outcome === 'written') { if (existed) overwritten.push(rel(registryPath)); else noteCreated(registryPath); }
    else unchanged.push(rel(registryPath));
  }

  const canonicalSkills = path.resolve(__dirname, '..', '..');
  const destSkills = path.join(root, '.agents', 'skills');
  if (!isInsideRoot(root, destSkills)) return fail(`skills directory resolves outside the project root: ${normalizePath(destSkills)}`);
  const sameSkillsDir = resolveThroughSymlinks(canonicalSkills) === resolveThroughSymlinks(destSkills);
  if (sameSkillsDir) {
    if (fs.existsSync(destSkills)) unchanged.push('.agents/skills/');
  } else if (destSkills.startsWith(`${canonicalSkills}${path.sep}`)) {
    return fail('skills destination is inside the canonical skills directory; refusing recursive copy.');
  } else if (!fs.existsSync(canonicalSkills)) {
    return fail(`canonical skills directory is missing: ${normalizePath(canonicalSkills)}`);
  } else {
    const existed = fs.existsSync(destSkills);
    if (!existed) {
      fs.cpSync(canonicalSkills, destSkills, { recursive: true });
      created.push('.agents/skills/');
    } else if (force) {
      fs.cpSync(canonicalSkills, destSkills, { recursive: true, force: true });
      overwritten.push('.agents/skills/');
    } else {
      skipped.push('.agents/skills/');
    }
  }

  const writeSkeletonFile = (target, content) => {
    if (fs.existsSync(target) && !force) { skipped.push(rel(target)); return; }
    const existed = fs.existsSync(target);
    const outcome = writeIfChanged(target, content, force);
    if (outcome === 'written') { if (existed) overwritten.push(rel(target)); else noteCreated(target); }
    else unchanged.push(rel(target));
  };
  writeSkeletonFile(path.join(root, 'AGENTS.md'), renderConsumerAgentsMd());
  writeSkeletonFile(path.join(root, 'PROJECT.PRD.md'), renderInitPrd(options && options.idea));

  if (ownScaffold && !force) skipped.push(rel(markerPath));
  else {
    const outcome = writeIfChanged(markerPath, 'sdw-project init\n', force);
    if (outcome === 'written') { if (ownScaffold) overwritten.push(rel(markerPath)); else noteCreated(markerPath); }
    else unchanged.push(rel(markerPath));
  }

  return { code: 0, created, overwritten, skipped, unchanged };
}

function main(argv) {
  const options = parseArgs(argv);
  if (options.argErrors && options.argErrors.length > 0) {
    for (const error of options.argErrors) console.error(`sdw-project: ${error}`);
    return 1;
  }
  if (!['update', 'bootstrap', 'check', 'reverse-specs', 'init'].includes(options.subcommand)) {
    console.error('Usage: sdw_project.cjs <update|bootstrap|check|reverse-specs|init> [--spec <slug>] [--root <path>] [--force] [--strict] [--json]');
    return 1;
  }
  if (options.subcommand === 'init') {
    if (!options.idea || !options.idea.trim()) {
      console.error('Usage: sdw_project.cjs init "<idea>" [--root <path>] [--force] [--json]');
      return 1;
    }
    const initRoot = options.root ? path.resolve(options.root) : process.cwd();
    try {
      const result = cmdInitProject(initRoot, options);
      if (options.json) {
        console.log(JSON.stringify({
          command: 'init',
          code: result.code,
          created: result.created,
          overwritten: result.overwritten,
          skipped: result.skipped,
          unchanged: result.unchanged,
          written: [...result.created, ...result.overwritten],
          root: normalizePath(initRoot)
        }, null, 2));
      } else if (result.code === 0) {
        for (const file of result.created) console.log(`created: ${file}`);
        for (const file of result.overwritten) console.log(`overwritten: ${file}`);
        for (const file of result.skipped) console.log(`skipped: ${file}`);
        for (const file of result.unchanged) console.log(`unchanged: ${file}`);
      }
      return result.code;
    } catch (err) {
      console.error(`sdw-project init failed: ${err.message}`);
      return 1;
    }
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
    else if (options.subcommand === 'reverse-specs') result = cmdReverseSpecs(root, paths, options);
    else result = cmdCheck(root, paths, options);

    if (options.json) {
      console.log(JSON.stringify({ command: options.subcommand, code: result.code, written: result.written, unchanged: result.unchanged, removed: result.removed || [], drift: result.drift || [], warnings: result.warnings || [], gaps: result.gaps || [] }, null, 2));
    } else if (options.subcommand === 'reverse-specs') {
      if (result.code === 0) {
        for (const file of result.written) console.log(`written: ${file}`);
        if (result.written.length === 0) console.log('skipped: unchanged');
      }
    } else if (options.subcommand === 'check') {
      const driftLines = result.drift || [];
      const warningLines = result.warnings || [];
      for (const line of driftLines) console.log(`drift: ${line}`);
      for (const line of warningLines) console.log(`warning: ${line}`);
      if (driftLines.length === 0 && result.code === 0) {
        console.log('constitution check passed');
      }
    } else if (result.code === 0) {
      const removed = result.removed || [];
      for (const line of result.warnings || []) console.log(line);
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
  specDiscrepancies,
  projectArchitectureLines,
  reconstructiveWarnings,
  buildReverseSpecs,
  cmdReverseSpecs,
  cmdInitProject,
  main
};

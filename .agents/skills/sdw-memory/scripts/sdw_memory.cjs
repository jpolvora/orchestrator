#!/usr/bin/env node
'use strict';
/**
 * sdw-memory Tier-3 helper (stdlib only: fs, path, child_process, os).
 * Central wrapper for product knowledge: query/record/forget/consolidate/classify
 * memory entries (trap|gap|pattern|error) across pluggable store backends.
 *
 * Backends live in separated contract files and are the only modules that
 * touch their store (see backends/base.cjs):
 *   - backends/traps.cjs   — local `.sdw/traps.md` table (read + write)
 *   - backends/files.cjs   — MEMORY.md / memory/*.md (read-only)
 *   - backends/wsmemo.cjs  — ws-memo vault via memo CLI (read + write)
 *   - constitution         — Product Constitution router/area files (read-only,
 *                            parsed inline below; owned/written by sdw-project)
 *   - history              — execution-history artifacts under `.sdw/state`
 *                            (read-only, parsed inline below; written by sdw-run)
 * This file only routes between backends; the constitution source is the one
 * read-only exception and never writes.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { createBackend } = require('./backends/base.cjs');
const { trapsPathFor } = require('./backends/traps.cjs');
const { memoDisabled, memoAvailable, resolveSkillDir, wsMemoStatus, runMemo, MEMO_TIMEOUT_WRITE_MS } = require('./backends/wsmemo.cjs');

const KINDS = new Set(['trap', 'gap', 'pattern', 'error']);
const CORE_MODULES = new Set(['fs', 'path', 'os', 'child_process', 'util', 'crypto']);
const QUERY_LIMIT_DEFAULT = 5;
const QUERY_LIMIT_MAX = 20;

function norm(p) {
  return String(p || '').replace(/\\/g, '/');
}

function findProjectRoot(startDir) {
  let curr = path.resolve(startDir || process.cwd());
  while (true) {
    if (fs.existsSync(path.join(curr, '.sdw')) ||
        fs.existsSync(path.join(curr, '.git')) ||
        fs.existsSync(path.join(curr, 'skills')) ||
        fs.existsSync(path.join(curr, 'package.json'))) {
      return curr;
    }
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  return path.resolve(startDir || process.cwd());
}

function keywordsOf(text) {
  return String(text || '').toLowerCase().split(/[^a-z0-9]+/)
    .filter(w => w.length > 2 && !['the', 'and', 'for', 'with', 'from', 'that', 'this'].includes(w));
}

function slugOf(text) {
  const slug = String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || null;
}

/* ---------------- unified operations (routing only) ---------------- */

function validateEntry(entry) {
  const errors = [];
  if (!entry || typeof entry !== 'object') return ['entry must be an object'];
  if (!KINDS.has(entry.kind)) errors.push(`kind must be one of ${[...KINDS].join('|')}`);
  if (typeof entry.title !== 'string' || entry.title.trim() === '') errors.push('title is required');
  if (typeof entry.avoid !== 'string' || entry.avoid.trim() === '') errors.push('avoid is required');
  if (typeof entry.action !== 'string' || entry.action.trim() === '') errors.push('action is required');
  if (entry.slug !== undefined && entry.slug !== null && !/^[a-z0-9][a-z0-9-]*$/.test(String(entry.slug))) {
    errors.push('slug must match ^[a-z0-9][a-z0-9-]*$');
  }
  return errors;
}

function capLimit(limit) {
  return Math.min(Math.max(parseInt(limit, 10) || QUERY_LIMIT_DEFAULT, 1), QUERY_LIMIT_MAX);
}

function kindOf(options) {
  return options.kind && KINDS.has(options.kind) ? options.kind : null;
}

/* ---------------- backend selection: CLI > config > availability ----------------
   `.sdw/config.json` may declare `{ "memory": { "backends": {
   "wsMemo": true|false, "traps": true|false, "files": true|false,
   "constitution": true|false, "history": true|false } } }`.
   Missing keys default to enabled. Explicit `--backend` pins the target set;
   requesting a config-disabled backend is an error. SDW_MEMORY_NO_MEMO=1 and
   an unreachable memo CLI always disable the ws-memo vault. */

function loadMemoryConfig(root) {
  try {
    const p = path.join(path.resolve(root), '.sdw', 'config.json');
    if (!fs.existsSync(p)) return {};
    const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
    const m = cfg && cfg.memory;
    return (m && typeof m === 'object' && !Array.isArray(m)) ? m : {};
  } catch (e) {
    return {};
  }
}

function backendsEnabled(root, requested) {
  const memCfg = loadMemoryConfig(root);
  const cfgBackends = memCfg && memCfg.backends && typeof memCfg.backends === 'object' ? memCfg.backends : {};
  const cfgFlag = (key) => cfgBackends[key] === undefined ? true : Boolean(cfgBackends[key]);
  const enabled = {
    'ws-memo': cfgFlag('wsMemo') && cfgFlag('ws-memo'),
    traps: cfgFlag('traps'),
    files: cfgFlag('files'),
    constitution: cfgFlag('constitution'),
    history: cfgFlag('history')
  };
  const want = requested === undefined ? 'auto' : String(requested).toLowerCase();
  if (!['auto', 'ws-memo', 'traps', 'files', 'constitution', 'history', 'all'].includes(want)) {
    return { error: `unknown backend "${requested}" (expected auto|ws-memo|traps|files|constitution|history|all)` };
  }
  return { enabled, want };
}

/* ---------------- constitution backend (read-only) ----------------
   The Product Constitution owned by sdw-project is a first-class read
   source: router (`constitution.file`) plus area subfiles under
   `constitution.areasDir`, or legacy inline router sections. Resolution
   is delegated to sdw-project when available (the writer's own resolver,
   as in sdw-ship-pr), with a small token-expansion fallback. Disabled,
   missing, or unreadable constitutions degrade to a skipped consult,
   never an error, so no caller blocks on the constitution. */

const CONSTITUTION_SNIPPET_LEN = 320;

function loadFullConfig(root) {
  try {
    const p = path.join(path.resolve(root), '.sdw', 'config.json');
    if (!fs.existsSync(p)) return {};
    const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
    return (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) ? cfg : {};
  } catch (e) {
    return {};
  }
}

function resolveConstitutionPaths(root) {
  const rootAbs = path.resolve(root);
  const raw = loadFullConfig(rootAbs);
  const constitution = (raw.constitution && typeof raw.constitution === 'object' && !Array.isArray(raw.constitution)) ? raw.constitution : {};
  const enabled = constitution.enabled === true;
  try {
    const proj = require('../../sdw-project/scripts/sdw_project.cjs');
    if (proj && typeof proj.resolveConstitutionConfig === 'function') {
      const resolved = proj.resolveConstitutionConfig(rootAbs, raw);
      if (resolved && Array.isArray(resolved.errors) && resolved.errors.length > 0) return { enabled: false };
      if (resolved && resolved.file && resolved.areasDir) {
        return { enabled, file: resolved.file, areasDir: resolved.areasDir };
      }
    }
  } catch (e) { /* fall through to the local token mirror below */ }
  const expand = (value, specsDirAbs, fileDirAbs) => {
    let expanded = String(value).trim().replace(/\\/g, '/');
    if (fileDirAbs) expanded = expanded.replace(/\{fileDir\}/g, norm(fileDirAbs));
    if (specsDirAbs) expanded = expanded.replace(/\{specsDir\}/g, norm(specsDirAbs));
    expanded = expanded.replace(/\{projectRoot\}/g, norm(rootAbs));
    expanded = expanded.replace(/\{skillsRoot\}/g, norm(path.join(rootAbs, 'skills')));
    return expanded;
  };
  const resolveAbs = (value) => path.isAbsolute(value) ? path.normalize(value) : path.resolve(rootAbs, value);
  const specsRaw = typeof raw.specsDir === 'string' && raw.specsDir.trim() ? raw.specsDir : '{projectRoot}/.sdw/specs';
  const specsAbs = resolveAbs(expand(specsRaw, null, null));
  const fileRaw = typeof constitution.file === 'string' && constitution.file.trim() ? constitution.file : '{specsDir}/constitution.md';
  const fileAbs = resolveAbs(expand(fileRaw, specsAbs, specsAbs));
  const areasRaw = typeof constitution.areasDir === 'string' && constitution.areasDir.trim() ? constitution.areasDir : '{fileDir}/constitution';
  const areasAbs = resolveAbs(expand(areasRaw, specsAbs, path.dirname(fileAbs)));
  const inside = (abs) => { const rel = path.relative(rootAbs, abs); return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..'); };
  if (!inside(fileAbs) || !inside(areasAbs)) return { enabled: false };
  return { enabled, file: fileAbs, areasDir: areasAbs };
}

function readTextFileIfFile(abs) {
  try {
    if (!abs || !fs.statSync(abs).isFile()) return null;
    return fs.readFileSync(abs, 'utf8');
  } catch (e) {
    return null;
  }
}

function cleanConstitutionText(raw) {
  return String(raw || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s*#{1,6}\s*/gm, ' ')
    .replace(/^\s*[-*]\s+/gm, ' ')
    .replace(/\|/g, ' ')
    .replace(/[`*_]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

function constitutionSections(raw) {
  const sections = [];
  for (const part of String(raw || '').split(/^##\s+/m).slice(1)) {
    const nl = part.indexOf('\n');
    const title = (nl >= 0 ? part.slice(0, nl) : part).trim().toLowerCase();
    sections.push({ title, body: nl >= 0 ? part.slice(nl + 1) : '' });
  }
  return sections;
}

function parseConstitutionRouter(routerText, routerAbs, areasDirAbs) {
  const areas = new Map();
  const implemented = new Map();
  const ensure = (slug) => {
    const key = String(slug || '').trim().toLowerCase();
    if (!key) return null;
    if (!areas.has(key)) areas.set(key, { area: key, summary: '', linkAbs: null, inlineRaw: '' });
    return areas.get(key);
  };
  let heading2 = '';
  let inlineArea = null;
  let inlineLines = [];
  const flushInline = () => {
    if (inlineArea && inlineLines.length > 0) inlineArea.inlineRaw = inlineLines.join('\n');
    inlineArea = null;
    inlineLines = [];
  };
  for (const rawLine of String(routerText || '').split(/\r?\n/)) {
    const h2 = rawLine.match(/^##\s+(.+?)\s*$/);
    if (h2) { flushInline(); heading2 = h2[1].trim().toLowerCase(); continue; }
    const h3 = rawLine.match(/^###\s+(.+?)\s*$/);
    if (h3) {
      flushInline();
      inlineArea = ensure(h3[1]);
      continue;
    }
    if (inlineArea) inlineLines.push(rawLine);
    const line = rawLine.trim();
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').map(c => c.trim());
    if (cells.length < 5) continue;
    if (!cells[1] || /^area$/i.test(cells[1]) || /^-+$/.test(cells[1])) continue;
    if (heading2.includes('implemented')) {
      const areaEntry = ensure(cells[5] || '');
      if (areaEntry) {
        if (!implemented.has(areaEntry.area)) implemented.set(areaEntry.area, []);
        implemented.get(areaEntry.area).push({ specSlug: cells[3] || '', title: cells[4] || '', prefix: cells[2] || '' });
      }
      continue;
    }
    // Areas table row: | Area | Summary | Specs | Details |
    const entry = ensure(cells[1]);
    if (!entry) continue;
    if (cells[2] && !/^-+$/.test(cells[2])) entry.summary = cells[2];
    const link = String(cells[4] || '').match(/\(([^)]+)\)/);
    if (link) {
      const target = link[1].split('#')[0].trim();
      if (target && !/^[a-z][a-z0-9+.-]*:/i.test(target)) {
        const linkAbs = path.resolve(path.dirname(routerAbs), target.replace(/\\/g, '/'));
        const relToAreas = path.relative(areasDirAbs, linkAbs);
        const insideAreas = relToAreas && relToAreas !== '..' && !relToAreas.startsWith('..' + path.sep);
        if (insideAreas) entry.linkAbs = linkAbs;
      }
    }
  }
  flushInline();
  // Discover area subfiles not linked from the router table.
  try {
    if (areasDirAbs && fs.statSync(areasDirAbs).isDirectory()) {
      for (const name of fs.readdirSync(areasDirAbs).sort()) {
        const m = name.match(/^area-([a-z0-9-]+)\.md$/i);
        if (!m) continue;
        const entry = ensure(m[1]);
        if (entry && !entry.linkAbs) entry.linkAbs = path.join(areasDirAbs, name);
      }
    }
  } catch (e) { /* areasDir absent or unreadable: router content still serves */ }
  return { areas, implemented };
}

function queryConstitution(root, text, options = {}) {
  const limit = Math.max(parseInt(options.limit, 10) || QUERY_LIMIT_DEFAULT, 1);
  const rootAbs = path.resolve(root);
  const skipped = { hints: [], skipped: true };
  const resolved = resolveConstitutionPaths(rootAbs);
  if (!resolved.enabled || !resolved.file) return skipped;
  const routerText = readTextFileIfFile(resolved.file);
  if (routerText === null) return skipped;
  const relOf = (abs) => norm(path.relative(rootAbs, abs));
  const { areas, implemented } = parseConstitutionRouter(routerText, resolved.file, resolved.areasDir);
  if (areas.size === 0) return { hints: [], skipped: false };
  const qLower = String(text || '').trim().toLowerCase();
  const keywords = [...new Set(keywordsOf(text))];
  const matches = (lower) => Boolean(lower) && ((qLower.length > 0 && lower.includes(qLower)) || keywords.some(k => lower.includes(k)));
  const scored = [];
  for (const entry of areas.values()) {
    let areaText = null;
    let areaAbs = null;
    const candidates = [entry.linkAbs, path.join(resolved.areasDir, `area-${entry.area}.md`)];
    for (const cand of candidates) {
      if (!cand) continue;
      const content = readTextFileIfFile(cand);
      if (content !== null) { areaText = content; areaAbs = cand; break; }
    }
    const sections = areaText !== null ? constitutionSections(areaText) : [];
    const sectionBody = (title) => { const s = sections.find(x => x.title === title); return s ? s.body : ''; };
    const agentState = areaText !== null ? areaText.match(/<!-- sdw-constitution:agent-state area:[^>]*-->([\s\S]*?)<!-- \/sdw-constitution:agent-state -->/) : null;
    let primaryRaw = '';
    let primaryAbs = resolved.file;
    if (agentState) { primaryRaw = agentState[1]; primaryAbs = areaAbs; }
    else if (sectionBody('current state')) { primaryRaw = sectionBody('current state'); primaryAbs = areaAbs; }
    else if (entry.inlineRaw) { primaryRaw = entry.inlineRaw; primaryAbs = resolved.file; }
    else if (areaText !== null) { primaryRaw = areaText; primaryAbs = areaAbs; }
    else { primaryRaw = entry.summary; primaryAbs = resolved.file; }
    const specs = implemented.get(entry.area) || [];
    const historyRaw = [sectionBody('delivered features'), ...specs.map(s => `${s.specSlug} ${s.title}`)].filter(Boolean).join('\n');
    const targetRaw = sectionBody('target files');
    const aggregate = cleanConstitutionText([entry.area, entry.summary, entry.inlineRaw, areaText || '', specs.map(s => `${s.specSlug} ${s.title}`).join(' ')]).toLowerCase();
    let score = 0;
    if (qLower.length > 0 && aggregate.includes(qLower)) score += 100;
    if (qLower === entry.area) score += 50;
    for (const k of keywords) if (aggregate.includes(k)) score += 10;
    if (score === 0) continue;
    const specSlug = (specs.find(s => matches(`${s.specSlug} ${s.title}`.toLowerCase())) || specs[0] || {}).specSlug || undefined;
    const mkHint = (abs, raw) => {
      const hint = {
        source: 'constitution',
        area: entry.area,
        path: relOf(abs),
        file: relOf(abs),
        provenance: relOf(abs),
        title: `Product Constitution - ${entry.area}`,
        snippet: cleanConstitutionText(raw).slice(0, CONSTITUTION_SNIPPET_LEN)
      };
      if (specSlug) hint.specSlug = specSlug;
      return hint;
    };
    const hints = [mkHint(primaryAbs, primaryRaw)];
    if (historyRaw && cleanConstitutionText(historyRaw) !== cleanConstitutionText(primaryRaw) && matches(cleanConstitutionText(historyRaw).toLowerCase())) {
      hints.push(mkHint(areaText !== null ? areaAbs : resolved.file, historyRaw));
    }
    if (targetRaw && matches(cleanConstitutionText(targetRaw).toLowerCase())) {
      hints.push(mkHint(areaAbs || resolved.file, targetRaw));
    }
    scored.push({ area: entry.area, score, hints });
  }
  scored.sort((a, b) => (b.score - a.score) || a.area.localeCompare(b.area));
  const hints = [];
  for (const s of scored) {
    for (const h of s.hints) {
      if (hints.length >= limit) break;
      hints.push(h);
    }
    if (hints.length >= limit) break;
  }
  return { hints, skipped: false };
}

/* ---------------- execution-history backend (read-only) ----------------
   Completed runs and fix rounds leave artifacts under `.sdw/state`:
   dispatch prompts and evidence (`task-<id>.prompt.md` /
   `task-<id>.evidence.json`), review-fix rounds
   (`step-7-fix-round-<n>.prompt.md` / `.evidence.json`), run state
   (`<runId>.state.json`), and legacy plain-text notes predating those
   markers. Querying that surface by spec slug, task id, and touched
   file returns what was asked (prompt) and decided (evidence) with
   specSlug/taskId/path provenance, secrets redacted, excerpts bounded,
   and identical content indexed once even under a second path.
   A missing state directory degrades to a skipped consult, never an
   error, so no caller blocks on history. */

const HISTORY_SNIPPET_LEN = 1000;
const HISTORY_MAX_FILE_BYTES = 256 * 1024;
const HISTORY_MAX_FILES = 600;

function maxBackslashRunBeforeDoubleQuote(s) {
  let best = 0;
  let run = 0;
  for (const ch of String(s || '')) {
    if (ch === '\\') { run += 1; continue; }
    if (ch === '"') best = Math.max(best, run);
    run = 0;
  }
  return best;
}

function isInsideDoubleQuotedString(text, pos) {
  let inside = false;
  let run = 0;
  for (let i = 0; i < pos && i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\n') { inside = false; run = 0; continue; }
    if (ch === '\\') { run += 1; continue; }
    if (ch === '"' && run % 2 === 0) inside = !inside;
    run = 0;
  }
  return inside;
}

// Find the closer of a quoted assignment value. `layers` is the number of
// JSON encodings between the assignment's own (semantic) layer and this raw
// text (0 = plain, 1 = inside one JSON string, 2 = JSON-in-JSON, ...).
// `delimRun` is the backslash run that encodes the delimiter quote itself at
// raw level: 2**layers - 1 for a double quote under JSON layers, 0 for a
// single quote (never JSON-escaped) or any quote in plain text, 1 for the
// bare escaped-quote style (\'..\'). A raw backslash run B before a quote
// decodes to a semantic run of (B - delimRun) / 2**layers backslashes; the
// quote closes the value only when that semantic run is even.
function quotedValueEnd(text, start, quote, layers, delimRun) {
  const scale = 2 ** layers;
  for (let p = start; p < text.length; p += 1) {
    if (text[p] !== quote) continue;
    let run = 0;
    for (let k = p - 1; k >= 0 && text[k] === '\\'; k -= 1) run += 1;
    const rem = run - delimRun;
    if (rem < 0 || rem % scale !== 0) continue;
    const semanticRun = rem / scale;
    const nl = text.indexOf('\n', p);
    const lineEnd = nl === -1 ? text.length : nl;
    const laterIdx = text.indexOf(quote, p + 1);
    const hasLaterQuote = laterIdx !== -1 && laterIdx < lineEnd;
    const nextCh = p + 1 < text.length ? text[p + 1] : '';
    const nextIsWord = /[A-Za-z0-9_]/.test(nextCh);
    if (semanticRun % 2 === 1) {
      // Odd semantic run: normally an escaped quote (value content). The
      // exception is a value whose last content char is a single backslash
      // before its closing quote, with no later quote on the line to serve
      // as the closer: treat this quote as that closer so trailing text is
      // preserved instead of being swallowed or dropped.
      if (!nextIsWord && !hasLaterQuote) return { end: p - delimRun, quotePos: p };
      continue;
    }
    // Plain single-quoted value whose closer is preceded by an even run of
    // 2+ backslashes and immediately followed by word characters, with a
    // later single quote on the line: in a JSON-layer fragment that run
    // decodes to one backslash escaping the quote, so it is content, not
    // the closer. Plain closers are followed by a separator, not a word.
    if (quote === "'" && layers === 0 && delimRun === 0 && semanticRun > 0 && nextIsWord && hasLaterQuote) continue;
    return { end: p - delimRun, quotePos: p };
  }
  return null;
}

// Largest JSON layer L whose delimiter run (2**L - 1 backslashes) leaves a
// remainder that is a multiple of 2**L for the given raw backslash run. Runs
// such as 9 or 11 are valid only at a lower layer (run 9: layer 1 with a
// semantic run of 4), never at the largest layer whose delimiter merely
// fits. Exact delimiter runs (1, 3, 7, 15, 31) keep their prior layer.
function layerForDelimiterRun(run) {
  for (let layers = Math.floor(Math.log2(run + 1)); layers >= 1; layers -= 1) {
    const delimRun = (2 ** layers) - 1;
    if (delimRun <= run && (run - delimRun) % (2 ** layers) === 0) return layers;
  }
  return 1;
}

// Sensitive-key alternation in which every keyword letter may also be spelled
// as its \uXXXX escape (e.g. pass\u0077ord), plus a key-name segment that
// allows \uXXXX escapes among ordinary word characters. The literal key
// patterns and the direct-JSON pass use it so escaped-key spellings match
// outside valid JSON string tokens too; backslash runs before delimiters
// are uncapped (\\*) so runs of 8+ before a closing delimiter still match.
const HISTORY_KEY_NAME_SEGMENT = String.raw`(?:[\w.-]|\\u[0-9a-f]{4})*`;
const HISTORY_SENSITIVE_KEY = (() => {
  const hex = (ch) => ch.codePointAt(0).toString(16).padStart(4, '0');
  const letter = (ch) => `(?:${ch}|\\\\u${hex(ch)}|\\\\u${hex(ch.toUpperCase())})`;
  const word = (value) => [...value].map(letter).join('');
  const separator = String.raw`(?:\s+|[_-]|\\u005f|\\u002d)?`;
  return `(?:${word('password')}|${word('passwd')}|${word('pwd')}|${word('secret')}|${word('token')}|${word('api')}${separator}${word('key')}|${word('access')}${separator}${word('token')}|${word('authorization')})`;
})();
// Assignment separator: a run of ':'/'=' characters (length 1-3)
// optionally space-separated, with an optional trailing '>' (`:`, `=`,
// `:=`, `::`,
// `==`, `::=`, `===`, `=>`, `:=:>`, spaced `::=`/`=>`), so those
// assignment forms redact as one prefix instead of partial matches.
const HISTORY_SEPARATOR = String.raw`(?:\s*[:=]){1,3}\s*>*\s*`;
const HISTORY_KEY_PREFIX = String.raw`((?:\\*["'\[]){0,2}${HISTORY_KEY_NAME_SEGMENT}${HISTORY_SENSITIVE_KEY}${HISTORY_KEY_NAME_SEGMENT}(?:\\*["'\]]){0,2}${HISTORY_SEPARATOR})`;

function redactQuotedHistoryAssignments(text) {
  const keyPattern = new RegExp(HISTORY_KEY_PREFIX, 'gi');
  let out = '';
  let cursor = 0;
  let match;
  while ((match = keyPattern.exec(text)) !== null) {
    const afterKey = match.index + match[0].length;
    let run = 0;
    while (text[afterKey + run] === '\\') run += 1;
    const quote = text[afterKey + run];
    if (quote !== '"' && quote !== "'") continue;
    const contentStart = afterKey + run + 1;
    let layers = 0;
    let delimRun = 0;
    if (run === 0) {
      if (quote === "'") {
        // A single-quote opener carries no JSON escaping of its own, so
        // infer the layer from an escaped double-quoted key in the same
        // assignment, or from sitting inside a double-quoted (JSON) string.
        const keyRun = maxBackslashRunBeforeDoubleQuote(match[0]);
        if (keyRun >= 1 && keyRun % 2 === 1) {
          // An odd backslash run before a later single quote on this line
          // means this text itself is the plain layer (escaped-quote style),
          // not a JSON-encoded fragment, whose inner runs are all even.
          let plainLayer = false;
          const nl = text.indexOf('\n', contentStart);
          const lineEnd = nl === -1 ? text.length : nl;
          for (let p = contentStart; p < lineEnd; p += 1) {
            if (text[p] !== "'") continue;
            let r = 0;
            for (let k = p - 1; k >= 0 && text[k] === '\\'; k -= 1) r += 1;
            if (r % 2 === 1) { plainLayer = true; break; }
          }
          if (!plainLayer) layers = layerForDelimiterRun(keyRun);
        }
        else if (keyRun === 0 && isInsideDoubleQuotedString(text, match.index)) layers = 1;
      }
    } else if (quote === '"') {
      if (run % 2 === 1) {
        layers = layerForDelimiterRun(run);
        delimRun = (2 ** layers) - 1;
      }
    } else if (run % 2 === 1) {
      delimRun = 1;
    }
    const found = quotedValueEnd(text, contentStart, quote, layers, delimRun);
    if (!found) continue;
    out += text.slice(cursor, contentStart) + '[redacted]';
    cursor = found.end;
    keyPattern.lastIndex = found.quotePos + 1;
  }
  out += text.slice(cursor);
  return out;
}

// Redact inside any well-formed JSON string token by decoding it, redacting
// the decoded content recursively (which applies plain semantics, and this
// same pass again for nested JSON-in-JSON tokens), then re-encoding only
// when the decoded content changed. Tokens that are not valid JSON strings
// are copied verbatim for the plain passes below. This resolves layered
// escaping (escaped-quoted keys, JSON-layer inner escaped quotes) at any
// depth without guessing the layer from backslash runs alone.
function scanJsonStringToken(text, start) {
  for (let j = start + 1; j < text.length; j += 1) {
    const ch = text[j];
    if (ch === '\n' || ch === '\r') break;
    if (ch === '\\') { j += 1; continue; }
    if (ch === '"') return j;
  }
  return -1;
}

function isSensitiveHistoryKey(decoded) {
  return /password|passwd|pwd|secret|token|api(?:\s+|[_-])?key|access(?:\s+|[_-])?token|authorization/i.test(decoded);
}

// End index of the quote closing a string token that opens at `start`,
// allowing the string to span lines (a literal newline inside a quoted
// composite member still closes at its next unescaped quote). Composite
// scanners use this so a multiline-string member balances instead of
// failing the whole scan and leaking its continuation line. A quote
// with no closer on its line that follows bare content and precedes a
// closer/comma/end-of-line is instead its own terminator (the closing
// quote of a string opened on an earlier line), so it cannot swallow
// the composite closer and any same-line siblings after it.
function scanCompositeStringToken(text, start, from = start) {
  const quote = text[start];
  // Terminator-first: a quote glued to bare word content and followed
  // by a closer/comma/end-of-line closes an earlier-line string even
  // when a later quote exists on the same line (e.g. after `],`).
  {
    let p0 = start + 1;
    while (text[p0] === ' ' || text[p0] === '\t') p0 += 1;
    const after0 = p0 < text.length ? text[p0] : '';
    let q0 = start - 1;
    while (q0 >= from && /\s/.test(text[q0])) q0 -= 1;
    const prev0 = q0 >= from ? text[q0] : '';
    if (/[\w]/.test(prev0) && (after0 === ']' || after0 === '}' || after0 === ',' || after0 === '' || after0 === '\n' || after0 === '\r')) {
      return start;
    }
  }
  let sameLine = true;
  for (let j = start + 1; j < text.length; j += 1) {
    const ch = text[j];
    if (ch === '\n' || ch === '\r') { sameLine = false; break; }
    if (ch === '\\') {
      if (j + 1 >= text.length || text[j + 1] === '\n' || text[j + 1] === '\r') { sameLine = false; break; }
      j += 1;
      continue;
    }
    if (ch === quote) return j;
  }
  if (sameLine) return -1;
  let p = start + 1;
  while (text[p] === ' ' || text[p] === '\t') p += 1;
  const after = p < text.length ? text[p] : '';
  let q = start - 1;
  while (q >= from && /\s/.test(text[q])) q -= 1;
  const prevCh = q >= from ? text[q] : '';
  const tokenStartPrev = prevCh === '[' || prevCh === '{' || prevCh === ','
    || prevCh === ':' || prevCh === '=';
  if (!tokenStartPrev && (after === ']' || after === '}' || after === ',' || after === '' || after === '\n' || after === '\r')) {
    return start;
  }
  for (let j = start + 1; j < text.length; j += 1) {
    const ch = text[j];
    if (ch === '\\') { j += 1; continue; }
    if (ch === quote) return j;
  }
  return -1;
}

// End index of a balanced {...} / [...] composite starting at `start`
// (string tokens inside are skipped whole, including tokens whose
// closing quote lands on a later line), or -1 when unbalanced.
function scanJsonCompositeValue(text, start) {
  let depth = 0;
  for (let j = start; j < text.length; j += 1) {
    const ch = text[j];
    if (ch === '"') {
      const tokenEnd = scanCompositeStringToken(text, j, start);
      if (tokenEnd === -1) return -1;
      j = tokenEnd;
      continue;
    }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) return j;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

function redactJsonStringTokens(text, depth) {
  if (depth > 16) return text;
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '"') { out += text[i]; i += 1; continue; }
    const end = scanJsonStringToken(text, i);
    if (end === -1) { out += text[i]; i += 1; continue; }
    const token = text.slice(i, end + 1);
    let decoded;
    try { decoded = JSON.parse(token); } catch (e) { out += token; i = end + 1; continue; }
    if (typeof decoded !== 'string') { out += token; i = end + 1; continue; }
    const redacted = redactHistorySecretsInternal(decoded, depth + 1);
    const keyToken = redacted === decoded ? token : JSON.stringify(redacted);
    // Pair context: a sensitive decoded key followed by ':' and a string
    // value redacts the value token in place. This catches keys spelled
    // with \uXXXX escapes ({"\u0070assword":"..."}) that no literal pattern
    // matches, while preserving the key spelling and surrounding spacing;
    // recursion handles the same shapes inside JSON string values.
    let colon = end + 1;
    while (colon < text.length && /\s/.test(text[colon])) colon += 1;
    if (text[colon] === ':' && isSensitiveHistoryKey(decoded)) {
      let valueStart = colon + 1;
      while (valueStart < text.length && /\s/.test(text[valueStart])) valueStart += 1;
      if (text[valueStart] === '"') {
        const valueEnd = scanJsonStringToken(text, valueStart);
        if (valueEnd !== -1) {
          out += keyToken + text.slice(end + 1, valueStart) + '"[redacted]"';
          i = valueEnd + 1;
          continue;
        }
      }
      else if (text[valueStart] === '{' || text[valueStart] === '[') {
        const valueEnd = scanJsonCompositeValue(text, valueStart);
        // A bare [redacted] here is the fallback pass's marker, not an
        // array value: leave it untouched so redaction stays idempotent.
        if (valueEnd !== -1 && text.slice(valueStart, valueEnd + 1) !== '[redacted]') {
          out += keyToken + text.slice(end + 1, valueStart) + '"[redacted]"';
          i = valueEnd + 1;
          continue;
        }
        if (valueEnd === -1) {
          // Unbalanced composite (truncated fragment): redact the
          // composite tail so no secret survives on this line or on
          // continuation lines of the same fragment.
          out += keyToken + text.slice(end + 1, valueStart) + '"[redacted]"';
          i = unbalancedCompositeEnd(text, valueStart);
          continue;
        }
      }
      else {
        // JSON scalar values (number/boolean/null) redact quoted so the
        // surrounding JSON stays parseable; bare-word values keep the
        // prior fallback shape (`[redacted]` unquoted).
        let valueEnd = valueStart;
        while (valueEnd < text.length && !/[\s,\]}]/.test(text[valueEnd])) valueEnd += 1;
        const scalar = text.slice(valueStart, valueEnd);
        if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(scalar) || scalar === 'true' || scalar === 'false' || scalar === 'null') {
          out += keyToken + text.slice(end + 1, valueStart) + '"[redacted]"';
          i = valueEnd;
          continue;
        }
      }
    }
    out += keyToken;
    i = end + 1;
  }
  return out;
}

// End index of a balanced [...]/ {...} composite at `start`, skipping
// double-quoted JSON string tokens and single-quoted tokens whole, or -1
// when unbalanced. Unlike scanJsonCompositeValue this sits at the bare
// (unquoted-key) layer, where single-quoted members are common.
function scanBareCompositeValue(text, start) {
  let depth = 0;
  for (let j = start; j < text.length; j += 1) {
    const ch = text[j];
    if (ch === '"' || ch === "'") {
      const tokenEnd = scanCompositeStringToken(text, j, start);
      if (tokenEnd === -1) return -1;
      j = tokenEnd;
      continue;
    }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) return j;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

function lineEndIndex(text, from) {
  let end = text.length;
  for (const sep of ['\n', '\r']) {
    const idx = text.indexOf(sep, from);
    if (idx !== -1 && idx < end) end = idx;
  }
  return end;
}

// Exclusive end of an unbalanced composite starting at `start`. The scan
// is string-aware across lines: a quoted string may close on a later
// line, and a lone quote preceded by bare content and followed by a
// closer/comma/end-of-line terminates a string opened on an earlier
// line instead of opening a new string that swallows the closer.
// Consumption extends past end-of-line only over continuation lines of
// the same fragment (lines while inside a string, indented lines, lines
// opening with a quote/bracket/comma, lines following a line that ends
// mid-value, lines carrying a closer or a closing quote, and bare
// non-assignment lines following a quote-ended line), stopping at the
// first unrelated line so same-line and next-line siblings survive.
function unbalancedCompositeEnd(text, start) {
  let depth = 0;
  let inString = null;
  let escaped = false;
  let lineStart = start;
  let prevLineBare = false;
  let j = start;
  while (j < text.length) {
    const ch = text[j];
    if (ch === '\n' || ch === '\r') {
      const lineEnd = j;
      let nextStart = j + 1;
      if (text[j] === '\r' && text[j + 1] === '\n') nextStart = j + 2;
      if (nextStart >= text.length) return lineEnd;
      const nextEnd = lineEndIndex(text, nextStart);
      const nextLine = text.slice(nextStart, nextEnd);
      let consume = false;
      let viaBare = false;
      if (inString) {
        consume = true;
      } else if (!nextLine.trim()) {
        // A blank line belongs to the fragment only when the next
        // non-blank line still looks like a continuation.
        let peekStart = nextEnd;
        while (peekStart < text.length) {
          let pStart = peekStart + 1;
          if (text[peekStart] === '\r' && text[peekStart + 1] === '\n') pStart = peekStart + 2;
          if (pStart >= text.length) break;
          const pEnd = lineEndIndex(text, pStart);
          const peekLine = text.slice(pStart, pEnd);
          if (!peekLine.trim()) { peekStart = pEnd; continue; }
          const peekFirst = peekLine.trimStart()[0];
          if (/[\]}]/.test(peekLine) || /["']\s*[,}\]]?\s*$/.test(peekLine)
            || peekLine[0] === ' ' || peekLine[0] === '\t'
            || peekFirst === '"' || peekFirst === "'" || peekFirst === '['
            || peekFirst === '{' || peekFirst === ']' || peekFirst === '}' || peekFirst === ',') {
            consume = true;
            viaBare = true;
          }
          break;
        }
      } else {
        const prevTrimmed = text.slice(Math.max(start, lineStart), lineEnd).trimEnd();
        const nextFirst = nextLine.trimStart()[0];
        const indented = nextLine[0] === ' ' || nextLine[0] === '\t';
        const opensValue = nextFirst === '"' || nextFirst === "'" || nextFirst === '['
          || nextFirst === '{' || nextFirst === ']' || nextFirst === '}' || nextFirst === ',';
        const prevIncomplete = /[[{,:\\]$/.test(prevTrimmed);
        const hasCloser = /[\]}]/.test(nextLine);
        const endsWithQuote = /["']\s*[,}\]]?\s*$/.test(nextLine);
        const freshKey = /^\s*(?:\\*["'\[]){0,2}[A-Za-z_][\w.-]*(?:\\*["'\]]){0,2}\s*(?::=|::|[:=])\s*\S/.test(nextLine);
        if (indented || opensValue || prevIncomplete || hasCloser || endsWithQuote) {
          consume = true;
        } else if (!freshKey && (prevLineBare || /["']$/.test(prevTrimmed))) {
          consume = true;
          viaBare = true;
        }
      }
      if (!consume) return lineEnd;
      prevLineBare = viaBare;
      lineStart = nextStart;
      escaped = false;
      j = nextStart;
      continue;
    }
    if (inString) {
      if (escaped) { escaped = false; j += 1; continue; }
      if (ch === '\\') { escaped = true; j += 1; continue; }
      if (ch === inString) inString = null;
      j += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      {
        let p0 = j + 1;
        while (text[p0] === ' ' || text[p0] === '\t') p0 += 1;
        const after0 = p0 < text.length ? text[p0] : '';
        let q0 = j - 1;
        while (q0 >= start && /\s/.test(text[q0])) q0 -= 1;
        const prev0 = q0 >= start ? text[q0] : '';
        if (/[\w]/.test(prev0) && (after0 === ']' || after0 === '}' || after0 === ',' || after0 === '' || after0 === '\n' || after0 === '\r')) {
          j += 1;
          continue;
        }
      }
      let close = -1;
      for (let k = j + 1; k < text.length; k += 1) {
        const c = text[k];
        if (c === '\n' || c === '\r') break;
        if (c === '\\') {
          if (k + 1 >= text.length || text[k + 1] === '\n' || text[k + 1] === '\r') break;
          k += 1;
          continue;
        }
        if (c === ch) { close = k; break; }
      }
      if (close !== -1) { j = close + 1; continue; }
      let p = j + 1;
      while (text[p] === ' ' || text[p] === '\t') p += 1;
      const after = p < text.length ? text[p] : '';
      let q = j - 1;
      while (q >= start && (text[q] === ' ' || text[q] === '\t')) q -= 1;
      const prevCh = q >= start ? text[q] : '';
      const tokenStartPrev = prevCh === '[' || prevCh === '{' || prevCh === ','
        || prevCh === ':' || prevCh === '=';
      if (!tokenStartPrev && (after === ']' || after === '}' || after === ',' || after === '' || after === '\n' || after === '\r')) {
        j += 1;
        continue;
      }
      inString = ch;
      j += 1;
      continue;
    }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth <= 0) return j + 1;
    }
    j += 1;
  }
  return text.length;
}

// Redact balanced [...]/{...} values following a sensitive key whose key
// itself is unquoted (bare `password: ["S"]`, `api_key={...}`, bracketed
// or single-quoted keys, and the same shapes decoded from JSON-note
// strings by the token pass). The char-class fallback below would stop
// at the first inner quote and leak the composite tail, so consume the
// whole composite here; unbalanced composites redact to end-of-line. A
// composite that is exactly [redacted] is the fallback's own marker and
// is left untouched so redaction stays idempotent.
function redactCompositeHistoryAssignments(text) {
  const keyPattern = new RegExp(HISTORY_KEY_PREFIX, 'gi');
  let out = '';
  let cursor = 0;
  let match;
  while ((match = keyPattern.exec(text)) !== null) {
    const afterKey = match.index + match[0].length;
    let valueStart = afterKey;
    while (text[valueStart] === '\\') valueStart += 1;
    if (text[valueStart] !== '[' && text[valueStart] !== '{') continue;
    const valueEnd = scanBareCompositeValue(text, valueStart);
    if (valueEnd === -1) {
      const lineEnd = unbalancedCompositeEnd(text, valueStart);
      out += text.slice(cursor, afterKey) + '[redacted]';
      cursor = lineEnd;
      keyPattern.lastIndex = lineEnd;
      continue;
    }
    if (text.slice(valueStart, valueEnd + 1) === '[redacted]') continue;
    out += text.slice(cursor, afterKey) + '[redacted]';
    cursor = valueEnd + 1;
    keyPattern.lastIndex = valueEnd + 1;
  }
  out += text.slice(cursor);
  return out;
}

function redactHistorySecretsInternal(text, depth) {
  let out = String(text || '');
  out = redactJsonStringTokens(out, depth);
  out = out.replace(new RegExp(String.raw`("${HISTORY_SENSITIVE_KEY}"\s*:\s*")(?:\\.|[^"\\])*(")`, 'gi'), '$1[redacted]$2');
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
  out = out.replace(new RegExp(String.raw`\bAuthorization${HISTORY_SEPARATOR}(?![\["'{])(?!\s*[:=>](?:\s*[:=>])*(?=[\s\"'\[\{]|$))[^\s,;"]+`, 'gi'), 'Authorization: [redacted]');
  out = redactQuotedHistoryAssignments(out);
  out = redactCompositeHistoryAssignments(out);
  out = out.replace(new RegExp(String.raw`${HISTORY_KEY_PREFIX}(?!\\*["']?\[redacted\])(?!\s*[:=>](?:\s*[:=>])*(?=[\s\"'\[\{]|$))(?:\\*["'])?[^\s,;"'\]]+`, 'gi'), '$1[redacted]');
  out = out.replace(/(\/\/[^:\s\/@"'<>]+:)[^\s\/\"'<>]+@/gi, '$1[redacted]@');
  out = out.replace(/\bsk-[A-Za-z0-9_-]{4,}/g, '[redacted]');
  out = out.replace(/\b(?:ghp|github_pat)_[A-Za-z0-9_]+/g, '[redacted]');
  return out;
}

function redactHistorySecrets(text) {
  return redactHistorySecretsInternal(text, 0);
}

function historyFileList(stateDir, qLower, keywords) {
  const files = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile() && /\.(md|json|txt)$/i.test(entry.name)) files.push(abs);
    }
  };
  walk(stateDir);
  files.sort();
  if (files.length <= HISTORY_MAX_FILES) return files;
  const rootAbs = path.resolve(stateDir, '..', '..');
  const ranked = files.map((abs) => {
    const rel = norm(path.relative(rootAbs, abs)).toLowerCase();
    const exact = qLower.length > 0 && rel.includes(qLower) ? 1 : 0;
    const hits = keywords.reduce((n, k) => n + (rel.includes(k) ? 1 : 0), 0);
    return { abs, exact, hits };
  }).sort((a, b) => (b.exact - a.exact) || (b.hits - a.hits) || (a.abs < b.abs ? -1 : a.abs > b.abs ? 1 : 0));
  return ranked.slice(0, HISTORY_MAX_FILES).map(r => r.abs).sort();
}

function parseHistoryRecord(rootAbs, abs, raw) {
  const rel = norm(path.relative(rootAbs, abs));
  const name = path.basename(abs);
  const redacted = redactHistorySecrets(raw);
  let data = null;
  if (/\.json$/i.test(name)) {
    try { const parsed = JSON.parse(raw); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed; } catch (e) { data = null; }
  }
  const parts = rel.split('/');
  const underSlugRun = parts[0] === '.sdw' && parts[1] === 'state' && parts.length > 3;
  const headerSlug = raw.match(/\*\*Specification Slug:\*\*\s*([^\s]+)/);
  const specSlug = (underSlugRun ? parts[2] : '') || (data && typeof data.specSlug === 'string' ? data.specSlug : '')
    || (headerSlug ? headerSlug[1] : '') || undefined;
  const fileTask = name.match(/^task-(.+)\.(?:prompt\.md|evidence\.json)$/);
  const headerTask = raw.match(/\*\*Task ID:\*\*\s*([^\s]+)/);
  const taskId = (data && typeof data.taskId === 'string' ? data.taskId : '')
    || (fileTask ? fileTask[1] : '') || (headerTask ? headerTask[1] : '') || undefined;
  const stateFile = name.match(/^(.+)\.state\.json$/);
  const runId = (data && typeof data.runId === 'string' ? data.runId : '')
    || (underSlugRun ? parts[3] : '') || (stateFile ? stateFile[1] : '') || undefined;
  let filesChanged = [];
  if (data) {
    const lists = [data.filesChanged, data.modifiedFiles];
    if (data.steps && typeof data.steps === 'object') {
      for (const step of Object.values(data.steps)) {
        const tasks = step && step.tasks && typeof step.tasks === 'object' ? Object.values(step.tasks) : [];
        for (const t of tasks) lists.push(t && t.filesChanged);
      }
    }
    for (const list of lists) {
      if (Array.isArray(list)) for (const f of list) if (typeof f === 'string' && f.trim()) filesChanged.push(norm(f.trim()));
    }
    filesChanged = [...new Set(filesChanged)];
  }
  const firstLine = redacted.split(/\r?\n/).map(l => l.trim()).find(Boolean) || name;
  const structured = /^(task-.+\.(prompt\.md|evidence\.json)|step-7-fix-round-\d+\.(prompt\.md|evidence\.json)|.+\.state\.json)$/.test(name)
    || Boolean(data && (data.taskId || data.runId));
  return {
    rel, name, redacted, specSlug, taskId, runId, filesChanged, structured,
    title: firstLine.slice(0, 160),
    hash: crypto.createHash('sha256').update(raw).digest('hex')
  };
}

function historySnippet(redacted, qLower, keywords) {
  const lower = redacted.toLowerCase();
  let idx = qLower.length > 0 ? lower.indexOf(qLower) : -1;
  if (idx < 0) {
    for (const k of keywords) { idx = lower.indexOf(k); if (idx >= 0) break; }
  }
  if (idx < 0) idx = 0;
  const start = Math.max(0, idx - 160);
  return redacted.slice(start, start + HISTORY_SNIPPET_LEN).trim().slice(0, HISTORY_SNIPPET_LEN);
}

function queryHistory(root, text, options = {}) {
  const limit = Math.max(parseInt(options.limit, 10) || QUERY_LIMIT_DEFAULT, 1);
  const rootAbs = path.resolve(root);
  const skipped = { hints: [], skipped: true };
  const stateDir = path.join(rootAbs, '.sdw', 'state');
  try {
    if (!fs.statSync(stateDir).isDirectory()) return skipped;
  } catch (e) { return skipped; }
  const qLower = String(text || '').trim().toLowerCase();
  const keywords = [...new Set(keywordsOf(text))];
  const files = historyFileList(stateDir, qLower, keywords);
  if (files.length === 0) return skipped;
  const records = [];
  for (const abs of files) {
    let raw;
    try {
      if (fs.statSync(abs).size > HISTORY_MAX_FILE_BYTES) continue;
      raw = fs.readFileSync(abs, 'utf8');
    } catch (e) { continue; }
    if (raw.indexOf('\0') !== -1) continue;
    records.push(parseHistoryRecord(rootAbs, abs, raw));
  }
  if (records.length === 0) return skipped;
  // Identical content re-indexed under a second path stays one record:
  // prefer the structured artifact (prompt/evidence/state) over a copy,
  // then the lexicographically first path, deterministically.
  const byHash = new Map();
  const winners = [...records].sort((a, b) =>
    ((b.structured ? 1 : 0) - (a.structured ? 1 : 0)) || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  for (const rec of winners) if (!byHash.has(rec.hash)) byHash.set(rec.hash, rec);
  const scored = [];
  for (const rec of byHash.values()) {
    const lowerContent = rec.redacted.toLowerCase();
    const lowerRel = rec.rel.toLowerCase();
    const slugLower = String(rec.specSlug || '').toLowerCase();
    const taskLower = String(rec.taskId || '').toLowerCase();
    const filesLower = rec.filesChanged.join(' ').toLowerCase();
    let score = 0;
    if (qLower.length > 0 && lowerContent.includes(qLower)) score += 100;
    if (qLower.length > 0 && lowerRel.includes(qLower)) score += 80;
    if (qLower.length > 0 && (slugLower === qLower || taskLower === qLower)) score += 60;
    for (const k of keywords) {
      if (lowerContent.includes(k)) score += 10;
      if (lowerRel.includes(k) || slugLower.includes(k) || taskLower.includes(k) || filesLower.includes(k)) score += 5;
    }
    if (score === 0) continue;
    if (rec.structured) score += 15;
    scored.push({ rec, score });
  }
  scored.sort((a, b) => (b.score - a.score) || (a.rec.rel < b.rec.rel ? -1 : a.rec.rel > b.rec.rel ? 1 : 0));
  const hints = scored.slice(0, limit).map(({ rec }) => {
    const hint = {
      source: 'history',
      path: rec.rel,
      file: rec.rel,
      provenance: rec.rel,
      title: rec.title,
      snippet: historySnippet(rec.redacted, qLower, keywords)
    };
    if (rec.specSlug) hint.specSlug = rec.specSlug;
    if (rec.taskId) hint.taskId = rec.taskId;
    if (rec.runId) hint.runId = rec.runId;
    if (rec.filesChanged.length > 0) hint.filesChanged = rec.filesChanged;
    return hint;
  });
  return { hints, skipped: false };
}

/* Canonical per-backend consultation. Each section reports { hints, skipped }
   independently. `options.backends` accepts a subset like ['traps', 'files']
   to skip the vault. This is the single entry every skill must use instead
   of raw traps.md / MEMORY.md / memo access. */
function consultMemory(root, text, options = {}) {
  const limit = capLimit(options.limit);
  const kind = kindOf(options);
  const only = Array.isArray(options.backends) ? options.backends.map(s => String(s).toLowerCase()) : null;
  const cfg = backendsEnabled(root, undefined);
  const cfgEnabled = cfg.error ? { 'ws-memo': true, traps: true, files: true, constitution: true, history: true } : cfg.enabled;
  const out = {
    traps: { hints: [], skipped: true },
    files: { hints: [], skipped: true },
    vault: { hints: [], skipped: true },
    constitution: { hints: [], skipped: true },
    history: { hints: [], skipped: true }
  };
  const wants = (...names) => !only || names.some(n => only.includes(n));
  const vaultUp = !memoDisabled() && memoAvailable();
  if (wants('traps') && cfgEnabled.traps) {
    try {
      const b = createBackend('traps', { root });
      const r = b.query(text, { kind, limit });
      out.traps = { hints: r.hints, skipped: r.skipped };
    } catch (e) {
      out.traps = { hints: [], skipped: true };
    }
  }
  if (wants('files', 'memory-files') && cfgEnabled.files) {
    try {
      const b = createBackend('files', { root });
      const r = b.query(text, { kind, limit });
      out.files = { hints: r.hints, skipped: r.skipped };
    } catch (e) {
      out.files = { hints: [], skipped: true };
    }
  }
  if (wants('vault', 'ws-memo', 'wsmemo', 'spec-memo') && cfgEnabled['ws-memo'] && vaultUp) {
    try {
      const b = createBackend('ws-memo', { root });
      const r = b.query(text, { kind, limit });
      out.vault = { hints: r.hints, skipped: r.skipped };
    } catch (e) {
      out.vault = { hints: [], skipped: true };
    }
  }
  if (wants('constitution') && cfgEnabled.constitution) {
    try {
      out.constitution = queryConstitution(root, text, { limit });
    } catch (e) {
      out.constitution = { hints: [], skipped: true };
    }
  }
  if (wants('history') && cfgEnabled.history) {
    try {
      out.history = queryHistory(root, text, { limit });
    } catch (e) {
      out.history = { hints: [], skipped: true };
    }
  }
  void kind;
  return out;
}

function queryMemory(root, text, options = {}) {
  const limit = capLimit(options.limit);
  const backendOpt = options.backend === undefined ? 'auto' : String(options.backend).toLowerCase();
  if (!['auto', 'ws-memo', 'traps', 'files', 'constitution', 'history', 'all'].includes(backendOpt)) {
    return { error: `unknown backend "${options.backend}" (expected auto|ws-memo|traps|files|constitution|history|all)` };
  }
  const cfg = backendsEnabled(root, backendOpt);
  if (cfg.error) return { error: cfg.error };
  const only = backendOpt === 'auto' || backendOpt === 'all' ? undefined : [backendOpt];
  const c = consultMemory(root, text, { kind: kindOf(options), limit, backends: only });
  // Interleave one hint per backend first (constitution/history ahead of the
  // older backends) so no backend is starved out by the cap when earlier
  // backends fill it, then fill remaining slots in the same round-robin
  // order. Source counts are recomputed from the returned hints so they
  // always describe what was actually returned.
  const queues = [
    ['constitution', [...((c.constitution && c.constitution.hints) || [])]],
    ['history', [...((c.history && c.history.hints) || [])]],
    ['traps', [...(c.traps.hints || [])]],
    ['files', [...(c.files.hints || [])]],
    ['vault', [...(c.vault.hints || [])]]
  ];
  const hints = [];
  const returned = { constitution: 0, history: 0, traps: 0, files: 0, vault: 0 };
  let progressed = true;
  while (hints.length < limit && progressed) {
    progressed = false;
    for (const [name, queue] of queues) {
      if (queue.length > 0 && hints.length < limit) {
        hints.push(queue.shift());
        returned[name] += 1;
        progressed = true;
      }
    }
  }
  const sources = [
    c.traps.skipped ? 'memory-traps:consult-skipped' : `memory-traps:${returned.traps} hints`,
    c.files.skipped ? 'memory-files:consult-skipped' : `memory-files:${returned.files} hints`,
    c.vault.skipped ? 'spec-memo:consult-skipped' : `spec-memo:${returned.vault} hints`,
    !c.constitution || c.constitution.skipped ? 'constitution:consult-skipped' : `constitution:${returned.constitution} hints`,
    !c.history || c.history.skipped ? 'history:consult-skipped' : `history:${returned.history} hints`
  ];
  return { hints, sources };
}

function queryTraps(rootOrOptions = {}, maybeSlug = '') {
  let root = process.cwd();
  let slug = '';
  let limit = 10;
  if (typeof rootOrOptions === 'string') {
    root = rootOrOptions;
    slug = typeof maybeSlug === 'string' ? maybeSlug : '';
  } else if (rootOrOptions && typeof rootOrOptions === 'object') {
    root = rootOrOptions.targetRoot || rootOrOptions.root || process.cwd();
    slug = rootOrOptions.slug || rootOrOptions.text || '';
    if (rootOrOptions.limit) limit = rootOrOptions.limit;
  }
  const queryText = slug || '';
  const c = consultMemory(root, queryText, { kind: 'trap', limit, backends: ['traps', 'files', 'vault'] });
  let hints = [...(c.traps.hints || []), ...(c.files.hints || []), ...(c.vault.hints || [])];
  if (hints.length === 0 && queryText) {
    const fallback = consultMemory(root, '', { kind: 'trap', limit, backends: ['traps', 'files', 'vault'] });
    hints = [...(fallback.traps.hints || []), ...(fallback.files.hints || []), ...(fallback.vault.hints || [])];
  }
  return hints.slice(0, limit).map(h => ({
    slug: h.slug || '',
    scenario: h.title || h.scenario || h.snippet || '',
    recommendation: h.action || h.recommendation || '',
    rule: h.avoid || h.rule || ''
  }));
}

function recordMemory(root, entry, options = {}) {
  const errors = validateEntry(entry);
  if (errors.length > 0) return { exit: 1, error: errors.join('; ') };
  const backendOpt = String(options.backend || 'auto').toLowerCase();
  if (!['auto', 'ws-memo', 'traps', 'files', 'all'].includes(backendOpt)) {
    return { exit: 1, error: `unknown backend "${options.backend}" (expected auto|ws-memo|traps|files|all)` };
  }
  if (backendOpt === 'files') return { exit: 1, error: 'files backend is read-only; record targets ws-memo and/or traps' };
  const cfg = backendsEnabled(root, backendOpt);
  if (cfg.error) return { exit: 1, error: cfg.error };
  const slug = entry.slug || slugOf(entry.title);
  if (!slug) return { exit: 1, error: 'title yields empty slug; pass --slug explicitly' };
  const full = { kind: entry.kind, slug, title: entry.title.trim(), avoid: entry.avoid.trim(), action: entry.action.trim(), layer: entry.layer || 'other', severity: entry.severity || 'medium', tags: entry.tags || [], paths: entry.paths || [] };
  const vaultUp = !memoDisabled() && memoAvailable();
  const names = backendOpt === 'all'
    ? ['ws-memo', 'traps'].filter(n => (n === 'traps' ? cfg.enabled.traps : cfg.enabled['ws-memo'] && vaultUp))
    : backendOpt === 'auto'
      ? (vaultUp && cfg.enabled['ws-memo'] ? ['ws-memo'] : (cfg.enabled.traps ? ['traps'] : []))
      : (backendOpt === 'ws-memo'
        ? (cfg.enabled['ws-memo'] && vaultUp ? ['ws-memo'] : [])
        : (cfg.enabled.traps ? ['traps'] : []));
  const labels = { 'ws-memo': 'ws-memo', traps: 'traps' };
  const recorded = [];
  const skipped = [];
  for (const name of names) {
    let backend;
    try {
      backend = createBackend(name, { root });
    } catch (e) {
      skipped.push({ backend: labels[name] || name, reason: e.message });
      continue;
    }
    const r = backend.record(full);
    if (r.recorded) recorded.push({ backend: labels[name] || name, slug: r.slug || slug });
    else skipped.push({ backend: labels[name] || name, reason: r.reason });
  }
  if (recorded.length === 0) {
    if (names.length === 0) {
      return { exit: 0, report: { slug, recorded: [], skipped: [{ backend: backendOpt, reason: 'no memory backend enabled or available' }], noop: true } };
    }
    return { exit: 1, error: `nothing recorded: ${skipped.map(s => `${s.backend} (${s.reason})`).join('; ') || 'no backend selected'}` };
  }
  return { exit: 0, report: { slug, recorded, skipped } };
}

/** Compatibility wrapper for sdw-rules log-trap hook. */
function recordTrap({ slug, title, avoid, action, layer, root, kind, tags, paths, backend }) {
  const res = recordMemory(path.resolve(root || findProjectRoot()), {
    kind: kind || 'trap', slug, title, avoid, action,
    layer: layer || 'general', tags, paths
  }, { backend: backend || 'auto' });
  if (res.exit !== 0) return { recorded: false, reason: res.error };
  const vaultHit = res.report.recorded.find(r => r.backend === 'ws-memo');
  return { recorded: true, slug: res.report.slug, backend: vaultHit ? 'ws-memo' : res.report.recorded[0].backend };
}

function classifyMemory(text) {
  const t = String(text || '').toLowerCase();
  const has = (...words) => words.some(w => t.includes(w));
  if (has('secret', 'token', 'api key', 'apikey', 'credential', 'password', 'private key', 'leak')) {
    return { kind: 'trap', slug: slugOf(text.split('\n')[0] || text), tags: ['security'], layer: 'other' };
  }
  if (has('debugger', 'console.log', 'todo', 'fixme', 'lint')) {
    return { kind: 'trap', slug: slugOf(text.split('\n')[0] || text), tags: ['hygiene'], layer: 'tests' };
  }
  if (has('flaky', 'race', 'timeout', 'perf', 'slow', 'hang', 'deadlock')) {
    return { kind: 'gap', slug: slugOf(text.split('\n')[0] || text), tags: ['reliability'], layer: 'infrastructure' };
  }
  if (has('pattern', 'convention', 'template', 'idiom', 'best practice')) {
    return { kind: 'pattern', slug: slugOf(text.split('\n')[0] || text), tags: ['convention'], layer: 'application' };
  }
  if (has('fail', 'error', 'crash', 'exception', 'broken', 'regression')) {
    return { kind: 'error', slug: slugOf(text.split('\n')[0] || text), tags: ['defect'], layer: 'application' };
  }
  return { kind: 'trap', slug: slugOf(text.split('\n')[0] || text), tags: [], layer: 'other' };
}

function consolidateMemory(root, options = {}) {
  const backendOpt = String(options.backend || 'traps').toLowerCase();
  if (!['traps', 'auto'].includes(backendOpt)) {
    if (['ws-memo', 'files', 'all'].includes(backendOpt)) {
      return { exit: 0, report: { backend: backendOpt, removed: 0, kept: 0, note: 'vault records are never auto-deleted; use memo gc / forget for lifecycle' } };
    }
    return { exit: 1, error: `unknown backend "${options.backend}" (expected traps|auto)` };
  }
  const cfg = backendsEnabled(root, 'traps');
  if (cfg.error) return { exit: 1, error: cfg.error };
  if (!cfg.enabled.traps) {
    return { exit: 0, report: { backend: 'traps', removed: 0, kept: 0, note: 'traps backend disabled in .sdw/config.json memory.backends' } };
  }
  const backend = createBackend('traps', { root });
  const r = backend.consolidate(Boolean(options.dryRun));
  return { exit: 0, report: { backend: 'traps', removed: r.removed, kept: r.kept, dryRun: Boolean(options.dryRun), ...(r.note ? { note: r.note } : {}) } };
}

function slugLinePattern(slug) {
  const escaped = String(slug).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9-])${escaped}([^a-z0-9-]|$)`);
}

/* Files-backend forget: drop every line that names the slug from the same
   memory-file candidates the files backend queries (MEMORY.md,
   .sdw/MEMORY.md, memory/*.md, .sdw/memory/*.md), excluding the traps
   table itself. Sibling lines without the slug survive verbatim. */
function forgetFromMemoryFiles(root, slug) {
  const rootAbs = path.resolve(root);
  const candidates = [
    path.join(rootAbs, 'MEMORY.md'),
    path.join(rootAbs, '.sdw', 'MEMORY.md')
  ];
  const addDir = (dir) => {
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        for (const entry of fs.readdirSync(dir)) {
          if (entry.toLowerCase().endsWith('.md')) candidates.push(path.join(dir, entry));
        }
      }
    } catch (e) {}
  };
  addDir(path.join(rootAbs, 'memory'));
  addDir(path.join(rootAbs, '.sdw', 'memory'));
  const excludedTable = norm(trapsPathFor(rootAbs));
  const pattern = slugLinePattern(slug);
  let removed = 0;
  for (const abs of candidates.filter(p => norm(p) !== excludedTable)) {
    let content;
    try {
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
      content = fs.readFileSync(abs, 'utf8');
    } catch (e) { continue; }
    const lines = content.split('\n');
    const kept = lines.filter(line => !pattern.test(line));
    const dropped = lines.length - kept.length;
    if (dropped > 0) {
      removed += dropped;
      fs.writeFileSync(abs, kept.join('\n'), 'utf8');
    }
  }
  if (removed === 0) return { forgotten: false, reason: `no record found for slug "${slug}"` };
  return { forgotten: true, slug };
}

/* Forget one slug on each targeted backend: traps rows are removed, files
   stanza lines naming the slug are removed, and vault records are
   soft-archived through `memo forget` (never purge). Disabled or
   unavailable backends and absent records are recorded as skipped; the
   only failure exit is an unknown backend or a missing slug, so a fully
   skipped run still exits 0 and never blocks the caller. */
function forgetMemory(root, slug, options = {}) {
  const target = String(slug || '').trim();
  const backendOpt = options.backend === undefined || options.backend === null ? 'auto' : String(options.backend).toLowerCase();
  if (!['auto', 'ws-memo', 'traps', 'files', 'all'].includes(backendOpt)) {
    return { exit: 1, error: `unknown backend "${options.backend}" (expected auto|ws-memo|traps|files|all)` };
  }
  if (!target) return { exit: 1, error: 'forget requires a slug' };
  const cfg = backendsEnabled(root, backendOpt);
  if (cfg.error) return { exit: 1, error: cfg.error };
  const rootAbs = path.resolve(root);
  const vaultUp = !memoDisabled() && memoAvailable();
  const candidates = (backendOpt === 'auto' || backendOpt === 'all') ? ['ws-memo', 'traps', 'files'] : [backendOpt];
  const forgotten = [];
  const skipped = [];
  for (const name of candidates) {
    const enabled = name === 'ws-memo' ? cfg.enabled['ws-memo'] : cfg.enabled[name];
    if (!enabled) {
      skipped.push({ backend: name, reason: `${name} backend disabled in .sdw/config.json memory.backends` });
      continue;
    }
    if (name === 'ws-memo' && !vaultUp) {
      skipped.push({ backend: 'ws-memo', reason: 'memo CLI unavailable' });
      continue;
    }
    let result;
    try {
      if (name === 'traps') {
        result = createBackend('traps', { root: rootAbs }).forget(target);
      } else if (name === 'files') {
        result = forgetFromMemoryFiles(rootAbs, target);
      } else {
        const r = runMemo(['forget', '--kind', 'trap', '--slug', target, '--cwd', rootAbs, '--json'], { timeout: MEMO_TIMEOUT_WRITE_MS });
        result = r.ok ? { forgotten: true, slug: target } : { forgotten: false, reason: r.reason || 'memo forget failed' };
      }
    } catch (e) {
      result = { forgotten: false, reason: e.message };
    }
    if (result.forgotten) forgotten.push({ backend: name, slug: target });
    else skipped.push({ backend: name, reason: result.reason || `no record found for slug "${target}"` });
  }
  return { exit: 0, report: { slug: target, forgotten, skipped } };
}

function cmdDoctor(options = {}) {
  const root = path.resolve(options.root || findProjectRoot());
  const issues = [];
  const skillDir = path.join(root, 'skills', 'sdw-memory');
  const skillMd = path.join(skillDir, 'SKILL.md');
  if (!fs.existsSync(skillMd)) {
    issues.push('SKILL.md missing');
  } else {
    const content = fs.readFileSync(skillMd, 'utf8');
    if (content.split(/\r?\n/).length > 120) issues.push('SKILL.md exceeds 120 lines');
    if (!/>\s*When this skill is loaded,\s*output/i.test(content)) issues.push('SKILL.md missing announcement banner');
    if (!/sdw-rules/i.test(content)) issues.push('SKILL.md missing sdw-rules reference');
  }
  if (!fs.existsSync(path.join(skillDir, 'references', 'memory_protocol.md'))) {
    issues.push('references/memory_protocol.md missing');
  }
  const backendsDir = path.join(skillDir, 'scripts', 'backends');
  for (const f of ['base.cjs', 'traps.cjs', 'files.cjs', 'wsmemo.cjs']) {
    if (!fs.existsSync(path.join(backendsDir, f))) issues.push(`scripts/backends/${f} missing`);
  }
  const selfCheck = spawnSync(process.execPath, ['--check', __filename], { encoding: 'utf8' });
  if (selfCheck.status !== 0) issues.push(`script syntax check failed: ${(selfCheck.stderr || '').trim()}`);
  try {
    const src = fs.readFileSync(__filename, 'utf8');
    const requires = Array.from(src.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)).map(m => m[1]);
    const external = requires.filter(r => !CORE_MODULES.has(r) && !r.startsWith('.') && !r.startsWith('/'));
    if (external.length > 0) issues.push(`external runtime dependencies: ${external.join(', ')}`);
  } catch (e) {
    issues.push(`cannot self-inspect requires: ${e.message}`);
  }
  let memo = 'unavailable';
  let wsMemoSkill = null;
  try {
    const st = wsMemoStatus(root);
    wsMemoSkill = st.skillDir;
    memo = st.cliAvailable ? 'available' : 'unavailable';
  } catch (e) {
    memo = 'unavailable';
  }
  void os;
  const passed = issues.length === 0;
  const result = { passed, skill: 'sdw-memory', memo, wsMemoSkill, issues, summary: passed ? 'sdw-memory doctor passed.' : `sdw-memory doctor failed: ${issues.join('; ')}` };
  if (options.json) console.log(JSON.stringify(result, null, 2));
  else console.log(`[sdw-memory doctor] ${result.summary} (vault: ${memo})`);
  return { exit: passed ? 0 : 1, result };
}

function parseArgs(args) {
  const o = { subcommand: null, backend: 'auto', kind: null, title: null, avoid: null, action: null, slug: null, tags: null, paths: null, layer: null, severity: null, limit: null, path: null, file: null, text: null, json: false, dryRun: false, root: null };
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') o.json = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--backend' && args[i + 1]) o.backend = args[++i];
    else if (a.startsWith('--backend=')) o.backend = a.slice(10);
    else if (a === '--kind' && args[i + 1]) o.kind = args[++i];
    else if (a.startsWith('--kind=')) o.kind = a.slice(7);
    else if (a === '--title' && args[i + 1]) o.title = args[++i];
    else if (a.startsWith('--title=')) o.title = a.slice(8);
    else if (a === '--avoid' && args[i + 1]) o.avoid = args[++i];
    else if (a.startsWith('--avoid=')) o.avoid = a.slice(8);
    else if (a === '--action' && args[i + 1]) o.action = args[++i];
    else if (a.startsWith('--action=')) o.action = a.slice(9);
    else if (a === '--slug' && args[i + 1]) o.slug = args[++i];
    else if (a.startsWith('--slug=')) o.slug = a.slice(7);
    else if (a === '--tags' && args[i + 1]) o.tags = args[++i];
    else if (a.startsWith('--tags=')) o.tags = a.slice(7);
    else if (a === '--paths' && args[i + 1]) o.paths = args[++i];
    else if (a.startsWith('--paths=')) o.paths = a.slice(8);
    else if (a === '--layer' && args[i + 1]) o.layer = args[++i];
    else if (a.startsWith('--layer=')) o.layer = a.slice(8);
    else if (a === '--severity' && args[i + 1]) o.severity = args[++i];
    else if (a.startsWith('--severity=')) o.severity = a.slice(11);
    else if (a === '--limit' && args[i + 1]) o.limit = args[++i];
    else if (a.startsWith('--limit=')) o.limit = a.slice(8);
    else if (a === '--path' && args[i + 1]) o.path = args[++i];
    else if (a.startsWith('--path=')) o.path = a.slice(7);
    else if (a === '--root' && args[i + 1]) o.root = args[++i];
    else if (a.startsWith('--root=')) o.root = a.slice(7);
    else if (!a.startsWith('-')) positional.push(a);
  }
  o.subcommand = positional[0] || null;
  o.text = positional.slice(1).join(' ');
  return o;
}

function emitSummary(r) {
  if (r.error) { console.error(`[sdw-memory] Error: ${r.error}`); process.exit(1); }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const root = path.resolve(options.root || findProjectRoot());
  if (!options.subcommand || options.subcommand === 'help' || options.subcommand === '--help') {
    console.log(`sdw-memory — central product knowledge wrapper (trap|gap|pattern|error)
Backends live in scripts/backends/ (contract: backends/base.cjs). Default backend auto prefers the ws-memo vault, falling back to the local traps file.
Usage:
  node sdw_memory.cjs query "<text>" [--kind <kind>] [--backend auto|ws-memo|traps|files|constitution|history|all] [--limit N] [--json]
  node sdw_memory.cjs record --kind <kind> --title "..." --avoid "..." --action "..." [--slug S] [--tags a,b] [--paths f] [--layer L] [--severity S] [--backend ...] [--json]
  node sdw_memory.cjs forget <slug> [--backend auto|ws-memo|traps|files|all] [--json]
  node sdw_memory.cjs consolidate [--backend traps] [--dry-run] [--json]
  node sdw_memory.cjs classify "<text>" [--json]
  node sdw_memory.cjs doctor [--json]`);
    process.exit(0);
  }
  if (options.subcommand === 'query') {
    if (!options.text) { console.error('[sdw-memory] Error: query requires text'); process.exit(1); }
    const r = queryMemory(root, options.text, options);
    emitSummary(r);
    if (options.json) console.log(JSON.stringify(r, null, 2));
    else {
      console.log(`[sdw-memory] ${r.hints.length} hint(s): ${r.sources.join(', ')}`);
      for (const h of r.hints) console.log(`  - [${h.source}] ${h.slug || h.id || h.file || ''} ${h.title || ''}`.trim());
    }
    process.exit(0);
  }
  if (options.subcommand === 'record') {
    if (options.dryRun) {
      const errors = validateEntry({ kind: options.kind, title: options.title, avoid: options.avoid, action: options.action, slug: options.slug });
      if (errors.length > 0) { console.error(`[sdw-memory] Error: ${errors.join('; ')}`); process.exit(1); }
      console.log(JSON.stringify({ dryRun: true, slug: options.slug || slugOf(options.title), backends: options.backend }, null, 2));
      process.exit(0);
    }
    const r = recordMemory(root, {
      kind: options.kind, title: options.title, avoid: options.avoid, action: options.action,
      slug: options.slug, layer: options.layer,
      tags: options.tags ? options.tags.split(',').map(s => s.trim()).filter(Boolean) : undefined,
      paths: options.paths ? options.paths.split(',').map(s => s.trim()).filter(Boolean) : undefined,
      severity: options.severity
    }, { backend: options.backend });
    if (r.exit !== 0) { console.error(`[sdw-memory] Error: ${r.error}`); process.exit(1); }
    if (options.json) console.log(JSON.stringify(r.report, null, 2));
    else console.log(`[sdw-memory] Recorded ${r.report.slug}: ${r.report.recorded.map(x => x.backend).join(', ')}`);
    process.exit(0);
  }
  if (options.subcommand === 'forget') {
    const slug = (options.text || '').trim().split(/\s+/)[0] || options.slug || '';
    if (!slug) { console.error('[sdw-memory] Error: forget requires a slug'); process.exit(1); }
    const r = forgetMemory(root, slug, { backend: options.backend });
    if (r.exit !== 0) { console.error(`[sdw-memory] Error: ${r.error}`); process.exit(1); }
    if (options.json) console.log(JSON.stringify(r.report, null, 2));
    else console.log(`[sdw-memory] Forget ${r.report.slug}: forgotten=${r.report.forgotten.map(x => x.backend).join(', ') || 'none'}; skipped=${r.report.skipped.map(x => `${x.backend} (${x.reason})`).join(', ') || 'none'}`);
    process.exit(0);
  }
  if (options.subcommand === 'consolidate') {
    const r = consolidateMemory(root, { backend: options.backend === 'auto' ? 'traps' : options.backend, dryRun: options.dryRun });
    if (r.exit !== 0) { console.error(`[sdw-memory] Error: ${r.error}`); process.exit(1); }
    if (options.json) console.log(JSON.stringify(r.report, null, 2));
    else console.log(`[sdw-memory] Consolidate (${r.report.backend}): removed ${r.report.removed}, kept ${r.report.kept}${options.dryRun ? ' (dry-run)' : ''}${r.report.note ? ` — ${r.report.note}` : ''}`);
    process.exit(0);
  }
  if (options.subcommand === 'classify') {
    if (!options.text) { console.error('[sdw-memory] Error: classify requires text'); process.exit(1); }
    console.log(JSON.stringify(classifyMemory(options.text), null, 2));
    process.exit(0);
  }
  if (options.subcommand === 'doctor') {
    const r = cmdDoctor({ root, json: options.json });
    process.exit(r.exit);
  }
  console.error(`[sdw-memory] Unknown subcommand "${options.subcommand}". Use query|record|forget|consolidate|classify|doctor.`);
  process.exit(1);
}

module.exports = {
  findProjectRoot, keywordsOf, slugOf, memoAvailable, memoDisabled,
  resolveSkillDir, wsMemoStatus, trapsPathFor: require('./backends/traps.cjs').trapsPathFor,
  consultMemory, queryMemory, queryTraps, queryConstitution, queryHistory, redactHistorySecrets, recordMemory, recordTrap, loadMemoryConfig, backendsEnabled,
  classifyMemory, forgetMemory, consolidateMemory, cmdDoctor
};

if (require.main === module) main();

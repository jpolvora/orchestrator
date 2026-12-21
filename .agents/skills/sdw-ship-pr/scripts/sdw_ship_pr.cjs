#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync, spawnSync } = require('child_process');

// Import SCM provider contract from sdw-spec
let scmContract;
try {
  scmContract = require('../../sdw-spec/scripts/scm_provider_contract.cjs');
} catch (e) {
  try {
    scmContract = require(path.join(__dirname, '../../sdw-spec/scripts/scm_provider_contract.cjs'));
  } catch (err) {
    scmContract = null;
  }
}

// Branching configuration helper from sdw-config (spec 00040).
let sdwConfig;
try {
  sdwConfig = require('../../sdw-config/scripts/sdw_config.cjs');
} catch (e) {
  sdwConfig = null;
}

// Spec 00178: shared Step 4 test-gate record evaluator. Follows the existing
// sibling-skill require pattern used for sdw-run's test_selection module.
let gateRecord;
try {
  gateRecord = require('../../sdw-run/scripts/gate_record.cjs');
} catch (e) {
  try {
    gateRecord = require(path.join(__dirname, '../../sdw-run/scripts/gate_record.cjs'));
  } catch (err) {
    gateRecord = null;
  }
}

// Constitution path resolution from sdw-project (spec 00089): one shared
// token-expansion implementation, so ship-pr resolves constitution.file /
// constitution.areasDir exactly as the writer does. Null only when the
// sibling skill is not installed; constitutionDeliveryFiles then falls back
// to a local mirror of sdw_project.cjs expandTokens().
let sdwProject;
try {
  sdwProject = require('../../sdw-project/scripts/sdw_project.cjs');
} catch (e) {
  try {
    sdwProject = require(path.join(__dirname, '../../sdw-project/scripts/sdw_project.cjs'));
  } catch (err) {
    sdwProject = null;
  }
}

function assertSafeSlug(specSlug) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(String(specSlug))) {
    throw new Error(
      `Invalid specification slug "${specSlug}". Expected lowercase letters, digits, and hyphens (^[a-z0-9][a-z0-9-]*$).`
    );
  }
}

function assertSafeRef(ref, label) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(String(ref)) || String(ref).includes('..')) {
    throw new Error(`Invalid ${label} branch name "${ref}".`);
  }
}

function safeGit(executor, cmd) {
  try {
    return String(executor(cmd) || '');
  } catch (e) {
    return '';
  }
}

function listBranchCommits(executor, base, head) {
  const out = safeGit(executor, `git log ${base}..${head} --pretty=format:%H%x1f%h%x1f%s%x1f%an%x1f%ad --date=short`).trim();
  if (!out) return [];
  const commits = out.split(/\r?\n/).map((line) => {
    const parts = line.split('\x1f');
    return {
      hash: (parts[0] || '').trim(),
      short: (parts[1] || '').trim(),
      subject: (parts[2] || '').trim(),
      author: (parts[3] || '').trim(),
      date: (parts[4] || '').trim()
    };
  }).filter((c) => c.hash && c.subject);
  if (commits.length > 0) return commits.slice(0, 50);
  return [];
}

function listBranchFiles(executor, base, head) {
  const out = safeGit(executor, `git diff --name-status ${base}...${head}`).trim()
    || safeGit(executor, `git diff --name-only ${base}...${head}`).trim();
  if (!out) return [];
  return out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 100);
}

function getSpecTitle(projectRoot, specSlug) {
  try {
    if (!specSlug) return null;
    const dir = path.join(projectRoot, '.sdw', 'specs');
    if (!fs.existsSync(dir)) return null;
    const normSlug = String(specSlug).replace(/^\d+-/, '');
    const files = fs.readdirSync(dir).filter((f) => f === `${specSlug}.md` || f.replace(/^\d+-/, '').replace(/\.md$/, '') === normSlug);
    for (const f of files) {
      const content = fs.readFileSync(path.join(dir, f), 'utf8').split(/\r?\n/).slice(0, 25).join('\n');
      const m = content.match(/^title:\s*["']?(.+?)["']?\s*$/m);
      if (m && m[1].trim()) return m[1].trim();
    }
  } catch (e) {}
  return null;
}

// Spec 00175: read the delivery summary source text from a specification's
// Part 1 prose and Part 2 acceptance criteria, plus split provenance when the
// child names its parent. Returns null when no readable specification exists.
function extractSpecSection(content, headingRegex) {
  const lines = String(content || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const heading = lines[i].match(/^(#{1,6})\s+(.+?)\s*$/);
    if (!heading || !headingRegex.test(heading[2].trim())) continue;
    const level = heading[1].length;
    const body = [];
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j].match(/^(#{1,6})\s+/);
      if (next && next[1].length <= level) break;
      body.push(lines[j]);
    }
    return body.join('\n').trim();
  }
  return null;
}

function firstTwoSentences(text) {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  const sentences = normalized.match(/[^.!?]+[.!?]+(?=\s|$)|[^.!?]+$/g) || [normalized];
  return sentences.slice(0, 2).map((s) => s.trim()).join(' ').trim() || null;
}

function readSpecDeliverySummary(projectRoot, specSlug) {
  try {
    if (!projectRoot || !specSlug) return null;
    const dir = path.join(projectRoot, '.sdw', 'specs');
    if (!fs.existsSync(dir)) return null;
    const normSlug = String(specSlug).replace(/^\d+-/, '');
    const files = fs.readdirSync(dir)
      .filter((f) => f === `${specSlug}.md` || f.replace(/^\d+-/, '').replace(/\.md$/, '') === normSlug)
      .sort();
    for (const f of files) {
      const content = fs.readFileSync(path.join(dir, f), 'utf8');
      const goalSection = extractSpecSection(content, /^goal$/i);
      const bulletsSection = extractSpecSection(content, /^user-visible changes?$/i);
      const acSection = extractSpecSection(content, /^acceptance criteria$/i);
      const acIds = acSection
        ? [...new Set(acSection.split(/\r?\n/)
          .map((line) => line.match(/^\s*[-*]\s+\*{0,2}AC\s*(\d+)\b/i))
          .filter(Boolean)
          .map((match) => Number(match[1])))]
          .sort((a, b) => a - b)
        : [];
      const parentMatch = content.match(/parent(?:\s+specification)?\s+[`\[]?([0-9][a-z0-9-]*)[`\]]?(?:[^.\n]{0,120}?)\bAC\s*(\d+)\s*[-–—]\s*AC?\s*(\d+)/i);
      return {
        goal: goalSection ? firstTwoSentences(goalSection) : null,
        bullets: bulletsSection
          ? bulletsSection.split(/\r?\n/)
            .map((line) => line.match(/^\s*[-*]\s+(.+?)\s*$/))
            .filter(Boolean)
            .map((match) => match[1].trim())
            .slice(0, 5)
          : [],
        acceptanceCount: acIds.length,
        acceptanceIds: acIds,
        parent: parentMatch
          ? { specification: parentMatch[1], range: `AC${parentMatch[2]}-AC${parentMatch[3]}` }
          : null
      };
    }
  } catch (e) {}
  return null;
}

function formatAcceptanceCriteria(count, ids) {
  if (!count || !ids || ids.length === 0) return null;
  const contiguous = ids.length > 1 && ids.every((id, i) => i === 0 || id === ids[i - 1] + 1);
  const compact = contiguous
    ? `AC${ids[0]}-AC${ids[ids.length - 1]}`
    : ids.map((id) => `AC${id}`).join(', ');
  return `${count} (${compact})`;
}

// Spec 00175 AC5: keep the rendered delivery summary within 12 lines and
// 800 characters so large specifications stay readable. Spec 00179 AC1:
// bounding must never cut prose mid-sentence, so an oversized line is either
// cut at its last complete sentence inside the budget or omitted entirely.
const DELIVERY_SUMMARY_MAX_LINES = 12;
const DELIVERY_SUMMARY_MAX_CHARS = 800;

// Returns the prefix of `line` that ends at a complete sentence within
// `maxChars`, or null when no sentence boundary fits. Null tells the caller to
// drop the line instead of emitting a mid-sentence fragment.
function truncateDeliveryLine(line, maxChars) {
  if (line.length <= maxChars) return line;
  if (maxChars <= 1) return null;
  const slice = line.slice(0, maxChars);
  let cut = -1;
  const sentenceEnd = /[.!?]["')\]]*(?=\s|$)/g;
  let match;
  while ((match = sentenceEnd.exec(slice)) !== null) cut = match.index + match[0].length;
  if (cut <= 0) return null;
  return slice.slice(0, cut).trimEnd();
}

function dropBoundedLine(bounded, index) {
  bounded.splice(index, 1);
  while (bounded.length > 0 && bounded[bounded.length - 1] === '') bounded.pop();
  while (bounded.length > 0 && bounded[0] === '') bounded.shift();
}

function boundDeliverySummaryLines(lines) {
  const bounded = lines.slice(0, DELIVERY_SUMMARY_MAX_LINES);
  while (bounded.length > 0 && bounded[bounded.length - 1] === '') bounded.pop();
  const rendered = () => bounded.join('\n');
  while (rendered().length > DELIVERY_SUMMARY_MAX_CHARS && bounded.length > 0) {
    let longest = 0;
    for (let i = 1; i < bounded.length; i++) {
      if (bounded[i].length > bounded[longest].length) longest = i;
    }
    const overflow = rendered().length - DELIVERY_SUMMARY_MAX_CHARS;
    const target = bounded[longest].length - overflow;
    const shortened = truncateDeliveryLine(bounded[longest], Math.max(1, target));
    // No sentence boundary fits the budget, or the cut made no progress: omit
    // the whole line rather than leave a mid-sentence fragment behind.
    if (shortened === null || shortened === bounded[longest]) {
      dropBoundedLine(bounded, longest);
      continue;
    }
    bounded[longest] = shortened;
  }
  return bounded;
}

function buildDeliverySummaryLines(summary, issueLink) {
  if (!summary) return [];
  const blocks = [];
  if (summary.goal) blocks.push([summary.goal]);
  if (summary.bullets && summary.bullets.length > 0) {
    blocks.push(summary.bullets.map((bullet) => `- ${bullet}`));
  }
  const meta = [];
  const acceptance = formatAcceptanceCriteria(summary.acceptanceCount, summary.acceptanceIds);
  if (acceptance) meta.push(`- Acceptance criteria: ${acceptance}`);
  if (summary.parent) meta.push(`- Parent: ${summary.parent.specification} (delivered parent ${summary.parent.range})`);
  const trackerId = issueLink && issueLink.present ? (issueLink.sourceIssue || issueLink.id) : null;
  if (trackerId) meta.push(`- Tracker item: ${trackerId}`);
  if (meta.length > 0) blocks.push(meta);
  return boundDeliverySummaryLines(blocks.flatMap((block, index) => (index === 0 ? block : ['', ...block])));
}

// Spec 00051: the provider-specific closing keyword is the only SCM syntax the
// body needs; where it appears is provider-agnostic. Spec 00080: the GitHub form
// is qualified with the persisted `sourceRepo` when present so cross-repository
// items close in the repository that owns them.
const ISSUE_CLOSING_KEYWORDS = new Map([
  ['github', ({ issue, sourceRepo }) => (sourceRepo ? `Closes ${sourceRepo}#${issue}` : `Closes #${issue}`)],
  ['azure-devops', ({ issue }) => `Fixes AB#${issue}`]
]);

// Matches a standalone closing line, e.g. `Closes #12`, `Closes owner/repo#12`,
// `Fixes AB#12`, `Resolves #7`, in any letter case.
const CLOSING_KEYWORD_LINE = /^(Closes|Fixes|Resolves)\s+(?:[^\s#/]+\/[^\s#]+)?\s*(AB)?#\d+\b/i;

// Spec 00137 AC1: the real `gh pr checks --json` bucket values, mapped
// explicitly in terminal-state detection. `pending` is the only
// non-terminal bucket; `pass`/`skipping` are terminal passes, `fail` is a
// terminal failure, and `cancel` is terminal (superseded below, never a pass).
const GH_CHECK_BUCKETS = new Set(['pass', 'fail', 'pending', 'skipping', 'cancel']);
const GH_PASS_BUCKETS = new Set(['pass', 'skipping']);
const GH_FAIL_BUCKETS = new Set(['fail', 'cancel']);
const GH_PENDING_BUCKETS = new Set(['pending']);
const GH_TERMINAL_BUCKETS = new Set(['pass', 'fail', 'skipping', 'cancel']);

function parseFrontmatterValue(frontmatter, key) {
  const match = String(frontmatter || '').match(new RegExp(`^${key}:\\s*(.*)$`, 'm'));
  if (!match) return null;
  const raw = match[1].trim().replace(/^["']|["']$/g, '');
  return raw && raw !== 'null' && raw !== '~' ? raw : null;
}

/**
 * Reads the `id` and `source` frontmatter of the specification selected by
 * `--spec` and derives the provider closing keyword (spec 00051).
 * A missing specification, a null id, or an unsupported provider yields no
 * keyword: shipping still proceeds.
 */
function resolveIssueLink(projectRoot, specSlug) {
  const empty = { id: null, provider: null, keyword: null, present: false };
  try {
    if (!specSlug) return empty;
    const dir = path.join(projectRoot, '.sdw', 'specs');
    if (!fs.existsSync(dir)) return empty;
    const normSlug = String(specSlug).replace(/^\d+-/, '');
    const files = fs.readdirSync(dir).filter((f) => f === `${specSlug}.md` || f.replace(/^\d+-/, '').replace(/\.md$/, '') === normSlug);
    for (const f of files) {
      const content = fs.readFileSync(path.join(dir, f), 'utf8').split(/\r?\n/).slice(0, 25).join('\n');
      const id = parseFrontmatterValue(content, 'id');
      const provider = parseFrontmatterValue(content, 'source');
      const sourceIssue = parseFrontmatterValue(content, 'sourceIssue');
      const sourceRepo = parseFrontmatterValue(content, 'sourceRepo');
      const sourceOrg = parseFrontmatterValue(content, 'sourceOrg');
      const sourceProject = parseFrontmatterValue(content, 'sourceProject');
      const sourceUrl = parseFrontmatterValue(content, 'sourceUrl');
      const issue = sourceIssue || id;
      const formatKeyword = issue ? ISSUE_CLOSING_KEYWORDS.get(provider || '') : null;
      const keyword = formatKeyword ? formatKeyword({ issue, sourceRepo }) : null;
      const link = { id, provider, keyword, present: Boolean(keyword) };
      // Spec 00080: report the persisted coordinates. Only declared keys are
      // exposed so a specification without coordinates keeps the spec 00051 shape.
      if (sourceRepo) link.sourceRepo = sourceRepo;
      if (sourceOrg) link.sourceOrg = sourceOrg;
      if (sourceProject) link.sourceProject = sourceProject;
      if (sourceIssue) link.sourceIssue = sourceIssue;
      if (sourceUrl) link.sourceUrl = sourceUrl;
      return link;
    }
  } catch (e) {}
  return empty;
}

// Spec 00109 (RETRO-003): close the spec's source tracker item once its pull
// request is observed MERGED (any target branch). GitHub only auto-closes
// closing-keyword issues on merge to the default branch, so an
// integration-branch merge left delivered work open. The record is exactly
// { status, issueId, provider, prNumber, reason }: closed/already_closed
// carry reason null; skipped carries an exact reason and never mutates the
// tracker; missing/failed name the error without rewriting the landed merge.
function normalizeClosureProvider(name) {
  const norm = String(name || '').trim().toLowerCase();
  if (norm === 'github' || norm === 'gh') return 'github';
  if (norm === 'ado' || norm === 'azure-devops' || norm === 'azure_devops' || norm === 'az') return 'ado';
  return null;
}

const CLOSURE_MISSING_RE = /could not resolve|not found|does not exist/i;

async function reconcileIssueClosure({ issueLink, scmProviderName, prNumber, prUrl, dryRun, merged, provider, createProvider }) {
  const record = (status, issueId, providerLabel, reason) => ({ status, issueId, provider: providerLabel, prNumber, reason });
  try {
    const rawIssueId = issueLink && (issueLink.sourceIssue || issueLink.id);
    const issueId = rawIssueId && /^\d+$/.test(String(rawIssueId).trim()) ? String(rawIssueId).trim() : null;
    const trackerProvider = normalizeClosureProvider(issueLink && issueLink.provider);
    if (!issueId || !trackerProvider) {
      return record('skipped', null, null, 'specification has no tracker-backed source issue');
    }
    const providerLabel = trackerProvider;
    if (dryRun) {
      return record('skipped', issueId, providerLabel, 'dry-run');
    }
    if (!merged) {
      return record('skipped', issueId, providerLabel, 'pull request not observed as MERGED');
    }
    const repo = trackerProvider === 'github' ? (issueLink.sourceRepo || undefined) : undefined;
    let closureProvider = null;
    if (typeof createProvider === 'function') {
      try { closureProvider = createProvider(providerLabel); } catch (e) { closureProvider = null; }
    } else {
      closureProvider = provider || null;
    }
    if (!closureProvider || typeof closureProvider.closeIssue !== 'function') {
      return record('failed', issueId, providerLabel, `closeIssue is not available for provider "${providerLabel}"`);
    }
    if (typeof closureProvider.fetchWorkItem === 'function') {
      try {
        const item = await closureProvider.fetchWorkItem(issueId, { repo });
        const state = String((item && item.state) || '').trim().toLowerCase();
        if (state === 'closed') {
          return record('already_closed', issueId, providerLabel, null);
        }
      } catch (fetchErr) {
        if (CLOSURE_MISSING_RE.test(fetchErr && fetchErr.message ? fetchErr.message : String(fetchErr))) {
          return record('missing', issueId, providerLabel, fetchErr.message);
        }
        // Any other fetch failure does not block the close attempt below.
      }
    }
    const comment = prUrl
      ? `Delivered by ${prUrl}`
      : `Delivered by pull request #${prNumber}`;
    try {
      await closureProvider.closeIssue({ issueId, repo, comment });
      return record('closed', issueId, providerLabel, null);
    } catch (closeErr) {
      const message = closeErr && closeErr.message ? closeErr.message : String(closeErr);
      return record(CLOSURE_MISSING_RE.test(message) ? 'missing' : 'failed', issueId, providerLabel, message);
    }
  } catch (err) {
    const rawIssueId = issueLink && (issueLink.sourceIssue || issueLink.id);
    const issueId = rawIssueId && /^\d+$/.test(String(rawIssueId).trim()) ? String(rawIssueId).trim() : null;
    const providerLabel = issueId ? normalizeClosureProvider(issueLink && issueLink.provider) : null;
    return record('failed', issueId, providerLabel, err && err.message ? err.message : String(err));
  }
}

function stripClosingKeywordLines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => !CLOSING_KEYWORD_LINE.test(line.trim()))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Appends the current closing keyword to an assembled body after removing any
 * already present closing line, so the body carries it exactly once (AC6).
 */
function appendClosingKeyword(body, keyword) {
  if (!keyword) return String(body || '');
  const kept = stripClosingKeywordLines(body);
  return kept ? `${kept}\n\n${keyword}` : keyword;
}

// The full description needed to replace a reused pull-request body in one
// write. The provider contract exposes no body getter, so the same read the
// providers use for `appendBody` is issued here; a failure degrades to append.
function readPullRequestBody(providerName, prNumber, executor) {
  if (!/^\d+$/.test(String(prNumber || ''))) return null;
  try {
    if (providerName === 'github') {
      const data = JSON.parse(executor(`gh pr view ${prNumber} --json body`) || '{}');
      return typeof data.body === 'string' ? data.body : null;
    }
    if (providerName === 'ado' || providerName === 'azure-devops') {
      const body = String(executor(`az repos pr show --id ${prNumber} --query description -o tsv`) || '');
      return body.replace(/\r?\n$/, '');
    }
  } catch (e) {}
  return null;
}

function buildPrTitle({ explicit, specSlug, specTitle, head, base, commits }) {
  if (explicit) return explicit;
  if (!commits || commits.length === 0) {
    return specSlug ? `feat(${specSlug}): deliver ${specSlug}` : `feat: deliver changes from ${head}`;
  }
  const count = commits.length;
  if (specSlug) {
    const subject = specTitle || specSlug;
    const suffix = count > 1 ? ` (${count} commits)` : '';
    return `feat(${specSlug}): deliver ${subject}${suffix}`.slice(0, 120);
  }
  const first = String(commits[0].subject || '').slice(0, 80);
  const suffix = count > 1 ? ` (+${count - 1} more, ${head}→${base})` : ` (${head}→${base})`;
  return `feat(${head}): ${first}${suffix}`.slice(0, 120);
}

const TURBO_DISCLOSURE = 'Turbo delivery: judge scoring (Step 5) and local code review (Step 7) were skipped by explicit user choice; review is delegated to CI. A Step 8 loop converging with zero review threads is not a passed review.';

function stepSkippedWithReason(state, step) {
  const stepObj = state && state.steps && state.steps[step];
  return Boolean(stepObj && stepObj.status === 'skipped' && stepObj.output
    && String(stepObj.output.reason || '').toLowerCase().includes('turbo'));
}

function isTurboRunState(state) {
  if (!state || typeof state !== 'object') return false;
  if (state.mode === 'turbo') return true;
  return stepSkippedWithReason(state, 5);
}

function readRunTurboFlag(projectRoot, runId, specSlug, config) {
  if (!runId) return false;
  try {
    const stateFile = locateStateFile(projectRoot, runId, specSlug, config || {});
    if (!stateFile) return false;
    return isTurboRunState(JSON.parse(fs.readFileSync(stateFile, 'utf8')));
  } catch (e) {
    return false;
  }
}

function buildPrBody({ explicit, projectRoot, specSlug, specTitle, head, base, commits, files, config, issueLink, turbo }) {
  const closingKeyword = issueLink && issueLink.present ? issueLink.keyword : null;
  // Spec 00080 AC7: an explicit body keeps its content and gains the resolved
  // closing reference, appended once.
  if (explicit) {
    const withTurbo = turbo ? `${explicit}\n\n## Turbo delivery\n${TURBO_DISCLOSURE}` : explicit;
    return appendClosingKeyword(withTurbo, closingKeyword);
  }
  if ((!commits || commits.length === 0) && (!files || files.length === 0)) {
    const fallback = specSlug ? `Automated delivery for specification ${specSlug}.` : `Automated delivery pull request.`;
    const withTurbo = turbo ? `${fallback}\n\n## Turbo delivery\n${TURBO_DISCLOSURE}` : fallback;
    return appendClosingKeyword(withTurbo, closingKeyword);
  }
  const lines = [];
  lines.push('## Summary');
  lines.push(`Automated delivery \`${head}\` → \`${base}\`.`);
  if (specSlug) lines.push(`- Spec: \`${specSlug}\`${specTitle ? ` — ${specTitle}` : ''}`);
  lines.push(`- Commits: ${commits.length}`);
  lines.push(`- Files changed: ${files.length}`);
  if (turbo) {
    lines.push('');
    lines.push('## Turbo delivery');
    lines.push(TURBO_DISCLOSURE);
  }
  if (closingKeyword) lines.push('', closingKeyword);
  const deliveryLines = buildDeliverySummaryLines(readSpecDeliverySummary(projectRoot, specSlug), issueLink);
  if (deliveryLines.length > 0) {
    lines.push('');
    lines.push('## Delivery summary');
    lines.push('');
    lines.push(...deliveryLines);
  }
  lines.push('');
  if (commits.length > 0) {
    lines.push('## Commits');
    commits.slice(0, 30).forEach((c) => lines.push(`- \`${c.short}\` ${c.subject} (${c.author}, ${c.date})`));
    if (commits.length > 30) lines.push(`- ... and ${commits.length - 30} more`);
    lines.push('');
    const feats = commits.filter((c) => /^feat(\(|:)/i.test(c.subject));
    const fixes = commits.filter((c) => /^fix(\(|:)/i.test(c.subject));
    const others = commits.filter((c) => !/^(feat|fix)(\(|:)/i.test(c.subject));
    lines.push('## Features');
    if (feats.length > 0) {
      lines.push('### Features');
      feats.slice(0, 20).forEach((c) => lines.push(`- \`${c.short}\` ${c.subject}`));
    }
    if (fixes.length > 0) {
      lines.push('### Fixes');
      fixes.slice(0, 20).forEach((c) => lines.push(`- \`${c.short}\` ${c.subject}`));
    }
    if (others.length > 0) {
      lines.push('### Other');
      others.slice(0, 20).forEach((c) => lines.push(`- \`${c.short}\` ${c.subject}`));
    }
    lines.push('');
  }
  if (files.length > 0) {
    lines.push('## Files changed');
    files.slice(0, 50).forEach((f) => lines.push(`- ${f}`));
    if (files.length > 50) lines.push(`- ... and ${files.length - 50} more`);
    lines.push('');
  }
  lines.push('## Verification');
  if (config.prePrCommand) lines.push(`- prePrCommand: \`${config.prePrCommand}\``);
  if (config.requiredBuild) lines.push(`- Build: \`${(config.verification && config.verification.buildCommand) || 'npm run build'}\``);
  if (config.runAllTests) lines.push(`- Tests: \`${(config.verification && config.verification.testCommand) || 'npm test'}\``);
  lines.push(`- Security checks: ${config.securityChecksEnabled ? 'enabled' : 'disabled'}`);
  return lines.join('\n');
}

/**
 * Builds the default sdw-fixer CLI command from active review threads.
 * Used when reviewFixCommand is unset (AC13): writes thread-derived findings
 * to a temp file and returns a `sdw_fixer.cjs run` invocation the caller
 * executes through the executor, reusing the existing verify/stage/commit
 * gates. Returns null when the fixer script is absent or threads are empty.
 */
function buildDefaultFixerCommand(projectRoot, activeList) {
  const fixerScript = path.join(projectRoot, 'skills', 'sdw-fixer', 'scripts', 'sdw_fixer.cjs');
  if (!fs.existsSync(fixerScript)) return null;
  const threads = (activeList || []).filter(t => t && !t.isResolved);
  if (threads.length === 0) return null;
  const findings = threads.map(t => {
    const rawPath = typeof t.path === 'string' ? t.path.trim().replace(/\\/g, '/') : '';
    const safe = rawPath && !path.isAbsolute(rawPath) && !/^[A-Za-z]:[\\/]/.test(rawPath) && !rawPath.split('/').includes('..');
    // Every comment body, in the provider's chronological order, without a
    // length cut: the fixer must see the reasoning that names the defect.
    const bodies = (Array.isArray(t.comments) ? t.comments : [])
      .map(comment => String((comment && comment.body) || ''))
      .filter(body => body.trim().length > 0);
    const evidence = bodies.length > 0 ? bodies.join('\n\n') : 'Review feedback';
    return {
      threadId: t.id || null,
      file: safe ? rawPath : 'REVIEW_THREADS.md',
      line: Number.isInteger(t.line) && t.line > 0 ? t.line : 1,
      rule: 'review_thread_feedback',
      evidence,
      severityHint: 'medium'
    };
  });
  let dir;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdw-fixer-'));
  } catch (e) {
    return null;
  }
  const findingsPath = path.join(dir, 'findings.json');
  const reportPath = path.join(dir, 'result.json');
  try {
    fs.writeFileSync(findingsPath, JSON.stringify({ batchId: `ship-pr-fix-${Date.now()}`, findings }, null, 2), 'utf8');
  } catch (e) {
    return null;
  }
  return { command: `node "${fixerScript}" run --findings "${findingsPath}" --report "${reportPath}"`, findingsPath, reportPath };
}

function resolveStateDir(projectRoot, config = {}) {
  const configured = config.stateDir || '{projectRoot}/.sdw/state';
  let skillsRootVal = typeof config.skillsRoot === 'string' && config.skillsRoot.trim()
    ? config.skillsRoot.replace(/\{projectRoot\}/g, projectRoot)
    : projectRoot;
  if (skillsRootVal.includes('{skillsRoot}')) skillsRootVal = projectRoot;
  const raw = String(configured).replace(/\{projectRoot\}/g, projectRoot).replace(/\{skillsRoot\}/g, skillsRootVal).replace(/\{projectRoot\}/g, projectRoot);
  return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(projectRoot, raw);
}

function resolveShipPrLogPath(projectRoot, config = {}, identity = null) {
  const stateDir = resolveStateDir(projectRoot, config);
  const id = identity == null ? '' : String(identity).trim();
  return path.join(stateDir, `ship-pr-${id}.log`);
}

function listChangedPaths(executor, options = {}) {
  let out = '';
  try {
    out = String(executor('git status --porcelain -z -uall') || '');
  } catch (e) {
    if (options.throwOnError) throw e;
    return new Set();
  }
  return new Set(parsePorcelain(out).map(entry => entry.path));
}

function stageChangedSince(executor, before, projectRoot) {
  const after = listChangedPaths(executor);
  // A null/unknown baseline (beforeSet capture failed upstream) diffs
  // against nothing, preserving the prior empty-Set staging semantics.
  const changed = Array.from(after).filter(file => !(before && before.has(file)));
  if (changed.length === 0) return [];

  // argv form: filenames are never interpreted by a shell.
  const result = spawnSync('git', ['add', '--', ...changed], { cwd: projectRoot, stdio: 'ignore' });
  if (result.status !== 0) {
    throw new Error('Failed to stage the changed files for the scoped commit.');
  }
  return changed;
}

/**
 * Parses CLI arguments
 */
function parseArgs(args) {
  const options = {
    subcommand: null,
    pr: null,
    threadId: null,
    commentId: null,
    comment: null,
    runId: null,
    model: null,
    ackPrepare: null,
    spec: null,
    head: null,
    base: null,
    title: null,
    body: null,
    push: false,
    pollPr: false,
    dryRun: false,
    json: false,
    maxIterations: 3,
    pollIntervalMs: 20000,
    checksStartTimeoutMs: 30000,
    checksStartIntervalMs: 5000,
    maxPreemptions: null,
    nativeWatch: true
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === 'list-threads' || arg === 'resolve-thread' || arg === 'check-status' || arg === 'dirty-plan') {
      options.subcommand = arg;
    } else if ((arg === '--pr' || arg === '--pr-number') && args[i + 1]) {
      options.pr = args[++i];
    } else if ((arg === '--thread' || arg === '--thread-id') && args[i + 1]) {
      options.threadId = args[++i];
    } else if (arg === '--comment-id' && args[i + 1]) {
      options.commentId = args[++i];
    } else if (arg === '--comment' && args[i + 1]) {
      options.comment = args[++i];
    } else if (arg === '--run-id' && args[i + 1]) {
      options.runId = args[++i];
    } else if (arg === '--model' && args[i + 1]) {
      options.model = args[++i];
    } else if (arg.startsWith('--model=')) {
      options.model = arg.slice(8);
    } else if (arg === '--ack-prepare' && args[i + 1]) {
      options.ackPrepare = args[++i];
    } else if (arg === '--spec' && args[i + 1]) {
      options.spec = args[++i];
    } else if (arg === '--head' && args[i + 1]) {
      options.head = args[++i];
    } else if (arg === '--base' && args[i + 1]) {
      options.base = args[++i];
    } else if (arg === '--title' && args[i + 1]) {
      options.title = args[++i];
    } else if (arg === '--body' && args[i + 1]) {
      options.body = args[++i];
    } else if (arg === '--push') {
      options.push = true;
    } else if (arg === '--allow-missing-closing-reference') {
      options.allowMissingClosingReference = true;
    } else if (arg === '--poll-pr') {
      options.pollPr = true;
    } else if (arg === '--merge' || arg === '--allow-merge') {
      options.merge = true;
    } else if (arg === '--dirty-files') {
      options.dirtyFilesPath = args[++i];
    } else if (arg.startsWith('--dirty-files=')) {
      options.dirtyFilesPath = arg.slice(14);
    } else if (arg === '--no-native-watch') {
      options.nativeWatch = false;
    } else if (arg === '--native-watch') {
      options.nativeWatch = true;
    } else if (arg === '--skip-tests') {
      options.skipTests = true;
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--max-iterations' && args[i + 1]) {
      options.maxIterations = parseInt(args[++i], 10) || 3;
    } else if (arg === '--poll-interval' && args[i + 1]) {
      const parsedInterval = parseInt(args[++i], 10);
      options.pollIntervalMs = Number.isFinite(parsedInterval) && parsedInterval >= 0 ? parsedInterval : 20000;
    } else if (arg === '--checks-start-timeout' && args[i + 1]) {
      const parsedTimeout = parseInt(args[++i], 10);
      options.checksStartTimeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout >= 0 ? parsedTimeout : 30000;
    } else if (arg === '--checks-start-interval' && args[i + 1]) {
      const parsedStartInterval = parseInt(args[++i], 10);
      options.checksStartIntervalMs = Number.isFinite(parsedStartInterval) && parsedStartInterval >= 0 ? parsedStartInterval : 5000;
    } else if (arg === '--merge-settle-timeout' && args[i + 1]) {
      const parsedTimeout = parseInt(args[++i], 10);
      options.mergeSettleTimeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout >= 0 ? parsedTimeout : 30000;
    } else if (arg === '--merge-poll-interval' && args[i + 1]) {
      const parsedInterval = parseInt(args[++i], 10);
      options.mergePollIntervalMs = Number.isFinite(parsedInterval) && parsedInterval >= 0 ? parsedInterval : 20000;
    } else if (arg === '--max-preemptions' && args[i + 1]) {
      const parsedPreemptions = parseInt(args[++i], 10);
      options.maxPreemptions = Number.isFinite(parsedPreemptions) && parsedPreemptions >= 0 ? parsedPreemptions : 3;
    } else if (arg === '--review-fix-command' && args[i + 1]) {
      options.reviewFixCommand = args[++i];
    } else if ((arg === '--root' || arg === '--project-root') && args[i + 1]) {
      options.projectRoot = args[++i];
    }
  }

  return options;
}

/**
 * Resolves the `LLM model:` footer value for a resolution comment (spec 00125).
 * Order: an explicit acting-agent model (the `--model` value, which carries a
 * dispatch-envelope model when the caller supplies one), then the shared role
 * resolution via resolveLlmConfig for the given role, rendered verbatim for
 * any provider shape. When neither yields a concrete id, the exact unknown
 * fallback names the config-detected role value; the footer is never omitted
 * and never fabricates a skill name as a model.
 */
function resolveResolutionModel(config, explicitModel, role = 'ship') {
  const pickConcrete = (value) => {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed && trimmed !== 'current' ? trimmed : null;
  };
  const explicit = pickConcrete(explicitModel);
  if (explicit) return explicit;

  let detected = null;
  try {
    if (sdwConfig && typeof sdwConfig.resolveLlmConfig === 'function') {
      const resolved = sdwConfig.resolveLlmConfig(config || {}, role);
      const model = resolved && typeof resolved === 'object' ? resolved.model : resolved;
      detected = pickConcrete(model) || (typeof model === 'string' && model.trim() ? model.trim() : null);
      if (pickConcrete(model)) return pickConcrete(model);
    }
  } catch (e) {}
  if (!detected) {
    const roleValue = config && config.llmConfig && typeof config.llmConfig === 'object'
      ? config.llmConfig[role]
      : undefined;
    const roleModel = typeof roleValue === 'string' ? roleValue : (roleValue && typeof roleValue === 'object' ? roleValue.model : null);
    detected = pickConcrete(roleModel) || (typeof roleModel === 'string' && roleModel.trim() ? roleModel.trim() : 'current');
    if (pickConcrete(roleModel)) return pickConcrete(roleModel);
  }
  return `unknown - maybe ${detected} (detected in config.json)`;
}

/**
 * Loads project configuration from .sdw/config.json
 */
function loadConfig(projectRoot = process.cwd()) {
  try {
    const sdwConfig = require('../../sdw-config/scripts/sdw_config.cjs');
    if (sdwConfig && typeof sdwConfig.loadConfig === 'function') {
      const loaded = sdwConfig.loadConfig(projectRoot);
      if (loaded && typeof loaded === 'object') return loaded;
    }
  } catch (e) {}
  const configPath = path.join(projectRoot, '.sdw', 'config.json');
  if (fs.existsSync(configPath)) {
    try {
      return JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (e) {
      console.warn(`[sdw-ship-pr] Warning: Failed to parse .sdw/config.json: ${e.message}`);
    }
  }
  return {};
}

/**
 * Locates and reads run state file if runId is supplied
 */
function locateStateFile(projectRoot, runId, specSlug = null, config = {}) {
  if (!runId) return null;
  const stateDir = resolveStateDir(projectRoot, config);
  if (!fs.existsSync(stateDir)) return null;

  // Direct state file: .sdw/state/{runId}.state.json
  const directPath = path.join(stateDir, `${runId}.state.json`);
  if (fs.existsSync(directPath)) return directPath;

  // Subdirectory: .sdw/state/{spec}/{runId}.state.json
  if (specSlug) {
    const specSubPath = path.join(stateDir, specSlug, `${runId}.state.json`);
    if (fs.existsSync(specSubPath)) return specSubPath;
  }

  // Scan subdirectories
  const entries = fs.readdirSync(stateDir, { withFileTypes: true });
  for (const ent of entries) {
    if (ent.isDirectory()) {
      const nested = path.join(stateDir, ent.name, `${runId}.state.json`);
      if (fs.existsSync(nested)) return nested;
    }
  }

  return null;
}

// Spec 00050: pre-PR discovery scan and run-state evidence gate.
const PRE_PR_DISCOVERY_MODES = ['block', 'warn', 'off'];
const PRE_PR_DISCOVERY_FILES = ['AGENTS.md', 'CONTRIBUTING.md', 'RELEASE.md', 'PUBLISH.md'];
const PRE_PR_PREPARE_HEADING = /prepare|before push|before publish|before deliver|before delivery|before merge/i;
const PRE_PR_DISCOVERY_MAX_LINES = 8;
const PRE_PR_DISCOVERY_MAX_CHARS = 1200;

function formatPrePrBoard(board = []) {
  const cell = value => String(value === null || value === undefined ? '' : value)
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ');
  const lines = [
    '| Check | Status | Evidence |',
    '| --- | --- | --- |'
  ];
  for (const row of board) {
    lines.push(`| ${cell(row.check)} | ${cell(row.status)} | ${cell(row.evidence)} |`);
  }
  return lines.join('\n');
}

function resolvePrePrDiscovery(config = {}) {
  const configured = config.prePrDiscovery;
  if (configured === undefined || configured === null) return 'block';
  const mode = String(configured).trim().toLowerCase();
  if (!PRE_PR_DISCOVERY_MODES.includes(mode)) {
    throw new Error(
      `Invalid prePrDiscovery value "${configured}". Allowed values: ${PRE_PR_DISCOVERY_MODES.join(', ')}.`
    );
  }
  return mode;
}

function discoverPrepareObligations(projectRoot, config = {}) {
  const rows = [];
  for (const fileName of PRE_PR_DISCOVERY_FILES) {
    const filePath = path.join(projectRoot, fileName);
    let lines;
    try {
      if (!fs.existsSync(filePath)) continue;
      lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
    } catch (e) {
      continue;
    }
    for (let i = 0; i < lines.length; i++) {
      const headingMatch = lines[i].match(/^#{1,6}\s+(.+?)\s*$/);
      if (!headingMatch || !PRE_PR_PREPARE_HEADING.test(headingMatch[1])) continue;
      const bodyLines = [];
      for (let j = i + 1; j < lines.length && bodyLines.length < PRE_PR_DISCOVERY_MAX_LINES; j++) {
        if (/^#{1,6}\s+/.test(lines[j])) break;
        bodyLines.push(lines[j]);
      }
      rows.push({
        source: fileName,
        heading: headingMatch[1].trim(),
        body: bodyLines.join('\n').trim().slice(0, PRE_PR_DISCOVERY_MAX_CHARS)
      });
    }
  }
  const instructions = typeof config.prePrInstructions === 'string' ? config.prePrInstructions.trim() : '';
  if (instructions) {
    rows.push({
      source: '.sdw/config.json',
      heading: 'prePrInstructions',
      body: instructions.slice(0, PRE_PR_DISCOVERY_MAX_CHARS)
    });
  }
  return rows;
}

function evaluateRunStateGate(projectRoot, runId, specSlug, config = {}, options = {}) {
  const gate = {
    runId,
    stateFile: null,
    score: null,
    scoreMin: null,
    steps: {},
    codeReviewRequired: Boolean(options.scmCodeReviewEnabled),
    turbo: false,
    turboSatisfied: false,
    scoreResult: null,
    passed: false,
    reason: null
  };
  let stateFilePath;
  try {
    stateFilePath = locateStateFile(projectRoot, runId, specSlug, config);
  } catch (e) {
    gate.reason = `run state for "${runId}" is unreadable (${e.message}); refusing to ship without run evidence`;
    return gate;
  }
  if (!stateFilePath) {
    gate.reason = `run state "${runId}.state.json" was not found; refusing to ship without run evidence`;
    return gate;
  }
  gate.stateFile = path.relative(projectRoot, stateFilePath).split(path.sep).join('/');
  let state;
  try {
    state = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
  } catch (e) {
    gate.reason = `run state "${gate.stateFile}" is unreadable (${e.message}); refusing to ship`;
    return gate;
  }
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    gate.reason = `run state "${gate.stateFile}" is malformed; refusing to ship`;
    return gate;
  }
  const steps = state.steps && typeof state.steps === 'object' ? state.steps : {};
  const statusOf = (n) => (steps[n] && typeof steps[n] === 'object' && steps[n].status !== undefined
    ? String(steps[n].status)
    : null);
  gate.steps = { 4: statusOf(4), 6: statusOf(6) };
  if (gate.codeReviewRequired) gate.steps[7] = statusOf(7);
  gate.score = Number.isFinite(Number(state.score)) ? Number(state.score) : null;
  gate.scoreMin = Number.isFinite(Number(config.scoreMin)) ? Number(config.scoreMin) : 9;

  gate.turbo = isTurboRunState(state);
  const turboScoreSatisfied = gate.turbo && stepSkippedWithReason(state, 5);
  const turboReviewSkipped = gate.turbo && stepSkippedWithReason(state, 7);
  gate.turboSatisfied = turboScoreSatisfied;

  const failures = [];
  if (gate.steps[4] !== 'completed') failures.push(`step 4 is "${gate.steps[4] || 'missing'}" (expected "completed")`);
  if (gate.steps[6] !== 'completed') failures.push(`step 6 is "${gate.steps[6] || 'missing'}" (expected "completed")`);
  if (gate.codeReviewRequired && gate.steps[7] !== 'completed' && !turboReviewSkipped) {
    failures.push(`step 7 is "${gate.steps[7] || 'missing'}" (expected "completed" because code review is enabled)`);
  }
  if (turboScoreSatisfied) {
    gate.scoreResult = 'turbo-satisfied';
  } else if (gate.score === null) {
    gate.scoreResult = 'missing';
    failures.push(`run score is missing (scoreMin ${gate.scoreMin})`);
  } else if (gate.score < gate.scoreMin) {
    gate.scoreResult = 'below-minimum';
    failures.push(`run score ${gate.score} is below scoreMin ${gate.scoreMin}`);
  } else {
    gate.scoreResult = 'passed';
  }

  gate.passed = failures.length === 0;
  gate.reason = gate.passed ? null : failures.join('; ');
  return gate;
}

/**
 * Commits a dirty working tree before publishing. Returns null when the tree is clean.
 */
function shellQuote(value) {
  const text = String(value);
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(text)) return text;
  // cmd.exe does not treat single quotes as quoting, so Windows needs double
  // quotes; POSIX shells get the safer single-quoted form.
  if (process.platform === 'win32') return `"${text.replace(/"/g, '""')}"`;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

// Parses `git status --porcelain` output. With -z the entries are NUL
// terminated, which keeps quoted, non-ASCII, and renamed paths intact.
function parsePorcelain(statusText) {
  const text = String(statusText || '');
  const entries = [];
  if (text.includes('\0')) {
    const tokens = text.split('\0');
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (!token.trim()) continue;
      const status = token.slice(0, 2).trim();
      entries.push({ status, path: token.slice(3).trim().replace(/\\/g, '/') });
      // Rename/copy entries carry the original path in the next NUL token.
      if (status.startsWith('R') || status.startsWith('C')) i += 1;
    }
    return entries.filter(entry => entry.path);
  }
  return text
    .split('\n')
    .filter(line => line.trim())
    .map(line => ({ status: line.slice(0, 2).trim(), path: line.slice(3).trim().replace(/\\/g, '/') }))
    .filter(entry => entry.path);
}

function selectDirtyFiles(statusText, options = {}) {
  const normalize = p => String(p || '').trim().replace(/\\/g, '/');
  const entries = parsePorcelain(statusText);
  const approved = Array.isArray(options.approved) && options.approved.length > 0
    ? new Set(options.approved.map(normalize))
    : null;
  const runFiles = new Set((Array.isArray(options.runFiles) ? options.runFiles : []).map(normalize));
  const selected = approved
    ? entries.filter(entry => approved.has(entry.path))
    : entries.filter(entry => runFiles.has(entry.path));
  const excluded = entries.filter(entry => !selected.includes(entry));
  return {
    entries,
    selected,
    excluded,
    mode: approved ? 'approved-list' : (runFiles.size > 0 ? 'run-scope' : 'none')
  };
}

function commitDirtyWorktree(executor, projectRoot, options = {}) {
  const dryRun = Boolean(options.dryRun);
  let status = '';
  try {
    status = String(executor('git status --porcelain -z -uall') || '');
  } catch (e) {
    return null;
  }
  if (!status.trim()) return null;
  const selection = selectDirtyFiles(status, {
    approved: options.approved,
    runFiles: options.runFiles
  });
  const excluded = selection.excluded.map(entry => entry.path);
  if (selection.selected.length === 0) {
    return {
      skipped: true,
      mode: selection.mode,
      reason: selection.mode === 'none'
        ? 'no approved or run-scoped files; refusing to commit unrelated working-tree changes'
        : 'no approved or run-scoped file is currently dirty',
      excluded
    };
  }
  const files = selection.selected.map(entry => entry.path);
  if (dryRun) return { simulated: true, mode: selection.mode, files, excluded };
  const message = options.message || 'chore(delivery): include pending working-tree changes';
  try {
    for (const file of files) executor(`git add -A -- ${shellQuote(file)}`);
    // A plain `git commit` would commit the whole index, including files the
    // caller staged before this run. The pathspec limits the commit to the
    // approved selection and leaves everything else staged but uncommitted.
    executor(`git commit -m ${shellQuote(message)} -- ${files.map(shellQuote).join(' ')}`);
    const sha = String(executor('git rev-parse --short HEAD') || '').trim();
    return { sha, mode: selection.mode, files, excluded, message };
  } catch (e) {
    return { error: e.message, mode: selection.mode, files, excluded };
  }
}

// Reads an approved dirty-file list: a JSON file (`["a","b"]` or
// `{"files":[...]}`) or a comma-separated argument value.
function resolveApprovedDirtyFiles(value) {
  if (!value) return null;
  try {
    if (fs.existsSync(value)) {
      const data = JSON.parse(fs.readFileSync(value, 'utf8'));
      const list = Array.isArray(data) ? data : (Array.isArray(data.files) ? data.files : null);
      return list ? list.map(String) : null;
    }
  } catch (e) {
    return null;
  }
  return String(value).split(',').map(item => item.trim()).filter(Boolean);
}

// Changed constitution files for the delivered spec (spec 00089 AC10): the
// router file plus any area subfiles under areasDir, resolved with the same
// defaults as sdw-project, plus the generated docs/constitution.html page
// when this project ships scripts/build-site.cjs (the constitution hook
// regenerates that page after the fold, so it must ride the same delivery
// commit). Empty while the constitution is disabled, so the
// dirty-worktree selection is unchanged in that case.
function constitutionDeliveryFiles(projectRoot, config = {}) {
  const constitution = config && config.constitution;
  if (!constitution || constitution.enabled !== true) return [];
  let fileAbs;
  let areasAbs;
  if (sdwProject && typeof sdwProject.resolveConstitutionConfig === 'function') {
    // Shared resolution with sdw-project: backslash normalization plus
    // {fileDir}, {specsDir}, {projectRoot} and {skillsRoot} expansion.
    const resolved = sdwProject.resolveConstitutionConfig(projectRoot, config);
    fileAbs = resolved.file;
    areasAbs = resolved.areasDir;
  } else {
    // Fallback mirror of sdw_project.cjs expandTokens()/resolveAbsolute(),
    // used only when the sibling sdw-project script is unavailable. Keep in
    // sync with that implementation: normalize backslashes to '/' first,
    // then expand every token (values likewise normalized).
    const norm = (value) => String(value).replace(/\\/g, '/');
    const expand = (value, specsDirAbs, fileDirAbs) => {
      let expanded = norm(String(value).trim());
      if (fileDirAbs) expanded = expanded.replace(/\{fileDir\}/g, norm(fileDirAbs));
      if (specsDirAbs) expanded = expanded.replace(/\{specsDir\}/g, norm(specsDirAbs));
      expanded = expanded.replace(/\{projectRoot\}/g, norm(projectRoot));
      expanded = expanded.replace(/\{skillsRoot\}/g, norm(path.join(projectRoot, 'skills')));
      return expanded;
    };
    const resolveAbs = (value) => path.resolve(projectRoot, norm(value));
    const specsRaw = typeof config.specsDir === 'string' && config.specsDir.trim() ? config.specsDir : '{projectRoot}/.sdw/specs';
    const specsDirAbs = resolveAbs(expand(specsRaw, null, null));
    const fileRaw = typeof constitution.file === 'string' && constitution.file.trim() ? constitution.file : '{specsDir}/constitution.md';
    fileAbs = resolveAbs(expand(fileRaw, specsDirAbs, specsDirAbs));
    const areasRaw = typeof constitution.areasDir === 'string' && constitution.areasDir.trim() ? constitution.areasDir : '{fileDir}/constitution';
    areasAbs = resolveAbs(expand(areasRaw, specsDirAbs, path.dirname(fileAbs)));
  }
  const toRel = (abs) => path.relative(projectRoot, abs).replace(/\\/g, '/');
  const files = [];
  const routerRel = toRel(fileAbs);
  if (routerRel && !routerRel.startsWith('../')) files.push(routerRel);
  // Generated page regenerated by the constitution hook below (CR-001): only
  // when the project actually ships the generator, matching the hook guard.
  if (fs.existsSync(path.join(projectRoot, 'scripts', 'build-site.cjs')) && !files.includes('docs/constitution.html')) {
    files.push('docs/constitution.html');
  }
  if (fs.existsSync(areasAbs)) {
    for (const name of fs.readdirSync(areasAbs).sort()) {
      if (!/^area-[a-z0-9-]+\.md$/.test(name)) continue;
      const rel = toRel(path.join(areasAbs, name));
      if (rel && !rel.startsWith('../')) files.push(rel);
    }
  }
  return files;
}

// Step 8 memory reconciliation (spec 00141 AC5/AC6): forget only traps the
// delivering run lists as fixed with non-empty run evidence, in the fixed
// list's declared order, through sdw-memory's forgetMemory. Fail open: a
// backend failure is recorded in `failed` and the call always exits 0, so
// delivery continues with its outcome unchanged. A listed slug without
// evidence is recorded as skipped and stays active (never topic similarity).
function reconcileStep8Memory(projectRoot, options = {}) {
  const backend = options && options.backend !== undefined && options.backend !== null
    ? String(options.backend)
    : 'auto';
  const fixed = options && Array.isArray(options.fixed) ? options.fixed : [];
  const memoryReconciliation = { forgotten: [], skipped: [], failed: [] };
  let sdwMemory = null;
  let loadError = null;
  try {
    sdwMemory = require('../../sdw-memory/scripts/sdw_memory.cjs');
    if (!sdwMemory || typeof sdwMemory.forgetMemory !== 'function') {
      throw new Error('sdw-memory forgetMemory surface unavailable');
    }
  } catch (e) {
    loadError = e;
  }
  for (const entry of fixed) {
    const slug = entry && typeof entry === 'object'
      ? String(entry.slug || '').trim()
      : String(entry || '').trim();
    const evidence = entry && typeof entry === 'object' ? entry.evidence : undefined;
    if (typeof evidence !== 'string' || !evidence.trim()) {
      memoryReconciliation.skipped.push({ backend, reason: `no run evidence for slug "${slug}"` });
      continue;
    }
    if (loadError) {
      memoryReconciliation.failed.push({ backend, slug, reason: loadError.message });
      continue;
    }
    let result;
    try {
      result = sdwMemory.forgetMemory(projectRoot, slug, { backend });
    } catch (e) {
      memoryReconciliation.failed.push({ backend, slug, reason: e.message });
      continue;
    }
    if (!result || result.exit !== 0) {
      memoryReconciliation.failed.push({
        backend,
        slug,
        reason: (result && result.error) || 'sdw-memory forget failed'
      });
      continue;
    }
    const report = result.report || {};
    for (const forgotten of report.forgotten || []) {
      memoryReconciliation.forgotten.push({ backend: forgotten.backend, slug: forgotten.slug });
    }
    for (const skipped of report.skipped || []) {
      memoryReconciliation.skipped.push({ backend: skipped.backend, reason: skipped.reason });
    }
  }
  return { exit: 0, memoryReconciliation };
}

// Files the current run actually produced, used as the conservative default
// when the host agent has not produced an approved dirty-file list.
function collectRunFiles(projectRoot, options = {}, config = {}) {
  const files = new Set();
  try {
    for (const file of constitutionDeliveryFiles(projectRoot, config)) files.add(file);
  } catch (e) {}
  try {
    const specSlug = options.spec || options.specSlug || null;
    const statePath = locateStateFile(projectRoot, options.runId, specSlug, config);
    if (!statePath || !fs.existsSync(statePath)) return [...files];
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const tasks = (state.steps && state.steps[4] && state.steps[4].tasks) || {};
    for (const task of Object.values(tasks)) {
      for (const file of task.filesChanged || []) files.add(String(file).replace(/\\/g, '/'));
    }
    if (state.specPath) files.add(String(state.specPath).replace(/\\/g, '/'));
    return [...files];
  } catch (e) {
    return [...files];
  }
}

// Spec 00117: branches that must never be deleted by post-merge cleanup,
// regardless of config or PR data. Configured lanes are added by callers.
const PROTECTED_BRANCH_NAMES = new Set(['develop', 'main', 'master', 'staging']);
const PROTECTED_BRANCH_PREFIXES = ['release/', 'hotfix/'];

function isProtectedBranchRef(ref, extraProtectedRefs = []) {
  const name = String(ref || '').trim();
  if (!name) return true;
  if (PROTECTED_BRANCH_NAMES.has(name)) return true;
  if (PROTECTED_BRANCH_PREFIXES.some((prefix) => name.startsWith(prefix))) return true;
  return (Array.isArray(extraProtectedRefs) ? extraProtectedRefs : [])
    .some((candidate) => typeof candidate === 'string' && candidate.trim() && candidate.trim() === name);
}

function resolveAutoCleanUpFeatureBranches(config) {
  const value = config ? config.autoCleanUpFeatureBranchesAfterMergedPR : undefined;
  if (value !== undefined && typeof value !== 'boolean') {
    throw new Error(`autoCleanUpFeatureBranchesAfterMergedPR must be a boolean (got ${typeof value}: ${value}).`);
  }
  return value === true;
}

/**
 * Post-merge feature-branch cleanup (spec 00117 AC3). Runs only after the PR
 * state was observed MERGED and the post-merge branch sync succeeded (or, when
 * sync is disabled, after this step's own fetch). Deletion failures are
 * warnings recorded on the outcome, never a delivery failure.
 */
function cleanupFeatureBranchAfterMerge(options = {}) {
  const executor = options.executor;
  const head = typeof options.head === 'string' ? options.head.trim() : '';
  const outcome = { enabled: true, remoteDeleted: false, localDeleted: false, skippedReason: null };
  const reasons = [];

  if (options.dryRun) {
    outcome.skippedReason = 'dry-run';
    return outcome;
  }
  const protectedRefs = [
    options.base,
    options.branching && options.branching.workBranch,
    options.branching && options.branching.integrationBranch,
    options.integrationBranch
  ];
  if (!head || isProtectedBranchRef(head, protectedRefs)) {
    outcome.skippedReason = `protected branch "${head}" is never deleted`;
    return outcome;
  }

  if (options.syncEnabled) {
    if (options.syncStatus !== 'synced') {
      outcome.skippedReason = `branch sync did not succeed (status: ${options.syncStatus || 'unknown'})`;
      return outcome;
    }
  } else {
    try {
      executor('git fetch origin');
    } catch (fetchErr) {
      outcome.skippedReason = `branch sync fetch failed: ${fetchErr.message}`;
      return outcome;
    }
  }

  if (options.mergeDeletedRemote) {
    outcome.remoteDeleted = true;
  } else {
    try {
      executor(`git push origin --delete ${head}`);
      outcome.remoteDeleted = true;
    } catch (remoteErr) {
      reasons.push(`remote branch deletion failed: ${remoteErr.message}`);
    }
  }

  try {
    const current = String(executor('git rev-parse --abbrev-ref HEAD') || '').trim();
    if (current === head) {
      const switchTarget = (options.branching && typeof options.branching.workBranch === 'string' && options.branching.workBranch.trim())
        ? options.branching.workBranch.trim()
        : options.base;
      if (switchTarget && switchTarget !== head) executor(`git switch ${switchTarget}`);
    }
    executor(`git branch -D ${head}`);
    outcome.localDeleted = true;
  } catch (localErr) {
    reasons.push(`local branch deletion failed: ${localErr.message}`);
  }

  if (reasons.length > 0) outcome.skippedReason = reasons.join('; ');
  return outcome;
}

/**
 * Post-merge work-lane synchronization (spec 00040 AC12/AC13).
 * Fast-forwards the work lane to the integration lane and optionally pushes it.
 * Any failure is reported as `blocked` and never fails the completed delivery.
 */
function syncWorkBranchAfterMerge(options = {}) {
  const executor = options.executor;
  const branching = options.branching || {};
  const integrationBranch = options.integrationBranch || null;
  const result = {
    status: 'skipped',
    reason: null,
    integrationBranch: null,
    workBranch: null,
    at: new Date().toISOString()
  };

  if (options.dryRun) {
    result.reason = 'dry-run';
    return result;
  }
  if (!branching.syncWorkBranchAfterMerge) {
    result.reason = 'syncWorkBranchAfterMerge disabled';
    return result;
  }
  const workBranch = typeof branching.workBranch === 'string' && branching.workBranch.trim()
    ? branching.workBranch.trim()
    : null;
  if (!workBranch) {
    result.reason = 'no work branch configured';
    return result;
  }

  const integration = integrationBranch || workBranch;
  result.workBranch = workBranch;
  result.integrationBranch = integration;

  let originalBranch = '';
  try {
    originalBranch = String(executor('git rev-parse --abbrev-ref HEAD') || '').trim();
  } catch (e) {
    originalBranch = '';
  }

  // AC13: a dirty working tree blocks the synchronization before any switch.
  let dirty = '';
  try {
    dirty = String(executor('git status --porcelain') || '').trim();
  } catch (statusErr) {
    result.status = 'blocked';
    result.reason = `unable to inspect the working tree: ${statusErr.message}`;
    return result;
  }
  if (dirty) {
    result.status = 'blocked';
    result.reason = 'working tree is dirty';
    return result;
  }

  const sameLane = workBranch === integration;
  const remediation = sameLane
    ? `git switch ${workBranch} && git fetch origin && git merge --ff-only origin/${integration}`
    : `git switch ${workBranch} && git fetch origin +refs/heads/${integration}:refs/remotes/origin/${integration} && git merge --ff-only origin/${integration}`;

  try {
    executor(`git switch ${workBranch}`);
  } catch (switchErr) {
    result.status = 'blocked';
    result.reason = `cannot switch to work branch "${workBranch}": ${switchErr.message}`;
    return result;
  }

  try {
    if (sameLane) {
      executor('git fetch origin');
      executor(`git merge --ff-only origin/${integration}`);
    } else {
      // AC13: write only the remote-tracking ref, so a failed fast-forward cannot
      // move the local integration branch and a narrowed fetch refspec cannot
      // leave origin/<integration> missing or stale.
      executor(`git fetch origin +refs/heads/${integration}:refs/remotes/origin/${integration}`);
      executor(`git merge --ff-only origin/${integration}`);
    }
  } catch (syncErr) {
    // AC13: never leave the repository on a half-synchronized branch.
    if (originalBranch) {
      try { executor(`git switch ${originalBranch}`); } catch (rollbackErr) {}
    }
    result.status = 'blocked';
    result.reason = `fast-forward to "${integration}" failed: ${syncErr.message}; resolve manually with: ${remediation}`;
    return result;
  }

  if (branching.pushSyncedWorkBranch) {
    try {
      executor(`git push origin ${workBranch}`);
    } catch (pushErr) {
      result.status = 'blocked';
      result.reason = `fast-forward applied but push failed: ${pushErr.message}`;
      return result;
    }
  }

  result.status = 'synced';
  result.reason = null;
  return result;
}

/**
 * Core PR Shipping execution
 */
async function runShipPr(options = {}, customExecutor = null) {
  const projectRoot = options.projectRoot || process.cwd();
  const executor = customExecutor || ((cmd, opts = {}) => execSync(cmd, { cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }));

  const config = options.config || loadConfig(projectRoot);
  // Spec 00117 AC1: a non-boolean autoCleanUpFeatureBranchesAfterMergedPR is
  // rejected by name before any side effect; absent behaves as false (AC2).
  const autoCleanUpEnabled = resolveAutoCleanUpFeatureBranches(config);
  const dryRun = Boolean(options.dryRun);
  const verificationTimeoutMs = Number(config.verification && config.verification.timeoutMs) > 0
    ? Number(config.verification.timeoutMs)
    : 600000;

  // 1. Resolve branches
  let head = options.head;
  if (!head) {
    try {
      head = executor('git rev-parse --abbrev-ref HEAD').trim();
    } catch (e) {
      head = 'HEAD';
    }
  }

  // AC11: the pull request base is the configured integration lane; explicit
  // --base and the legacy fallbacks keep lower priority.
  let branching = null;
  if (sdwConfig && typeof sdwConfig.resolveBranching === 'function') {
    try {
      branching = sdwConfig.resolveBranching(config);
    } catch (branchConfigErr) {
      branching = null;
    }
  }
  const integrationBranch = branching && typeof branching.integrationBranch === 'string' && branching.integrationBranch.trim()
    ? branching.integrationBranch.trim()
    : null;

  let base = options.base || integrationBranch || config.baseBranch || 'master';
  if (!options.base && !integrationBranch && !config.baseBranch) {
    try {
      const remotes = executor('git remote').trim();
      if (remotes) {
        const remoteInfo = executor('git remote show origin');
        const match = remoteInfo.match(/HEAD branch:\s*([^\s]+)/);
        if (match && match[1]) {
          base = match[1];
        }
      }
    } catch (e) {
      base = 'master';
    }
  }

  // AC2: `auto` integration lanes resolve to the detected base, so mirror
  // presets (github, gitlab) get a concrete work lane for post-merge sync.
  if (branching && (!branching.integrationBranch || !String(branching.integrationBranch).trim())) {
    branching.integrationBranch = base;
    if (branching.mirrorWorkToIntegration && (!branching.workBranch || !String(branching.workBranch).trim())) {
      branching.workBranch = base;
    }
  }

  const specSlug = options.spec || options.specSlug || null;
  if (specSlug) assertSafeSlug(specSlug);
  assertSafeRef(head, 'head');
  assertSafeRef(base, 'base');
  const specTitle = getSpecTitle(projectRoot, specSlug);
  const issueLink = resolveIssueLink(projectRoot, specSlug);
  const branchCommits = listBranchCommits(executor, base, head);
  const branchFiles = listBranchFiles(executor, base, head);
  const title = buildPrTitle({ explicit: options.title, specSlug, specTitle, head, base, commits: branchCommits });
  const body = buildPrBody({
    explicit: options.body, projectRoot, specSlug, specTitle, head, base,
    commits: branchCommits, files: branchFiles, config, issueLink,
    turbo: readRunTurboFlag(projectRoot, options.runId, specSlug, config)
  });

  const pushDelivery = options.push || Boolean(config.pushDelivery);
  const scmProviderName = config.scmProvider || 'none';
  const scmCodeReviewEnabled = options.pollPr || Boolean(config.scmCodeReviewEnabled);
  // Spec 00050 AC9: Step 7 only exists when review actually runs for this ship.
  const codeReviewGateEnabled = scmCodeReviewEnabled && scmProviderName !== 'none';

  const report = {
    success: false,
    head,
    base,
    scmProvider: scmProviderName,
    // AC8: the resolved linkage is observable on success and failure runs.
    issueLink,
    pushed: false,
    prePrPassed: false,
    prePrBoard: [],
    testGateReuse: null,
    prepareDiscovery: null,
    prepareObligations: [],
    prepareAck: null,
    runStateGate: null,
    closingReference: null,
    pullRequest: null,
    // Spec 024 AC26: when merge is requested, an audit record exists from the
    // start, so a delivery that fails before the merge step still explains why
    // no merge happened.
    merge: options.merge
      ? { requested: true, attempted: false, ok: null, reason: 'delivery did not reach merge step' }
      : null,
    issueClosure: null,
    branchingSync: null,
    reviewConvergence: {
      enabled: scmCodeReviewEnabled,
      converged: false,
      rounds: 0,
      resolvedThreads: 0,
      activeThreads: 0,
      pendingThreads: [],
      failingChecks: [],
      checksStart: null,
      issuesFixed: []
    },
    shipStatus: 'pending',
    error: null
  };

  const baseLog = options.json ? console.error : console.log;
  const baseWarn = options.json ? console.error : console.warn;

  const identity = options.runId ? String(options.runId).trim()
    : (specSlug ? String(specSlug).trim() : null);
  const logFilePath = (!dryRun && identity)
    ? resolveShipPrLogPath(projectRoot, config, identity)
    : null;

  function appendToLogFile(line) {
    if (!logFilePath) return;
    try {
      fs.mkdirSync(path.dirname(logFilePath), { recursive: true });
      fs.appendFileSync(logFilePath, String(line) + '\n', 'utf8');
    } catch (e) {
      // AC9: log write failures are swallowed; delivery continues.
    }
  }

  function log(...args) {
    const line = args.map((a) => (typeof a === 'string' ? a : (a == null ? '' : String(a)))).join(' ');
    baseLog(...args);
    appendToLogFile(line);
  }
  function warn(...args) {
    const line = args.map((a) => (typeof a === 'string' ? a : (a == null ? '' : String(a)))).join(' ');
    baseWarn(...args);
    appendToLogFile(line);
  }

  // Opening line naming the active pollable log path.
  if (logFilePath) {
    log(`[sdw-ship-pr] progress log: ${logFilePath}`);
  }

  function runLoggedExecutor(label, cmd, opts) {
    const startedAt = Date.now();
    try {
      const result = executor(cmd, opts);
      log(`[sdw-ship-pr] ${label} finished after ${Date.now() - startedAt}ms.`);
      return result;
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      log(`[sdw-ship-pr] ${label} failed after ${Date.now() - startedAt}ms: ${message}`);
      throw err;
    }
  }

  // Step 5 state persistence is shared by the normal delivery tail and the
  // spec 00180 already-merged early exit, so both write the same Step 8 shape.
  const persistShipState = () => {
    if (options.runId && !dryRun) {
      const stateFilePath = locateStateFile(projectRoot, options.runId, specSlug, config);
      if (stateFilePath && fs.existsSync(stateFilePath)) {
        try {
          const stateData = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
          if (!stateData.steps) stateData.steps = {};

          const hasActivePr = Boolean(report.pullRequest && (report.pullRequest.url || report.pullRequest.number));
          const isStepCompleted = report.success
            || (hasActivePr && (report.shipStatus === 'review_pending' || report.shipStatus === 'awaiting_merge'));
          const existingStep8 = stateData.steps[8] || {};
          const nowIso = new Date().toISOString();
          stateData.steps[8] = {
            step: 8,
            name: 'pr_preparation',
            status: isStepCompleted ? 'completed' : 'failed',
            timestamp: nowIso,
            completedAt: isStepCompleted ? nowIso : (existingStep8.completedAt || null),
            artifact: existingStep8.artifact !== undefined ? existingStep8.artifact : null,
            output: {
              ...(existingStep8.output || {}),
              pullRequest: report.pullRequest,
              shipStatus: report.shipStatus,
              nonBlocking: Boolean(report.nonBlocking),
              adaptedActivePr: Boolean(report.adaptedActivePr),
              pushedBranch: report.pushed ? head : null,
              merge: report.merge || null,
              issueClosure: report.issueClosure || null,
              branchingSync: report.branchingSync || null,
              reviewConvergence: report.reviewConvergence
            }
          };

          stateData.pullRequest = report.pullRequest;
          stateData.shipStatus = report.shipStatus;
          // Mirror steps[8].output.merge at top level (same `|| null` shape):
          // sdw-batch reconciliation reads state.merge.ok, so a steps-only
          // observed merge left the top level stale ok:false after a direct
          // invocation. Unconditional assignment also clears a stale refusal
          // when this invocation records no merge.
          stateData.merge = report.merge || null;
          if (report.branchingSync) stateData.branchingSync = report.branchingSync;
          if (report.merge && report.merge.ok === true) {
            stateData.status = 'completed';
            // CR-001 (round 4): a successful ship/merge supersedes earlier
            // Step 8 ship failures (tagged or pre-tag untagged), so status
            // no longer advertises the stale gate error. Preserve warnings
            // and the untagged 'git push failed:' advisory from sdw-run.
            if (Array.isArray(stateData.errors)) {
              stateData.errors = stateData.errors.filter((e) => {
                if (!e) return false;
                if (e.warning || Number(e.step) !== 8) return true;
                return typeof e.error === 'string' && e.error.startsWith('git push failed:');
              });
            }
            if (config && config.retro && config.retro.enabled) {
              try {
                let retroModule = null;
                try {
                  retroModule = require(path.join(projectRoot, 'skills', 'sdw-retro', 'scripts', 'retro.cjs'));
                } catch {
                  try {
                    retroModule = require(path.join(projectRoot, '.agents', 'skills', 'sdw-retro', 'scripts', 'retro.cjs'));
                  } catch {
                    retroModule = require('../../sdw-retro/scripts/retro.cjs');
                  }
                }
                if (retroModule && typeof retroModule.runRetro === 'function') {
                  const retroRes = retroModule.runRetro({
                    root: projectRoot,
                    runId: options.runId,
                    json: true
                  });
                  stateData.retro = {
                    status: 'completed',
                    reportJson: retroRes.outputs ? retroRes.outputs.json : null,
                    reportMd: retroRes.outputs ? retroRes.outputs.markdown : null
                  };
                }
              } catch (retroErr) {
                stateData.retro = {
                  status: 'failed',
                  error: retroErr.message
                };
              }
            }
          }
          fs.writeFileSync(stateFilePath, JSON.stringify(stateData, null, 2), 'utf8');
          log(`[sdw-ship-pr] Updated run state at ${stateFilePath}`);
        } catch (saveErr) {
          warn(`[sdw-ship-pr] Warning: Could not update state file: ${saveErr.message}`);
        }
      }
    }
  };

  // AC7: dry-run prints the assembled body, closing keyword included, and the
  // simulated PR path issues no create or edit command.
  if (dryRun) {
    log('[sdw-ship-pr] (dry-run) Assembled pull request body:');
    log(body);
  }

  try {
    // Spec 00180 AC1/AC3: observe existing PR state (all states) before the
    // pre-PR gates. A MERGED PR for this head into base means delivery already
    // landed: report it and exit 0 instead of failing in createPullRequest on
    // a branch that has no new commits. OPEN/CLOSED-unmerged and no-PR paths
    // keep the existing gates and create/reuse flow unchanged.
    // Spec 00193: an OPEN PR for the same head/base outranks a historical MERGED
    // row, and a MERGED row only describes the current delivery while its head
    // oid still equals HEAD.
    if (scmProviderName !== 'none' && scmContract) {
      let observationProvider = null;
      try {
        observationProvider = scmContract.createScmProvider(scmProviderName, { executor });
      } catch (observationErr) {
        observationProvider = null;
      }

      // Read the active PR first: spec 00193 AC1 gives it precedence over any
      // historical merged observation for the same head/base pair.
      let activePr = null;
      if (observationProvider && typeof observationProvider.findActivePullRequest === 'function') {
        try {
          activePr = await observationProvider.findActivePullRequest({ head, base });
        } catch (activeErr) {
          // A failed active read is treated as no active observation; the
          // existing fail-closed gates decide, matching today's posture.
          activePr = null;
        }
      }

      let mergedPr = null;
      if (observationProvider && typeof observationProvider.findMergedPullRequest === 'function') {
        try {
          mergedPr = await observationProvider.findMergedPullRequest({ head, base });
        } catch (observationErr) {
          // A failed read is not a false MERGED observation; the existing path runs.
          mergedPr = null;
        }
      }

      if (mergedPr && !activePr) {
        let canExitMerged = true;
        let headMismatch = false;

        // Spec 00193 AC2/AC3: when the merged row carries a head oid, only
        // report it as delivered while that oid still equals current HEAD.
        // Providers whose rows lack headRefOid (ADO, older mocks) keep the
        // spec 00180 early exit.
        const mergedHeadOid = mergedPr.headRefOid;
        if (mergedHeadOid) {
          let currentHead = null;
          try {
            currentHead = String(executor('git rev-parse HEAD') || '').trim();
          } catch (headErr) {
            currentHead = null;
          }
          if (!currentHead || currentHead !== String(mergedHeadOid).trim()) {
            canExitMerged = false;
            headMismatch = true;
            log(`[sdw-ship-pr] Pull request #${mergedPr.number} is MERGED but its head ${mergedHeadOid} differs from current HEAD (${currentHead || 'unresolved'}); continuing with the pre-PR gates.`);
          }
        }

        if (canExitMerged && options.runId && !dryRun) {
          // A missing run state still fails closed through the existing gate.
          try {
            const statePath = locateStateFile(projectRoot, options.runId, specSlug, config);
            canExitMerged = Boolean(statePath && fs.existsSync(statePath));
          } catch (stateErr) {
            canExitMerged = false;
          }
        }
        if (canExitMerged) {
          report.pullRequest = {
            number: mergedPr.number,
            url: mergedPr.url || null,
            head: mergedPr.head || head,
            base: mergedPr.base || base,
            title: mergedPr.title || '',
            reused: true,
            dryRun: Boolean(dryRun),
            merged: true,
            state: 'MERGED',
            mergedAt: mergedPr.mergedAt || null
          };
          report.mergedPrObserved = true;
          report.shipStatus = 'delivered';
          report.success = true;
          report.nonBlocking = false;
          report.adaptedActivePr = false;
          log(`[sdw-ship-pr] Pull request #${mergedPr.number} is already MERGED (${mergedPr.url || 'no url'}); reporting it without pre-PR gates or createPullRequest.`);
          persistShipState();
          return report;
        }
        if (!headMismatch) {
          log(`[sdw-ship-pr] Pull request #${mergedPr.number} is MERGED, but run state for "${options.runId}" is missing; continuing with the fail-closed pre-PR gates.`);
        }
      } else if (activePr) {
        log(`[sdw-ship-pr] Active pull request #${activePr.number} exists for ${head} -> ${base}; converging the open PR instead of reporting a historical MERGED delivery.`);
      }
    }

    // Step 1: Pre-PR Verification Gates
    log('[sdw-ship-pr] Evaluating pre-PR requirements...');

    if (config.prePrInstructions) {
      log(`[sdw-ship-pr] Pre-PR Instructions: ${config.prePrInstructions}`);
    }

    const gateFailures = [];
    const boardRow = (check, status, evidence) => report.prePrBoard.push({ check, status, evidence });
    const failGate = (check, message) => {
      boardRow(check, 'fail', message);
      gateFailures.push(message);
    };

    if (!config.prePrCommand) {
      boardRow('prePrCommand', 'skipped', 'prePrCommand is not configured');
    } else if (dryRun) {
      log(`[sdw-ship-pr] (dry-run) prePrCommand not executed: "${config.prePrCommand}".`);
      boardRow('prePrCommand', 'skipped', 'dry-run: prePrCommand was not executed');
    } else {
      log(`[sdw-ship-pr] Running prePrCommand: "${config.prePrCommand}"...`);
      const beforePrePr = listChangedPaths(executor);
      try {
        executor(config.prePrCommand, { timeout: verificationTimeoutMs });

        // Stage only files produced by the command; never sweep unrelated worktree changes.
        const changed = stageChangedSince(executor, beforePrePr, projectRoot);
        if (changed.length > 0) {
          // Scan the staged pre-PR changes before creating history.
          if (config.securityChecksEnabled) {
            let securityScanner = null;
            try {
              securityScanner = require('../../sdw-security-checks/scripts/sdw_security_checks.cjs');
            } catch (e) {
              securityScanner = null;
            }
            if (!securityScanner || typeof securityScanner.scan !== 'function') {
              throw new Error('Security checks enabled but the sdw-security-checks scanner is unavailable.');
            }
            const scanResult = securityScanner.scan({ root: projectRoot, staged: true });
            if (scanResult.exitCode !== 0) {
              throw new Error(`Security checks failed on pre-PR changes: ${scanResult.message || 'blocking findings detected'}`);
            }
          }

          log(`[sdw-ship-pr] Committing ${changed.length} pre-PR change(s)...`);
          const safeSlug = specSlug && specSlug !== 'unspecified' && /^[a-z0-9][a-z0-9-]*$/.test(specSlug) ? specSlug : null;
          const commitMsg = safeSlug ? `chore(${safeSlug}): apply pre-pr requirements` : 'chore: apply pre-pr requirements';
          const commitRes = spawnSync('git', ['commit', '-m', commitMsg], { cwd: projectRoot, stdio: 'ignore' });
          if (commitRes.status !== 0) {
            throw new Error(`pre-PR commit failed with exit code ${commitRes.status}`);
          }
        }
        boardRow('prePrCommand', 'pass', `"${config.prePrCommand}" exited 0`);
      } catch (cmdErr) {
        const message = /^prePrCommand failed:/.test(cmdErr.message)
          ? cmdErr.message
          : `prePrCommand failed: ${cmdErr.message}`;
        failGate('prePrCommand', message);
      }
    }

    if (!config.requiredBuild) {
      boardRow('build', 'skipped', 'requiredBuild is false');
    } else if (dryRun) {
      log('[sdw-ship-pr] (dry-run) requiredBuild not executed.');
      boardRow('build', 'skipped', 'dry-run: build was not executed');
    } else {
      const buildCmd = (config.verification && config.verification.buildCommand) || 'npm run build';
      log(`[sdw-ship-pr] Running requiredBuild (${buildCmd})...`);
      try {
        executor(buildCmd, { timeout: verificationTimeoutMs });
        boardRow('build', 'pass', `${buildCmd} exited 0`);
      } catch (buildErr) {
        failGate('build', `requiredBuild failed: ${buildErr.message}`);
      }
    }

    if (config.enableTestingFeatures === false) {
      boardRow('tests', 'skipped', 'enableTestingFeatures is false');
    } else if (!config.runAllTests) {
      boardRow('tests', 'skipped', 'runAllTests is false');
    } else if (options.skipTests) {
      // Spec 00152 AC4: sdw-run's internal Step 8 branch already ran the
      // full suite (fixer hooks cannot cross into this child process), so
      // the delegated ship gate must not run it a second time.
      log('[sdw-ship-pr] runAllTests test gate skipped: already run by sdw-run Step 8 internal gate.');
      boardRow('tests', 'skipped', 'full test gate already run by sdw-run Step 8 internal gate');
    } else if (dryRun) {
      log('[sdw-ship-pr] (dry-run) runAllTests not executed.');
      boardRow('tests', 'skipped', 'dry-run: tests were not executed');
    } else {
      // Spec 00178 AC3/AC4/AC5/AC6/AC8: evaluate the Step 4 gate record for
      // this spec (delegated with --run-id or standalone with --spec). Any
      // missing/corrupt/stale/non-passing record reruns the local test suite.
      let currentHash = null;
      let reuse = { reuse: false, reason: 'not-evaluated' };
      if (!specSlug) {
        reuse = { reuse: false, reason: 'no-spec-slug' };
      } else if (!gateRecord) {
        reuse = { reuse: false, reason: 'gate-record-unavailable' };
      } else {
        try {
          currentHash = gateRecord.computeTreeHash(projectRoot);
          const recorded = gateRecord.readGateRecord(projectRoot, specSlug);
          reuse = recorded.ok
            ? gateRecord.shouldReuseTestGate(recorded.record, currentHash, specSlug)
            : { reuse: false, reason: recorded.reason };
        } catch (e) {
          reuse = { reuse: false, reason: `gate-record-error: ${e.message}` };
        }
      }
      report.testGateReuse = { ...reuse, treeHash: currentHash, specSlug: specSlug || null };
      if (reuse.reuse) {
        const evidence = `Step 4 test gate passed on identical tree hash ${currentHash}`;
        log(`[sdw-ship-pr] ${evidence}; skipping local test-suite rerun.`);
        boardRow('tests', 'skipped', evidence);
      } else {
        const testCmd = (config.verification && config.verification.testCommand) || 'npm test';
        log(`[sdw-ship-pr] Running runAllTests test gate (${testCmd}); expected duration up to ${verificationTimeoutMs}ms (timeout budget); gate record: ${reuse.reason}.`);
        try {
          runLoggedExecutor('runAllTests test gate', testCmd, { timeout: verificationTimeoutMs, maxBuffer: 64 * 1024 * 1024 });
          boardRow('tests', 'pass', `${testCmd} exited 0`);
        } catch (testErr) {
          failGate('tests', `runAllTests failed: ${testErr.message}`);
        }
      }
    }

    if (!config.securityChecksEnabled) {
      boardRow('security', 'skipped', 'securityChecksEnabled is false');
    } else if (dryRun) {
      log('[sdw-ship-pr] (dry-run) security leak checks not executed.');
      boardRow('security', 'skipped', 'dry-run: security scan was not executed');
    } else {
      log('[sdw-ship-pr] Evaluating security leak checks...');
      try {
        let securityScanner = null;
        try {
          securityScanner = require('../../sdw-security-checks/scripts/sdw_security_checks.cjs');
        } catch (e) {
          securityScanner = null;
        }
        if (!securityScanner || typeof securityScanner.scan !== 'function') {
          throw new Error('Security checks enabled but the sdw-security-checks scanner is unavailable.');
        }

        // Scan the worktree: pre-PR changes are not staged yet.
        const scanResult = securityScanner.scan({ root: projectRoot, staged: false });
        if (scanResult.exitCode !== 0) {
          throw new Error(`Security checks failed: ${scanResult.message || 'blocking findings detected'}`);
        }
        boardRow('security', 'pass', 'sdw-security-checks found no blocking leak');
      } catch (securityErr) {
        failGate('security', securityErr.message);
      }
    }

    // Constitution hook (spec 00089 AC2): while disabled the row is skipped
    // and nothing is written. The row is emitted when the effective config
    // carries a constitution section (loadConfig always resolves one), so a
    // failure is recorded without blocking delivery.
    if (config && Object.prototype.hasOwnProperty.call(config, 'constitution')) {
      const constitutionEnabled = Boolean(config.constitution && config.constitution.enabled === true);
      if (!constitutionEnabled) {
        boardRow('constitution', 'skipped', 'constitution.enabled is false');
      } else if (dryRun) {
        boardRow('constitution', 'skipped', 'dry-run: constitution update was not executed');
      } else if (!specSlug) {
        boardRow('constitution', 'skipped', 'no specification slug supplied');
      } else {
        try {
          const candidates = [
            path.join(projectRoot, 'skills', 'sdw-project', 'scripts', 'sdw_project.cjs'),
            path.join(projectRoot, '.agents', 'skills', 'sdw-project', 'scripts', 'sdw_project.cjs'),
            path.join(__dirname, '..', '..', 'sdw-project', 'scripts', 'sdw_project.cjs')
          ];
          const projectScript = candidates.find((candidate) => fs.existsSync(candidate));
          if (!projectScript) throw new Error('sdw-project script not found');
          const res = spawnSync(process.execPath, [projectScript, 'update', '--spec', specSlug, '--root', projectRoot], { cwd: projectRoot, encoding: 'utf8' });
          if (res.status !== 0) throw new Error(`sdw-project update failed with exit code ${res.status}`);
          // Keep the generated constitution page in the same delivery commit.
          const siteScript = path.join(projectRoot, 'scripts', 'build-site.cjs');
          if (fs.existsSync(siteScript)) {
            const site = spawnSync(process.execPath, [siteScript, '--root', projectRoot], { cwd: projectRoot, encoding: 'utf8' });
            if (site.status !== 0) throw new Error(`build-site regeneration failed with exit code ${site.status}`);
          }
          boardRow('constitution', 'pass', `sdw-project update --spec ${specSlug} exited 0`);
        } catch (constitutionErr) {
          boardRow('constitution', 'fail', `constitution update failed: ${constitutionErr.message}`);
        }
      }
    }

    // Step 1b: Run-state evidence and discovered prepare obligations (spec 00050).
    // Both are read-only file checks, so they are evaluated in dry-run too; the
    // ship refuses after every unmet obligation has been printed.
    const discoveryMode = resolvePrePrDiscovery(config);
    report.prepareDiscovery = discoveryMode;

    if (options.runId) {
      const runStateGate = evaluateRunStateGate(projectRoot, options.runId, specSlug, config, {
        scmCodeReviewEnabled: codeReviewGateEnabled
      });
      report.runStateGate = runStateGate;
      if (runStateGate.passed) {
        const stepsLabel = runStateGate.codeReviewRequired ? 'step 4, step 6 and step 7' : 'step 4 and step 6';
        if (runStateGate.turboSatisfied) {
          log('[sdw-ship-pr] Run-state gate passed: step 4 and step 6 completed; score check turbo-satisfied (Step 5 skipped: turbo).');
          boardRow('runState', 'pass', 'step 4 and step 6 completed; score check turbo-satisfied (Step 5 skipped: turbo)');
        } else {
          log(`[sdw-ship-pr] Run-state gate passed: ${stepsLabel} completed, score ${runStateGate.score} >= scoreMin ${runStateGate.scoreMin}.`);
          boardRow('runState', 'pass', `${stepsLabel} completed; score ${runStateGate.score} >= scoreMin ${runStateGate.scoreMin}`);
        }
      } else {
        warn(`[sdw-ship-pr] Run-state gate failed: ${runStateGate.reason}.`);
        failGate('runState', `run-state gate failed for "${options.runId}": ${runStateGate.reason}`);
      }
    } else {
      log('[sdw-ship-pr] Run-state gate skipped: --run-id not supplied (standalone ship).');
      boardRow('runState', 'skipped', '--run-id not supplied (standalone ship)');
    }

    if (discoveryMode === 'off') {
      log('[sdw-ship-pr] Prepare discovery skipped: prePrDiscovery is "off".');
      boardRow('discovery', 'skipped', 'prePrDiscovery is "off"');
    } else {
      const prepareObligations = discoverPrepareObligations(projectRoot, config);
      report.prepareObligations = prepareObligations;
      if (prepareObligations.length > 0) {
        log(`[sdw-ship-pr] Discovered ${prepareObligations.length} prepare obligation(s) (prePrDiscovery: ${discoveryMode}):`);
        for (const row of prepareObligations) {
          log(`[sdw-ship-pr]   [${row.source}] ${row.heading}`);
          if (row.body) {
            for (const line of row.body.split('\n')) log(`[sdw-ship-pr]     ${line}`);
          }
        }
      } else {
        log('[sdw-ship-pr] No prepare obligations discovered.');
      }

      if (prepareObligations.length === 0) {
        boardRow('discovery', 'pass', 'no prepare obligations discovered');
      } else if (options.ackPrepare) {
        boardRow('discovery', 'pass', `acknowledged via --ack-prepare: ${options.ackPrepare}`);
      } else if (discoveryMode === 'block') {
        report.prepareDiscovery = 'blocked';
        failGate('discovery', `prepare discovery gate failed: prePrDiscovery is "block" and ${prepareObligations.length} prepare obligation(s) are unacknowledged; complete them and re-run with --ack-prepare "<note>"`);
      } else {
        warn(`[sdw-ship-pr] prePrDiscovery is "warn": continuing despite ${prepareObligations.length} prepare obligation(s).`);
        boardRow('discovery', 'pass', `prePrDiscovery "warn": ${prepareObligations.length} obligation(s) printed; ship continues`);
      }
    }

    if (options.ackPrepare) {
      report.prepareAck = { note: options.ackPrepare, at: new Date().toISOString() };
      log(`[sdw-ship-pr] Prepare obligations acknowledged via --ack-prepare: ${options.ackPrepare}`);
    }

    // Spec 00080 AC9/AC10: a declared tracker source must resolve a closing
    // reference before the push. The gate fails closed unless the caller opts
    // out with --allow-missing-closing-reference, which downgrades it to warn.
    if (issueLink.provider && ISSUE_CLOSING_KEYWORDS.has(issueLink.provider)) {
      const unresolved = `closing-reference unresolved for specification "${specSlug}": source "${issueLink.provider}" resolves no closing reference`;
      if (issueLink.present) {
        boardRow('closing-reference', 'pass', `${issueLink.keyword} closes the declared ${issueLink.provider} item`);
        report.closingReference = { resolved: true, allowMissing: false, keyword: issueLink.keyword };
      } else if (options.allowMissingClosingReference) {
        warn(`[sdw-ship-pr] Warning: ${unresolved}; continuing because --allow-missing-closing-reference was passed.`);
        boardRow('closing-reference', 'warn', `${unresolved} (allowed by --allow-missing-closing-reference)`);
        report.closingReference = { resolved: false, allowMissing: true, warning: unresolved };
      } else {
        report.closingReference = { resolved: false, allowMissing: false, warning: unresolved };
        failGate('closing-reference', unresolved);
      }
    }

    // Spec 00050 AC11/AC12: one row per evaluated check, printed before the push.
    if (!options.json) {
      for (const row of report.prePrBoard) {
        log(`[sdw-ship-pr] prePrBoard ${row.status}: ${row.check} - ${row.evidence}`);
      }
      log('[sdw-ship-pr] Pre-PR board:');
      log(formatPrePrBoard(report.prePrBoard));
    }

    if (gateFailures.length > 0) {
      throw new Error(`Pre-PR enforcement refused to push or create a pull request. ${gateFailures.join(' ')}`);
    }
    report.prePrPassed = true;

    // Check if an active PR is already open for this branch
    let activePrEarly = null;
    let providerEarly = null;
    if (scmProviderName !== 'none' && scmContract) {
      try {
        const capability = scmContract.checkScmCapability(scmProviderName, { executor });
        if (capability.available || dryRun) {
          providerEarly = scmContract.createScmProvider(scmProviderName, { executor });
          if (typeof providerEarly.findActivePullRequest === 'function') {
            activePrEarly = await providerEarly.findActivePullRequest({ head, base });
            if (activePrEarly) {
              log(`[sdw-ship-pr] Active PR #${activePrEarly.number} detected (${activePrEarly.url || 'open'}). Notice: Amending an active pull request while review/approval is pending is not a recommended practice, but adapting as a non-blocking operation: complementing PR with new commits and delivery details.`);
            }
          }
        }
      } catch (e) {}
    }

    // Step 2: Remote Branch Publishing
    if (pushDelivery) {
      if (dryRun) {
        log(`[sdw-ship-pr] (dry-run) git push -u origin ${head}`);
        report.pushed = true;
      } else {
        let hasRemote = false;
        try {
          const remotes = executor('git remote').toString().trim();
          hasRemote = Boolean(remotes);
        } catch (e) {}

        if (!hasRemote) {
          log('[sdw-ship-pr] Remote push skipped: no git remote configured.');
        } else {
          const approvedFiles = resolveApprovedDirtyFiles(options.dirtyFilesPath);
          const constitutionFiles = constitutionDeliveryFiles(projectRoot, config);
          const effectiveApproved = approvedFiles
            ? [...new Set([...approvedFiles, ...constitutionFiles])]
            : null;
          const runFiles = collectRunFiles(projectRoot, options, config);
          const dirtyCommit = commitDirtyWorktree(executor, projectRoot, {
            approved: effectiveApproved,
            runFiles,
            message: options.dirtyCommitMessage || config.dirtyCommitMessage
          });
          if (dirtyCommit) {
            report.dirtyCommit = dirtyCommit;
            if (dirtyCommit.skipped) {
              warn(`[sdw-ship-pr] Working tree is dirty; commit skipped (${dirtyCommit.reason}).`);
            } else if (dirtyCommit.error) {
              // A selected commit that fails means the push would publish a branch
              // without the delivered work. Fail closed instead of shipping it.
              throw new Error(`Selected working-tree changes could not be committed before push: ${dirtyCommit.error}`);
            } else {
              log(`[sdw-ship-pr] Committed ${dirtyCommit.files.length} ${dirtyCommit.mode} file(s) as ${dirtyCommit.sha} before pushing${dirtyCommit.excluded.length ? `; ${dirtyCommit.excluded.length} unrelated file(s) left dirty` : ''}.`);
            }
          }
          log(`[sdw-ship-pr] Pushing branch ${head} to remote origin${activePrEarly ? ` (complementing active PR #${activePrEarly.number})` : ''}...`);
          try {
            executor(`git push -u origin ${head}`);
            report.pushed = true;
          } catch (pushErr) {
            throw new Error(`git push failed: ${pushErr.message}`);
          }
        }
      }
    }

    // Spec 00132: bounded waits emit progress lines so a healthy wait is
    // distinguishable from a hang. Shared by the convergence poll sleeps,
    // the confirmation settle, the native check watch heartbeat, and the
    // merge settle poll. The summary reuses the last check snapshot already
    // fetched by the caller (no extra provider poll): awaitChecksToStart,
    // each convergence round, the confirmation snapshot, and each merge
    // settle poll refresh it from their own status reads.
    let lastChecksSnapshot = [];
    const FAILED_CHECK_STATES = new Set(['fail', 'failure', 'failed', 'action_required', 'rejected', 'broken', 'timed_out', 'startup_failure']);
    const SUPERSEDED_CHECK_STATES = new Set(['cancelled', 'cancel']);
    const PENDING_CHECK_STATES = new Set(['pending', 'in_progress', 'queued', 'waiting', 'running']);
    const stateOf = c => String(c.state || '').toLowerCase();
    const bucketOf = c => String(c.bucket || '').toLowerCase();
    const isFailedCheck = c => !isSupersededCheck(c) && (FAILED_CHECK_STATES.has(stateOf(c)) || FAILED_CHECK_STATES.has(bucketOf(c)));
    const isSupersededCheck = c => SUPERSEDED_CHECK_STATES.has(stateOf(c)) || SUPERSEDED_CHECK_STATES.has(bucketOf(c));
    // Only known terminal pass states classify as passed (spec 00099);
    // an unknown/non-terminal state stays pending, never passed.
    const PASSED_CHECK_STATES = new Set(['pass', 'passed', 'success', 'successful', 'succeeded', 'neutral', 'skipped', 'skipping', 'approved', 'notapplicable']);
    const checkClassOf = c => {
      if (!c || typeof c !== 'object') return 'pending';
      const bucket = bucketOf(c);
      // AC1 explicit gh buckets first: cancel is terminal-superseded,
      // fail is terminal-failed, pass/skipping are terminal-passed, and
      // pending (or any non-terminal legacy state) stays pending.
      if (isSupersededCheck(c)) return 'superseded';
      if (bucket === 'fail' || FAILED_CHECK_STATES.has(stateOf(c))) return 'failed';
      if (GH_PASS_BUCKETS.has(bucket) || PASSED_CHECK_STATES.has(stateOf(c)) || PASSED_CHECK_STATES.has(bucket)) return 'passed';
      return 'pending';
    };
    const isTerminalCheck = c => Boolean(c && typeof c === 'object'
      && (GH_TERMINAL_BUCKETS.has(bucketOf(c)) || checkClassOf(c) !== 'pending'));
    // Spec 00137 AC2/AC3: a provider-flagged malformed/empty rollup carries
    // its raw output and stderr; an empty-but-valid snapshot has no flag.
    const rollupFailureOf = (status) => {
      if (!status || typeof status !== 'object') return null;
      if (status.rollupMalformed) return String(status.rollupError || 'Malformed or empty check rollup');
      if (status.rollupError) return String(status.rollupError);
      return null;
    };
    const rollupRawOf = (status) => (status && typeof status === 'object' ? String(status.rawOutput || status.raw || '') : '');
    const rollupStderrOf = (status) => (status && typeof status === 'object' ? String(status.stderr || '') : '');
    const summarizeChecks = (checks) => {
      if (!Array.isArray(checks) || checks.length === 0) return 'no checks reported yet';
      let passed = 0;
      let failed = 0;
      let pending = 0;
      for (const check of checks) {
        const cls = check ? checkClassOf(check) : 'pending';
        if (cls === 'passed') passed += 1;
        else if (cls === 'failed') failed += 1;
        else pending += 1;
      }
      return `${checks.length} checks (pass: ${passed}, pending: ${pending}, fail: ${failed})`;
    };
    const sleepWithProgress = async (sleepMs, startedAt = Date.now(), cadenceMs = Math.max(1000, Number(options.pollIntervalMs) || 20000), label = 'Waiting for checks') => {
      if (!(sleepMs > 0)) return;
      const cadence = Math.max(1, cadenceMs);
      const logProgress = () => log(`[sdw-ship-pr] ${label}: elapsed ${Date.now() - startedAt}ms; ${summarizeChecks(lastChecksSnapshot)} (poll interval ${cadence}ms).`);
      // Entry heartbeat: the wait is visible from its start, not only its end.
      logProgress();
      let remainingMs = sleepMs;
      while (remainingMs > 0) {
        const chunkMs = Math.min(remainingMs, cadence);
        await new Promise(r => setTimeout(r, chunkMs));
        remainingMs -= chunkMs;
        logProgress();
      }
    };

    // Step 3: Pull Request Creation / Idempotent Reuse
    if (scmProviderName === 'none') {
      log('[sdw-ship-pr] scmProvider is set to "none". Skipping remote pull request creation.');
      report.shipStatus = 'delivered_local';
      report.success = true;
    } else {
      if (!scmContract) {
        throw new Error('SCM provider contract module is unavailable.');
      }

      const capability = scmContract.checkScmCapability(scmProviderName, { executor });
      if (!capability.available && !dryRun) {
        throw new Error(capability.error || `SCM CLI capability check failed for ${scmProviderName}.`);
      }

      log(`[sdw-ship-pr] Preparing pull request via ${scmProviderName}...`);
      const provider = providerEarly || scmContract.createScmProvider(scmProviderName, { executor });

      const prResult = await provider.createPullRequest({
        title,
        body,
        head,
        base,
        draft: false,
        dryRun
      });

      report.pullRequest = {
        number: prResult.number,
        url: prResult.url,
        head: prResult.head,
        base: prResult.base,
        reused: prResult.reused || false,
        dryRun: prResult.dryRun || false
      };

      log(`[sdw-ship-pr] Pull request ${prResult.reused ? 'reused' : 'created'}: ${prResult.url || '(dry-run simulated)'}`);

      // When an active PR is reused, rebuild the body from the current head so
      // later pushes are reflected instead of leaving the creation-time prose
      // frozen. Spec 00179 AC2/AC3: keep ## Summary/## Delivery summary and the
      // closing keyword while replacing the stale summary content.
      if (prResult.reused && prResult.number && typeof provider.updatePullRequest === 'function') {
        const headCommit = safeGit(executor, 'git rev-parse --short HEAD').trim() || 'HEAD';
        const latestList = branchCommits.slice(0, 5).map((c) => `- \`${c.short}\` ${c.subject}`).join('\n');
        const amendmentNote = [
          `### Amending Delivery${specSlug && specSlug !== 'unspecified' ? `: ${specSlug}` : ''}`,
          `- Commit: \`${headCommit}\``,
          `- HEAD: \`${headCommit}\``,
          `- Commits in range \`${base}..${head}\`: ${branchCommits.length}`,
          `- Files changed: ${branchFiles.length}`,
          latestList ? `#### Latest commits\n${latestList}` : null
        ].filter(Boolean).join('\n');
        const closingKeyword = issueLink.present ? issueLink.keyword : null;
        const existingBody = readPullRequestBody(scmProviderName, prResult.number, executor);
        // `body` was assembled from the current head commits at the start of
        // this ship; strip its keyword so the combined body carries it once.
        const currentBody = stripClosingKeywordLines(options.body || body);
        const parts = [currentBody];
        if (existingBody !== null) {
          const strippedExisting = stripClosingKeywordLines(existingBody);
          // Replace, never accumulate: drop segments that are previous
          // ship-generated bodies (## Summary) or superseded amendment notes,
          // and keep only foreign existing content (for example a body written
          // outside ship-pr) plus the amendment describing the current head.
          // Ship-generated bodies carry no internal separator, so the join
          // separator delimits whole prior bodies.
          const preservedSegments = String(strippedExisting || '')
            .split('\n\n---\n\n')
            .map((segment) => segment.trim())
            .filter((segment) => segment
              && segment !== currentBody.trim()
              && !segment.startsWith('## Summary')
              && !(segment.startsWith('### Amending Delivery') && !segment.includes(`- Commit: \`${headCommit}\``)));
          if (preservedSegments.length > 0) parts.push(preservedSegments.join('\n\n---\n\n'));
        }
        // Guard on the amendment's own commit line, not a bare hash substring:
        // the head hash also appears in the ## Commits list of every body.
        if (!options.body && amendmentNote && !(existingBody && existingBody.includes(`- Commit: \`${headCommit}\``))) parts.push(amendmentNote);
        let newBodyContent = parts.filter((part) => String(part || '').trim()).join('\n\n---\n\n');
        if (closingKeyword) newBodyContent = appendClosingKeyword(newBodyContent, closingKeyword);
        // When the live body could not be read, let the provider append our
        // regenerated content to it rather than overwrite unseen content.
        const appendBody = existingBody === null;
        const unchangedBody = existingBody !== null && newBodyContent === existingBody;
        if ((newBodyContent && !unchangedBody) || (!options.title && title)) {
          try {
            log(`[sdw-ship-pr] Notice: Amending an active pull request while review/approval is pending is not a recommended practice, but adapting as a non-blocking operation: updating PR #${prResult.number} description with the current head summary...`);
            await provider.updatePullRequest({
              prNumber: prResult.number,
              title: options.title ? undefined : title,
              body: newBodyContent,
              appendBody,
              dryRun
            });
            log(`[sdw-ship-pr] Successfully updated PR description for PR #${prResult.number}.`);
          } catch (editErr) {
            warn(`[sdw-ship-pr] Warning: Could not update description for active PR #${prResult.number}: ${editErr.message}`);
          }
        }
      }

      // Step 4: Post-PR Review Convergence
      if (scmCodeReviewEnabled) {
        log(`[sdw-ship-pr] SCM review convergence enabled for PR #${prResult.number || 'simulate'}.`);
        const maxRounds = options.maxIterations || 3;
        const pollIntervalMs = options.pollIntervalMs === undefined
          ? 20000
          : Math.max(0, Number(options.pollIntervalMs) || 0);
        // Native SCM wait first: a provider that supports watch blocks until the
        // checks settle, so no shell timer is needed. Otherwise interval polling.
        // Spec 00132: announce the watch budget before the support probe (itself
        // a `gh run watch` call) and before any blocking watch.
        if (pollIntervalMs > 0 && !dryRun && options.nativeWatch !== false && prResult.number) {
          log(`[sdw-ship-pr] Native check watch budget: if supported, watching until checks settle (refresh every ${Math.max(1, Math.ceil(pollIntervalMs / 1000) || 10)}s); otherwise the bounded poll interval (${pollIntervalMs}ms) applies.`);
        }
        const nativeWatch = pollIntervalMs > 0
          && !dryRun
          && options.nativeWatch !== false
          && Boolean(provider && typeof provider.supportsNativeWatch === 'function' && provider.supportsNativeWatch());
        const checksStartTimeoutMs = options.checksStartTimeoutMs === undefined
          ? 30000
          : (Number.isFinite(Number(options.checksStartTimeoutMs)) ? Math.max(0, Number(options.checksStartTimeoutMs)) : 30000);
        const checksStartIntervalMs = options.checksStartIntervalMs === undefined
          ? 5000
          : (Number.isFinite(Number(options.checksStartIntervalMs)) ? Math.max(10, Number(options.checksStartIntervalMs)) : 5000);
        // Keep the earliest successful detection as the checksStart evidence:
        // a later settle wait (for example the spec 00099 confirmation wait)
        // must not erase how long detection first took.
        const recordChecksStart = (record) => {
          const previous = report.reviewConvergence.checksStart;
          if (previous && (previous.detected || !record.detected)) return;
          report.reviewConvergence.checksStart = record;
        };
        // Spec 00137 AC2/AC5: empty/malformed rollups get a bounded number of
        // retries (checks-start timeout in awaitChecksToStart, this poll cap
        // on direct round reads), then the wait terminates with a loud error
        // carrying the raw output and stderr instead of looping as pending.
        const MAX_MALFORMED_ROLLUP_POLLS = 3;
        let rollupFailure = null;
        let lastRollupError = null;
        let lastRollupRawOutput = '';
        let lastRollupStderr = '';
        let consecutiveMalformedPolls = 0;
        const setRollupFailure = (message) => {
          if (!rollupFailure) rollupFailure = message;
          report.reviewConvergence.rollupError = rollupFailure;
          report.reviewConvergence.rollupMalformed = true;
          report.reviewConvergence.rawOutput = lastRollupRawOutput || null;
          report.reviewConvergence.stderr = lastRollupStderr || null;
          return rollupFailure;
        };
        const noteRollupSnapshot = (status) => {
          if (status && Array.isArray(status.checks)) lastChecksSnapshot = status.checks;
          const failure = rollupFailureOf(status);
          if (failure) {
            consecutiveMalformedPolls += 1;
            lastRollupError = failure;
            lastRollupRawOutput = rollupRawOf(status);
            lastRollupStderr = rollupStderrOf(status);
            return failure;
          }
          if (status && Array.isArray(status.checks) && status.checks.length > 0) consecutiveMalformedPolls = 0;
          return null;
        };
        const boundedRollupError = (attempts, waitedMs) => setRollupFailure(
          `Malformed or empty check rollup after ${attempts} poll attempt(s) over ${waitedMs}ms (bounded retries exhausted): ${lastRollupError || 'empty check rollup: no checks reported'}; raw output: ${lastRollupRawOutput || '<empty>'}; stderr: ${lastRollupStderr || '<none>'}`
        );
        // Spec 00132 progress helpers (sleepWithProgress, summarizeChecks,
        // lastChecksSnapshot) are defined once above Step 3 so the merge
        // settle poll reuses the same sleep.
        const awaitChecksToStart = async () => {
          if (rollupFailure) return;
          if (dryRun || pollIntervalMs <= 0 || checksStartTimeoutMs <= 0 || !prResult.number) return;
          const startedAt = Date.now();
          let polls = 0;
          while (true) {
            polls += 1;
            let observed = 0;
            let pollFailure = null;
            try {
              const snapshot = await provider.checkPrStatus(prResult.number);
              pollFailure = noteRollupSnapshot(snapshot);
              observed = !pollFailure && snapshot && Array.isArray(snapshot.checks) ? snapshot.checks.length : 0;
              if (!pollFailure && observed === 0 && snapshot) {
                lastRollupRawOutput = rollupRawOf(snapshot);
                lastRollupStderr = rollupStderrOf(snapshot);
              }
            } catch (e) {
              // AC3: a thrown rollup poll keeps its raw output and stderr.
              observed = 0;
              pollFailure = String((e && e.message) || e);
              consecutiveMalformedPolls += 1;
              lastRollupError = pollFailure;
              lastRollupRawOutput = String((e && e.rawOutput) || '');
              lastRollupStderr = String((e && e.stderr) || (e && e.message) || '');
            }
            const waitedMs = Date.now() - startedAt;
            // Segmented progress per bounded poll attempt (00132 shape):
            // attempt count, elapsed time, and the current check summary.
            log(`[sdw-ship-pr] Waiting for checks to start: elapsed ${waitedMs}ms; attempt ${polls}; ${pollFailure ? 'malformed/empty check rollup' : summarizeChecks(lastChecksSnapshot)} (checks-start timeout ${checksStartTimeoutMs}ms).`);
            if (observed > 0) {
              recordChecksStart({ detected: true, waitedMs, polls });
              if (waitedMs >= 1000) {
                log(`[sdw-ship-pr] ${observed} check(s) reported after ${waitedMs}ms; watching the pipeline.`);
              }
              return;
            }
            if (waitedMs + checksStartIntervalMs > checksStartTimeoutMs) {
              recordChecksStart({ detected: false, waitedMs, polls });
              // AC2/AC5: an empty or malformed rollup on every bounded poll
              // terminates the wait with this loud error (raw output and
              // stderr attached) instead of handing off to an unbounded
              // native/poll loop that can never see a terminal bucket.
              const message = boundedRollupError(polls, waitedMs);
              warn(`[sdw-ship-pr] ${message}`);
              return;
            }
            await new Promise(r => setTimeout(r, checksStartIntervalMs));
          }
        };
        const waitForNextRound = async () => {
          await awaitChecksToStart();
          // AC2/AC5: the bounded checks-start wait already exhausted its
          // retries on an empty/malformed rollup; do not enter the native
          // watch or poll sleep that would loop on the same broken data.
          if (rollupFailure) return;
          if (nativeWatch && prResult.number) {
            try {
              const seconds = Math.max(1, Math.ceil(pollIntervalMs / 1000) || 10);
              log(`[sdw-ship-pr] Waiting with native check watch (${scmProviderName} PR #${prResult.number}). Expected wait budget: watching until checks settle, refreshed every ${seconds}s.`);
              // The production executor is execSync, which blocks the event
              // loop for the whole watch, so a setInterval heartbeat can
              // never tick during it. Segment the watch instead: each chunk
              // is bounded to one poll cadence via the provider timeout,
              // and elapsed+summary progress is logged (with a refreshed
              // check snapshot) between chunks, where the event loop is
              // free again. A chunk that only timed out continues; a chunk
              // that actually completes ends the wait with the semantics
              // below (success returns, any other outcome falls back).
              const watchStartedAt = Date.now();
              const logWatchProgress = () => log(`[sdw-ship-pr] Waiting for checks: elapsed ${Date.now() - watchStartedAt}ms; ${summarizeChecks(lastChecksSnapshot)} (native check watch, PR #${prResult.number}; poll interval ${pollIntervalMs}ms).`);
              logWatchProgress();
              const segmentMs = Math.max(1000, pollIntervalMs);
              const nativeWatchBudgetMs = 600000;
              const maxSegments = Math.max(1, Math.ceil(nativeWatchBudgetMs / segmentMs));
              const isTimeoutText = (value) => /timed?\s*out|ETIMEDOUT/i.test(String(value || ''));
              const isTimeoutEntry = (entry) => Boolean(entry && !entry.ok && isTimeoutText(entry.reason));
              const isTimeoutError = (err) => Boolean(err && (err.code === 'ETIMEDOUT' || (err.killed && err.signal === 'SIGTERM') || isTimeoutText(err.message) || isTimeoutText(err.code)));
              const refreshSnapshotAndLog = async (attempts = 1) => {
                try {
                  const snapshot = await provider.checkPrStatus(prResult.number);
                  const failure = noteRollupSnapshot(snapshot);
                  if (failure) {
                    // AC2: a malformed rollup after an earlier good poll is
                    // an error state, never silently resumed as pending.
                    boundedRollupError(attempts, Date.now() - watchStartedAt);
                  }
                } catch (e) {
                  if (e && /malformed or empty/i.test(e.message || '')) {
                    lastRollupError = e.message;
                    lastRollupRawOutput = String(e.rawOutput || '');
                    lastRollupStderr = String(e.stderr || e.message || '');
                    boundedRollupError(attempts, Date.now() - watchStartedAt);
                  }
                  // Otherwise keep the last snapshot; the progress line still logs.
                }
                logWatchProgress();
              };
              let watched = [];
              let completed = false;
              for (let segment = 0; segment < maxSegments; segment++) {
                let watchedRaw;
                try {
                  watchedRaw = await provider.watchPrChecks(prResult.number, { intervalSeconds: seconds, timeoutMs: segmentMs });
                } catch (segmentErr) {
                  if (isTimeoutError(segmentErr) && segment + 1 < maxSegments) {
                    await refreshSnapshotAndLog(segment + 1);
                    if (rollupFailure) break;
                    continue;
                  }
                  throw segmentErr;
                }
                try { watched = JSON.parse(String(watchedRaw || '[]')); } catch (e) { watched = []; }
                if (Array.isArray(watched) && watched.length > 0 && watched.every(w => w && w.ok)) {
                  completed = true;
                  break;
                }
                // Segment killed by its timeout (every failure entry is a
                // timeout): refresh the snapshot, log progress, watch again.
                const segmentTimedOut = Array.isArray(watched) && watched.length > 0
                  && watched.some(isTimeoutEntry)
                  && watched.every(w => (w && w.ok) || isTimeoutEntry(w));
                if (segmentTimedOut && segment + 1 < maxSegments) {
                  await refreshSnapshotAndLog(segment + 1);
                  if (rollupFailure) break;
                  continue;
                }
                break;
              }
              if (rollupFailure) return;
              if (completed) return;
              // No run was watched successfully (for example every watch
              // failed instantly, or the segmented budget ran out): fall
              // through to the poll interval so the round still waits
              // instead of burning the iteration budget.
              warn('[sdw-ship-pr] Native check watch reported no successful run watch; falling back to the poll interval.');
            } catch (watchErr) {
              if (watchErr && (watchErr.rollupMalformed || /malformed or empty/i.test(watchErr.message || ''))) {
                // AC2/AC3: a malformed rollup terminates the wait loudly with
                // the raw output and stderr attached, not a poll fallback.
                lastRollupError = watchErr.message;
                lastRollupRawOutput = String(watchErr.rawOutput || '');
                lastRollupStderr = String(watchErr.stderr || watchErr.message || '');
                warn(`[sdw-ship-pr] ${boundedRollupError(consecutiveMalformedPolls || 1, pollIntervalMs)}`);
                return;
              }
              // The watch can end early (no checks registered yet, runner errors).
              // Fall through to the interval fallback so the settle period is kept.
              warn(`[sdw-ship-pr] Native check watch ended (${watchErr.message}); falling back to the poll interval.`);
            }
          }
          if (pollIntervalMs > 0) await sleepWithProgress(pollIntervalMs);
        };
        // Confirmation settle (spec 00099, CR-001): a native watch returns
        // immediately for already-finished runs, so waitForNextRound alone
        // can confirm 0 ms after the first snapshot and miss a check that is
        // not associated with the PR head yet. Guarantee a bounded,
        // non-zero settle before the confirmation snapshot; any time the
        // native watch or poll interval already spent counts toward it.
        const waitForConfirmationSettle = async () => {
          const settleMs = Math.max(pollIntervalMs, 1000);
          const startedAt = Date.now();
          await waitForNextRound();
          if (rollupFailure) return;
          const elapsedMs = Date.now() - startedAt;
          if (elapsedMs < settleMs) {
            await sleepWithProgress(settleMs - elapsedMs, startedAt);
          }
        };
        const confirmConverged = async () => {
          await waitForConfirmationSettle();
          if (rollupFailure) {
            return { confirmedStatus: null, confirmedThreads: await provider.listReviewThreads(prResult.number), converged: false };
          }
          const confirmedStatus = await provider.checkPrStatus(prResult.number);
          noteRollupSnapshot(confirmedStatus);
          const confirmedFailure = rollupFailureOf(confirmedStatus);
          const confirmedThreads = await provider.listReviewThreads(prResult.number);
          report.reviewConvergence.activeThreads = confirmedThreads.activeCount;
          return {
            confirmedStatus,
            confirmedThreads,
            converged: Boolean(!confirmedFailure && confirmedStatus && confirmedStatus.allPassed && confirmedThreads.activeCount === 0)
          };
        };
        const reviewFixCommand = options.reviewFixCommand || config.reviewFixCommand || null;
        const testCommand = (config.verification && config.verification.testCommand) || 'npm test';
        const resolveReviewFixTestCommand = (beforeSet) => {
          const verification = (config && config.verification) || {};
          const affectedCommand = typeof verification.affectedTestCommand === 'string' && verification.affectedTestCommand.trim().length > 0
            ? verification.affectedTestCommand
            : null;
          const fullResult = (fallbackReason, selected, total, selectorMs) => ({
            command: testCommand,
            manifest: {
              scope: verification.testScope === undefined || verification.testScope === null ? 'affected' : verification.testScope,
              fallbackReason,
              selected: Array.isArray(selected) ? selected : [],
              total: typeof total === 'number' ? total : 0,
              selectorMs: typeof selectorMs === 'number' ? selectorMs : 0
            }
          });
          if (!affectedCommand) return fullResult('no-affected-command', [], 0, 0);
          const scope = verification.testScope === undefined || verification.testScope === null ? 'affected' : verification.testScope;
          if (scope !== 'affected') return fullResult('full-mode', [], 0, 0);
          const selectorStart = Date.now();
          let changed = [];
          if (beforeSet === null || beforeSet === undefined) {
            // Unknown fix baseline (the beforeSet capture failed): fail
            // closed to the full suite rather than diffing against nothing.
            log(`[sdw-ship-pr] Review-fix test scope fallback: selector-error; running full test command.`);
            return fullResult('selector-error', [], 0, Date.now() - selectorStart);
          }
          try {
            const afterSet = listChangedPaths(executor, { throwOnError: true });
            changed = [...afterSet].filter(file => !(beforeSet && beforeSet.has(file)));
          } catch (e) {
            log(`[sdw-ship-pr] Review-fix test scope fallback: selector-error; running full test command.`);
            const failed = fullResult('selector-error', [], 0, Date.now() - selectorStart);
            return failed;
          }
          let selector = null;
          try { selector = require('../../sdw-run/scripts/test_selection.cjs'); } catch (e) { selector = null; }
          if (!selector || typeof selector.selectAffectedTests !== 'function') {
            log(`[sdw-ship-pr] Review-fix test scope fallback: selector-error; running full test command.`);
            return fullResult('selector-error', [], 0, Date.now() - selectorStart);
          }
          let selection = null;
          try {
            selection = selector.selectAffectedTests({
              root: projectRoot,
              changed,
              testPatterns: config.implementation && config.implementation.testPatterns,
              maxImportDepth: 1
            });
          } catch (e) {
            log(`[sdw-ship-pr] Review-fix test scope fallback: selector-error; running full test command.`);
            return fullResult('selector-error', [], 0, Date.now() - selectorStart);
          }
          const selected = Array.isArray(selection && selection.selected) ? selection.selected : [];
          const total = selection && typeof selection.total === 'number' ? selection.total : 0;
          if (selection && selection.mode === 'affected') {
            if (selected.length === 0 && changed.length > 0) {
              log(`[sdw-ship-pr] Review-fix test scope fallback: empty-selection; running full test command.`);
              return fullResult('empty-selection', [], total, Date.now() - selectorStart);
            }
            return {
              command: affectedCommand.replace(/\{files\}/g, selected.map(s => shellQuote(s.file)).join(' ')),
              manifest: { scope, fallbackReason: null, selected, total, selectorMs: Date.now() - selectorStart }
            };
          }
          if (selection && selection.fallbackReason) {
            log(`[sdw-ship-pr] Review-fix test scope fallback: ${selection.fallbackReason}; running full test command.`);
          }
          return fullResult(
            (selection && selection.fallbackReason) || 'selector-error',
            selected,
            total,
            Date.now() - selectorStart
          );
        };
        const recordReviewTestSelection = (resolved, durationMs) => {
          const manifest = resolved && typeof resolved === 'object' && resolved.manifest
            ? resolved.manifest
            : null;
          if (!manifest) return;
          report.reviewConvergence.testSelection = {
            scope: manifest.scope,
            fallbackReason: manifest.fallbackReason,
            selected: manifest.selected,
            total: manifest.total,
            selectorMs: manifest.selectorMs,
            durationMs: typeof durationMs === 'number' ? durationMs : null,
            command: resolved.command
          };
        };
        const reviewTestCommandOf = (resolved) => (
          resolved && typeof resolved === 'object' && typeof resolved.command === 'string'
            ? resolved.command
            : String(resolved)
        );
        const runReviewSecurityGate = () => {
          if (!config.securityChecksEnabled || dryRun) return;
          let securityScanner = null;
          try {
            securityScanner = require('../../sdw-security-checks/scripts/sdw_security_checks.cjs');
          } catch (e) {
            securityScanner = null;
          }
          if (!securityScanner || typeof securityScanner.scan !== 'function') {
            throw new Error('Security checks enabled but the sdw-security-checks scanner is unavailable.');
          }
          const scanResult = securityScanner.scan({ root: projectRoot, staged: false });
          if (scanResult.exitCode !== 0) {
            throw new Error(`Security checks failed on review fix: ${scanResult.message || 'blocking findings detected'}`);
          }
        };
        let round = 0;
        let converged = false;

        // Concurrent-push adaptation: CI check states observed per round so a
        // superseded run (cancelled by a newer push) is recognized as preemption,
        // not failure. A preempted round grants the replacement run a fresh
        // convergence window instead of burning the iteration budget.
        // Check-state classification (FAILED/PASSED/etc. sets, checkClassOf)
        // is defined once above Step 3 and shared with summarizeChecks.
        const maxPreemptions = Number.isFinite(Number(options.maxPreemptions ?? config.maxPreemptions))
          ? Math.max(0, Number(options.maxPreemptions ?? config.maxPreemptions))
          : 3;
        let preemptions = 0;
        let prevCheckClasses = null;
        report.reviewConvergence.preemptions = 0;
        report.reviewConvergence.supersededChecks = [];

        while (round < maxRounds && !converged) {
          if (rollupFailure) break;
          round++;
          report.reviewConvergence.rounds = round;
          log(`[sdw-ship-pr] Convergence round ${round}/${maxRounds}...`);

          if (dryRun) {
            log('[sdw-ship-pr] (dry-run) Simulating review convergence checks and active thread resolution.');
            report.reviewConvergence.converged = true;
            report.reviewConvergence.activeThreads = 0;
            converged = true;
            break;
          }

          // Check CI and policies
          let status = await provider.checkPrStatus(prResult.number);
          const roundRollupFailure = noteRollupSnapshot(status);
          if (roundRollupFailure) {
            warn(`[sdw-ship-pr] Malformed or empty check rollup (attempt ${consecutiveMalformedPolls}/${MAX_MALFORMED_ROLLUP_POLLS}): ${roundRollupFailure}; raw output: ${lastRollupRawOutput || '<empty>'}; stderr: ${lastRollupStderr || '<none>'}`);
            if (consecutiveMalformedPolls >= MAX_MALFORMED_ROLLUP_POLLS) {
              boundedRollupError(consecutiveMalformedPolls, 0);
              break;
            }
            await waitForNextRound();
            continue;
          }
          let reviewThreads = await provider.listReviewThreads(prResult.number);

          report.reviewConvergence.activeThreads = reviewThreads.activeCount;

          if (!roundRollupFailure && status.allPassed && reviewThreads.activeCount === 0) {
            // Spec 00099: an all-pass snapshot can predate a check that is
            // not associated with the PR head yet (a fast check passes while
            // a slower Actions run has not appeared). Confirm stability
            // after a bounded settle (at least max(pollIntervalMs, 1000) ms,
            // even when the native watch returns immediately) and only
            // converge when the confirmation snapshot still passes;
            // otherwise fall through and process the
            // confirmation snapshot as this round's status.
            log('[sdw-ship-pr] All checks passed and 0 active review threads detected; confirming stability before declaring convergence.');
            const confirmation = await confirmConverged();
            if (confirmation.converged) {
              log('[sdw-ship-pr] All checks passed and 0 active review threads detected. Review converged successfully.');
              converged = true;
              report.reviewConvergence.converged = true;
              break;
            }
            warn('[sdw-ship-pr] Confirmation snapshot did not pass (late-associated or non-terminal checks); continuing convergence rounds.');
            status = confirmation.confirmedStatus;
            reviewThreads = confirmation.confirmedThreads;
            if (rollupFailure) break;
            if (rollupFailureOf(status)) {
              if (consecutiveMalformedPolls >= MAX_MALFORMED_ROLLUP_POLLS) { boundedRollupError(consecutiveMalformedPolls, 0); break; }
              await waitForNextRound();
              continue;
            }
          }

          const activeList = reviewThreads.threads.filter(t => !t.isResolved);
          const failingChecks = (status.checks || []).filter(isFailedCheck);
          const supersededChecks = (status.checks || []).filter(isSupersededCheck);
          report.reviewConvergence.failingChecks = failingChecks;
          report.reviewConvergence.supersededChecks = supersededChecks;

          // Adaptation: a check that moved from a terminal state back to pending
          // (or a changed check set between rounds) means a newer CI run replaced
          // the observed one, typically after a concurrent push to the head branch.
          // Grant the replacement run a fresh window instead of halting.
          const checkClasses = new Map((status.checks || []).map(c => [c.name, checkClassOf(c)]));
          let preempted = false;
          if (prevCheckClasses && prevCheckClasses.size > 0) {
            if (checkClasses.size !== prevCheckClasses.size) {
              preempted = true;
            } else {
              for (const [name, cls] of checkClasses) {
                const prev = prevCheckClasses.get(name);
                const wasTerminal = prev === 'superseded' || prev === 'failed' || prev === 'passed';
                if (wasTerminal && cls === 'pending') {
                  preempted = true;
                  break;
                }
                if ((prev === 'superseded' || prev === 'failed') && cls === 'passed') {
                  preempted = true;
                  break;
                }
              }
            }
          }
          prevCheckClasses = checkClasses;
          if (preempted) {
            if (preemptions < maxPreemptions) {
              preemptions++;
              report.reviewConvergence.preemptions = preemptions;
              log(`[sdw-ship-pr] Detected superseded CI run replaced by a newer run (preemption ${preemptions}/${maxPreemptions}). Adapting: resetting convergence window.`);
              round = 0;
              await waitForNextRound();
              continue;
            }
            warn(`[sdw-ship-pr] Preemption budget exhausted (${maxPreemptions}); continuing with latest status.`);
          }
          if (supersededChecks.length > 0 && failingChecks.length === 0) {
            log(`[sdw-ship-pr] ${supersededChecks.length} superseded check(s) awaiting replacement run; waiting without treating them as failures.`);
          }

          // Failing CI with no review threads still needs a fixer. Reuse the same
          // test/security/scoped-commit/push gates before polling again.
          if (failingChecks.length > 0 && activeList.length === 0) {
            if (reviewFixCommand) {
              log(`[sdw-ship-pr] ${failingChecks.length} failing check(s); applying reviewFixCommand...`);
              let beforeCheckFix = null;
              try {
                beforeCheckFix = listChangedPaths(executor, { throwOnError: true });
              } catch (e) {
                log('[sdw-ship-pr] Review-fix baseline capture failed; failing closed to the full test command (selector-error).');
              }
              runLoggedExecutor('reviewFixCommand', reviewFixCommand);
              if (config.runAllTests && config.enableTestingFeatures !== false) {
                const checkFixSelection = resolveReviewFixTestCommand(beforeCheckFix);
                const checkFixStarted = Date.now();
                runLoggedExecutor('review-fix test command', reviewTestCommandOf(checkFixSelection), { maxBuffer: 64 * 1024 * 1024 });
                recordReviewTestSelection(checkFixSelection, Date.now() - checkFixStarted);
              }
              runReviewSecurityGate();
              const changed = stageChangedSince(executor, beforeCheckFix, projectRoot);
              if (changed.length > 0) {
                executor('git commit -m "fix(review): address failing checks"');
                executor(`git push origin ${head}`);
                await waitForNextRound();
                continue;
              }
              warn('[sdw-ship-pr] reviewFixCommand produced no changes for the failing checks.');
            } else if (typeof options.threadFixer === 'function') {
              const fixResult = await options.threadFixer({
                provider,
                prNumber: prResult.number,
                threads: [],
                checks: failingChecks,
                projectRoot,
                executor
              });
              if (fixResult && fixResult.fixed === true) {
                runReviewSecurityGate();
                await waitForNextRound();
                continue;
              }
              warn('[sdw-ship-pr] threadFixer did not confirm a fix for the failing checks.');
            } else {
              warn(`[sdw-ship-pr] ${failingChecks.length} failing check(s) with no configured fixer; leaving them as blockers.`);
            }
          }

          // If active threads exist, resolve them
          if (activeList.length > 0) {
            log(`[sdw-ship-pr] Detected ${activeList.length} active review thread(s).`);

            const pendingThreads = activeList.map(thread => ({
              threadId: thread.id,
              path: thread.path || null,
              line: thread.line || null,
              body: thread.comments && thread.comments[0] ? thread.comments[0].body : 'Review feedback'
            }));

            let fixSummary = 'Applied and verified the requested review fix.';
            let canResolve = false;
            let fixResult = null;
            // Structured sdw-fixer output, consumed collaboratively: fixed
            // threads get the fixer's own resolution comment, skipped threads
            // stay open with the recorded reason.
            let fixerReport = null;
            // Delegate to sdw-fixer when no explicit reviewFixCommand is set (AC13).
            // Non-catalog rules record skipped entries with status no-op, so the
            // delegation is observable and never misread as completed work.
            const defaultFixer = reviewFixCommand ? null : buildDefaultFixerCommand(projectRoot, activeList);
            const effectiveFixCommand = reviewFixCommand || (defaultFixer && defaultFixer.command) || null;
            if (defaultFixer) {
              log(`[sdw-ship-pr] reviewFixCommand unset; delegating to sdw-fixer: ${defaultFixer.command}`);
            }
            if (typeof options.threadFixer === 'function') {
              // The caller owns applying, testing, committing, and pushing the fix.
              fixResult = await options.threadFixer({
                provider,
                prNumber: prResult.number,
                threads: activeList,
                projectRoot,
                executor
              });
              if (!fixResult || fixResult.fixed !== true) {
                warn('[sdw-ship-pr] threadFixer did not confirm a fix; leaving review threads active.');
                report.reviewConvergence.pendingThreads = pendingThreads;
                break;
              }
              fixSummary = fixResult.summary || fixSummary;
              runReviewSecurityGate();
              canResolve = true;
            } else if (effectiveFixCommand) {
              log(`[sdw-ship-pr] Applying review fixes via review fix command: ${effectiveFixCommand}`);
              let beforeReviewFix = null;
              try {
                beforeReviewFix = listChangedPaths(executor, { throwOnError: true });
              } catch (e) {
                log('[sdw-ship-pr] Review-fix baseline capture failed; failing closed to the full test command (selector-error).');
              }
              runLoggedExecutor('review fix command', effectiveFixCommand);

              if (config.runAllTests && config.enableTestingFeatures !== false) {
                const reviewTestSelection = resolveReviewFixTestCommand(beforeReviewFix);
                log(`[sdw-ship-pr] Verifying review fixes with test command: ${reviewTestCommandOf(reviewTestSelection)}`);
                const reviewTestStarted = Date.now();
                runLoggedExecutor('review-fix test command', reviewTestCommandOf(reviewTestSelection), { maxBuffer: 64 * 1024 * 1024 });
                recordReviewTestSelection(reviewTestSelection, Date.now() - reviewTestStarted);
              }

              runReviewSecurityGate();

              const changed = stageChangedSince(executor, beforeReviewFix, projectRoot);
              // Surface a fixer no-op explicitly: a delegated batch that changed
              // nothing is not remediation — threads stay open for agent handling.
              try {
                const fixerReportPath = defaultFixer && defaultFixer.reportPath;
                if (fixerReportPath && fs.existsSync(fixerReportPath)) {
                  fixerReport = JSON.parse(fs.readFileSync(fixerReportPath, 'utf8'));
                  if (fixerReport && fixerReport.status === 'no-op') {
                    warn('[sdw-ship-pr] sdw-fixer reported no-op: no deterministic fix applies to these threads; manual agent remediation required (see cooperative protocol above).');
                  }
                  if (fixerReport && Array.isArray(fixerReport.amendments) && fixerReport.amendments.length > 0) {
                    log(`[sdw-ship-pr] sdw-fixer recorded ${fixerReport.amendments.length} amendment(s) while applying the batch.`);
                  }
                }
              } catch (e) {}
              if (changed.length === 0) {
                // Nothing deterministic to apply. If CI is still settling, consume
                // the native watch (or interval fallback) and re-read the PR state
                // instead of ending on a stale snapshot.
                const checksStillSettling = !status || !Array.isArray(status.checks) || status.checks.length === 0
                  || status.checks.some(c => PENDING_CHECK_STATES.has(stateOf(c)) || PENDING_CHECK_STATES.has(bucketOf(c)));
                if (checksStillSettling) {
                  warn('[sdw-ship-pr] reviewFixCommand produced no changes; waiting for checks to settle before re-polling.');
                  await waitForNextRound();
                  continue;
                }
                warn('[sdw-ship-pr] reviewFixCommand produced no changes; refusing to resolve review threads.');
                report.reviewConvergence.pendingThreads = pendingThreads;
                break;
              }

              executor('git commit -m "fix(review): address review feedback"');
              executor(`git push origin ${head}`);
              canResolve = true;
            } else {
              warn('[sdw-ship-pr] Active review threads require a code fix. Follow the cooperative review fix protocol:');
              warn('  1. Fetch all threads (list-threads)');
              warn('  2. Analyze root causes & name defect class across the pull request');
              warn('  3. Proactively fix all occurrences in sibling files');
              warn('  4. Verify with test suite (npm test)');
              warn('  5. Stage and commit (git commit -m "fix(review): address review feedback")');
              warn('  6. Push to remote tracking branch (git push origin <head>)');
              warn('  7. Close related threads with resolution comment (resolve-thread)');
              report.reviewConvergence.pendingThreads = pendingThreads;
              // Do not break: the external reviewer or a separate agent may resolve the threads
              // after applying fixes. The loop only observes and never resolves them itself.
            }

            if (canResolve) {
              let commitSha = '';
              try {
                commitSha = executor('git rev-parse --short HEAD').toString().trim();
              } catch (e) {}

              // Consume the fixer report: only threads the fixer actually fixed
              // are resolved, each with the fixer's own resolution comment.
              const fixerComments = new Map();
              if (fixerReport && Array.isArray(fixerReport.comments)) {
                for (const c of fixerReport.comments) {
                  if (c && c.threadId) fixerComments.set(c.threadId, c.comment);
                }
              }
              const fixerDelegated = Boolean(defaultFixer);
              if (fixerDelegated && fixerComments.size === 0) {
                warn('[sdw-ship-pr] sdw-fixer produced no readable report; leaving every review thread open.');
              }
              for (const thread of activeList) {
                if (fixerDelegated && fixerComments.size === 0) continue;
                if (fixerComments.size > 0 && !fixerComments.has(thread.id)) {
                  warn(`[sdw-ship-pr] sdw-fixer left thread ${thread.id} open: no deterministic fix applied.`);
                  continue;
                }
                const fixerNote = fixerComments.get(thread.id);
                const perThreadSummary = fixerNote
                  || (fixResult && fixResult.resolutions && fixResult.resolutions[thread.id])
                  || fixSummary;
                const commitLine = commitSha ? `Fixed in commit ${commitSha}.\n\n` : '';
                const summaryNote = fixerNote
                  ? `${fixerNote}\n\n${commitLine}`.trim()
                  : `<!-- resolution-reply -->\nResolved review issue: applied fix and verified acceptance criteria.\n\n${commitLine}Summary: ${perThreadSummary}`;

                const resolveRes = await provider.resolveReviewThread({
                  prNumber: prResult.number,
                  threadId: thread.id,
                  commentId: thread.comments && thread.comments[0] ? thread.comments[0].id : null,
                  comment: summaryNote,
                  model: resolveResolutionModel(config, options.model, fixerNote ? 'fixer' : 'ship'),
                  dryRun
                });

                if (resolveRes.resolved) {
                  report.reviewConvergence.resolvedThreads++;
                  report.reviewConvergence.issuesFixed.push({
                    threadId: thread.id,
                    resolution: summaryNote
                  });
                  log(`[sdw-ship-pr] Closed and resolved review thread ${thread.id} with resolution summary.`);
                }
              }
            }

            // Re-evaluate checks and review threads after the resolution pass. The pre-fix status
            // snapshot is stale once a commit is pushed.
            const updatedStatus = await provider.checkPrStatus(prResult.number);
            noteRollupSnapshot(updatedStatus);
            const updatedThreads = await provider.listReviewThreads(prResult.number);
            report.reviewConvergence.activeThreads = updatedThreads.activeCount;
            if (!rollupFailureOf(updatedStatus) && updatedStatus.allPassed && updatedThreads.activeCount === 0) {
              // Same confirmation gate as the primary path (CR-001): this
              // snapshot can also predate a late-associated check.
              const confirmation = await confirmConverged();
              if (confirmation.converged) {
                log('[sdw-ship-pr] All checks passed and 0 active review threads detected after resolution pass. Review converged successfully.');
                converged = true;
                report.reviewConvergence.converged = true;
                break;
              }
              warn('[sdw-ship-pr] Post-resolution confirmation snapshot did not pass (late-associated or non-terminal checks); continuing convergence rounds.');
            }
          }

          if (round >= maxRounds && !converged) {
            warn(`[sdw-ship-pr] Reached maximum review convergence rounds (${maxRounds}) with residual active threads.`);
          } else if (!converged) {
            // Primary settle point: block on the provider's native watch when
            // available, otherwise fall back to the configured poll interval.
            await waitForNextRound();
          }
        }

        if (!converged && !dryRun) {
          report.shipStatus = 'review_pending';
          const hasActivePr = Boolean(report.pullRequest && (report.pullRequest.url || report.pullRequest.number));
          const residualThreads = Number(report.reviewConvergence.activeThreads) || 0;
          const residualChecks = Array.isArray(report.reviewConvergence.failingChecks)
            ? report.reviewConvergence.failingChecks.length
            : 0;
          // AC2/AC5: a bounded-retry rollup failure (or a malformed rollup
          // seen when the round bound ended the wait first) is the loud
          // terminal error, with raw output and stderr preserved.
          const finalRollupError = rollupFailure
            || (lastRollupError && consecutiveMalformedPolls > 0
              ? `Malformed or empty check rollup after ${consecutiveMalformedPolls} poll attempt(s) (bounded retries exhausted): ${lastRollupError}; raw output: ${lastRollupRawOutput || '<empty>'}; stderr: ${lastRollupStderr || '<none>'}`
              : null);
          if (finalRollupError) setRollupFailure(finalRollupError);
          report.blocking = Boolean(finalRollupError) || residualThreads > 0 || residualChecks > 0;
          if (finalRollupError) {
            report.error = finalRollupError;
            log(`[sdw-ship-pr] ${report.error}`);
          } else if (report.blocking) {
            report.error = `Pull request did not converge: ${residualChecks} failing check(s), ${residualThreads} active thread(s) remain`;
            log(`[sdw-ship-pr] ${report.error}.`);
          } else if (hasActivePr) {
            log(`[sdw-ship-pr] Active PR #${report.pullRequest.number || ''} is in review / awaiting approval.`);
            report.nonBlocking = true;
            report.adaptedActivePr = true;
          }
          report.success = false;
        } else {
          report.shipStatus = 'delivered';
          report.success = true;
        }
      } else {
        report.shipStatus = 'delivered';
        report.success = true;
      }
    }

    // Step 4.5: Optional merge (opt-in, spec 00108)
    // `--merge` / `--allow-merge` merges the converged pull request only after
    // its required checks settle (bounded wait on provider checkPrStatus).
    // GitHub prefers `--auto` so branch rules queue the merge instead of
    // refusing it outright. Success is recorded only once the MERGED state is
    // observed; a refusal, unsettled checks, or an unobserved merge maps to
    // `awaiting_merge` and is never an unqualified delivered verdict.
    let mergeDeletedRemoteBranch = false;
    if (options.merge) {
      const mergePrNumber = report.pullRequest ? report.pullRequest.number : null;
      const convergedOk = Boolean(report.reviewConvergence && report.reviewConvergence.converged);
      report.merge = { requested: true, attempted: false, ok: null, reason: null };

      if (dryRun) {
        report.merge.reason = 'dry-run';
      } else if (mergePrNumber === null || mergePrNumber === undefined) {
        report.merge.reason = 'no pull request';
      } else if (!report.reviewConvergence.enabled) {
        report.merge.reason = 'review convergence disabled';
      } else if (!convergedOk) {
        report.merge.reason = 'review did not converge';
      } else if (scmProviderName === 'none' || !scmContract) {
        report.merge.reason = 'scm provider disabled';
      } else {
        const mergeStartedAt = Date.now();
        try {
          const mergeProvider = providerEarly || scmContract.createScmProvider(scmProviderName, { executor });
          const isGitHubProvider = ['github', 'gh'].includes(String(scmProviderName || '').toLowerCase());
          const mergePollIntervalMs = options.mergePollIntervalMs !== undefined && Number.isFinite(Number(options.mergePollIntervalMs))
            ? Math.max(1000, Number(options.mergePollIntervalMs))
            : (options.pollIntervalMs !== undefined && Number.isFinite(Number(options.pollIntervalMs))
              ? Math.max(1000, Number(options.pollIntervalMs))
              : 20000);
          const mergeSettleTimeoutMs = options.mergeSettleTimeoutMs !== undefined && Number.isFinite(Number(options.mergeSettleTimeoutMs))
            ? Math.max(0, Number(options.mergeSettleTimeoutMs))
            : 30000;
          // Required-check settlement: the provider reports every check for the
          // PR head in a terminal state (none pending), including checks that
          // associate only after convergence declared the PR delivered-ready.
          // An empty check set is vacuously settled: there is no required check
          // to wait for. Non-empty sets must reach a terminal state.
          const checksTerminal = (status) => {
            if (!status || !Array.isArray(status.checks)) return false;
            if (status.checks.length === 0) {
              if (typeof status.pendingCount === 'number') return status.pendingCount === 0;
              if (typeof status.completed === 'boolean') return status.completed || status.allPassed === true;
              return status.allPassed === true;
            }
            if (typeof status.completed === 'boolean') return status.completed;
            if (typeof status.pendingCount === 'number') return status.pendingCount === 0;
            return status.allPassed === true;
          };
          let settled = false;
          const settleStartedAt = Date.now();
          // Spec 00137 AC2/AC4: the merge settle poll is bounded by the same
          // retry cap and timeout, emitting segmented progress per poll; a
          // malformed rollup terminates it loudly and never reaches merge.
          const MAX_MERGE_MALFORMED_POLLS = 3;
          let mergeRollupError = null;
          let mergeMalformedPolls = 0;
          let mergeLastFailure = null;
          let mergeLastRaw = '';
          let mergeLastStderr = '';
          // Latched at settle entry (convergence snapshot) and on any non-empty
          // settle poll: an empty poll must not erase the evidence that real
          // checks were observed, or the latching empty-rollup failure below
          // would reset after a single poll.
          let mergeSawChecks = Array.isArray(lastChecksSnapshot) && lastChecksSnapshot.length > 0;
          while (true) {
            let status = null;
            let thrownFailure = null;
            try {
              status = await mergeProvider.checkPrStatus(mergePrNumber);
            } catch (statusErr) {
              status = null;
              if (statusErr && /malformed or empty/i.test(statusErr.message || '')) {
                thrownFailure = statusErr.message;
                mergeLastRaw = String(statusErr.rawOutput || '');
                mergeLastStderr = String(statusErr.stderr || statusErr.message || '');
              }
            }
            if (status && Array.isArray(status.checks)) lastChecksSnapshot = status.checks;
            if (status && Array.isArray(status.checks) && status.checks.length > 0) mergeSawChecks = true;
            const hadChecksBeforePoll = mergeSawChecks;
            // 00137 review: on GitHub, an empty rollup after convergence already
            // observed real checks is anomalous (checks vanishing mid-settle), so
            // count it as a rollup failure under the same bounded cap instead of
            // vacuously settling. A genuinely checkless PR (snapshot always
            // empty) and ADO zero-policy sets (CR-201) keep the vacuous settle.
            const emptyAfterChecks = isGitHubProvider && hadChecksBeforePoll && status
              && Array.isArray(status.checks) && status.checks.length === 0
              ? 'empty check rollup: no checks reported after checks were observed'
              : null;
            const failure = thrownFailure || rollupFailureOf(status) || emptyAfterChecks;
            if (failure) {
              mergeMalformedPolls += 1;
              mergeLastFailure = failure;
              if (!thrownFailure) {
                mergeLastRaw = rollupRawOf(status);
                mergeLastStderr = rollupStderrOf(status);
              }
              log(`[sdw-ship-pr] Waiting for merge checks: elapsed ${Date.now() - settleStartedAt}ms; attempt ${mergeMalformedPolls}; malformed/empty check rollup (merge settle timeout ${mergeSettleTimeoutMs}ms).`);
              if (mergeMalformedPolls >= MAX_MERGE_MALFORMED_POLLS) {
                mergeRollupError = `Malformed or empty check rollup after ${mergeMalformedPolls} poll attempt(s) (bounded retries exhausted): ${mergeLastFailure}; raw output: ${mergeLastRaw || '<empty>'}; stderr: ${mergeLastStderr || '<none>'}`;
                break;
              }
            } else {
              mergeMalformedPolls = 0;
              if (checksTerminal(status)) {
                settled = true;
                break;
              }
            }
            if (Date.now() - settleStartedAt + mergePollIntervalMs > mergeSettleTimeoutMs) break;
            await sleepWithProgress(mergePollIntervalMs, settleStartedAt, mergePollIntervalMs, 'Waiting for merge checks');
          }
          if (!mergeRollupError && mergeMalformedPolls > 0 && mergeLastFailure) {
            mergeRollupError = `Malformed or empty check rollup after ${mergeMalformedPolls} poll attempt(s) (bounded retries exhausted): ${mergeLastFailure}; raw output: ${mergeLastRaw || '<empty>'}; stderr: ${mergeLastStderr || '<none>'}`;
          }
          report.merge.settled = settled && !mergeRollupError;
          if (mergeRollupError) {
            report.merge.attempted = false;
            report.merge.ok = false;
            report.merge.status = 'awaiting_merge';
            report.merge.error = mergeRollupError;
            report.merge.rollupError = mergeRollupError;
            warn(`[sdw-ship-pr] Merge for PR #${mergePrNumber} is awaiting_merge: ${mergeRollupError}`);
          } else if (!settled && !isGitHubProvider) {
            // No auto-merge equivalent to queue behind unsettled checks: never
            // issue a plain complete while required checks are still running.
            report.merge.attempted = false;
            report.merge.ok = false;
            report.merge.status = 'awaiting_merge';
            report.merge.error = `required checks did not settle within ${mergeSettleTimeoutMs}ms`;
            warn(`[sdw-ship-pr] Merge for PR #${mergePrNumber} is awaiting_merge: ${report.merge.error}.`);
          } else {
            report.merge.attempted = true;
            // Spec 00117 AC3: with cleanup enabled, the provider deletes the
            // remote head branch at merge time; protected heads never carry
            // the flag. With the option false/absent this is byte-identical
            // to today (AC2): the provider appends no delete flag.
            const cleanupProtectedRefs = [base, branching && branching.workBranch, branching && branching.integrationBranch];
            const wantDeleteBranch = autoCleanUpEnabled && !isProtectedBranchRef(head, cleanupProtectedRefs);
            const mergeResult = await mergeProvider.mergePullRequest({
              prNumber: mergePrNumber,
              ...(isGitHubProvider ? { auto: true, deleteBranch: wantDeleteBranch } : { deleteSourceBranch: wantDeleteBranch })
            });
            let observedMerged = false;
            if (mergeProvider && typeof mergeProvider.isPullRequestMerged === 'function') {
              try {
                observedMerged = Boolean(await mergeProvider.isPullRequestMerged(mergePrNumber));
              } catch (observeErr) {
                observedMerged = false;
              }
            }
            report.merge.result = mergeResult;
            if (observedMerged) {
              mergeDeletedRemoteBranch = wantDeleteBranch;
              report.merge.ok = true;
              report.merge.status = 'merged';
              log(`[sdw-ship-pr] Merge observed MERGED for PR #${mergePrNumber}.`);
            } else {
              report.merge.ok = false;
              report.merge.status = 'awaiting_merge';
              report.merge.error = settled
                ? `merge for PR #${mergePrNumber} was accepted but the MERGED state was not observed`
                : `required checks did not settle within ${mergeSettleTimeoutMs}ms and the MERGED state was not observed`;
              warn(`[sdw-ship-pr] Merge for PR #${mergePrNumber} is awaiting_merge: ${report.merge.error}.`);
            }
          }
        } catch (mergeErr) {
          report.merge.ok = false;
          report.merge.status = 'awaiting_merge';
          report.merge.error = mergeErr.message;
          warn(`[sdw-ship-pr] Merge attempt for PR #${mergePrNumber} did not complete (${mergeErr.message}); recorded as awaiting_merge.`);
        }
        report.merge.durationMs = Date.now() - mergeStartedAt;
      }

      if (report.merge.reason) {
        log(`[sdw-ship-pr] Merge skipped: ${report.merge.reason}.`);
      }
      if (report.merge.status === 'awaiting_merge') {
        report.shipStatus = 'awaiting_merge';
        report.success = false;
      }
    }

    // Step 4.6: Post-merge work-lane synchronization (spec 00040 AC12/AC13).
    // Runs only after the pull request is observed as MERGED, not merely after
    // the merge command was accepted, and never changes the delivery result.
    // The sync is driven by the observed pull-request state, not by whether this
    // run issued the merge: a maintainer merging later still closes the loop.
    const mergeAccepted = Boolean(report.merge && report.merge.ok === true);
    const syncEnabled = Boolean(branching && branching.syncWorkBranchAfterMerge);
    const prNumberForSync = report.pullRequest && report.pullRequest.number;
    // The observer is not gated on branch sync: a maintainer merge observed
    // on a later run must discharge issue closure (Step 4.7) even when
    // post-merge sync is disabled. It only supplies the merged observation;
    // the sync below still runs solely when sync is enabled.
    let observedMerged = mergeAccepted;
    if (!mergeAccepted && !dryRun && prNumberForSync && scmProviderName !== 'none') {
      try {
        const mergeObserver = providerEarly || (scmContract && scmContract.createScmProvider
          ? scmContract.createScmProvider(scmProviderName, { executor })
          : null);
        if (mergeObserver && typeof mergeObserver.isPullRequestMerged === 'function') {
          observedMerged = Boolean(await mergeObserver.isPullRequestMerged(prNumberForSync));
        }
      } catch (observerErr) {
        observedMerged = false;
      }
    }
    const prMerged = dryRun ? mergeAccepted : observedMerged;
    if (!prMerged && syncEnabled) {
      report.branchingSync = {
        status: 'skipped',
        reason: 'pull request not observed as MERGED',
        integrationBranch: integrationBranch || base,
        workBranch: branching.workBranch || null,
        at: new Date().toISOString()
      };
      log('[Branch Sync] skipped: the pull request is not MERGED yet.');
    }
    if (prMerged && syncEnabled) {
      report.branchingSync = syncWorkBranchAfterMerge({
        executor,
        branching,
        integrationBranch: integrationBranch || base,
        dryRun
      });
      if (report.branchingSync.status === 'synced') {
        let syncSha = '';
        try { syncSha = String(executor('git rev-parse --short HEAD') || '').trim(); } catch (e) {}
        log(`[Branch Sync] ${branching.strategy}: fast-forwarded ${report.branchingSync.workBranch} to ${report.branchingSync.integrationBranch}${syncSha ? ` at ${syncSha}` : ''}.`);
      } else if (report.branchingSync.status === 'blocked') {
        warn(`[Branch Sync] blocked: ${report.branchingSync.reason}`);
      }
    }

    // Step 4.65: Post-merge feature-branch cleanup (spec 00117 AC3). Runs
    // only when the option is enabled and the PR was observed MERGED plus
    // the branch sync above succeeded (or sync is disabled and the cleanup
    // step performs its own fetch first). With the option false or absent
    // nothing is recorded or deleted here: behavior is identical to today
    // (AC2). Cleanup failure warns on the outcome, never fails delivery.
    if (autoCleanUpEnabled) {
      let branchCleanup;
      if (prMerged || dryRun) {
        branchCleanup = cleanupFeatureBranchAfterMerge({
          executor,
          head,
          base,
          branching,
          integrationBranch: integrationBranch || base,
          syncEnabled,
          syncStatus: report.branchingSync ? report.branchingSync.status : null,
          mergeDeletedRemote: mergeDeletedRemoteBranch,
          dryRun
        });
      } else {
        branchCleanup = {
          enabled: true,
          remoteDeleted: false,
          localDeleted: false,
          skippedReason: 'pull request not observed as MERGED'
        };
      }
      if (branchCleanup.skippedReason && branchCleanup.skippedReason !== 'dry-run') {
        warn(`[Branch Cleanup] ${branchCleanup.skippedReason}`);
      }
      report.branchCleanup = branchCleanup;
      if (report.merge) report.merge.branchCleanup = branchCleanup;
    }

    // Step 4.7: Source-issue closure on observed MERGED (spec 00109).
    // Discharge uses only observations already made above: this run's own
    // --merge observation (mergeAccepted) or the merge observer's read of a
    // later maintainer merge (prMerged), independent of branch sync being
    // enabled. A closure failure is recorded on
    // the report and never rewrites the landed delivery.
    if (report.pullRequest && report.pullRequest.number !== null && report.pullRequest.number !== undefined && String(report.pullRequest.number).trim() !== '') {
      const rawPrNumber = report.pullRequest.number;
      const closurePrNumber = /^\d+$/.test(String(rawPrNumber).trim()) ? Number(String(rawPrNumber).trim()) : rawPrNumber;
      report.issueClosure = await reconcileIssueClosure({
        issueLink,
        scmProviderName,
        prNumber: closurePrNumber,
        prUrl: report.pullRequest.url || null,
        dryRun,
        merged: Boolean(mergeAccepted || prMerged),
        provider: null,
        createProvider: (name) => (scmContract && typeof scmContract.createScmProvider === 'function' && name)
          ? scmContract.createScmProvider(name, { executor })
          : null
      });
    }

    // Step 5: State Persistence (never in dry-run: AC13 forbids writing run state).
    persistShipState();

    return report;
  } catch (err) {
    report.success = false;
    report.shipStatus = 'failed';
    report.error = err.message;
    // Expose the partial report (including the merge audit record) to callers.
    err.report = report;

    if (options.runId && !dryRun) {
      const stateFilePath = locateStateFile(projectRoot, options.runId, specSlug, config);
      if (stateFilePath && fs.existsSync(stateFilePath)) {
        try {
          const stateData = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
          if (!stateData.errors) stateData.errors = [];
          stateData.status = 'failed';
          stateData.steps = stateData.steps || {};
          stateData.steps[8] = {
            ...(stateData.steps[8] || {}),
            step: 8,
            name: 'pr_preparation',
            status: 'failed',
            error: err.message
          };
          stateData.errors.push({
            step: 8,
            timestamp: new Date().toISOString(),
            error: err.message,
            stepFailure: true
          });
          fs.writeFileSync(stateFilePath, JSON.stringify(stateData, null, 2), 'utf8');
        } catch (e) {}
      }
    }

    throw err;
  }
}

/**
 * Renders a review-thread report with every comment printed in full.
 * A review thread is the specification of a defect, so the report keeps each
 * body verbatim (line breaks included) and separates consecutive comments and
 * consecutive threads instead of narrowing the thread to its first comment.
 */
function formatThreadsReport(result, prNumber) {
  const threads = result && Array.isArray(result.threads) ? result.threads : [];
  const activeCount = result && Number.isInteger(result.activeCount)
    ? result.activeCount
    : threads.filter(t => !t.isResolved).length;
  const totalCount = result && Number.isInteger(result.totalCount)
    ? result.totalCount
    : threads.length;

  const sections = threads.map(thread => {
    const status = thread.isResolved ? 'RESOLVED' : 'ACTIVE';
    const location = thread.path ? ` [${thread.path}:${thread.line || 1}]` : '';
    const comments = Array.isArray(thread.comments) ? thread.comments : [];
    const lines = [`  - [${status}] Thread ${thread.id}${location} · ${comments.length} comment(s)`];
    if (comments.length === 0) {
      lines.push('    (no comments)');
      return lines.join('\n');
    }
    comments.forEach((comment, index) => {
      const author = comment.author || 'unknown';
      const createdAt = comment.createdAt || 'unknown';
      lines.push('');
      lines.push(`    comment ${index + 1}/${comments.length} · ${author} · ${createdAt}`);
      lines.push(String(comment.body || ''));
    });
    return lines.join('\n');
  });

  const header = `[sdw-ship-pr] PR #${prNumber} Review Threads (${activeCount} active, ${totalCount} total):`;
  return [header, ...sections].join('\n\n');
}

/**
 * Lists review threads for a pull request
 */
async function cmdListThreads(options, customExecutor) {
  const projectRoot = options.projectRoot || process.cwd();
  const config = loadConfig(projectRoot);
  const prNumber = options.pr || options.prNumber;
  if (!prNumber) {
    throw new Error('--pr <prNumber> is required for list-threads.');
  }
  const providerName = options.provider || config.scmProvider || 'github';
  const provider = (scmContract && scmContract.createScmProvider)
    ? scmContract.createScmProvider(providerName, { cwd: projectRoot, executor: customExecutor })
    : null;
  if (!provider) {
    throw new Error(`SCM provider contract is not available for provider: ${providerName}`);
  }
  return await provider.listReviewThreads(prNumber);
}

/**
 * Resolves a review thread on a pull request with an explanatory comment
 */
async function cmdResolveThread(options, customExecutor) {
  const projectRoot = options.projectRoot || process.cwd();
  const config = loadConfig(projectRoot);
  const prNumber = options.pr || options.prNumber;
  const threadId = options.threadId || options.thread;
  const comment = options.comment;
  if (!prNumber) throw new Error('--pr <prNumber> is required for resolve-thread.');
  if (!threadId) throw new Error('--thread <threadId> is required for resolve-thread.');
  if (scmContract && scmContract.assertResolutionComment) {
    scmContract.assertResolutionComment(comment);
  } else {
    const normalized = String(comment || '')
      .replace(/<!--\s*resolution-reply\s*-->/gi, '')
      .replace(/^[\s`'"]+|[\s`'"]+$/g, '')
      .trim();
    if (!normalized || /^[0-9a-f]{4,64}$/i.test(normalized)) {
      throw new Error('A resolution comment must explain the fix and cannot be empty or a bare commit hash.');
    }
  }

  const providerName = options.provider || config.scmProvider || 'github';
  const provider = (scmContract && scmContract.createScmProvider)
    ? scmContract.createScmProvider(providerName, { cwd: projectRoot, executor: customExecutor })
    : null;
  if (!provider) {
    throw new Error(`SCM provider contract is not available for provider: ${providerName}`);
  }

  // Format comment with resolution reply marker if not already present
  const formattedComment = comment.includes('<!-- resolution-reply -->')
    ? comment
    : `<!-- resolution-reply -->\n${comment}`;

  return await provider.resolveReviewThread({
    prNumber,
    threadId,
    commentId: options.commentId || null,
    comment: formattedComment,
    model: resolveResolutionModel(config, options.model, 'ship'),
    dryRun: Boolean(options.dryRun)
  });
}

/**
 * Checks CI check runs and review status for a pull request
 */
async function cmdCheckStatus(options, customExecutor) {
  const projectRoot = options.projectRoot || process.cwd();
  const config = loadConfig(projectRoot);
  const prNumber = options.pr || options.prNumber;
  if (!prNumber) throw new Error('--pr <prNumber> is required for check-status.');

  const providerName = options.provider || config.scmProvider || 'github';
  const provider = (scmContract && scmContract.createScmProvider)
    ? scmContract.createScmProvider(providerName, { cwd: projectRoot, executor: customExecutor })
    : null;
  if (!provider) {
    throw new Error(`SCM provider contract is not available for provider: ${providerName}`);
  }
  return await provider.checkPrStatus(prNumber);
}

/**
 * Plans the dirty-worktree commit: lists the candidates plus the files the
 * current run actually produced, so the host agent (LLM) can decide which
 * changes belong to this session before ship-pr stages anything.
 */
function cmdDirtyPlan(options = {}) {
  const projectRoot = options.projectRoot || process.cwd();
  const config = loadConfig(projectRoot);
  let status = '';
  try {
    status = String(execSync('git status --porcelain -uall', {
      cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
    }) || '');
  } catch (e) {
    status = '';
  }
  const runFiles = collectRunFiles(projectRoot, options, config);
  const selection = selectDirtyFiles(status, { runFiles });
  let statePath = null;
  try {
    statePath = locateStateFile(projectRoot, options.runId, options.spec || options.specSlug, config);
  } catch (e) {
    statePath = null;
  }
  return {
    projectRoot,
    runId: options.runId || null,
    specSlug: options.spec || options.specSlug || null,
    statePath,
    mode: selection.mode,
    runFiles,
    candidates: selection.entries,
    suggested: selection.selected.map(entry => entry.path),
    excluded: selection.excluded.map(entry => entry.path),
    instructions: 'Review every candidate against the current session tasks, prompts, and dependencies; write the approved project-relative paths as a JSON array to .sdw/state/<runId>/dirty-files.json, then run sdw-ship-pr with --dirty-files <path>.'
  };
}

// CLI Execution entrypoint
if (require.main === module) {
  const args = process.argv.slice(2);
  const options = parseArgs(args);

  if (options.subcommand === 'dirty-plan') {
    process.stdout.write(JSON.stringify(cmdDirtyPlan(options), null, 2) + '\n');
    process.exit(0);
  }

  let runnerPromise;
  if (options.subcommand === 'list-threads') {
    runnerPromise = cmdListThreads(options);
  } else if (options.subcommand === 'resolve-thread') {
    runnerPromise = cmdResolveThread(options);
  } else if (options.subcommand === 'check-status') {
    runnerPromise = cmdCheckStatus(options);
  } else {
    runnerPromise = runShipPr(options);
  }

  runnerPromise
    .then(result => {
      const hasActivePr = Boolean(result && result.pullRequest && (result.pullRequest.url || result.pullRequest.number));
      const rollupFailed = Boolean(result && result.reviewConvergence && result.reviewConvergence.rollupError);
      const ok = (options.subcommand === 'check-status'
        ? Boolean(result && result.allPassed === true)
        : Boolean(result && (result.success !== false || (hasActivePr && result.shipStatus === 'review_pending')) && result.resolved !== false)) && !rollupFailed;
      if (options.subcommand === 'list-threads') {
        // The full-thread report can be large; exit from the write callback so a
        // piped stdout is flushed before the process ends.
        const output = options.json
          ? `${JSON.stringify(result, null, 2)}\n`
          : `\n${formatThreadsReport(result, options.pr)}\n`;
        process.stdout.write(output, () => process.exit(ok ? 0 : 1));
        return;
      }
      if (options.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      } else if (options.subcommand === 'resolve-thread') {
        console.log(`\n[sdw-ship-pr] Resolved thread ${options.threadId} on PR #${options.pr}:`);
        console.log(`  Status: ${result.resolved ? 'Resolved' : 'Pending'}`);
      } else if (options.subcommand === 'check-status') {
        console.log(`\n[sdw-ship-pr] PR #${options.pr} Status:`);
        console.log(`  All passed: ${result.allPassed}`);
        console.log(`  State:      ${result.state}`);
      } else {
        console.log('\n[sdw-ship-pr] Delivery Complete:');
        console.log(`  Status:       ${result.shipStatus}`);
        console.log(`  Head:         ${result.head}`);
        console.log(`  Base:         ${result.base}`);
        console.log(`  SCM Provider: ${result.scmProvider}`);
        if (result.pullRequest && result.pullRequest.url) {
          console.log(`  PR URL:       ${result.pullRequest.url}`);
        }
      }
      process.exit(ok ? 0 : 1);
    })
    .catch(err => {
      console.error(`\n[sdw-ship-pr] Error: ${err.message}`);
      if (options.json) {
        // AC8: the failure report keeps the resolved `issueLink`; only failures
        // raised before a report exists fall back to the bare error payload.
        const failureReport = err.report && typeof err.report === 'object'
          ? { ...err.report, success: false, error: err.message }
          : { success: false, error: err.message };
        process.stdout.write(JSON.stringify(failureReport, null, 2) + '\n');
      }
      process.exit(1);
    });
}

module.exports = {
  runShipPr,
  parseArgs,
  resolveResolutionModel,
  loadConfig,
  locateStateFile,
  resolveShipPrLogPath,
  resolvePrePrDiscovery,
  discoverPrepareObligations,
  evaluateRunStateGate,
  cmdListThreads,
  formatThreadsReport,
  cmdResolveThread,
  cmdCheckStatus,
  listBranchCommits,
  listBranchFiles,
  getSpecTitle,
  readSpecDeliverySummary,
  resolveIssueLink,
  stripClosingKeywordLines,
  appendClosingKeyword,
  buildPrTitle,
  buildPrBody,
  isTurboRunState,
  stepSkippedWithReason,
  TURBO_DISCLOSURE,
  buildDefaultFixerCommand,
  syncWorkBranchAfterMerge,
  cleanupFeatureBranchAfterMerge,
  isProtectedBranchRef,
  resolveAutoCleanUpFeatureBranches,
  selectDirtyFiles,
  commitDirtyWorktree,
  collectRunFiles,
  constitutionDeliveryFiles,
  reconcileStep8Memory,
  cmdDirtyPlan,
  GH_CHECK_BUCKETS,
  GH_PASS_BUCKETS,
  GH_FAIL_BUCKETS,
  GH_PENDING_BUCKETS,
  GH_TERMINAL_BUCKETS
};

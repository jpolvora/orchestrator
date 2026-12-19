'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const {
  ScmProvider,
  assertSafeRef,
  assertResolutionComment,
  extractAcceptanceCriteria,
  cliFailure,
  validateCloseIssueInput
} = require('./base.cjs');

// Spec 00080: the item URL carries the repository that owns the issue, so the
// import persists `owner/repo` and the closing reference can qualify it.
function repoFromIssueUrl(url) {
  const match = String(url || '').match(/^https?:\/\/github\.com\/([^/]+)\/([^/?#]+)\/issues\/\d+/i);
  return match ? `${match[1]}/${match[2]}` : null;
}

// Spec 00137 AC1: the real `gh pr checks --json` bucket values, mapped
// explicitly. `pending` is the only non-terminal bucket; every other bucket
// is terminal (pass/skipping do not fail, fail/cancel fail).
const GH_CHECK_BUCKET_CLASS = new Map([
  ['pass', 'passed'],
  ['fail', 'failed'],
  ['pending', 'pending'],
  ['skipping', 'passed'],
  ['cancel', 'failed']
]);
const GH_TERMINAL_BUCKETS = new Set(['pass', 'fail', 'skipping', 'cancel']);
// Legacy values synthesized by the statusCheckRollup / plain-text fallbacks
// (spec 00128) or carried as a state instead of a bucket.
const GH_KNOWN_CHECK_VALUES = new Set([
  ...GH_CHECK_BUCKET_CLASS.keys(),
  'passed', 'success', 'successful', 'succeeded', 'neutral', 'skipped',
  'approved', 'notapplicable', 'failure', 'failed', 'cancelled',
  'timed_out', 'action_required', 'startup_failure', 'rejected', 'broken', 'stale',
  'in_progress', 'queued', 'waiting', 'running', 'requested', 'expected', 'error'
]);

class GitHubProvider extends ScmProvider {
  async fetchWorkItem(itemId, options = {}) {
    if (!itemId || !/^\d+$/.test(String(itemId).trim())) {
      throw new Error(`Item identifier must be a valid numeric ID for GitHub fetchWorkItem: ${itemId}`);
    }
    // Cross-repository reads qualify with --repo like closeIssue; validate
    // the coordinate with the shared contract so it never reaches the shell.
    const { repo } = validateCloseIssueInput({ issueId: itemId, repo: options && options.repo });

    try {
      const safeId = String(itemId).trim();
      const repoArg = repo ? ` --repo ${repo}` : '';
      const cmd = `gh issue view ${safeId}${repoArg} --json number,title,body,url,state,labels`;
      const stdout = this.executor(cmd);
      const data = JSON.parse(stdout);

      const body = data.body || '';
      const acceptanceCriteria = extractAcceptanceCriteria(body);
      const labels = Array.isArray(data.labels) ? data.labels.map(l => (typeof l === 'string' ? l : l.name)) : [];
      const url = data.url || `https://github.com/issues/${safeId}`;

      return {
        id: String(data.number || safeId),
        title: data.title || '',
        description: body,
        acceptanceCriteria,
        source: 'github',
        repo: repoFromIssueUrl(url),
        url,
        state: (data.state || 'open').toLowerCase(),
        tags: labels
      };
    } catch (err) {
      const errMsg = err.stderr ? err.stderr.toString().trim() : err.message;
      throw new Error(`GitHub SCM Provider failed to retrieve issue #${itemId}: ${errMsg}`);
    }
  }

  // CR-001: this provider can run a complete title-scoped, all-states search
  // server-side, so an empty result proves a title is absent (see
  // recoverRemoteIssueByTitle in spec_creator.cjs).
  supportsTitleScopedQuery() {
    return true;
  }

  async queryWorkItems(query = {}) {
    try {
      const rawTitle = typeof query.title === 'string' ? query.title.trim() : '';
      const explicitSearch = typeof query.search === 'string' && query.search.trim() ? query.search.trim() : '';
      const titleScoped = Boolean(rawTitle || explicitSearch || query.titleScoped);
      const stateMatch = query.state ? String(query.state).toLowerCase().match(/^(open|closed|all)$/) : null;
      let stateValue = stateMatch ? stateMatch[1] : '';
      if (titleScoped && !stateValue) stateValue = 'all';
      const stateFlag = stateValue ? `--state ${stateValue}` : '';
      const limit = query.limit && /^\d+$/.test(String(query.limit)) ? query.limit : 20;
      const limitFlag = `--limit ${limit}`;
      const quote = (value) => `"${String(value).replace(/(["\\$`])/g, '\\$1')}"`;
      let searchFlag = '';
      if (explicitSearch) {
        searchFlag = `--search ${quote(explicitSearch)}`;
      } else if (rawTitle) {
        searchFlag = `--search ${quote(`in:title "${rawTitle}"`)}`;
      }
      const cmd = `gh issue list ${searchFlag} ${stateFlag} ${limitFlag} --json number,title,body,url,state,labels`.trim().replace(/\s{2,}/g, ' ');
      const stdout = this.executor(cmd);
      const items = JSON.parse(stdout);

      return items.map(data => {
        const body = data.body || '';
        return {
          id: String(data.number),
          title: data.title || '',
          description: body,
          acceptanceCriteria: extractAcceptanceCriteria(body),
          source: 'github',
          repo: repoFromIssueUrl(data.url),
          url: data.url || '',
          state: (data.state || 'open').toLowerCase(),
          tags: Array.isArray(data.labels) ? data.labels.map(l => (typeof l === 'string' ? l : l.name)) : []
        };
      });
    } catch (err) {
      const errMsg = err.stderr ? err.stderr.toString().trim() : err.message;
      throw new Error(`GitHub SCM Provider failed to query issues: ${errMsg}`);
    }
  }

  async createWorkItem(options = {}) {
    const { title, body = '', label, labels, repo } = options;
    if (!title) {
      throw new Error('title is required for GitHub createWorkItem.');
    }
    if (repo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repo))) {
      throw new Error(`repo must be in owner/repo form for GitHub createWorkItem: ${repo}`);
    }
    const labelValues = [
      ...(label ? [label] : []),
      ...(Array.isArray(labels) ? labels : [])
    ].map((value) => String(value).trim()).filter(Boolean);
    const quote = (value) => `"${String(value).replace(/(["\\$`])/g, '\\$1')}"`;

    let tempBodyFile = null;
    try {
      const tmpDir = os.tmpdir();
      tempBodyFile = path.join(tmpDir, `sdw-issue-body-${Date.now()}-${Math.random().toString(36).slice(2)}.md`);
      fs.writeFileSync(tempBodyFile, body || '', 'utf8');
      const parts = [
        'gh issue create',
        `--title ${quote(title)}`,
        `--body-file "${tempBodyFile.replace(/\\/g, '/')}"`
      ];
      if (repo) parts.push(`--repo ${repo}`);
      for (const labelValue of labelValues) {
        parts.push(`--label ${quote(labelValue)}`);
      }
      const stdout = String(this.executor(parts.join(' ')) || '');
      const urlMatch = stdout.match(/https?:\/\/\S+/);
      const url = urlMatch ? urlMatch[0] : stdout.trim().split(/\s+/).filter(Boolean)[0] || '';
      const idMatch = url.match(/\/issues\/(\d+)/) || stdout.match(/\/issues\/(\d+)/);
      return {
        id: idMatch ? idMatch[1] : '',
        title,
        url,
        state: 'open'
      };
    } catch (err) {
      throw cliFailure('GitHub createWorkItem', err);
    } finally {
      if (tempBodyFile && fs.existsSync(tempBodyFile)) {
        try { fs.unlinkSync(tempBodyFile); } catch (e) {}
      }
    }
  }

  async findActivePullRequest(options = {}) {
    const { head, base } = options;
    if (!head) throw new Error('head branch is required for GitHub findActivePullRequest.');
    assertSafeRef(head, 'head');
    if (base) assertSafeRef(base, 'base');

    const baseFlag = base ? `--base "${base}"` : '';
    const checkCmd = `gh pr list --head "${head}" ${baseFlag} --state open --json number,url,title,headRefName,baseRefName`;
    const stdout = this.executor(checkCmd);
    const existing = JSON.parse(stdout || '[]');
    if (Array.isArray(existing) && existing.length > 0) {
      const pr = existing[0];
      return {
        number: String(pr.number),
        url: pr.url,
        head: pr.headRefName || head,
        base: pr.baseRefName || (base || 'main'),
        title: pr.title || '',
        state: 'open'
      };
    }
    return null;
  }

  // Spec 00180: all-states lookup so ship-pr can observe an already-MERGED PR
  // before its pre-PR gates. findActivePullRequest stays open-only for reuse.
  async findMergedPullRequest(options = {}) {
    const { head, base } = options;
    if (!head) throw new Error('head branch is required for GitHub findMergedPullRequest.');
    assertSafeRef(head, 'head');
    if (base) assertSafeRef(base, 'base');

    const baseFlag = base ? `--base "${base}"` : '';
    const checkCmd = `gh pr list --head "${head}" ${baseFlag} --state all --json number,url,title,headRefName,baseRefName,state,mergedAt,headRefOid`;
    let existing;
    try {
      existing = JSON.parse(this.executor(checkCmd) || '[]');
    } catch (e) {
      return null;
    }
    if (!Array.isArray(existing)) return null;
    const matches = existing.filter((row) => {
      if (!row || typeof row !== 'object') return false;
      if (row.headRefName && row.headRefName !== head) return false;
      if (base && row.baseRefName && row.baseRefName !== base) return false;
      return String(row.state || '').toUpperCase() === 'MERGED'
        || Boolean(row.mergedAt) || row.merged === true || row.prMerged === true;
    });
    if (matches.length === 0) return null;
    // Spec 00193 AC4: reused head/base pairs carry several historical merges
    // (e.g. every develop -> master release). Select the newest by mergedAt,
    // not the first array entry, so the observation describes the latest merge.
    const mergeTime = (value) => {
      const ms = Date.parse(value || '');
      return Number.isFinite(ms) ? ms : 0;
    };
    const pr = matches.reduce((latest, row) =>
      mergeTime(row.mergedAt) > mergeTime(latest.mergedAt) ? row : latest);
    return {
      number: String(pr.number),
      url: pr.url || '',
      head: pr.headRefName || head,
      base: pr.baseRefName || (base || 'main'),
      title: pr.title || '',
      state: 'MERGED',
      mergedAt: pr.mergedAt || null,
      headRefOid: pr.headRefOid || null
    };
  }

  async createPullRequest(options = {}) {
    const { title, body = '', head, base, draft = false, dryRun = false } = options;
    if (!title || !head) {
      throw new Error('title and head branch are required for GitHub createPullRequest.');
    }
    assertSafeRef(head, 'head');
    if (base) assertSafeRef(base, 'base');

    try {
      const activePr = await this.findActivePullRequest({ head, base });
      if (activePr) {
        return {
          number: activePr.number,
          url: activePr.url,
          head: activePr.head,
          base: activePr.base,
          title: activePr.title || title,
          reused: true,
          dryRun: Boolean(dryRun)
        };
      }
    } catch (err) {
      if (!dryRun) {
        throw new Error(`Unable to verify existing pull request before creation: ${err.message}`);
      }
    }

    if (dryRun) {
      return {
        number: null,
        url: null,
        head,
        base: base || 'main',
        title,
        body,
        reused: false,
        dryRun: true,
        command: `gh pr create --head "${head}" ${base ? `--base "${base}"` : ''} --title "${title}"`
      };
    }

    let tempBodyFile = null;
    try {
      let bodyArg = '';
      if (body) {
        const tmpDir = os.tmpdir();
        tempBodyFile = path.join(tmpDir, `sdw-pr-body-${Date.now()}-${Math.random().toString(36).slice(2)}.md`);
        fs.writeFileSync(tempBodyFile, body, 'utf8');
        bodyArg = `--body-file "${tempBodyFile.replace(/\\/g, '/')}"`;
      }
      const baseArg = base ? `--base "${base}"` : '';
      const draftArg = draft ? '--draft' : '';
      const cleanTitle = title.replace(/["`$\\]/g, '\\$&');
      const cmd = `gh pr create --head "${head}" ${baseArg} --title "${cleanTitle}" ${bodyArg} ${draftArg}`.trim().replace(/\s+/g, ' ');
      const prUrl = this.executor(cmd).trim();

      const numMatch = prUrl.match(/\/pull\/(\d+)/);
      const prNumber = numMatch ? numMatch[1] : null;

      return {
        number: prNumber ? String(prNumber) : null,
        url: prUrl,
        head,
        base: base || 'main',
        title,
        reused: false,
        dryRun: false
      };
    } catch (err) {
      const errMsg = err.stderr ? err.stderr.toString().trim() : err.message;
      const alreadyExistsMatch = errMsg.match(/already exists:\s*(https:\/\/[^\s]+)/i);
      if (alreadyExistsMatch) {
        const existingUrl = alreadyExistsMatch[1];
        const numMatch = existingUrl.match(/\/pull\/(\d+)/);
        return {
          number: numMatch ? String(numMatch[1]) : null,
          url: existingUrl,
          head,
          base: base || 'main',
          title,
          reused: true,
          dryRun: false
        };
      }
      throw new Error(`GitHub SCM Provider failed to create PR: ${errMsg}`);
    } finally {
      if (tempBodyFile && fs.existsSync(tempBodyFile)) {
        try { fs.unlinkSync(tempBodyFile); } catch (e) {}
      }
    }
  }

  async updatePullRequest(options = {}) {
    const { prNumber, title, body, appendBody = true, dryRun = false } = options;
    if (!prNumber) {
      throw new Error('prNumber is required for GitHub updatePullRequest.');
    }

    if (dryRun) {
      return {
        number: String(prNumber),
        updated: true,
        dryRun: true
      };
    }

    let finalBody = body;
    if (appendBody && body) {
      try {
        const viewCmd = `gh pr view ${prNumber} --json body`;
        const viewOut = JSON.parse(this.executor(viewCmd) || '{}');
        const currentBody = viewOut.body || '';
        if (currentBody && !currentBody.includes(body.trim())) {
          finalBody = `${currentBody.trim()}\n\n---\n\n${body.trim()}`;
        } else if (currentBody) {
          finalBody = currentBody;
        }
      } catch (e) {
        throw new Error(`Failed to read existing pull request #${prNumber} description for append: ${e.message}`);
      }
    }

    let tempBodyFile = null;
    try {
      const payload = {};
      if (title) payload.title = title;
      if (finalBody) payload.body = finalBody;
      if (Object.keys(payload).length > 0) {
        const tmpDir = os.tmpdir();
        tempBodyFile = path.join(tmpDir, `sdw-pr-update-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
        fs.writeFileSync(tempBodyFile, JSON.stringify(payload), 'utf8');
        // REST pulls endpoint, not `gh pr edit`: the GraphQL updatePullRequest
        // behind `gh pr edit` is broken by the Projects-classic deprecation.
        this.executor(`gh api repos/:owner/:repo/pulls/${prNumber} -X PATCH --input "${tempBodyFile.replace(/\\/g, '/')}"`);
      }
      return {
        number: String(prNumber),
        updated: true,
        dryRun: false
      };
    } catch (err) {
      const errMsg = err.stderr ? err.stderr.toString().trim() : err.message;
      throw new Error(`GitHub SCM Provider failed to update PR: ${errMsg}`);
    } finally {
      if (tempBodyFile && fs.existsSync(tempBodyFile)) {
        try { fs.unlinkSync(tempBodyFile); } catch (e) {}
      }
    }
  }

  async checkPrStatus(prIdentifier) {
    if (!prIdentifier) {
      throw new Error('prIdentifier is required for GitHub checkPrStatus.');
    }
    // Spec 00137 AC3: raw stdout/stderr are captured on every path and never
    // suppressed; a malformed rollup carries both in its error.
    let rawStdout = '';
    let rawStderr = '';
    try {
      const cmd = `gh pr checks ${prIdentifier} --json name,state,bucket,link`;
      let stdout = '';
      try {
        stdout = this.executor(cmd);
        rawStdout = stdout == null ? '' : String(stdout);
      } catch (execErr) {
        // gh pr checks exits with 1 (failing) or 8 (pending), but still emits valid JSON on stdout.
        const output = execErr && execErr.stdout
          ? (typeof execErr.stdout === 'string' ? execErr.stdout : execErr.stdout.toString('utf8'))
          : '';
        const stderr = execErr && execErr.stderr
          ? (typeof execErr.stderr === 'string' ? execErr.stderr : execErr.stderr.toString('utf8'))
          : '';
        const message = execErr && execErr.message ? String(execErr.message) : '';
        rawStdout = output;
        rawStderr = stderr;
        if (output.trim()) {
          stdout = output;
        } else if (/unknown (shorthand )?flag/i.test(stderr) || /unknown (shorthand )?flag/i.test(message)) {
          // Older gh releases lack `pr checks --json`; statusCheckRollup carries the same data.
          const rollup = this.executor(`gh pr view ${prIdentifier} --json statusCheckRollup`);
          const parsed = JSON.parse(rollup || '{}');
          // CheckRun rows carry `status` (IN_PROGRESS/QUEUED/COMPLETED) plus an
          // empty `conclusion` while running; StatusContext rows carry `state`.
          // Map all three onto the gh bucket values so a still-running check is
          // `pending`, never the synthesized `unknown` the bounded wait rejects.
          const bucketOf = (c) => {
            if (!c || typeof c !== 'object') return 'unknown';
            const conclusion = String(c.conclusion || '').trim().toUpperCase();
            if (conclusion === 'SUCCESS') return 'pass';
            if (conclusion === 'FAILURE' || conclusion === 'TIMED_OUT' || conclusion === 'STARTUP_FAILURE' || conclusion === 'ACTION_REQUIRED' || conclusion === 'STALE') return 'fail';
            if (conclusion === 'CANCELLED') return 'cancel';
            if (conclusion === 'SKIPPED' || conclusion === 'NEUTRAL') return 'skipping';
            const running = String(c.status || c.state || '').trim().toUpperCase();
            if (running === 'IN_PROGRESS' || running === 'QUEUED' || running === 'PENDING' || running === 'WAITING' || running === 'EXPECTED' || running === 'REQUESTED') return 'pending';
            if (running === 'ACTION_REQUIRED' || running === 'TIMED_OUT' || running === 'STARTUP_FAILURE' || running === 'STALE') return 'fail';
            if (running === 'CANCELLED') return 'cancel';
            if (running === 'SKIPPED' || running === 'NEUTRAL') return 'skipping';
            if (running === 'SUCCESS') return 'pass';
            if (running === 'FAILURE' || running === 'ERROR') return 'fail';
            // COMPLETED with no conclusion carries no terminal verdict: return
            // 'unknown' so the bounded wait fails loud instead of pending forever.
            return 'unknown';
          };
          const mapped = (Array.isArray(parsed.statusCheckRollup) ? parsed.statusCheckRollup : []).map(c => {
            const row = c && typeof c === 'object' ? c : {};
            return {
              name: row.name || row.context || 'check',
              state: String(row.conclusion || row.state || row.status || 'unknown').toLowerCase(),
              bucket: bucketOf(row),
              link: row.detailsUrl || row.targetUrl || ''
            };
          });
          stdout = JSON.stringify(mapped);
          rawStdout = stdout;
        } else if (/no checks reported/i.test(stderr) || /no checks reported/i.test(message)) {
          // The branch has no check runs yet (for example between a push and workflow scheduling).
          stdout = '[]';
          rawStdout = stdout;
        } else {
          throw execErr;
        }
      }
      const rawOutput = stdout == null ? '' : String(stdout);
      if (!rawStdout) rawStdout = rawOutput;
      let checks = [];
      const rollupProblems = [];
      if (!rawOutput.trim()) {
        rollupProblems.push('empty check rollup output');
      } else {
        try {
          const parsed = JSON.parse(rawOutput);
          if (!Array.isArray(parsed)) {
            rollupProblems.push('check rollup is not a JSON array');
          } else {
            checks = parsed;
          }
        } catch (parseErr) {
          // Legacy plain-text fallback (older gh without `--json`): lines of
          // `<name> <state> ...` whose second token is a known check value.
          // Anything else is malformed and flagged below with the raw output.
          const lines = rawOutput.split('\n').filter(l => l.trim());
          checks = lines.map(line => {
            const parts = line.trim().split(/\s+/);
            return { name: parts[0] || 'check', state: parts[1] || 'unknown', bucket: parts[1] || 'unknown' };
          });
          if (checks.length === 0 || checks.some(c => !GH_KNOWN_CHECK_VALUES.has(String(c.bucket || '').toLowerCase()))) {
            rollupProblems.push(`malformed check rollup JSON: ${parseErr.message}`);
          }
        }
      }
      // Spec 00137 AC2/AC5: a bucket-missing or unknown-bucket row (the #205
      // projection that printed an empty bucket on every poll) is a malformed
      // rollup, never a pending check to wait on forever. A valid empty array
      // (`[]`, no checks associated yet) stays a plain empty snapshot; the
      // caller's bounded checks-start wait owns its retry budget.
      checks.forEach((c, index) => {
        if (!c || typeof c !== 'object' || Array.isArray(c)) {
          rollupProblems.push(`check ${index} is not an object`);
          return;
        }
        const bucket = String(c.bucket || '').trim().toLowerCase();
        if (!bucket) {
          rollupProblems.push(`check "${c.name || index}" is missing a bucket value`);
        } else if (!GH_KNOWN_CHECK_VALUES.has(bucket)) {
          rollupProblems.push(`check "${c.name || index}" has unknown bucket "${bucket}"`);
        }
      });
      const rollupMalformed = rollupProblems.length > 0;
      const failedStates = new Set([
        'fail',
        'failure',
        'cancelled',
        'cancel',
        'timed_out',
        'action_required',
        'startup_failure',
        'error',
        'stale'
      ]);
      // Only known terminal pass states count as passed (spec 00099): an
      // unknown/non-terminal state is pending, never a pass. Skipped and
      // neutral are terminal GitHub conclusions that do not fail a check.
      const passedStates = new Set([
        'pass',
        'passed',
        'success',
        'successful',
        'succeeded',
        'neutral',
        'skipped',
        'skipping',
        'approved',
        'notapplicable'
      ]);
      const checkState = c => String((c && typeof c === 'object' ? c.state : '') || '').trim().toLowerCase();
      const checkBucket = c => String((c && typeof c === 'object' ? c.bucket : '') || '').trim().toLowerCase();
      // AC1: a recognized gh bucket decides the class explicitly; legacy
      // fallback rows without a gh bucket fall back to their state value.
      const bucketClassOf = c => GH_CHECK_BUCKET_CLASS.get(checkBucket(c)) || null;
      const isFailedCheck = c => (bucketClassOf(c)
        ? bucketClassOf(c) === 'failed'
        : failedStates.has(checkState(c)) || failedStates.has(checkBucket(c)));
      const isPassedCheck = c => !isFailedCheck(c) && (bucketClassOf(c)
        ? bucketClassOf(c) === 'passed'
        : passedStates.has(checkState(c)) || passedStates.has(checkBucket(c)));

      // A cancelled check is not a passing check: count it as failed so allPassed cannot become true.
      const failedCount = checks.filter(isFailedCheck).length;
      const passedCount = checks.filter(isPassedCheck).length;
      const pendingCount = checks.length - failedCount - passedCount;
      const allPassed = !rollupMalformed && checks.length > 0 && pendingCount === 0 && failedCount === 0;

      const rollupError = rollupMalformed
        ? `Malformed or empty GitHub check rollup: ${rollupProblems.join('; ')}; raw output: ${rawOutput.trim() || '<empty>'}; stderr: ${String(rawStderr || '').trim() || '<none>'}`
        : null;

      return {
        checks,
        allPassed,
        pendingCount,
        failedCount,
        completed: !rollupMalformed && checks.length > 0 && pendingCount === 0,
        rollupMalformed,
        rollupError,
        rawOutput,
        stderr: rawStderr ? String(rawStderr) : null
      };
    } catch (err) {
      const failure = cliFailure('GitHub checkPrStatus', err);
      const attachedRaw = err && err.stdout
        ? (typeof err.stdout === 'string' ? err.stdout : err.stdout.toString('utf8'))
        : rawStdout;
      const attachedStderr = err && err.stderr
        ? (typeof err.stderr === 'string' ? err.stderr : err.stderr.toString('utf8'))
        : rawStderr;
      failure.rawOutput = attachedRaw || '';
      failure.stderr = attachedStderr || '';
      const extras = [];
      if (attachedRaw && String(attachedRaw).trim() && !failure.message.includes(String(attachedRaw).trim())) {
        extras.push(`raw output: ${String(attachedRaw).trim()}`);
      }
      if (attachedStderr && String(attachedStderr).trim() && !failure.message.includes(String(attachedStderr).trim())) {
        extras.push(`stderr: ${String(attachedStderr).trim()}`);
      }
      if (extras.length > 0) failure.message += `; ${extras.join('; ')}`;
      throw failure;
    }
  }

  // Native capability: `gh run watch <run-id> --exit-status` blocks until the
  // Actions run behind the PR checks finishes and reports the outcome. Probed
  // once from the CLI help so an older gh falls back to caller polling.
  supportsNativeWatch() {
    if (this._nativeWatchSupport !== undefined) return this._nativeWatchSupport;
    try {
      const help = String(this.executor('gh run watch --help') || '');
      this._nativeWatchSupport = help.includes('--exit-status') && help.includes('--interval');
    } catch (e) {
      this._nativeWatchSupport = false;
    }
    return this._nativeWatchSupport;
  }

  async watchPrChecks(prIdentifier, options = {}) {
    if (!prIdentifier) {
      throw new Error('prIdentifier is required for GitHub watchPrChecks.');
    }
    if (!this.supportsNativeWatch()) {
      throw new Error('GitHub CLI does not support native run watch.');
    }
    const seconds = Math.max(1, Number(options.intervalSeconds) || 10);
    const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : 600000;
    // Derive run ids from checkPrStatus: it already handles gh versions
    // without `pr checks --json` via the statusCheckRollup fallback, unlike
    // a direct `gh pr checks --json` call here (unsupported flag there made
    // association always fail and the caller burn rounds polling blindly).
    let checks = [];
    try {
      const status = await this.checkPrStatus(prIdentifier);
      // Spec 00137 AC3: a malformed rollup fails the watch loudly with its
      // raw output and stderr attached, never as a generic "no run yet".
      if (status && (status.rollupMalformed || status.rollupError)) {
        const malformed = new Error(String(status.rollupError || 'Malformed or empty GitHub check rollup'));
        malformed.rollupMalformed = true;
        malformed.rawOutput = status.rawOutput || '';
        malformed.stderr = status.stderr || '';
        throw malformed;
      }
      checks = status && Array.isArray(status.checks) ? status.checks : [];
    } catch (e) {
      if (e && (e.rollupMalformed || /malformed or empty/i.test(e.message || ''))) throw e;
      throw new Error('no Actions run is associated with the pull request checks yet');
    }
    const runIds = [];
    for (const check of Array.isArray(checks) ? checks : []) {
      const match = String(check.link || '').match(/\/actions\/runs\/(\d+)/);
      if (match && !runIds.includes(match[1])) runIds.push(match[1]);
    }
    if (runIds.length === 0) {
      throw new Error('no Actions run is associated with the pull request checks yet');
    }
    const watched = [];
    for (const runId of runIds) {
      try {
        // Bounded watch: a queued or never-started run must not hang the
        // caller forever; on timeout the caller re-reads PR state next round.
        this.executor(`gh run watch ${runId} --exit-status --interval ${seconds}`, { timeout: timeoutMs });
        watched.push({ runId, ok: true });
      } catch (watchErr) {
        const timedOut = watchErr && (watchErr.code === 'ETIMEDOUT' || (watchErr.killed && watchErr.signal === 'SIGTERM'));
        watched.push({
          runId,
          ok: false,
          reason: timedOut ? `watch timed out after ${timeoutMs}ms` : watchErr.message
        });
      }
    }
    return JSON.stringify(watched);
  }

  // Merge observation: a merge command that was only accepted (queue,
  // auto-merge pending, blocked by branch rules) must not be treated as merged.
  async isPullRequestMerged(prIdentifier) {
    if (!prIdentifier) return false;
    try {
      const state = String(this.executor(`gh pr view ${prIdentifier} --json state --jq .state`) || '').trim();
      return state.toUpperCase() === 'MERGED';
    } catch (e) {
      return false;
    }
  }

  async listReviewThreads(prIdentifier) {
    if (!prIdentifier) {
      throw new Error('prIdentifier is required for GitHub listReviewThreads.');
    }

    // Attempt GraphQL first for native threads and PRRT_ IDs
    try {
      const repoOut = this.executor('gh repo view --json owner,name');
      const repoData = JSON.parse(repoOut || '{}');
      const owner = repoData.owner ? (repoData.owner.login || repoData.owner) : null;
      const name = repoData.name;
      if (owner && name) {
        let tempGqlFile = null;
        try {
          const query = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 50) { nodes { id isResolved path line comments(first: 50) { nodes { id databaseId body author { login } createdAt } } } } } } }`;
          const payload = JSON.stringify({
            query,
            variables: {
              owner,
              name,
              number: Number(prIdentifier)
            }
          });
          const tmpDir = os.tmpdir();
          tempGqlFile = path.join(tmpDir, `sdw-gql-list-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
          fs.writeFileSync(tempGqlFile, payload, 'utf8');

          const stdout = this.executor(`gh api graphql --input "${tempGqlFile.replace(/\\/g, '/')}"`);
          const data = JSON.parse(stdout || '{}');
          const rawThreads = data.data && data.data.repository && data.data.repository.pullRequest && data.data.repository.pullRequest.reviewThreads && data.data.repository.pullRequest.reviewThreads.nodes;
          if (Array.isArray(rawThreads)) {
            const threads = rawThreads.map(t => {
              const comments = (t.comments && t.comments.nodes ? t.comments.nodes : []).map(c => ({
                id: String(c.id),
                databaseId: c.databaseId ? String(c.databaseId) : null,
                body: c.body || '',
                author: c.author ? c.author.login : 'unknown',
                createdAt: c.createdAt || ''
              }));
              // GitHub's isResolved is authoritative. A resolution reply marker does not
              // resolve the thread for branch protection, so it must not be treated as resolved.
              return {
                id: String(t.id),
                path: t.path,
                line: t.line,
                isResolved: Boolean(t.isResolved),
                comments
              };
            });
            return {
              threads,
              activeCount: threads.filter(t => !t.isResolved).length
            };
          }
        } finally {
          if (tempGqlFile && fs.existsSync(tempGqlFile)) {
            try { fs.unlinkSync(tempGqlFile); } catch (e) {}
          }
        }
      }
    } catch (gqlErr) {
      // Fallback to REST comments
    }

    try {
      const cmd = `gh api repos/:owner/:repo/pulls/${prIdentifier}/comments`;
      const stdout = this.executor(cmd);
      const comments = JSON.parse(stdout || '[]');
      
      const threadMap = new Map();
      for (const c of comments) {
        const threadId = c.in_reply_to_id ? String(c.in_reply_to_id) : String(c.id);
        if (!threadMap.has(threadId)) {
          threadMap.set(threadId, {
            id: threadId,
            path: c.path,
            line: c.line,
            isResolved: false,
            comments: []
          });
        }
        threadMap.get(threadId).comments.push({
          id: String(c.id),
          databaseId: String(c.id),
          body: c.body,
          author: c.user ? c.user.login : 'unknown',
          createdAt: c.created_at
        });
      }

      // REST comments do not expose review-thread resolution state. Keep them active so the
      // caller never reports convergence from a marker that branch protection does not honor.
      const threads = Array.from(threadMap.values());
      const activeCount = threads.filter(t => !t.isResolved).length;

      return {
        threads,
        activeCount
      };
    } catch (err) {
      throw cliFailure('GitHub listReviewThreads', err);
    }
  }

  async resolveReviewThread(options = {}) {
    const { prNumber, threadId, commentId, comment, model, dryRun = false } = options;
    assertResolutionComment(comment);

    if (dryRun) {
      return {
        resolved: true,
        dryRun: true,
        threadId: threadId || commentId,
        comment
      };
    }

    const note = model ? `${comment}\n\n---\nLLM model: ${model}` : comment;
    // Idempotent: cmdResolveThread already prefixes the marker, so only add it when absent.
    const bodyWithMarker = comment.includes('<!-- resolution-reply -->') ? note : `<!-- resolution-reply -->\n${note}`;

    try {
      if (threadId && String(threadId).startsWith('PRRT_')) {
        let tempGqlFile = null;
        try {
          const mutation = `mutation($threadId: ID!, $body: String!) { addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) { comment { id } } resolveReviewThread(input: { threadId: $threadId }) { thread { isResolved } } }`;
          const payload = JSON.stringify({
            query: mutation,
            variables: {
              threadId: String(threadId),
              body: bodyWithMarker
            }
          });
          const tmpDir = os.tmpdir();
          tempGqlFile = path.join(tmpDir, `sdw-gql-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
          fs.writeFileSync(tempGqlFile, payload, 'utf8');

          const stdout = this.executor(`gh api graphql --input "${tempGqlFile.replace(/\\/g, '/')}"`);
          let response = {};
          try {
            response = JSON.parse(stdout || '{}');
          } catch (parseErr) {
            throw new Error(`GitHub resolveReviewThread returned invalid JSON: ${parseErr.message}`);
          }
          if (Array.isArray(response.errors) && response.errors.length > 0) {
            const messages = response.errors.map(e => (e && e.message) || JSON.stringify(e)).join('; ');
            throw new Error(`GraphQL mutation failed: ${messages}`);
          }
          const confirmed = response.data
            && response.data.resolveReviewThread
            && response.data.resolveReviewThread.thread
            && response.data.resolveReviewThread.thread.isResolved === true;
          if (!confirmed) {
            throw new Error('GitHub resolveReviewThread mutation did not confirm resolution.');
          }
          return {
            resolved: true,
            dryRun: false,
            threadId,
            comment: bodyWithMarker
          };
        } finally {
          if (tempGqlFile && fs.existsSync(tempGqlFile)) {
            try { fs.unlinkSync(tempGqlFile); } catch (e) {}
          }
        }
      }

      const targetId = commentId || threadId;
      if (!targetId || !prNumber) {
        throw new Error('prNumber and either threadId or commentId are required to reply/resolve.');
      }
      if (!/^\d+$/.test(String(prNumber)) || !/^\d+$/.test(String(targetId))) {
        throw new Error('prNumber and commentId must be numeric for the GitHub REST reply endpoint.');
      }
      let replyFile = null;
      try {
        replyFile = path.join(os.tmpdir(), `sdw-rest-reply-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
        fs.writeFileSync(replyFile, JSON.stringify({ body: bodyWithMarker }), 'utf8');
        this.executor(`gh api repos/:owner/:repo/pulls/${prNumber}/comments/${targetId}/replies --input "${replyFile.replace(/\\/g, '/')}"`);
      } finally {
        if (replyFile && fs.existsSync(replyFile)) {
          try { fs.unlinkSync(replyFile); } catch (e) {}
        }
      }
      // A REST reply cannot resolve a GitHub review thread. Report the truth so the
      // convergence loop does not mark the PR as delivered while branch protection blocks it.
      return {
        resolved: false,
        dryRun: false,
        threadId: String(targetId),
        comment: bodyWithMarker,
        reason: 'GitHub REST replies cannot resolve a review thread; a PRRT_ thread id is required.'
      };
    } catch (err) {
      throw cliFailure('GitHub resolveReviewThread', err);
    }
  }

  /**
   * Merges a pull request with the GitHub CLI, optionally enabling GitHub
   * auto-merge (`auto: true` appends `--auto`). Callers verify the result
   * with isPullRequestMerged: an accepted command is not proof of a merge.
   */
  async mergePullRequest(options = {}) {
    const { prNumber, method = 'merge', deleteBranch = false, auto = false, dryRun = false } = options;
    if (typeof auto !== 'boolean') {
      throw new Error(`auto must be a boolean for GitHub merge: ${auto}`);
    }
    if (typeof deleteBranch !== 'boolean') {
      throw new Error(`deleteBranch must be a boolean for GitHub merge: ${deleteBranch}`);
    }
    if (!['merge', 'squash', 'rebase'].includes(method)) {
      throw new Error(`Invalid merge method "${method}": expected "merge", "squash", or "rebase".`);
    }
    if (!prNumber) {
      throw new Error('prNumber is required to merge a GitHub pull request.');
    }
    if (!/^\d+$/.test(String(prNumber))) {
      throw new Error(`prNumber must be numeric for GitHub merge: ${prNumber}`);
    }
    const strategy = method === 'squash' ? '--squash' : (method === 'rebase' ? '--rebase' : '--merge');
    if (dryRun) {
      return { merged: true, dryRun: true, prNumber: Number(prNumber), method, auto };
    }
    const autoFlag = auto ? ' --auto' : '';
    const deleteFlag = deleteBranch ? ' --delete-branch' : '';
    try {
      this.executor(`gh pr merge ${prNumber} ${strategy}${autoFlag}${deleteFlag}`);
      return { merged: true, dryRun: false, prNumber: Number(prNumber), method, auto };
    } catch (err) {
      throw cliFailure('GitHub mergePullRequest', err);
    }
  }

  /**
   * Closes a GitHub issue, optionally in an explicit owner/repo and with a
   * delivery-reference comment. Callers observe the merge first; an
   * accepted close command is the mutation, never a merge proof.
   */
  async closeIssue(options = {}) {
    const { issueId, repo, comment, dryRun } = validateCloseIssueInput(options);
    if (dryRun) {
      return { closed: true, dryRun: true, issueId };
    }
    const repoArg = repo ? ` --repo ${repo}` : '';
    const commentArg = comment ? ` --comment "${comment.replace(/(["\\$`])/g, '\\$1')}"` : '';
    try {
      this.executor(`gh issue close ${issueId}${repoArg}${commentArg}`);
      return { closed: true, dryRun: false, issueId };
    } catch (err) {
      throw cliFailure('GitHub closeIssue', err);
    }
  }
}

/**
 * Azure DevOps Provider Implementation
 */
module.exports = { GitHubProvider, GH_CHECK_BUCKET_CLASS, GH_TERMINAL_BUCKETS, GH_KNOWN_CHECK_VALUES };

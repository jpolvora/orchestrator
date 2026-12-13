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

  async queryWorkItems(query = {}) {
    try {
      const stateFlag = query.state ? `--state ${String(query.state).replace(/[^a-zA-Z]/g, '')}` : '';
      const limit = query.limit && /^\d+$/.test(String(query.limit)) ? query.limit : 20;
      const limitFlag = `--limit ${limit}`;
      const cmd = `gh issue list ${stateFlag} ${limitFlag} --json number,title,body,url,state,labels`.trim().replace(/\s+/g, ' ');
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
    try {
      const cmd = `gh pr checks ${prIdentifier} --json name,state,bucket,link`;
      let stdout = '';
      try {
        stdout = this.executor(cmd);
      } catch (execErr) {
        // gh pr checks exits with 1 (failing) or 8 (pending), but still emits valid JSON on stdout.
        const output = execErr && execErr.stdout
          ? (typeof execErr.stdout === 'string' ? execErr.stdout : execErr.stdout.toString('utf8'))
          : '';
        const stderr = execErr && execErr.stderr
          ? (typeof execErr.stderr === 'string' ? execErr.stderr : execErr.stderr.toString('utf8'))
          : '';
        const message = execErr && execErr.message ? String(execErr.message) : '';
        if (output.trim()) {
          stdout = output;
        } else if (/unknown (shorthand )?flag/i.test(stderr) || /unknown (shorthand )?flag/i.test(message)) {
          // Older gh releases lack `pr checks --json`; statusCheckRollup carries the same data.
          const rollup = this.executor(`gh pr view ${prIdentifier} --json statusCheckRollup`);
          const parsed = JSON.parse(rollup || '{}');
          const mapped = (Array.isArray(parsed.statusCheckRollup) ? parsed.statusCheckRollup : []).map(c => ({
            name: c.name || c.context || 'check',
            state: c.conclusion || c.state || 'unknown',
            bucket: c.conclusion || c.state || 'unknown',
            link: c.detailsUrl || c.targetUrl || ''
          }));
          stdout = JSON.stringify(mapped);
        } else if (/no checks reported/i.test(stderr) || /no checks reported/i.test(message)) {
          // The branch has no check runs yet (for example between a push and workflow scheduling).
          stdout = '[]';
        } else {
          throw execErr;
        }
      }
      let checks = [];
      try {
        checks = JSON.parse(stdout || '[]');
      } catch (parseErr) {
        const lines = (stdout || '').split('\n').filter(l => l.trim());
        checks = lines.map(line => {
          const parts = line.split(/\s+/);
          return { name: parts[0] || 'check', state: parts[1] || 'unknown', bucket: parts[1] || 'unknown' };
        });
      }
      const failedStates = new Set([
        'fail',
        'failure',
        'cancelled',
        'cancel',
        'timed_out',
        'action_required',
        'startup_failure'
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
      const checkState = c => String(c.state || '').toLowerCase();
      const checkBucket = c => String(c.bucket || '').toLowerCase();
      const isFailedCheck = c => failedStates.has(checkState(c)) || failedStates.has(checkBucket(c));
      const isPassedCheck = c => !isFailedCheck(c) && (passedStates.has(checkState(c)) || passedStates.has(checkBucket(c)));

      // A cancelled check is not a passing check: count it as failed so allPassed cannot become true.
      const failedCount = checks.filter(isFailedCheck).length;
      const passedCount = checks.filter(isPassedCheck).length;
      const pendingCount = checks.length - failedCount - passedCount;
      const allPassed = checks.length > 0 && pendingCount === 0 && failedCount === 0;

      return {
        checks,
        allPassed,
        pendingCount,
        failedCount,
        completed: checks.length > 0 && pendingCount === 0
      };
    } catch (err) {
      throw cliFailure('GitHub checkPrStatus', err);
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
      checks = status && Array.isArray(status.checks) ? status.checks : [];
    } catch (e) {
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
module.exports = { GitHubProvider };

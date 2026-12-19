'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const {
  ScmProvider,
  assertSafeRef,
  htmlToMarkdown,
  assertResolutionComment,
  extractAcceptanceCriteria,
  cliFailure,
  validateCloseIssueInput
} = require('./base.cjs');

// Spec 00080: both Azure DevOps URL shapes carry the organization and project,
// so the import persists them as provenance for the work item coordinates.
function coordinatesFromWorkItemUrl(url) {
  const text = String(url || '');
  const modern = text.match(/^https?:\/\/dev\.azure\.com\/([^/]+)\/([^/]+)\/_workitems/i);
  if (modern) return { org: modern[1], project: modern[2] };
  const legacy = text.match(/^https?:\/\/([^./]+)\.visualstudio\.com\/(?:DefaultCollection\/)?([^/]+)\/_workitems/i);
  if (legacy) return { org: legacy[1], project: legacy[2] };
  return { org: null, project: null };
}

class AzureDevOpsProvider extends ScmProvider {
  async fetchWorkItem(itemId) {
    if (!itemId || !/^\d+$/.test(String(itemId).trim())) {
      throw new Error(`Item identifier must be a valid numeric ID for Azure DevOps fetchWorkItem: ${itemId}`);
    }

    try {
      const safeId = String(itemId).trim();
      const cmd = `az boards work-item show --id ${safeId} --output json`;
      const stdout = this.executor(cmd);
      const data = JSON.parse(stdout);
      const fields = data.fields || {};

      const title = fields['System.Title'] || '';
      const rawDesc = fields['System.Description'] || '';
      const rawAc = fields['Microsoft.VSTS.Common.AcceptanceCriteria'] || '';
      const state = (fields['System.State'] || 'New').toLowerCase();
      const rawTags = fields['System.Tags'] || '';

      const description = htmlToMarkdown(rawDesc);
      const acFromField = htmlToMarkdown(rawAc);
      let acceptanceCriteria = extractAcceptanceCriteria(acFromField);
      if (acceptanceCriteria.length === 0 && acFromField) {
        acceptanceCriteria = acFromField.split('\n').map(l => l.replace(/^[-*+]\s+/, '').trim()).filter(Boolean);
      }
      if (acceptanceCriteria.length === 0) {
        acceptanceCriteria = extractAcceptanceCriteria(description);
      }

      const tags = rawTags.split(';').map(t => t.trim()).filter(Boolean);

      // `az boards work-item show` returns the REST resource URL in `url`, which
      // carries the organization but not the project. The web link carries both.
      const webUrl = (data._links && data._links.html && data._links.html.href) || '';
      const restUrl = data.url || '';
      const url = webUrl || restUrl;
      const coordinates = coordinatesFromWorkItemUrl(url);
      const org = coordinates.org
        || (String(url).match(/^https?:\/\/dev\.azure\.com\/([^/]+)\//) || [])[1]
        || (String(restUrl).match(/^https?:\/\/dev\.azure\.com\/([^/]+)\//) || [])[1]
        || null;
      const project = coordinates.project || fields['System.TeamProject'] || null;
      // Spec 00080: a partial import silently drops the provenance coordinates,
      // so an item with no derivable coordinates is refused instead.
      if (!org || !project) {
        throw new Error(`Azure DevOps work item is missing the organization or project: ${url || '(no url)'}`);
      }

      return {
        id: String(data.id || safeId),
        title,
        description,
        acceptanceCriteria,
        source: 'azure-devops',
        org,
        project,
        url,
        state,
        tags
      };
    } catch (err) {
      const errMsg = err.stderr ? err.stderr.toString().trim() : err.message;
      throw new Error(`Azure DevOps SCM Provider failed to retrieve work item #${itemId}: ${errMsg}`);
    }
  }

  async queryWorkItems(query = {}) {
    try {
      let wiql = query.wiql;
      if (!wiql) {
        const stateClause = query.state ? `WHERE [System.State] = '${String(query.state).replace(/[^a-zA-Z0-9_\s]/g, '')}'` : '';
        wiql = `SELECT [System.Id], [System.Title], [System.State] FROM WorkItems ${stateClause} ORDER BY [System.Id] DESC`;
      }
      const cmd = `az boards query --wiql "${wiql.replace(/"/g, '\\"')}" --output json`;
      const stdout = this.executor(cmd);
      const items = JSON.parse(stdout);

      const results = [];
      for (const item of items) {
        const fullItem = await this.fetchWorkItem(item.id);
        results.push(fullItem);
      }

      return results;
    } catch (err) {
      const errMsg = err.stderr ? err.stderr.toString().trim() : err.message;
      throw new Error(`Azure DevOps SCM Provider failed to query work items: ${errMsg}`);
    }
  }

  async createWorkItem(options = {}) {
    const { title, body = '', organization, project } = options;
    const type = options.type || options.workItemType || 'Task';
    if (!title) {
      throw new Error('title is required for Azure DevOps createWorkItem.');
    }
    const quote = (value) => `"${String(value).replace(/(["\\$`])/g, '\\$1')}"`;
    const parts = [
      'az boards work-item create',
      `--type ${quote(type)}`,
      `--title ${quote(title)}`
    ];
    if (organization) parts.push(`--organization ${quote(organization)}`);
    if (project) parts.push(`--project ${quote(project)}`);
    parts.push(`--description ${quote(String(body || ''))}`);
    parts.push('--output json');
    let stdout;
    try {
      stdout = this.executor(parts.join(' '));
    } catch (err) {
      // Explicit non-zero exit proves no item was created: the caller drops
      // its pending record on this throw.
      const errMsg = err.stderr ? err.stderr.toString().trim() : err.message;
      throw new Error(`Azure DevOps SCM Provider failed to create work item: ${errMsg}`);
    }
    let data = null;
    try {
      data = JSON.parse(String(stdout || ''));
    } catch (e) {
      data = null;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      // az exited 0 but stdout is unparseable: the item may exist. Return an
      // unparsed result (no id/url) so the caller keeps the pending dedupe
      // record and reconciles by title instead of creating a duplicate.
      return { id: '', title, url: '', state: '' };
    }
    const fields = data.fields || {};
    const id = data.id !== undefined && data.id !== null ? String(data.id) : '';
    const url = (data._links && data._links.html && data._links.html.href) || data.url || '';
    const state = String(fields['System.State'] || 'new').toLowerCase();
    if (!id || !url) {
      // Parsed JSON that lacks the id or URL is also outcome-unknown.
      return { id: '', title: fields['System.Title'] || title, url: String(url || ''), state };
    }
    return {
      id,
      title: fields['System.Title'] || title,
      url: String(url),
      state
    };
  }

  async findActivePullRequest(options = {}) {
    const { head, base } = options;
    if (!head) throw new Error('head branch is required for Azure DevOps findActivePullRequest.');
    assertSafeRef(head, 'head');
    if (base) assertSafeRef(base, 'base');

    const baseFlag = base ? `--target-branch "${base}"` : '';
    const checkCmd = `az repos pr list --source-branch "${head}" ${baseFlag} --status active --output json`;
    const stdout = this.executor(checkCmd);
    const existing = JSON.parse(stdout || '[]');
    if (Array.isArray(existing) && existing.length > 0) {
      const pr = existing[0];
      return {
        number: String(pr.pullRequestId || pr.id),
        url: pr.url || (pr._links && pr._links.web && pr._links.web.href) || '',
        head: pr.sourceRefName ? pr.sourceRefName.replace('refs/heads/', '') : head,
        base: pr.targetRefName ? pr.targetRefName.replace('refs/heads/', '') : (base || 'main'),
        title: pr.title || '',
        state: 'active'
      };
    }
    return null;
  }

  // Spec 00180: all-states lookup so ship-pr can observe an already-merged PR
  // before its pre-PR gates. findActivePullRequest stays active-only for reuse.
  async findMergedPullRequest(options = {}) {
    const { head, base } = options;
    if (!head) throw new Error('head branch is required for Azure DevOps findMergedPullRequest.');
    assertSafeRef(head, 'head');
    if (base) assertSafeRef(base, 'base');

    const baseFlag = base ? `--target-branch "${base}"` : '';
    const checkCmd = `az repos pr list --source-branch "${head}" ${baseFlag} --status all --output json`;
    let existing;
    try {
      existing = JSON.parse(this.executor(checkCmd) || '[]');
    } catch (e) {
      return null;
    }
    if (!Array.isArray(existing)) return null;
    const pr = existing.find((row) => {
      if (!row || typeof row !== 'object') return false;
      const source = row.sourceRefName ? String(row.sourceRefName).replace('refs/heads/', '') : null;
      if (source && source !== head) return false;
      const target = row.targetRefName ? String(row.targetRefName).replace('refs/heads/', '') : null;
      if (base && target && target !== base) return false;
      return String(row.status || '').toLowerCase() === 'completed'
        || String(row.state || '').toUpperCase() === 'MERGED'
        || row.merged === true || row.prMerged === true;
    });
    if (!pr) return null;
    return {
      number: String(pr.pullRequestId || pr.id),
      url: pr.url || (pr._links && pr._links.web && pr._links.web.href) || '',
      head: pr.sourceRefName ? String(pr.sourceRefName).replace('refs/heads/', '') : head,
      base: pr.targetRefName ? String(pr.targetRefName).replace('refs/heads/', '') : (base || 'main'),
      title: pr.title || '',
      state: 'MERGED',
      mergedAt: pr.closedDate || null
    };
  }

  async createPullRequest(options = {}) {
    const { title, body = '', head, base, draft = false, dryRun = false, workItems = [] } = options;
    if (!title || !head) {
      throw new Error('title and head branch are required for Azure DevOps createPullRequest.');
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
        command: `az repos pr create --source-branch "${head}" ${base ? `--target-branch "${base}"` : ''} --title "${title}" --output json`
      };
    }

    let tempBodyFile = null;
    try {
      const baseArg = base ? `--target-branch "${base}"` : '';
      const draftArg = draft ? '--draft true' : '';
      const cleanTitle = title.replace(/["`$\\]/g, '\\$&');
      let descArg = '';
      if (body) {
        // `az repos pr create --description` takes literal values and does not expand `@file`.
        // Emit the whole multi-line body as ONE quoted token (same fix as
        // createWorkItem); per-line tokens become rejected positional args.
        const quoteArg = value => `"${String(value).replace(/(["\\$`])/g, '\\$1')}"`;
        descArg = `--description ${quoteArg(String(body))}`;
      }
      const validWorkItems = Array.isArray(workItems)
        ? workItems.map(id => String(id).trim()).filter(id => /^\d+$/.test(id))
        : [];
      const workItemsArg = validWorkItems.length > 0 ? `--work-items ${validWorkItems.join(' ')}` : '';
      const cmd = `az repos pr create --source-branch "${head}" ${baseArg} --title "${cleanTitle}" ${descArg} ${draftArg} ${workItemsArg} --output json`.trim();
      const stdout = this.executor(cmd);
      const data = JSON.parse(stdout);

      return {
        number: String(data.pullRequestId || data.id),
        url: data.url || (data._links && data._links.web && data._links.web.href) || '',
        head,
        base: base || 'main',
        title,
        reused: false,
        dryRun: false
      };
    } catch (err) {
      const errMsg = err.stderr ? err.stderr.toString().trim() : err.message;
      const existingMatch = errMsg.match(/(?:existing pull request is|already exists[^\d]*)(\d+)/i);
      if (existingMatch) {
        const existingId = existingMatch[1];
        return {
          number: String(existingId),
          url: '',
          head,
          base: base || 'main',
          title,
          reused: true,
          dryRun: false
        };
      }
      throw new Error(`Azure DevOps SCM Provider failed to create PR: ${errMsg}`);
    } finally {
      if (tempBodyFile && fs.existsSync(tempBodyFile)) {
        try { fs.unlinkSync(tempBodyFile); } catch (e) {}
      }
    }
  }

  async updatePullRequest(options = {}) {
    const { prNumber, title, body, appendBody = true, dryRun = false } = options;
    if (!prNumber) {
      throw new Error('prNumber is required for Azure DevOps updatePullRequest.');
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
        const viewCmd = `az repos pr show --id ${prNumber} --query description -o tsv`;
        const currentBody = (this.executor(viewCmd) || '').trim();
        if (currentBody && !currentBody.includes(body.trim())) {
          finalBody = `${currentBody}\n\n---\n\n${body.trim()}`;
        } else if (currentBody) {
          finalBody = currentBody;
        }
      } catch (e) {
        throw new Error(`Failed to read existing pull request #${prNumber} description for append: ${e.message}`);
      }
    }

    try {
      let descArg = '';
      if (finalBody) {
        const quoteArg = value => `"${String(value).replace(/(["\\$`])/g, '\\$1')}"`;
        descArg = `--description ${quoteArg(String(finalBody))}`;
      }
      const titleArg = title ? `--title "${title.replace(/["`$\\]/g, '\\$&')}"` : '';
      if (descArg || titleArg) {
        this.executor(`az repos pr update --id ${prNumber} ${titleArg} ${descArg} --output json`.trim());
      }
      return {
        number: String(prNumber),
        updated: true,
        dryRun: false
      };
    } catch (err) {
      const errMsg = err.stderr ? err.stderr.toString().trim() : err.message;
      throw new Error(`Azure DevOps SCM Provider failed to update PR: ${errMsg}`);
    }
  }

  async checkPrStatus(prIdentifier) {
    if (!prIdentifier) {
      throw new Error('prIdentifier is required for Azure DevOps checkPrStatus.');
    }
    try {
      const cmd = `az repos pr policy list --id ${prIdentifier} --output json`;
      const stdout = this.executor(cmd);
      let policies = [];
      try {
        policies = JSON.parse(stdout || '[]');
      } catch (e) {
        policies = [];
      }

      // Only known terminal pass states count as passed (spec 00099):
      // Azure DevOps reports 'approved' and 'notApplicable' for policies
      // that need no further action. Unknown/non-terminal states are
      // pending, never passed.
      const passedStates = new Set([
        'pass', 'passed', 'success', 'successful', 'succeeded',
        'neutral', 'skipped', 'skipping', 'approved', 'notapplicable'
      ]);
      const failedStates = new Set(['rejected', 'broken', 'failed']);
      const isPassedPolicy = p => passedStates.has(String(p.status || '').toLowerCase());
      const isFailedPolicy = p => failedStates.has(String(p.status || '').toLowerCase());
      const failedCount = policies.filter(isFailedPolicy).length;
      const pendingCount = policies.filter(p => !isPassedPolicy(p) && !isFailedPolicy(p)).length;

      // Spec 00099: no policy associated with the PR yet is pending, not
      // passed (mirrors the GitHub no-checks contract), even while the PR
      // itself is active.
      const allPassed = policies.length > 0 && pendingCount === 0 && failedCount === 0;

      return {
        checks: policies.map(p => ({
          name: (p.configuration && p.configuration.type && p.configuration.type.displayName) || String(p.id || 'policy'),
          state: p.status || 'unknown',
          status: p.status || 'unknown'
        })),
        allPassed,
        pendingCount,
        failedCount,
        completed: policies.length > 0 && pendingCount === 0
      };
    } catch (err) {
      throw cliFailure('Azure DevOps checkPrStatus', err);
    }
  }

  // Merge observation: an accepted merge command is not proof that the pull
  // request completed, so the caller re-reads the provider state.
  async isPullRequestMerged(prIdentifier) {
    if (!prIdentifier) return false;
    try {
      const status = String(this.executor(`az repos pr show --id ${prIdentifier} --query status -o tsv`) || '').trim();
      return status.toLowerCase() === 'completed';
    } catch (e) {
      return false;
    }
  }

  async listReviewThreads(prIdentifier) {
    if (!prIdentifier) {
      throw new Error('prIdentifier is required for Azure DevOps listReviewThreads.');
    }
    try {
      const cmd = `az devops invoke --area git --resource pullRequestThreads --route-parameters pullRequestId=${prIdentifier} --http-method GET -o json`;
      const stdout = this.executor(cmd);
      const res = JSON.parse(stdout || '{"value":[]}');
      const rawThreads = Array.isArray(res) ? res : (res.value || []);

      const threads = rawThreads.map(t => {
        const status = String(t.status || 'active').toLowerCase();
        const comments = (t.comments || []).map(c => ({
          id: String(c.id),
          databaseId: String(c.id),
          body: c.content || '',
          author: (c.author && (c.author.displayName || c.author.uniqueName)) || 'unknown',
          createdAt: c.publishedDate || ''
        }));
        // Azure DevOps thread status is authoritative. A resolution reply marker must not
        // hide an active thread that branch policy still blocks.
        const isResolved = status === 'fixed' || status === 'closed' || status === 'bydesign' || status === 'wontfix';

        return {
          id: String(t.id),
          status: t.status,
          isResolved,
          comments
        };
      });

      const activeCount = threads.filter(t => !t.isResolved).length;
      return {
        threads,
        activeCount
      };
    } catch (err) {
      throw cliFailure('Azure DevOps listReviewThreads', err);
    }
  }

  async resolveReviewThread(options = {}) {
    const { prNumber, threadId, comment, model, dryRun = false } = options;
    assertResolutionComment(comment);
    if (!threadId || !prNumber) {
      throw new Error('prNumber and threadId are required for Azure DevOps resolveReviewThread.');
    }

    if (dryRun) {
      return {
        resolved: true,
        dryRun: true,
        threadId: String(threadId),
        comment
      };
    }

    const note = model ? `${comment}\n\n---\nLLM model: ${model}` : comment;
    const bodyWithMarker = `<!-- resolution-reply -->\n${note}`;

    let tempFile = null;
    try {
      // 1. Add reply comment to the review thread
      const commentPayload = JSON.stringify({
        content: bodyWithMarker,
        parentCommentId: 1,
        commentType: 1
      });
      const tmpDir = os.tmpdir();
      tempFile = path.join(tmpDir, `sdw-ado-thread-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
      fs.writeFileSync(tempFile, commentPayload, 'utf8');

      const addCommentCmd = `az devops invoke --area git --resource pullRequestThreadComments --route-parameters pullRequestId=${prNumber} threadId=${threadId} --http-method POST --in-file "${tempFile.replace(/\\/g, '/')}" -o json`;
      this.executor(addCommentCmd);

      // 2. Update thread status to 'fixed' (code 2 in ADO: 1=active, 2=fixed, 3=wontFix, 4=closed)
      const threadPatchPayload = JSON.stringify({
        status: 2
      });
      fs.writeFileSync(tempFile, threadPatchPayload, 'utf8');
      const updateThreadCmd = `az devops invoke --area git --resource pullRequestThreads --route-parameters pullRequestId=${prNumber} threadId=${threadId} --http-method PATCH --in-file "${tempFile.replace(/\\/g, '/')}" -o json`;
      this.executor(updateThreadCmd);

      return {
        resolved: true,
        dryRun: false,
        threadId: String(threadId),
        comment: bodyWithMarker
      };
    } catch (err) {
      throw cliFailure('Azure DevOps resolveReviewThread', err);
    } finally {
      if (tempFile && fs.existsSync(tempFile)) {
        try { fs.unlinkSync(tempFile); } catch (e) {}
      }
    }
  }

  /**
   * Completes a pull request with the Azure CLI. Callers treat the outcome as
   * advisory: policies and permissions are outside this contract.
   */
  async mergePullRequest(options = {}) {
    const { prNumber, deleteSourceBranch = false, dryRun = false } = options;
    if (typeof deleteSourceBranch !== 'boolean') {
      throw new Error(`deleteSourceBranch must be a boolean for Azure DevOps merge: ${deleteSourceBranch}`);
    }
    if (!prNumber) {
      throw new Error('prNumber is required to complete an Azure DevOps pull request.');
    }
    if (!/^\d+$/.test(String(prNumber))) {
      throw new Error(`prNumber must be numeric for Azure DevOps merge: ${prNumber}`);
    }
    if (dryRun) {
      return { merged: true, dryRun: true, prNumber: Number(prNumber) };
    }
    const deleteFlag = deleteSourceBranch ? ' --delete-source-branch true' : '';
    try {
      this.executor(`az repos pr update --id ${prNumber} --status completed${deleteFlag} --output json`);
      return { merged: true, dryRun: false, prNumber: Number(prNumber) };
    } catch (err) {
      throw cliFailure('Azure DevOps mergePullRequest', err);
    }
  }

  /**
   * Completes a work item (state Closed) with an optional delivery-reference
   * discussion comment.
   */
  async closeIssue(options = {}) {
    const { issueId, comment, dryRun } = validateCloseIssueInput(options);
    if (dryRun) {
      return { closed: true, dryRun: true, issueId };
    }
    const commentArg = comment ? ` --discussion "${comment.replace(/(["\\$`])/g, '\\$1')}"` : '';
    try {
      this.executor(`az boards work-item update --id ${issueId} --state Closed${commentArg} --output json`);
      return { closed: true, dryRun: false, issueId };
    } catch (err) {
      throw cliFailure('Azure DevOps closeIssue', err);
    }
  }
}

/**
 * Factory function to retrieve SCM provider instance
 */
module.exports = { AzureDevOpsProvider };

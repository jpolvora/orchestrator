# Unified SCM Provider Contract Reference

Reference guide for the unified Source Code Management (SCM) provider contract utilized by `sdw-spec import`.

## 1. Interface Definition

Any SCM provider implementation must conform to the unified `ScmProvider` contract:

```typescript
interface ScmProvider {
  /**
   * Fetches a single work item or issue by identifier.
   */
  fetchWorkItem(itemId: string | number): Promise<NormalizedWorkItem>;

  /**
   * Queries work items matching criteria.
   */
  queryWorkItems(query: Record<string, any>): Promise<NormalizedWorkItem[]>;

  /**
   * Creates a remote issue/work item for the shared two-layer issue body and
   * returns the created item coordinates ({ id, title, url, state }); the
   * caller normalizes the result. Supported only by github/ado providers;
   * disabled (`none`) and unsupported providers are refused before any call.
   */
  createWorkItem(options: {
    title: string;
    body: string;
    labels?: string[];
    label?: string;
    type?: string;
    repo?: string;
    organization?: string;
    project?: string;
  }): Promise<{ id: string; title: string; url: string; state: string }>;

  /**
   * Reports whether the provider can block on native pull-request check watch
   * instead of caller-side timer polling. Defaults to false.
   */
  supportsNativeWatch(): boolean;

  /**
   * Blocks until the pull-request checks settle, when supported.
   * Rejects with a descriptive error when the capability is unavailable.
   */
  watchPrChecks(prNumber: string | number, options?: { intervalSeconds?: number; timeoutMs?: number }): Promise<string>;

  /**
   * Reports whether the pull request actually reached the MERGED/completed
   * state. An accepted merge command is not proof of a merge.
   */
  isPullRequestMerged(prNumber: string | number): Promise<boolean>;
}
```

## 2. NormalizedWorkItem Schema

All provider implementations must return items normalized to this canonical structure:

```json
{
  "id": "1234",
  "title": "Implement feature X",
  "description": "Markdown body text of the issue or work item",
  "acceptanceCriteria": [
    "The system shall do X",
    "When Y occurs, the system shall do Z"
  ],
  "source": "github",
  "repo": "org/repo",
  "org": null,
  "project": null,
  "url": "https://github.com/org/repo/issues/1234",
  "state": "open",
  "tags": ["feature", "backend"],
  "invariantsTouched": ["optional retro hint, lifted verbatim on import"],
  "knownConsumers": ["optional retro hint, lifted verbatim on import"]
}
```

`repo` is set by the GitHub provider from the item URL; `org` and `project` are set by the Azure DevOps provider, which refuses a work item when neither coordinate is derivable. `sdw-spec import` persists only the truthy ones (see §2.1).

`invariantsTouched` and `knownConsumers` are optional retro hints (spec 00105 AC5). Providers ordinarily omit them; when present on the fetched item, in the retro candidate JSON handed to `sdw-spec import --candidate <path>`, or passed as repeatable `--invariants-touched` / `--known-consumers` flags, import lifts them verbatim into the `## Invariants & Edge Cases` section.

### 2.0 Create Operation (`createWorkItem` / `sdw-spec issue create`)

`sdw-spec issue create` creates a remote SCM issue only, through the provider's `createWorkItem({ title, body, ... })`. The body reuses the shared two-layer specification format (the full title as the first H1, human prose directly below it, and `## Implementation Plan` for the implementing agent) and passes authoring validation before any provider call; `NormalizedWorkItem`-style coordinates (`id`, `title`, `url`, `state`) are returned to the router, which reports the issue URL. No local specification, registry row, or working-tree change is written. Provider resolution refuses `none` and unsupported providers; a provider failure surfaces the error instead of falling back. During an active sdw-run or sdw-batch the router defaults authoring here when SCM is configured and authenticated, and falls back to a local specification with a notice naming the reason when SCM is unconfigured (disabled `none`), unsupported, CLI-missing, or unauthenticated, without starting an interactive login.

### 2.1 Persisted Specification Coordinates (spec 00080)

When `sdw-spec import` writes a specification from a tracker item, it persists the provider coordinates in the spec frontmatter so the closing reference is a pure function of persisted values:

| Frontmatter key | Shape | Meaning |
|---|---|---|
| `sourceIssue` | positive integer | Tracker issue or work-item number. |
| `sourceRepo` | `owner/repo` | Repository that owns the GitHub issue, for cross-repository delivery. |
| `sourceOrg` | non-empty segment | Azure DevOps organization; provenance only. |
| `sourceProject` | non-empty segment | Azure DevOps project; provenance only. |
| `sourceUrl` | absolute URL | Canonical item URL returned by the provider. |

The validator checks `sourceIssue` and `sourceRepo` only when present: a non-integer `sourceIssue` or a `sourceRepo` outside `owner/repo` is rejected with an error naming the offending key. Specs that omit these keys stay valid.

`sdw-ship-pr` renders the closing reference from these keys: `github` with `sourceRepo` → `Closes <sourceRepo>#<sourceIssue>`; `github` without `sourceRepo` → `Closes #<sourceIssue|id>`; `azure-devops` → `Fixes AB#<sourceIssue|id>`. A tracker specification that resolves no closing reference fails the `closing-reference` pre-PR gate (see `sdw-ship-pr/references/ship_protocol.md` §1.4).

## 3. Provider Implementations

### GitHub Provider (`github`)
- Uses GitHub CLI (`gh issue view <id> --json number,title,body,url,state,labels`) or REST API.
- Extracts acceptance criteria from the issue markdown body (parsing checklists `- [ ]` or sections).
- Maps labels to `tags`.

### Azure DevOps Provider (`azure-devops`)
- Uses Azure DevOps CLI (`az boards work-item show --id <id> --output json`) or REST API.
- Normalizes `System.Title`, `System.Description`, `Microsoft.VSTS.Common.AcceptanceCriteria`, `System.State`, `System.Tags`.
- Converts HTML description/acceptance criteria to clean Markdown.
- Native check watch: `supportsNativeWatch()` is `false` (inherited from the base contract); convergence always uses the caller's bounded poll-interval fallback, never a provider-side blocking watch.

### Gitea: not a supported provider
- There is no Gitea provider implementation. The factory (`createScmProvider`) accepts only `github` and `azure-devops` (plus `none` for disabled SCM); any other `scmProvider` value, including `gitea`, is refused. Adding Gitea requires its own provider implementation, factory registration, config-schema enumeration, contract tests, and documentation, as a separate specification.

import type Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { cloneOrSync, currentBranch, headSha, runGit } from './git.js';
import type { Project, ProjectWorkspace } from './types.js';

const SEGMENT = /^[A-Za-z0-9_-]+$/;

function validateSegment(value: string, label: string): void {
  if (!SEGMENT.test(value)) {
    throw new Error(`invalid ${label} "${value}" for workspace path`);
  }
}

/**
 * Resolve the tracking-workspace root (00007 AC14). Accepts either a
 * configured directory string or an options object carrying `workspaceDir`
 * (the historic server-side signature).
 */
export function resolveWorkspaceDir(
  db: Database.Database,
  configured?: string | { workspaceDir?: string },
): string {
  const configuredDir =
    typeof configured === 'string' ? configured : configured?.workspaceDir;
  if (configuredDir?.trim()) {
    return configuredDir.trim();
  }
  const name = db.name;
  if (name && name !== ':memory:') {
    return join(dirname(name), 'workspaces');
  }
  return join(tmpdir(), 'orchestrator-workspaces');
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function now(): string {
  return new Date().toISOString();
}

/**
 * Orchestrator tracking workspace per project (00007 AC14): a clone at
 * `{baseDir}/{projectId}/clone` plus `project_workspaces` metadata.
 * Single-flight per project so concurrent ensure/pull calls coalesce.
 */
export class OrchestratorWorkspaces {
  private readonly inflight = new Map<string, Promise<ProjectWorkspace>>();

  constructor(
    private readonly db: Database.Database,
    private readonly baseDir: string,
  ) {}

  /**
   * Resolve when no ensure/pull operation is in flight (including chained
   * follow-ups). Shutdown paths await this before closing the DB so a git
   * child never writes to the workspace after teardown began.
   */
  async whenIdle(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.allSettled([...this.inflight.values()]);
    }
  }

  private cloneDir(projectId: string): string {
    validateSegment(projectId, 'projectId');
    return join(this.baseDir, projectId, 'clone');
  }

  get(projectId: string): ProjectWorkspace | null {
    const row = this.db
      .prepare('SELECT * FROM project_workspaces WHERE projectId = ?')
      .get(projectId) as ProjectWorkspace | undefined;
    return row ?? null;
  }

  private persist(
    projectId: string,
    fields: {
      status: ProjectWorkspace['status'];
      headSha: string | null;
      branch: string | null;
      deliveryBranch: string | null;
      error: string | null;
    },
  ): ProjectWorkspace {
    const ts = now();
    const existing = this.get(projectId);
    const createdAt = existing?.createdAt ?? ts;
    this.db
      .prepare(
        `INSERT INTO project_workspaces
           (projectId, status, headSha, branch, deliveryBranch, error, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(projectId) DO UPDATE SET
           status = excluded.status,
           headSha = excluded.headSha,
           branch = excluded.branch,
           deliveryBranch = excluded.deliveryBranch,
           error = excluded.error,
           updatedAt = excluded.updatedAt`,
      )
      .run(
        projectId,
        fields.status,
        fields.headSha,
        fields.branch,
        fields.deliveryBranch,
        fields.error,
        createdAt,
        ts,
      );
    return this.get(projectId)!;
  }

  private singleFlight(
    projectId: string,
    fn: () => Promise<ProjectWorkspace>,
  ): Promise<ProjectWorkspace> {
    const existing = this.inflight.get(projectId);
    // Never run two git operations for one project concurrently, and never
    // drop a queued pull behind an in-flight ensure: chain after it.
    const promise = existing
      ? existing.catch(() => {}).then(fn)
      : fn();
    this.inflight.set(projectId, promise);
    void promise
      .catch(() => {})
      .finally(() => {
        if (this.inflight.get(projectId) === promise) {
          this.inflight.delete(projectId);
        }
      });
    return promise;
  }

  private async resolveCurrentBranch(dir: string): Promise<string | null> {
    try {
      const local = (
        await runGit(['symbolic-ref', '--short', 'HEAD'], { cwd: dir })
      ).trim();
      if (local) {
        return local;
      }
    } catch {
      // Fall through to rev-parse below.
    }
    try {
      return (await currentBranch(dir)) || null;
    } catch {
      return null;
    }
  }

  async ensure(project: Project): Promise<ProjectWorkspace> {
    return this.singleFlight(project.id, async () => {
      const cloneDir = this.cloneDir(project.id);
      const existingBefore = this.get(project.id);
      this.persist(project.id, {
        status: 'syncing',
        headSha: existingBefore?.headSha ?? null,
        branch: existingBefore?.branch ?? project.branch ?? null,
        deliveryBranch: existingBefore?.deliveryBranch ?? null,
        error: null,
      });
      try {
        if (!project.repoUrl || !project.repoUrl.trim()) {
          throw new Error(`project ${project.id} has no repoUrl to clone`);
        }
        const sha = await cloneOrSync(
          cloneDir,
          project.repoUrl,
          project.branch ?? null,
        );
        const resolvedBranch =
          project.branch ?? (await this.resolveCurrentBranch(cloneDir));
        return this.persist(project.id, {
          status: 'ready',
          headSha: sha,
          branch: resolvedBranch,
          deliveryBranch: existingBefore?.deliveryBranch ?? null,
          error: null,
        });
      } catch (error) {
        const message = messageOf(error);
        return this.persist(project.id, {
          status: 'failed',
          headSha: existingBefore?.headSha ?? null,
          branch: existingBefore?.branch ?? project.branch ?? null,
          deliveryBranch: existingBefore?.deliveryBranch ?? null,
          error: message,
        });
      }
    });
  }

  async pullBranch(
    project: Project,
    branch: string | null,
    options: { delivery: boolean },
  ): Promise<ProjectWorkspace> {
    return this.singleFlight(project.id, async (): Promise<ProjectWorkspace> => {
      const cloneDir = this.cloneDir(project.id);
      const existingBefore = this.get(project.id);
      const givenBranch = branch?.trim() ? branch.trim() : null;
      this.persist(project.id, {
        status: 'syncing',
        headSha: existingBefore?.headSha ?? null,
        branch: existingBefore?.branch ?? project.branch ?? null,
        deliveryBranch: existingBefore?.deliveryBranch ?? null,
        error: null,
      });
      try {
        if (!project.repoUrl || !project.repoUrl.trim()) {
          throw new Error(`project ${project.id} has no repoUrl to clone`);
        }
        let resolvedBranch: string | null =
          givenBranch ??
          existingBefore?.deliveryBranch ??
          project.branch ??
          null;
        if (!resolvedBranch && existsSync(join(cloneDir, '.git'))) {
          resolvedBranch = await this.resolveCurrentBranch(cloneDir);
        }
        let sha: string;
        if (existsSync(join(cloneDir, '.git'))) {
          await runGit(['fetch', '--prune', 'origin'], { cwd: cloneDir });
          if (!resolvedBranch) {
            try {
              resolvedBranch =
                (
                  await runGit(
                    ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
                    { cwd: cloneDir },
                  )
                )
                  .trim()
                  .replace(/^origin\//, '') || null;
            } catch {
              resolvedBranch = await this.resolveCurrentBranch(cloneDir);
            }
          }
          if (resolvedBranch) {
            await runGit(['checkout', resolvedBranch], { cwd: cloneDir });
            await runGit(['reset', '--hard', `origin/${resolvedBranch}`], {
              cwd: cloneDir,
            });
          }
          sha = await headSha(cloneDir);
        } else {
          sha = await cloneOrSync(cloneDir, project.repoUrl, resolvedBranch);
          if (!resolvedBranch) {
            resolvedBranch = await this.resolveCurrentBranch(cloneDir);
          }
        }
        const row = this.persist(project.id, {
          status: 'ready',
          headSha: sha,
          branch: resolvedBranch,
          deliveryBranch: options.delivery
            ? resolvedBranch
            : (existingBefore?.deliveryBranch ?? null),
          error: null,
        });
        return row;
      } catch (error) {
        const failed = this.persist(project.id, {
          status: 'failed',
          headSha: existingBefore?.headSha ?? null,
          branch: existingBefore?.branch ?? project.branch ?? null,
          deliveryBranch: existingBefore?.deliveryBranch ?? null,
          error: messageOf(error),
        });
        // Rethrow after persisting so callers (routes) can map to 502,
        // while background callers swallow via .catch(()=>{}).
        void failed;
        throw error;
      }
    });
  }
}

import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cloneOrSync, headSha, runGit } from '../git.js';
import type { DeliveryInfo, ProjectSummary } from '../types.js';

export interface ProjectManager {
  prepareProject(project: ProjectSummary): Promise<{ headSha: string }>;
  hasClone(project: ProjectSummary): boolean;
  prepareRunWorktree(
    project: ProjectSummary,
    runId: string,
  ): Promise<{ workdir: string; headSha: string }>;
  captureFilesChanged(workdir: string): Promise<string[]>;
  deliverWorktree(
    project: ProjectSummary,
    input: {
      dispatchId: string;
      workdir: string;
      baseSha: string | null;
      message: string;
    },
  ): Promise<DeliveryInfo>;
  removeWorktree(project: ProjectSummary, runId: string): Promise<void>;
}

const SEGMENT = /^[A-Za-z0-9_-]+$/;

function validateSegment(value: string, label: string): void {
  if (!SEGMENT.test(value)) {
    throw new Error(`invalid ${label} "${value}" for project path`);
  }
}

/** Parse `git status --porcelain -z` output (sorted, de-duplicated). */
export function parsePorcelainZ(output: string): string[] {
  const files = new Set<string>();
  const tokens = output.split('\0');
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index] ?? '';
    if (token.length < 4) {
      continue;
    }
    const status = token.slice(0, 2);
    const path = token.slice(3);
    if (path) {
      files.add(path);
    }
    if (status.includes('R') || status.includes('C')) {
      // Rename/copy entries carry the origin path as the next field.
      index += 1;
    }
  }
  return [...files].sort();
}

/**
 * Git-backed project manager (00007): a canonical clone per project under
 * `{projectsDir}/{projectId}/clone` plus a detached per-run worktree under
 * `{projectsDir}/{projectId}/worktrees/{runId}`. Preparation is
 * single-flight per project and never runs an adapter in the canonical clone.
 */
export class GitProjectManager implements ProjectManager {
  private readonly inflight = new Map<string, Promise<{ headSha: string }>>();
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(private readonly projectsDir: string) {}

  private projectRoot(projectId: string): string {
    validateSegment(projectId, 'projectId');
    return join(this.projectsDir, projectId);
  }

  private cloneDir(project: ProjectSummary): string {
    return join(this.projectRoot(project.id), 'clone');
  }

  private worktreeDir(project: ProjectSummary, runId: string): string {
    validateSegment(runId, 'runId');
    return join(this.projectRoot(project.id), 'worktrees', runId);
  }

  private enqueue<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(projectId) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    this.chains.set(projectId, next.catch(() => {}));
    return next;
  }

  hasClone(project: ProjectSummary): boolean {
    try {
      return existsSync(join(this.cloneDir(project), '.git'));
    } catch {
      return false;
    }
  }

  async prepareProject(
    project: ProjectSummary,
  ): Promise<{ headSha: string }> {
    const cloneDir = this.cloneDir(project);
    const existing = this.inflight.get(project.id);
    if (existing) {
      return existing;
    }
    const promise = (async (): Promise<{ headSha: string }> => {
      if (!project.repoUrl || !project.repoUrl.trim()) {
        throw new Error(`project ${project.id} has no repoUrl to clone`);
      }
      const sha = await this.enqueue(project.id, () =>
        cloneOrSync(cloneDir, project.repoUrl as string, project.branch ?? null),
      );
      return { headSha: sha };
    })();
    this.inflight.set(project.id, promise);
    try {
      return await promise;
    } finally {
      if (this.inflight.get(project.id) === promise) {
        this.inflight.delete(project.id);
      }
    }
  }

  async prepareRunWorktree(
    project: ProjectSummary,
    runId: string,
  ): Promise<{ workdir: string; headSha: string }> {
    const worktree = this.worktreeDir(project, runId);
    const cloneDir = this.cloneDir(project);
    // One enqueue across sync + worktree-add (CR-006): inline cloneOrSync
    // here rather than calling prepareProject inside the enqueue (a nested
    // enqueue on the same chain would deadlock), and add the worktree at
    // the explicit synced sha so the reported baseSha cannot go stale.
    const sha = await this.enqueue(project.id, async () => {
      const repoUrl = project.repoUrl;
      if (!repoUrl || !repoUrl.trim()) {
        throw new Error(`project ${project.id} has no repoUrl to clone`);
      }
      const synced = await cloneOrSync(
        cloneDir,
        repoUrl,
        project.branch ?? null,
      );
      mkdirSync(dirname(worktree), { recursive: true });
      await runGit(['worktree', 'add', '--detach', worktree, synced], {
        cwd: cloneDir,
      });
      return synced;
    });
    return { workdir: worktree, headSha: sha };
  }

  async captureFilesChanged(workdir: string): Promise<string[]> {
    const output = await runGit(['status', '--porcelain', '-z'], {
      cwd: workdir,
    });
    return parsePorcelainZ(output);
  }

  async deliverWorktree(
    project: ProjectSummary,
    input: {
      dispatchId: string;
      workdir: string;
      baseSha: string | null;
      message: string;
    },
  ): Promise<DeliveryInfo> {
    validateSegment(input.dispatchId, 'dispatchId');
    const filesChanged = await this.captureFilesChanged(input.workdir);
    if (filesChanged.length === 0) {
      return { branch: null, commitSha: input.baseSha, pushed: false };
    }
    const branch = `orchestrator/${input.dispatchId}`;
    try {
      await runGit(['checkout', '-b', branch], { cwd: input.workdir });
      await runGit(['add', '-A'], { cwd: input.workdir });
      const message = input.message?.trim() || `orchestrator ${input.dispatchId}`;
      await runGit(
        [
          '-c',
          'user.name=Orchestrator Worker',
          '-c',
          'user.email=orchestrator-worker@localhost',
          'commit',
          '-m',
          message,
        ],
        { cwd: input.workdir },
      );
      const commitSha = await headSha(input.workdir);
      await runGit(['push', 'origin', branch], { cwd: input.workdir });
      // Push already succeeded (CR-003): local cleanup is best-effort and
      // must never turn a pushed delivery into a reported failure.
      try {
        await runGit(['checkout', '--detach', 'HEAD'], { cwd: input.workdir });
        await runGit(['branch', '-D', branch], { cwd: input.workdir });
      } catch {
        // Push already succeeded; local branch cleanup is best-effort.
      }
      return { branch, commitSha, pushed: true };
    } catch (error) {
      try {
        await runGit(['checkout', '--detach', 'HEAD'], { cwd: input.workdir });
        await runGit(['branch', '-D', branch], { cwd: input.workdir });
      } catch {
        // Best-effort local branch cleanup; the original error wins.
      }
      throw error;
    }
  }

  async removeWorktree(
    project: ProjectSummary,
    runId: string,
  ): Promise<void> {
    const worktree = this.worktreeDir(project, runId);
    const cloneDir = this.cloneDir(project);
    if (!existsSync(worktree)) {
      return;
    }
    if (existsSync(join(cloneDir, '.git'))) {
      try {
        await runGit(['worktree', 'remove', '--force', worktree], {
          cwd: cloneDir,
        });
        return;
      } catch {
        // Fall through to filesystem removal + prune.
      }
    }
    rmSync(worktree, { recursive: true, force: true });
    if (existsSync(join(cloneDir, '.git'))) {
      try {
        await runGit(['worktree', 'prune'], { cwd: cloneDir });
      } catch {
        // Prune is best-effort after forced removal.
      }
    }
  }
}

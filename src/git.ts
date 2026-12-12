import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const BRANCH_OK = /^(?!-)[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/** Whether `branch` is safe to pass as a git ref/branch argv (CR-005). */
export function isValidBranch(branch: string): boolean {
  return (
    typeof branch === 'string' &&
    BRANCH_OK.test(branch) &&
    !branch.includes('..') &&
    !branch.endsWith('/') &&
    !branch.endsWith('.')
  );
}

/**
 * Run the external git CLI with credentials kept worker-local (00007).
 * A command exceeding `timeoutMs` (default 10min) is SIGKILLed and the
 * promise rejects naming the git args and the timeout (CR-002), so a
 * hung fetch/clone/push cannot wedge the per-project queue forever.
 */
export function runGit(
  args: string[],
  options: { cwd?: string; timeoutMs?: number } = {},
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? 600_000;
  return new Promise<string>((resolve, reject) => {
    let child;
    try {
      child = spawn('git', args, {
        cwd: options.cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(new Error(`failed to start git: ${messageOf(error)}`));
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const timeoutError = (): Error =>
      new Error(`git ${args.join(' ')} timed out after ${timeoutMs}ms`);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // The close/error handler settles (as a timeout) regardless.
      }
    }, timeoutMs);
    child.stdout.on('data', (data: Buffer) => {
      stdout += data.toString('utf8');
    });
    child.stderr.on('data', (data: Buffer) => {
      stderr += data.toString('utf8');
    });
    child.on('error', (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(
        timedOut
          ? timeoutError()
          : new Error(`failed to start git: ${messageOf(error)}`),
      );
    });
    child.on('close', (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (timedOut) {
        reject(timeoutError());
        return;
      }
      if (code === 0) {
        resolve(stdout);
        return;
      }
      const detail = (stderr || stdout).trim();
      reject(
        new Error(
          `git ${args.join(' ')} failed with exit code ${code ?? 1}${detail ? `: ${detail}` : ''}`,
        ),
      );
    });
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Current HEAD sha of the repository at `dir`. */
export async function headSha(dir: string): Promise<string> {
  return (await runGit(['rev-parse', 'HEAD'], { cwd: dir })).trim();
}

/** Current branch name at `dir`, or '' when detached. */
export async function currentBranch(dir: string): Promise<string> {
  const branch = (
    await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir })
  ).trim();
  return branch === 'HEAD' ? '' : branch;
}

/**
 * Clone `repoUrl` into `dir` (with `--branch` when set) or sync the
 * canonical clone already there. Returns the resulting HEAD sha.
 */
export async function cloneOrSync(
  dir: string,
  repoUrl: string,
  branch: string | null,
): Promise<string> {
  if (existsSync(join(dir, '.git'))) {
    await runGit(['fetch', '--prune', 'origin'], { cwd: dir });
    let target = branch;
    if (!target) {
      try {
        target =
          (
            await runGit(
              ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
              { cwd: dir },
            )
          )
            .trim()
            .replace(/^origin\//, '') || null;
      } catch {
        target = (await currentBranch(dir)) || null;
      }
    }
    if (!target) {
      target = (await currentBranch(dir)) || null;
    }
    if (target) {
      await runGit(['checkout', target], { cwd: dir });
      await runGit(['reset', '--hard', `origin/${target}`], { cwd: dir });
    }
    return headSha(dir);
  }
  mkdirSync(dirname(dir), { recursive: true });
  const args = ['clone'];
  if (branch) {
    args.push('--branch', branch);
  }
  args.push(repoUrl, dir);
  await runGit(args);
  return headSha(dir);
}

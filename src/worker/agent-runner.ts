import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

/** Result contract every AgentRunner must produce (evidence v0.0.1). */
export interface AgentResult {
  exitCode: number;
  summary: string;
  filesChanged: string[];
}

export type AgentChunkHandler = (chunk: string) => void;

/**
 * Local agent execution behind one daemon run.
 * v0.0.1 runs a single job at a time; a future slot pool can call this
 * interface concurrently without changing it.
 */
export interface AgentRunner {
  readonly agentType: string;
  /** Reject fast when the backing command is missing (checked before claim). */
  checkAvailable(): Promise<void>;
  run(
    prompt: string,
    workdir: string,
    onChunk: AgentChunkHandler,
    signal?: AbortSignal,
  ): Promise<AgentResult>;
}

export class UnknownAgentTypeError extends Error {
  constructor(agentType: string) {
    super(
      `Unknown agentType "${agentType}"; supported adapters: ${SUPPORTED_AGENT_TYPES.join(', ')}`,
    );
    this.name = 'UnknownAgentTypeError';
  }
}

/** Adapter registry (00005): every AgentRunner resolves by Dispatch.agentType. */
export const SUPPORTED_AGENT_TYPES = [
  'opencode',
  'agy',
  'cursor',
  'custom',
] as const;

export type SupportedAgentType = (typeof SUPPORTED_AGENT_TYPES)[number];

/** SDW skills every runner loads before execution (identical principles). */
export const REQUIRED_SDW_SKILLS = ['sdw-rules', 'sdw-router', 'sdw-spec'] as const;

/**
 * Verify the required SDW skills are installed before execution.
 * Same rule set for every adapter; throws before claim when missing.
 */
export function verifySdwSkillsPresent(
  searchFrom: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): void {
  const candidates = [
    (env.SDW_SKILLS_DIR ?? '').trim(),
    join(searchFrom, '.agents', 'skills'),
    join(searchFrom, 'skills'),
  ].filter(Boolean);
  const missing = REQUIRED_SDW_SKILLS.filter(
    (skill) =>
      !candidates.some((root) => existsSync(join(root, skill, 'SKILL.md'))),
  );
  if (missing.length > 0) {
    throw new Error(
      `Required SDW skills missing: ${missing.join(', ')}; ` +
        `install them under .agents/skills/ so every runner shares the same principles`,
    );
  }
}

/** Build the agent prompt from dispatch/task data. */
export function buildPrompt(input: {
  title: string;
  specMarkdown: string;
  agentTemplate?: string | null;
}): string {
  const parts: string[] = [
    'Follow the principles in .agents/skills/sdw-rules/SKILL.md (identical across all runners).',
  ];
  if (input.agentTemplate && input.agentTemplate.trim()) {
    parts.push(input.agentTemplate.trim());
  }
  parts.push(`# ${input.title}`);
  if (input.specMarkdown.trim()) {
    parts.push(input.specMarkdown);
  }
  return parts.join('\n\n');
}

const MAX_OUTPUT_CHARS = 262144;
const SUMMARY_TAIL_CHARS = 1000;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function runOnce(command: string, args: string[], timeoutMs: number): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { stdio: 'ignore' });
    } catch (error) {
      reject(error);
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`"${command}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(code);
      } else {
        reject(new Error(`"${command}" exited with code ${code ?? 1}`));
      }
    });
  });
}

/** Shared child-process driver: streams stdout/stderr chunks, honours abort. */
function runStreamingAgent(
  command: string,
  args: string[],
  workdir: string,
  onChunk: AgentChunkHandler,
  signal: AbortSignal | undefined,
  label: string,
): Promise<AgentResult> {
  return new Promise<AgentResult>((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: workdir,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(
        new Error(`failed to start "${command}": ${messageOf(error)}`),
      );
      return;
    }
    let output = '';
    let settled = false;
    let killTimer: NodeJS.Timeout | null = null;
    const cleanup = (): void => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        if (!settled) {
          child.kill('SIGKILL');
        }
      }, 5000);
    };
    const append = (data: Buffer): void => {
      const text = data.toString('utf8');
      if (!text) {
        return;
      }
      output += text;
      if (output.length > MAX_OUTPUT_CHARS) {
        output = output.slice(-MAX_OUTPUT_CHARS);
      }
      onChunk(text);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    child.on('error', (error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(new Error(`failed to start "${command}": ${messageOf(error)}`));
    });
    child.on('close', (code, abortSignal) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      const exitCode = code ?? 1;
      const tail = output.trim().slice(-SUMMARY_TAIL_CHARS);
      const summary =
        tail ||
        `${label} agent exited with code ${exitCode}${abortSignal ? ` (signal ${abortSignal})` : ''}`;
      resolve({ exitCode, summary, filesChanged: [] });
    });
  });
}

/**
 * Default runner: shells the `opencode` CLI as `opencode run "<prompt>"`.
 * The daemon ignores runner self-reported filesChanged; git status in the
 * per-run worktree is the source of truth (00007).
 */
export class OpencodeRunner implements AgentRunner {
  readonly agentType = 'opencode';

  constructor(
    private readonly command: string = (process.env.OPENCODE_BIN ?? '').trim() ||
      'opencode',
    private readonly model: string | null = (process.env.OPENCODE_MODEL ?? '').trim() ||
      null,
  ) {}

  async checkAvailable(): Promise<void> {
    try {
      await runOnce(this.command, ['--version'], 10000);
    } catch (error) {
      throw new Error(
        `opencode command "${this.command}" is not available in PATH; ` +
          `install opencode or set OPENCODE_BIN: ${messageOf(error)}`,
      );
    }
  }

  run(
    prompt: string,
    workdir: string,
    onChunk: AgentChunkHandler,
    signal?: AbortSignal,
  ): Promise<AgentResult> {
    const args =
      this.model !== null
        ? ['run', '--model', this.model, prompt]
        : ['run', prompt];
    return runStreamingAgent(
      this.command,
      args,
      workdir,
      onChunk,
      signal,
      'opencode',
    );
  }
}

/**
 * Generic adapter runner for `agy`, `cursor`, and `custom` templates:
 * shells `<command> [...extraArgs] [--model <model>] "<prompt>"`.
 */
export class CommandRunner implements AgentRunner {
  constructor(
    readonly agentType: string,
    private readonly command: string,
    private readonly model: string | null = null,
    private readonly extraArgs: string[] = [],
  ) {}

  async checkAvailable(): Promise<void> {
    try {
      await runOnce(this.command, ['--version'], 10000);
    } catch (error) {
      throw new Error(
        `${this.agentType} command "${this.command}" is not available in PATH; ` +
          `install it or set the adapter bin env: ${messageOf(error)}`,
      );
    }
  }

  run(
    prompt: string,
    workdir: string,
    onChunk: AgentChunkHandler,
    signal?: AbortSignal,
  ): Promise<AgentResult> {
    const args = [
      ...this.extraArgs,
      ...(this.model !== null ? ['--model', this.model] : []),
      prompt,
    ];
    return runStreamingAgent(
      this.command,
      args,
      workdir,
      onChunk,
      signal,
      this.agentType,
    );
  }
}

function trimmedEnv(env: NodeJS.ProcessEnv, name: string): string {
  return (env[name] ?? '').trim();
}

/**
 * Select the runner for a dispatch through the adapter registry;
 * unknown types (or a custom adapter without CUSTOM_AGENT_BIN) fail fast
 * before claim so work never leaves the queue for an unrunnable adapter.
 */
export function createRunner(
  agentType: string,
  env: NodeJS.ProcessEnv = process.env,
): AgentRunner {
  if (agentType === 'opencode') {
    return new OpencodeRunner(
      trimmedEnv(env, 'OPENCODE_BIN') || 'opencode',
      trimmedEnv(env, 'OPENCODE_MODEL') || null,
    );
  }
  if (agentType === 'agy') {
    return new CommandRunner(
      'agy',
      trimmedEnv(env, 'AGY_BIN') || 'agy',
      trimmedEnv(env, 'AGY_MODEL') || null,
      ['run'],
    );
  }
  if (agentType === 'cursor') {
    return new CommandRunner(
      'cursor',
      trimmedEnv(env, 'CURSOR_BIN') || 'cursor',
      trimmedEnv(env, 'CURSOR_MODEL') || null,
      ['run'],
    );
  }
  if (agentType === 'custom') {
    const command = trimmedEnv(env, 'CUSTOM_AGENT_BIN');
    if (!command) {
      throw new Error(
        'custom adapter requires CUSTOM_AGENT_BIN to be set; ' +
          'no agent command configured, failing before claim',
      );
    }
    const extraArgs = trimmedEnv(env, 'CUSTOM_AGENT_ARGS')
      ? trimmedEnv(env, 'CUSTOM_AGENT_ARGS').split(/\s+/).filter(Boolean)
      : [];
    return new CommandRunner(
      'custom',
      command,
      trimmedEnv(env, 'CUSTOM_AGENT_MODEL') || null,
      extraArgs,
    );
  }
  throw new UnknownAgentTypeError(agentType);
}

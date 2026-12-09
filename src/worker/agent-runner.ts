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
    super(`Unknown agentType "${agentType}"; v0.0.1 supports only "opencode"`);
    this.name = 'UnknownAgentTypeError';
  }
}

/** Build the agent prompt from dispatch/task data. */
export function buildPrompt(input: {
  title: string;
  specMarkdown: string;
  agentTemplate?: string | null;
}): string {
  const parts: string[] = [];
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

/**
 * Default runner: shells the `opencode` CLI as `opencode run "<prompt>"`.
 * v0.0.1 reports no filesChanged (git-based detection is future work);
 * the evidence field is still carried through finish.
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
    return new Promise<AgentResult>((resolve, reject) => {
      let child;
      try {
        child = spawn(this.command, args, {
          cwd: workdir,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        reject(
          new Error(
            `failed to start "${this.command}": ${messageOf(error)}`,
          ),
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
        reject(
          new Error(
            `failed to start "${this.command}": ${messageOf(error)}`,
          ),
        );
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
          `opencode agent exited with code ${exitCode}${abortSignal ? ` (signal ${abortSignal})` : ''}`;
        resolve({ exitCode, summary, filesChanged: [] });
      });
    });
  }
}

/** Select the runner for a dispatch; unknown types fail fast before claim. */
export function createRunner(agentType: string): AgentRunner {
  if (agentType === 'opencode') {
    return new OpencodeRunner();
  }
  throw new UnknownAgentTypeError(agentType);
}

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { createRunner, type AgentRunner } from './worker/agent-runner.js';
import type { Evidence, Handoff, Task } from './types.js';

/**
 * Coordinator agent config (00005 AC9). Disabled unless explicitly enabled:
 * `COORDINATOR_ENABLED=1` plus `COORDINATOR_AGENT_TYPE` (default `opencode`)
 * and an optional `COORDINATOR_MODEL`. The coordinator summarizes handoffs
 * and authors follow-up tasks/spec markdown through the same adapter
 * registry as workers; it never executes project tasks.
 */
export interface CoordinatorConfig {
  agentType: string;
  model: string | null;
}

export function resolveCoordinatorConfig(
  env: NodeJS.ProcessEnv = process.env,
): CoordinatorConfig | null {
  const raw = (env.COORDINATOR_ENABLED ?? '').trim().toLowerCase();
  if (!['1', 'true', 'yes', 'on'].includes(raw)) {
    return null;
  }
  return {
    agentType: (env.COORDINATOR_AGENT_TYPE ?? '').trim() || 'opencode',
    model: (env.COORDINATOR_MODEL ?? '').trim() || null,
  };
}

/**
 * Build the coordinator runner through the adapter registry, honouring the
 * configured model via the same per-adapter env names workers use.
 */
export function createCoordinatorRunner(
  config: CoordinatorConfig,
  env: NodeJS.ProcessEnv = process.env,
): AgentRunner {
  if (!config.model) {
    return createRunner(config.agentType, env);
  }
  const overlay: NodeJS.ProcessEnv = { ...env };
  if (config.agentType === 'opencode') {
    overlay.OPENCODE_MODEL = config.model;
  } else if (config.agentType === 'agy') {
    overlay.AGY_MODEL = config.model;
  } else if (config.agentType === 'cursor') {
    overlay.CURSOR_MODEL = config.model;
  } else if (config.agentType === 'custom') {
    overlay.CUSTOM_AGENT_MODEL = config.model;
  }
  return createRunner(config.agentType, overlay);
}

export function buildCoordinatorPrompt(input: {
  handoff: Handoff;
  originTitle: string;
  priorEvidence: Evidence | null;
}): string {
  const { handoff, originTitle, priorEvidence } = input;
  const lines = [
    'You are the orchestrator coordinator agent. Summarize the handoff below and propose concrete follow-up work.',
    'Do not execute project tasks; only summarize and author follow-up tasks or spec markdown.',
    '',
    `Origin task: "${originTitle}" (handoff ${handoff.id}, status ${handoff.status}).`,
    '',
    '## Handoff summary',
    handoff.summary,
    '',
    `## Blockers: ${handoff.blockers.length > 0 ? handoff.blockers.join('; ') : 'none recorded'}`,
    `## Next steps: ${handoff.nextSteps.length > 0 ? handoff.nextSteps.join('; ') : 'none recorded'}`,
    `## Files changed: ${handoff.filesChanged.length > 0 ? handoff.filesChanged.join(', ') : 'none'}`,
  ];
  if (priorEvidence) {
    lines.push(
      '',
      `## Prior evidence: ${priorEvidence.summary} (exitCode ${priorEvidence.exitCode})`,
    );
  }
  return lines.join('\n');
}

export interface CoordinatorInput {
  handoff: Handoff;
  originTitle: string;
  priorEvidence: Evidence | null;
  /** Auto-created follow-up task, when the handoff status spawned one. */
  followUpTask: Task | null;
}

/**
 * Run the coordinator once. On success the summary is appended to the
 * follow-up task spec (when one exists) and returned. Throws on runner
 * failure; callers must catch so a coordinator failure never blocks the
 * worker finish or the automatic follow-up.
 */
export async function runCoordinator(
  input: CoordinatorInput,
  db: Database.Database,
  config: CoordinatorConfig,
  runnerFactory: (agentType: string, model: string | null) => AgentRunner,
): Promise<{ summary: string; followUpTaskId: string | null }> {
  const runner = runnerFactory(config.agentType, config.model);
  const prompt = buildCoordinatorPrompt({
    handoff: input.handoff,
    originTitle: input.originTitle,
    priorEvidence: input.priorEvidence,
  });
  const workdir = mkdtempSync(join(tmpdir(), 'orchestrator-coordinator-'));
  try {
    let output = '';
    const result = await runner.run(prompt, workdir, (chunk: string) => {
      output += chunk;
    });
    const summary =
      result.summary.trim() ||
      output.trim().slice(-1000) ||
      'coordinator produced no summary';
    let followUpTaskId: string | null = null;
    if (input.followUpTask) {
      const current = db
        .prepare('SELECT * FROM tasks WHERE id = ?')
        .get(input.followUpTask.id) as Task | undefined;
      if (current) {
        const ts = new Date().toISOString();
        db.prepare('UPDATE tasks SET specMarkdown = ?, updatedAt = ? WHERE id = ?').run(
          `${current.specMarkdown}\n\n## Coordinator summary\n${summary}`,
          ts,
          current.id,
        );
        followUpTaskId = current.id;
      }
    }
    return { summary, followUpTaskId };
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
}

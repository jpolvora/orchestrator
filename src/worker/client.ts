import type {
  AgentDescriptor,
  Dispatch,
  Evidence,
  FollowUpContext,
  ProjectSummary,
  Run,
  Task,
  WorkerProjectAssignment,
  WorkerProjectStatus,
} from '../types.js';

/** HTTP failures with the status code preserved for retry/approval decisions. */
export class WorkerApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message);
    this.name = 'WorkerApiError';
  }
}

export interface ClaimedJob {
  dispatch: Dispatch;
  run: Run;
  task: Task;
  /** Project payload (00007) the worker clones/syncs before running. */
  project: ProjectSummary;
  /** Adapter descriptor (00005 AC7) so the worker selects the matching adapter. */
  agent?: AgentDescriptor;
  /** Follow-up context (00005 AC5) when the task continues an origin handoff. */
  followUpContext?: FollowUpContext;
}

/** Assignment view returned by the orchestrator (00007 AC2). */
export interface ProjectAssignmentView extends WorkerProjectAssignment {
  project: ProjectSummary;
}

type PollNextResult = {
  dispatch: Dispatch;
  task: Task;
  project?: ProjectSummary;
  agent?: AgentDescriptor;
  followUpContext?: FollowUpContext;
} | null;

async function request(
  baseUrl: string,
  key: string | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = {};
  if (key) {
    headers.authorization = `Bearer ${key}`;
  }
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    return { status: response.status, body: parsed };
  } finally {
    clearTimeout(timeout);
  }
}

function responseMessage(body: unknown, fallback: string): string {
  if (typeof body === 'object' && body !== null) {
    const message = (body as Record<string, unknown>).message;
    if (typeof message === 'string' && message) {
      return message;
    }
  }
  return fallback;
}

function responseCode(body: unknown): string | null {
  if (typeof body === 'object' && body !== null) {
    const code = (body as Record<string, unknown>).error;
    if (typeof code === 'string' && code) {
      return code;
    }
  }
  return null;
}

function throwIfError(status: number, body: unknown, what: string): void {
  if (status >= 200 && status < 300) {
    return;
  }
  throw new WorkerApiError(
    status,
    responseCode(body),
    `${what}: ${responseMessage(body, `request failed with status ${status}`)}`,
  );
}

/** Slot capacity report carried in heartbeats (AC13). */
export interface SlotReport {
  total: number;
  busy: number;
  available: number;
}

/** Minimal REST client for the worker pull protocol (no sqlite on workers). */
export interface WorkerClient {
  subscribeWorker(
    baseUrl: string,
    name: string,
    capabilities: string[],
    options?: { slotsTotal?: number; orchestratorUrl?: string | null },
  ): Promise<{ id: string }>;
  pollNext(
    baseUrl: string,
    key: string | null,
    capabilities: string[],
  ): Promise<PollNextResult>;
  claimDispatch(
    baseUrl: string,
    key: string | null,
    dispatchId: string,
    workerId: string | null,
  ): Promise<ClaimedJob>;
  postHeartbeat(
    baseUrl: string,
    key: string | null,
    slots?: SlotReport,
    capabilities?: string[],
  ): Promise<void>;
  postRunLog(
    baseUrl: string,
    key: string | null,
    runId: string,
    chunk: string,
  ): Promise<void>;
  finishDispatch(
    baseUrl: string,
    key: string | null,
    dispatchId: string,
    evidence: Evidence,
  ): Promise<void>;
  listProjectAssignments(
    baseUrl: string,
    key: string | null,
  ): Promise<ProjectAssignmentView[]>;
  reportProjectStatus(
    baseUrl: string,
    key: string | null,
    projectId: string,
    status: WorkerProjectStatus,
    options?: { headSha?: string | null; error?: string | null },
  ): Promise<ProjectAssignmentView>;
}

export const realWorkerClient: WorkerClient = {
  async subscribeWorker(baseUrl, name, capabilities, options) {
    const body: Record<string, unknown> = {
      name,
      capabilities,
    };
    if (options?.slotsTotal !== undefined) {
      body.slots = options.slotsTotal;
    }
    if (options?.orchestratorUrl) {
      body.orchestratorUrl = options.orchestratorUrl;
    }
    const { status, body: response } = await request(baseUrl, null, 'POST', '/api/v1/workers/subscribe', body);
    throwIfError(status, response, 'subscribe worker');
    return response as { id: string };
  },

  async pollNext(baseUrl, key, capabilities) {
    const query = encodeURIComponent(capabilities.join(','));
    const { status, body } = await request(
      baseUrl,
      key,
      'GET',
      `/api/v1/dispatches/next?capabilities=${query}`,
    );
    if (status === 204) {
      return null;
    }
    throwIfError(status, body, 'poll next dispatch');
    const record = body as Dispatch & {
      task: Task;
      project?: ProjectSummary;
      agent?: AgentDescriptor;
      followUpContext?: FollowUpContext;
    };
    const { task, project, agent, followUpContext, ...dispatch } = record;
    return {
      dispatch,
      task,
      ...(project !== undefined ? { project } : {}),
      ...(agent !== undefined ? { agent } : {}),
      ...(followUpContext !== undefined ? { followUpContext } : {}),
    };
  },

  async claimDispatch(baseUrl, key, dispatchId, workerId) {
    const { status, body } = await request(
      baseUrl,
      key,
      'POST',
      `/api/v1/dispatches/${encodeURIComponent(dispatchId)}/claim`,
      workerId ? { workerId } : {},
    );
    throwIfError(status, body, `claim dispatch ${dispatchId}`);
    return body as ClaimedJob;
  },

  async postHeartbeat(baseUrl, key, slots, capabilities) {
    const { status, body } = await request(
      baseUrl,
      key,
      'POST',
      '/api/v1/workers/heartbeat',
      slots || capabilities
        ? {
            ...(slots ? { slots } : {}),
            ...(capabilities?.length ? { capabilities } : {}),
          }
        : {},
    );
    throwIfError(status, body, 'worker heartbeat');
  },

  async postRunLog(baseUrl, key, runId, chunk) {
    const { status, body } = await request(
      baseUrl,
      key,
      'POST',
      `/api/v1/runs/${encodeURIComponent(runId)}/logs`,
      { chunk },
    );
    throwIfError(status, body, `run log for ${runId}`);
  },

  async finishDispatch(baseUrl, key, dispatchId, evidence) {
    const { status, body } = await request(
      baseUrl,
      key,
      'POST',
      `/api/v1/dispatches/${encodeURIComponent(dispatchId)}/finish`,
      evidence,
    );
    throwIfError(status, body, `finish dispatch ${dispatchId}`);
  },

  async listProjectAssignments(baseUrl, key) {
    const { status, body } = await request(
      baseUrl,
      key,
      'GET',
      '/api/v1/workers/me/project-assignments',
    );
    throwIfError(status, body, 'list project assignments');
    return (Array.isArray(body) ? body : []) as ProjectAssignmentView[];
  },

  async reportProjectStatus(baseUrl, key, projectId, statusValue, options) {
    const payload: Record<string, unknown> = { status: statusValue };
    if (options?.headSha !== undefined) {
      payload.headSha = options.headSha;
    }
    if (options?.error !== undefined) {
      payload.error = options.error;
    }
    const { status, body } = await request(
      baseUrl,
      key,
      'POST',
      `/api/v1/workers/me/project-assignments/${encodeURIComponent(projectId)}/status`,
      payload,
    );
    throwIfError(status, body, `report project status for ${projectId}`);
    return body as ProjectAssignmentView;
  },
};

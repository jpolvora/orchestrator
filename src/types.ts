export type TaskStatus =
  | 'backlog'
  | 'ready'
  | 'dispatched'
  | 'running'
  | 'done'
  | 'failed';

export type DispatchStatus =
  | 'queued'
  | 'claimed'
  | 'running'
  | 'succeeded'
  | 'failed';

export type RunStatus = 'running' | 'succeeded' | 'failed';

export type WorkerStatus = 'pending' | 'approved' | 'denied';

export interface Project {
  id: string;
  name: string;
  repoUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Task {
  id: string;
  projectId: string;
  title: string;
  specMarkdown: string;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
}

export interface WorkerRecord {
  id: string;
  name: string;
  status: WorkerStatus;
  keyHash: string | null;
  capabilities: string;
  orchestratorUrl: string | null;
  lastHeartbeat: string | null;
  createdAt: string;
  updatedAt: string;
  approvedAt: string | null;
}

export interface Dispatch {
  id: string;
  taskId: string;
  workerId: string | null;
  status: DispatchStatus;
  agentType: string;
  agentTemplate: string | null;
  createdAt: string;
  updatedAt: string;
  claimedAt: string | null;
  finishedAt: string | null;
}

export interface Run {
  id: string;
  dispatchId: string;
  taskId: string;
  status: RunStatus;
  evidenceJson: string | null;
  exitCode: number | null;
  startedAt: string;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** One streamed chunk of run output, owned by the orchestrator. */
export interface RunLog {
  id: string;
  runId: string;
  chunk: string;
  createdAt: string;
}

/** Evidence v0.0.1 schema from the 00001 specification. */
export interface Evidence {
  summary: string;
  filesChanged: string[];
  exitCode: number;
}

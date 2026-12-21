export type TaskStatus =
  | 'backlog'
  | 'ready'
  | 'dispatched'
  | 'running'
  | 'done'
  | 'failed'
  | 'cancelled';

export type DispatchStatus =
  | 'queued'
  | 'claimed'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export type RunStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';

export type WorkerStatus = 'pending' | 'approved' | 'denied';

export interface Project {
  id: string;
  name: string;
  repoUrl: string | null;
  branch: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Compact project payload carried to workers on prepare/next/claim (00007). */
export interface ProjectSummary {
  id: string;
  name: string;
  repoUrl: string | null;
  branch: string | null;
}

export type WorkerProjectStatus = 'pending' | 'preparing' | 'ready' | 'failed';

/** Durable per-worker project assignment (00007). */
export interface WorkerProjectAssignment {
  workerId: string;
  projectId: string;
  status: WorkerProjectStatus;
  headSha: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ProjectWorkspaceStatus = 'absent' | 'syncing' | 'ready' | 'failed';

/** Orchestrator tracking-workspace metadata per project (00007 AC14). */
export interface ProjectWorkspace {
  projectId: string;
  status: ProjectWorkspaceStatus;
  headSha: string | null;
  branch: string | null;
  deliveryBranch: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Delivery outcome reported by the worker in run evidence (00007). */
export interface DeliveryInfo {
  branch: string | null;
  commitSha: string | null;
  pushed: boolean;
}

export interface Task {
  id: string;
  projectId: string;
  title: string;
  specMarkdown: string;
  status: TaskStatus;
  /** Set when this task was auto-created (or explicitly created) as a follow-up to a handoff. */
  originHandoffId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkerRecord {
  id: string;
  name: string;
  status: WorkerStatus;
  keyHash: string | null;
  capabilities: string;
  slotsTotal: number;
  slotsBusy: number;
  slotsAvailable: number;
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
  delivery?: DeliveryInfo;
}

/** Handoff status v0.0.1 (00005): success terminates the chain, others spawn a follow-up. */
export type HandoffStatus = 'success' | 'partial' | 'failed' | 'blocked';

export interface HandoffTestEntry {
  name: string;
  command: string | null;
  status: string;
  result: string | null;
}

/** Structured handoff stored alongside run evidence (00005 AC1). */
export interface Handoff {
  id: string;
  dispatchId: string;
  runId: string;
  taskId: string;
  status: HandoffStatus;
  summary: string;
  filesChanged: string[];
  tests: HandoffTestEntry[];
  blockers: string[];
  nextSteps: string[];
  artifacts: string[];
  createdAt: string;
}

/** Dispatch context returned to the worker for follow-up tasks (00005 AC5). */
export interface FollowUpContext {
  originHandoffId: string;
  originHandoff: Handoff;
  /** Evidence stored on the origin run, when present. */
  priorEvidence: Evidence | null;
}

/** Adapter descriptor returned on claim/next so the worker selects the matching adapter (00005 AC7). */
export interface AgentDescriptor {
  agentType: string;
  agentTemplate: string | null;
  /** Model configured for this agentType (per-adapter env), when set. */
  model: string | null;
}


export type SpecDraftStatus =
  | 'generating'
  | 'needs_answers'
  | 'ready'
  | 'failed'
  | 'accepted';

export interface SpecDraftQuestion {
  id: string;
  text: string;
}

export interface SpecDraftAnswer {
  questionId: string;
  text: string;
  round?: number;
}

export interface SpecDraft {
  id: string;
  projectId: string;
  rawIdea: string;
  title: string | null;
  generatedSpec: string | null;
  questions: SpecDraftQuestion[];
  answers: SpecDraftAnswer[];
  status: SpecDraftStatus;
  agentType: string;
  model: string | null;
  rounds: number;
  error: string | null;
  acceptedTaskId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Options for a single workflow run. */
export interface ExecuteOptions {
  /** Batch identity stamped onto every node's execution context. */
  readonly batch?: import('../executor/types.js').RunBatchContext;
}

/** Declarative DAG node. Inputs may contain `nodes.<id>.output` references. */
export interface WorkflowNode {
  readonly id: string;
  readonly type: string;
  readonly depends_on?: readonly string[];
  readonly inputs?: Readonly<Record<string, unknown>>;
  /** What to do when the node exhausts its retries: fail the workflow or skip the node. */
  readonly onFailure?: 'fail' | 'skip';
}

export interface WorkflowDefinition {
  readonly id?: string;
  readonly nodes: readonly WorkflowNode[];
}

export type NodeStatus = 'succeeded' | 'failed' | 'skipped' | 'cancelled';

export interface NodeRunResult {
  readonly nodeId: string;
  readonly type: string;
  readonly status: NodeStatus;
  readonly attempts: number;
  readonly output?: unknown;
  readonly error?: string;
  readonly startedAt: string;
  readonly finishedAt: string;
}

export type WorkflowRunStatus = 'running' | 'succeeded' | 'failed' | 'partial';

export interface WorkflowRun {
  readonly id: string;
  readonly status: WorkflowRunStatus;
  readonly nodes: Readonly<Record<string, NodeRunResult>>;
  readonly error?: string;
  readonly startedAt: string;
  readonly finishedAt?: string;
}

export interface WorkflowEngineService {
  /** Starts a run and returns the live run handle; polling the run object reflects progress. */
  start(definition: WorkflowDefinition, options?: ExecuteOptions): WorkflowRun;
  /** Runs the workflow to completion. */
  run(definition: WorkflowDefinition, options?: ExecuteOptions): Promise<WorkflowRun>;
  /** Latest snapshot of a run, if the id is known. */
  get(runId: string): WorkflowRun | undefined;
  /** Lists runs, newest first. */
  list(): readonly WorkflowRun[];
  onChange(listener: (run: WorkflowRun) => void): () => void;
}

export const WORKFLOW_SERVICE = 'workflow';

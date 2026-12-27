import type { Disposer } from '../kernel/types.js';

export type { Disposer };

/** Failure-handling contract declared by each executor. */
export interface FailureContract {
  /** Whether the workflow engine may retry a failed attempt. */
  readonly retryable: boolean;
  /** Maximum number of retries after the first attempt. */
  readonly maxRetries: number;
  /** Hard limit for a single attempt, in milliseconds. */
  readonly timeoutMs: number;
}

/** Batch identity shared by the nodes of one pipeline run. */
export interface RunBatchContext {
  readonly runId: string;
  readonly batchId: string;
}

/** Runtime information passed to an executor for each node execution. */
export interface ExecutionContext {
  readonly workflowId: string;
  readonly nodeId: string;
  /** Resolved inputs: `nodes.<id>.output` references are already replaced. */
  readonly inputs: Readonly<Record<string, unknown>>;
  /** Read a service from the host context. */
  get<T = unknown>(name: string): T;
  /** Read a service from the host context if present. */
  tryGet<T = unknown>(name: string): T | undefined;
  /** Batch identity for this run, when the runner is a managed pipeline. */
  getBatchContext?(): RunBatchContext | undefined;
}

export interface Executor<NodeInput = unknown, Output = unknown> {
  readonly type: string;
  execute(node: NodeInput, context: ExecutionContext): Promise<Output> | Output;
  readonly failureContract: FailureContract;
}

export type ExecutorChangeListener = () => void;

export interface ExecutorInfo {
  readonly type: string;
  readonly failureContract: FailureContract;
}

export interface ExecutorRegistryService {
  register(type: string, executor: Executor): Disposer;
  get(type: string): Executor | undefined;
  list(): ReadonlyArray<ExecutorInfo>;
  onChange(listener: ExecutorChangeListener): Disposer;
}

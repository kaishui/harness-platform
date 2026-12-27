import type { ExecutionContext, RunBatchContext } from '../executor/types.js';

/**
 * Identity of the batch a node executes for.
 *
 * The pipeline runner stamps `getBatchContext()` onto the execution context of
 * every node in a run, so downstream nodes can read the same `runId`/`batchId`
 * the ingest node produced. Outside a managed pipeline (a plain workflow run)
 * the context is absent and nodes fall back to their own inputs.
 */
export type BatchContext = RunBatchContext;

/** Read the batch context attached to a node execution. */
export function readBatchContext(context: ExecutionContext): BatchContext | undefined {
  return context.getBatchContext?.();
}

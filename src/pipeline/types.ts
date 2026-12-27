import type { WorkflowDefinition, WorkflowNode, WorkflowRunStatus } from '../workflow/types.js';

/**
 * Exogenous triggers for a pipeline run.
 *
 * `manual` is an explicit request; `cron` comes from the schedule node. The
 * trigger is recorded on every run so an auditor can tell an ad-hoc run from
 * a scheduled one.
 */
export type TriggerKind = 'manual' | 'cron' | 'http';

export interface RunTrigger {
  readonly kind: TriggerKind;
  readonly at: string;
  /** Cron expression when `kind === 'cron'`. */
  readonly schedule?: string;
}

export interface PipelineNodeRecord {
  readonly nodeId: string;
  readonly type: string;
  readonly status: 'succeeded' | 'failed' | 'skipped' | 'cancelled';
  readonly attempts: number;
  /** SHA-256 of the canonical node output; null when the node produced none. */
  readonly outputSha256: string | null;
  readonly error?: string;
  readonly startedAt: string;
  readonly finishedAt: string;
}

export interface PipelineRunRecord {
  readonly id: string;
  readonly pipelineId: string;
  readonly definitionHash: string;
  readonly runId: string;
  readonly batchId: string;
  readonly trigger: RunTrigger;
  readonly status: WorkflowRunStatus;
  readonly nodes: Readonly<Record<string, PipelineNodeRecord>>;
  readonly workflowRunId: string;
  readonly error?: string;
  readonly startedAt: string;
  readonly finishedAt?: string;
}

/** A pipeline is configuration data: an ordered chain of nodes, nothing more. */
export interface PipelineDefinition extends WorkflowDefinition {
  readonly id: string;
  readonly description?: string;
}

export interface DefinePipelineRequest {
  readonly id: string;
  readonly description?: string;
  readonly nodes: readonly WorkflowNode[];
}

export interface RunPipelineRequest {
  readonly trigger?: TriggerKind;
  /** When the run comes from a schedule, the cron expression that fired it. */
  readonly schedule?: string;
}

export interface PipelineChangeListener {
  (event: { readonly pipelineId: string; readonly action: 'defined' | 'removed' }): void;
}

export interface PipelineRunListener {
  (run: PipelineRunRecord): void;
}

/**
 * The pipeline kernel: a pipeline-agnostic manager that registers definitions,
 * computes their snapshot hash and runs them with batch identity.
 */
export interface PipelineKernelService {
  define(request: DefinePipelineRequest): PipelineDefinition;
  remove(pipelineId: string): void;
  get(pipelineId: string): PipelineDefinition | undefined;
  list(): readonly PipelineDefinition[];
  /** Stable digest of a pipeline's node sequence; reproducible per definition. */
  definitionHash(pipelineId: string): string | undefined;
  /** Execute a registered pipeline to completion. */
  run(pipelineId: string, request?: RunPipelineRequest): Promise<PipelineRunRecord>;
  /** Execute and also return the full node outputs (demo/CLI use). */
  runWithOutputs(
    pipelineId: string,
    request?: RunPipelineRequest,
  ): Promise<{ record: PipelineRunRecord; outputs: Readonly<Record<string, unknown>> }>;
  getRun(runId: string): PipelineRunRecord | undefined;
  listRuns(pipelineId?: string): readonly PipelineRunRecord[];
  onChange(listener: PipelineChangeListener): () => void;
  onRun(listener: PipelineRunListener): () => void;
}

export const PIPELINE_KERNEL_SERVICE = 'pipelineKernel';

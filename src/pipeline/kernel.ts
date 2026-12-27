import type { Context, Plugin } from '../kernel/types.js';
import { canonicalize, sha256 } from '../kernel/canonical.js';
import { WorkflowValidationError } from '../workflow/engine.js';
import {
  WORKFLOW_SERVICE,
  type WorkflowEngineService,
  type WorkflowNode,
} from '../workflow/types.js';
import {
  PIPELINE_KERNEL_SERVICE,
  type DefinePipelineRequest,
  type PipelineChangeListener,
  type PipelineDefinition,
  type PipelineKernelService,
  type PipelineNodeRecord,
  type PipelineRunListener,
  type PipelineRunRecord,
  type RunPipelineRequest,
  type RunTrigger,
} from './types.js';

/** Raised when a pipeline request cannot be satisfied. */
export class PipelineError extends Error {
  constructor(
    readonly code: 'NOT_FOUND' | 'INVALID_ARGUMENT' | 'CONFLICT' | 'FAILED_PRECONDITION',
    message: string,
  ) {
    super(message);
    this.name = 'PipelineError';
  }
}

const PIPELINE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Deterministic digest of a node sequence, independent of key order. */
export function hashPipelineNodes(nodes: readonly WorkflowNode[]): string {
  return sha256(canonicalize(nodes));
}

/**
 * Normalize a definition so the hash covers exactly the executable surface:
 * node order, ids, types, dependencies, inputs and failure policy.
 */
function normalizeNodes(nodes: readonly WorkflowNode[]): WorkflowNode[] {
  return nodes.map((node) => ({
    id: node.id,
    type: node.type,
    ...(node.depends_on && node.depends_on.length > 0 ? { depends_on: [...node.depends_on] } : {}),
    ...(node.inputs !== undefined ? { inputs: node.inputs } : {}),
    ...(node.onFailure !== undefined ? { onFailure: node.onFailure } : {}),
  }));
}

function validateNodes(nodes: readonly WorkflowNode[]): void {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    throw new PipelineError('INVALID_ARGUMENT', '"nodes" must be a non-empty array');
  }
  const seen = new Set<string>();
  for (const node of nodes) {
    if (typeof node.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(node.id)) {
      throw new PipelineError('INVALID_ARGUMENT', 'every node needs an id matching [A-Za-z0-9_-]+');
    }
    if (seen.has(node.id)) {
      throw new PipelineError('INVALID_ARGUMENT', `duplicate node id "${node.id}"`);
    }
    seen.add(node.id);
    if (typeof node.type !== 'string' || node.type.trim() === '') {
      throw new PipelineError('INVALID_ARGUMENT', `node "${node.id}" requires a "type"`);
    }
  }
  // Unknown dependencies and cycles are the same check the workflow engine
  // runs; surface them here before a definition is accepted.
  const dependents = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  for (const node of nodes) {
    const deps = node.depends_on ?? [];
    for (const dep of deps) {
      if (!seen.has(dep)) {
        throw new PipelineError('INVALID_ARGUMENT', `node "${node.id}" depends on unknown node "${dep}"`);
      }
    }
    indegree.set(node.id, deps.length);
    for (const dep of deps) dependents.set(dep, [...(dependents.get(dep) ?? []), node.id]);
  }
  const queue = [...indegree.entries()].filter(([, deg]) => deg === 0).map(([id]) => id);
  let visited = 0;
  while (queue.length > 0) {
    const id = queue.shift() as string;
    visited++;
    for (const next of dependents.get(id) ?? []) {
      const remaining = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, remaining);
      if (remaining === 0) queue.push(next);
    }
  }
  if (visited !== nodes.length) {
    throw new PipelineError('INVALID_ARGUMENT', 'pipeline contains a dependency cycle');
  }
}

function isoNow(): string {
  return new Date().toISOString();
}

/**
 * Pipeline kernel implementation.
 *
 * It owns only bookkeeping: registered definitions, their snapshot hashes and
 * the run ledger. Execution is delegated to the workflow engine, and the
 * batch identity is derived from the definition hash plus the trigger time,
 * so two runs of the same definition are distinguishable by `runId` while the
 * definition itself stays byte-stable.
 */
export class PipelineKernel implements PipelineKernelService {
  private readonly pipelines = new Map<string, { definition: PipelineDefinition; hash: string }>();
  private readonly runs = new Map<string, PipelineRunRecord>();
  private readonly changeListeners = new Set<PipelineChangeListener>();
  private readonly runListeners = new Set<PipelineRunListener>();
  private runCounter = 0;

  constructor(private readonly ctx: Context) {}

  define(request: DefinePipelineRequest): PipelineDefinition {
    if (typeof request?.id !== 'string' || !PIPELINE_ID_PATTERN.test(request.id)) {
      throw new PipelineError('INVALID_ARGUMENT', '"id" must match [A-Za-z0-9][A-Za-z0-9_-]{0,63}');
    }
    if (request.description !== undefined && typeof request.description !== 'string') {
      throw new PipelineError('INVALID_ARGUMENT', '"description" must be a string');
    }
    const nodes = normalizeNodes(request.nodes);
    validateNodes(nodes);
    const definition: PipelineDefinition = {
      id: request.id,
      ...(request.description !== undefined ? { description: request.description } : {}),
      nodes,
    };
    this.pipelines.set(request.id, { definition, hash: hashPipelineNodes(nodes) });
    for (const listener of [...this.changeListeners]) listener({ pipelineId: request.id, action: 'defined' });
    return definition;
  }

  remove(pipelineId: string): void {
    if (!this.pipelines.delete(pipelineId)) {
      throw new PipelineError('NOT_FOUND', `Pipeline "${pipelineId}" not found`);
    }
    for (const listener of [...this.changeListeners]) listener({ pipelineId, action: 'removed' });
  }

  get(pipelineId: string): PipelineDefinition | undefined {
    return this.pipelines.get(pipelineId)?.definition;
  }

  list(): PipelineDefinition[] {
    return [...this.pipelines.values()].map((entry) => entry.definition);
  }

  definitionHash(pipelineId: string): string | undefined {
    return this.pipelines.get(pipelineId)?.hash;
  }

  /**
   * Execute the pipeline and keep the full node outputs in memory (not in the
   * run ledger, which stores hashes only). Used by the demo/CLI.
   */
  async runWithOutputs(
    pipelineId: string,
    request: RunPipelineRequest = {},
  ): Promise<{ record: PipelineRunRecord; outputs: Readonly<Record<string, unknown>> }> {
    const entry = this.pipelines.get(pipelineId);
    if (!entry) throw new PipelineError('NOT_FOUND', `Pipeline "${pipelineId}" not found`);
    const workflow = this.ctx.tryGet<WorkflowEngineService>(WORKFLOW_SERVICE);
    if (!workflow) throw new PipelineError('FAILED_PRECONDITION', 'workflow service is not available');
    const record = await this.run(pipelineId, request);
    const workflowRun = workflow.get(record.workflowRunId);
    const outputs: Record<string, unknown> = {};
    for (const [nodeId, result] of Object.entries(workflowRun?.nodes ?? {})) {
      if (result.output !== undefined) outputs[nodeId] = result.output;
    }
    return { record, outputs };
  }

  async run(pipelineId: string, request: RunPipelineRequest = {}): Promise<PipelineRunRecord> {
    const entry = this.pipelines.get(pipelineId);
    if (!entry) throw new PipelineError('NOT_FOUND', `Pipeline "${pipelineId}" not found`);
    const workflow = this.ctx.tryGet<WorkflowEngineService>(WORKFLOW_SERVICE);
    if (!workflow) {
      throw new PipelineError('FAILED_PRECONDITION', 'workflow service is not available');
    }
    const triggerKind = request.trigger ?? 'manual';
    if (triggerKind !== 'manual' && triggerKind !== 'cron' && triggerKind !== 'http') {
      throw new PipelineError('INVALID_ARGUMENT', '"trigger" must be "manual", "cron" or "http"');
    }
    const startedAt = isoNow();
    const seq = ++this.runCounter;
    const trigger: RunTrigger = {
      kind: triggerKind,
      at: startedAt,
      ...(request.schedule !== undefined ? { schedule: request.schedule } : {}),
    };
    const runId = `fin-${entry.hash.slice(0, 8)}-${seq}`;
    const batchId = `batch-${entry.hash.slice(0, 8)}-${seq}`;
    const batch = { runId, batchId };

    let workflowRun;
    try {
      workflowRun = await workflow.run(entry.definition, { batch });
    } catch (error) {
      // A definition that passed our own checks but fails the engine's is an
      // invalid definition from the caller's point of view.
      if (error instanceof WorkflowValidationError) {
        throw new PipelineError('INVALID_ARGUMENT', error.message);
      }
      throw error;
    }

    const nodes: Record<string, PipelineNodeRecord> = {};
    for (const [nodeId, result] of Object.entries(workflowRun.nodes)) {
      nodes[nodeId] = {
        nodeId: result.nodeId,
        type: result.type,
        status: result.status,
        attempts: result.attempts,
        outputSha256: result.output === undefined ? null : sha256(canonicalize(result.output)),
        ...(result.error !== undefined ? { error: result.error } : {}),
        startedAt: result.startedAt,
        finishedAt: result.finishedAt,
      };
    }

    const record: PipelineRunRecord = {
      id: `pipe-run-${seq}`,
      pipelineId,
      definitionHash: entry.hash,
      runId,
      batchId,
      trigger,
      status: workflowRun.status,
      nodes,
      workflowRunId: workflowRun.id,
      ...(workflowRun.error !== undefined ? { error: workflowRun.error } : {}),
      startedAt,
      ...(workflowRun.finishedAt !== undefined ? { finishedAt: workflowRun.finishedAt } : {}),
    };
    this.runs.set(record.id, record);
    for (const listener of [...this.runListeners]) listener(record);
    return record;
  }

  getRun(runId: string): PipelineRunRecord | undefined {
    return this.runs.get(runId);
  }

  listRuns(pipelineId?: string): PipelineRunRecord[] {
    return [...this.runs.values()]
      .filter((run) => pipelineId === undefined || run.pipelineId === pipelineId)
      .reverse();
  }

  onChange(listener: PipelineChangeListener): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  onRun(listener: PipelineRunListener): () => void {
    this.runListeners.add(listener);
    return () => {
      this.runListeners.delete(listener);
    };
  }
}

/** Plugin that publishes the `pipelineKernel` service. */
export function createPipelineKernelPlugin(): Plugin {
  return {
    name: 'pipeline-kernel',
    inject: [WORKFLOW_SERVICE],
    apply(ctx: Context): void {
      ctx.effect(() => ctx.provide(PIPELINE_KERNEL_SERVICE, new PipelineKernel(ctx)));
    },
  };
}

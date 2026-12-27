import type { Context, Plugin } from '../kernel/types.js';
import { EXECUTOR_REGISTRY_SERVICE } from '../executor/registry.js';
import type { ExecutionContext, Executor, ExecutorRegistryService, RunBatchContext } from '../executor/types.js';
import {
  WORKFLOW_SERVICE,
  type ExecuteOptions,
  type NodeRunResult,
  type WorkflowDefinition,
  type WorkflowEngineService,
  type WorkflowNode,
  type WorkflowRun,
  type WorkflowRunStatus,
} from './types.js';

let runCounter = 0;

/** Raised when a workflow definition is invalid (unknown ids, cycles, duplicates). */
export class WorkflowValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowValidationError';
  }
}

interface InternalRun {
  readonly id: string;
  readonly nodes: Record<string, NodeRunResult>;
  status: WorkflowRunStatus;
  error?: string;
  readonly startedAt: string;
  finishedAt?: string;
  readonly promise: Promise<WorkflowRun>;
  resolve: (run: WorkflowRun) => void;
}

const REF_PATTERN = /^nodes\.([A-Za-z0-9_-]+)\.output$/;

function isoNow(): string {
  return new Date().toISOString();
}

function validate(definition: WorkflowDefinition): Map<string, WorkflowNode> {
  if (!definition || !Array.isArray(definition.nodes) || definition.nodes.length === 0) {
    throw new WorkflowValidationError('workflow requires a non-empty "nodes" array');
  }
  const nodes = new Map<string, WorkflowNode>();
  for (const node of definition.nodes) {
    if (!node.id) throw new WorkflowValidationError('every node requires an "id"');
    if (nodes.has(node.id)) throw new WorkflowValidationError(`duplicate node id "${node.id}"`);
    if (!node.type) throw new WorkflowValidationError(`node "${node.id}" requires a "type"`);
    nodes.set(node.id, node);
  }
  const dependents = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  for (const node of definition.nodes) {
    const deps = node.depends_on ?? [];
    for (const dep of deps) {
      if (!nodes.has(dep)) {
        throw new WorkflowValidationError(`node "${node.id}" depends on unknown node "${dep}"`);
      }
    }
    indegree.set(node.id, deps.length);
    for (const dep of deps) dependents.set(dep, [...(dependents.get(dep) ?? []), node.id]);
  }
  // Kahn's algorithm doubles as a cycle check.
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
  if (visited !== definition.nodes.length) {
    throw new WorkflowValidationError('workflow contains a dependency cycle');
  }
  return nodes;
}

/** Replace `nodes.<id>.output` references with outputs; flags unresolved references. */
function resolveInputs(
  inputs: Readonly<Record<string, unknown>> | undefined,
  outputs: Record<string, unknown>,
): { inputs: Record<string, unknown>; unresolved: string[] } {
  const unresolved: string[] = [];
  const visit = (value: unknown): unknown => {
    if (typeof value === 'string') {
      const match = REF_PATTERN.exec(value);
      if (match) {
        const nodeId = match[1] as string;
        if (!(nodeId in outputs)) {
          unresolved.push(nodeId);
          return null;
        }
        return outputs[nodeId];
      }
      return value;
    }
    if (Array.isArray(value)) return value.map(visit);
    if (typeof value === 'object' && value !== null) {
      const result: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        result[key] = visit(entry);
      }
      return result;
    }
    return value;
  };
  return { inputs: visit({ ...(inputs ?? {}) }) as Record<string, unknown>, unresolved };
}

function withTimeout<T>(value: Promise<T> | T, timeoutMs: number, nodeId: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.resolve(value);
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`node "${nodeId}" timed out after ${timeoutMs}ms`)), timeoutMs);
    Promise.resolve(value).then(
      (result) => {
        clearTimeout(timer);
        resolve(result);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

interface AttemptOutcomeBase { readonly attempts: number; }
type AttemptOutcome =
  | ({ readonly ok: true; readonly output: unknown } & AttemptOutcomeBase)
  | ({ readonly ok: false; readonly error: string; readonly retryable: boolean } & AttemptOutcomeBase);

/** WorkflowEngine: DAG scheduling on top of whatever executors the registry holds. */
export class WorkflowEngine implements WorkflowEngineService {
  private readonly runs = new Map<string, InternalRun>();
  private readonly listeners = new Set<(run: WorkflowRun) => void>();

  constructor(private readonly ctx: Context) {}

  start(definition: WorkflowDefinition, options: ExecuteOptions = {}): WorkflowRun {
    const nodes = validate(definition);
    const id = `run-${++runCounter}`;
    let resolveRun: (run: WorkflowRun) => void = () => undefined;
    const promise = new Promise<WorkflowRun>((resolve) => {
      resolveRun = resolve;
    });
    const run: InternalRun = {
      id,
      nodes: {},
      status: 'running',
      startedAt: isoNow(),
      promise,
      resolve: resolveRun,
    };
    this.runs.set(id, run);
    this.emit(run);
    // Defer one microtask so `start()` returns before the first node finishes.
    void Promise.resolve().then(() => this.execute(run, nodes, definition, options));
    return this.snapshot(run);
  }

  async run(definition: WorkflowDefinition, options: ExecuteOptions = {}): Promise<WorkflowRun> {
    const started = this.start(definition, options);
    const internal = this.runs.get(started.id);
    if (!internal) throw new Error('workflow run was not created');
    return internal.promise;
  }

  get(runId: string): WorkflowRun | undefined {
    const internal = this.runs.get(runId);
    return internal ? this.snapshot(internal) : undefined;
  }

  list(): WorkflowRun[] {
    return [...this.runs.values()].reverse().map((run) => this.snapshot(run));
  }

  onChange(listener: (run: WorkflowRun) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Count of currently running workflows; used by the UI to show in-flight runs. */
  activeCount(): number {
    let count = 0;
    for (const run of this.runs.values()) if (run.status === 'running') count++;
    return count;
  }

  private snapshot(run: InternalRun): WorkflowRun {
    const nodes: Record<string, NodeRunResult> = {};
    for (const [id, result] of Object.entries(run.nodes)) nodes[id] = { ...result };
    return {
      id: run.id,
      status: run.status,
      nodes,
      startedAt: run.startedAt,
      ...(run.error !== undefined ? { error: run.error } : {}),
      ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
    };
  }

  private emit(run: InternalRun): void {
    const snapshot = this.snapshot(run);
    for (const listener of [...this.listeners]) listener(snapshot);
  }

  private async execute(
    run: InternalRun,
    nodeMap: Map<string, WorkflowNode>,
    definition: WorkflowDefinition,
    options: ExecuteOptions,
  ): Promise<void> {
    const registry = this.ctx.tryGet<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE);
    const outputs: Record<string, unknown> = {};
    const statuses = new Map<string, NodeRunResult['status']>();
    const pending = new Set<string>(definition.nodes.map((node) => node.id));

    const runNode = async (node: WorkflowNode): Promise<void> => {
      const startedAt = isoNow();
      const deps = node.depends_on ?? [];
      const depsSucceeded = deps.every((dep) => statuses.get(dep) === 'succeeded');
      if (!depsSucceeded) {
        run.nodes[node.id] = {
          nodeId: node.id, type: node.type, status: 'skipped', attempts: 0,
          error: 'dependency did not succeed', startedAt, finishedAt: isoNow(),
        };
        statuses.set(node.id, 'skipped');
        this.emit(run);
        return;
      }
      const { inputs, unresolved } = resolveInputs(node.inputs, outputs);
      if (unresolved.length > 0) {
        run.nodes[node.id] = {
          nodeId: node.id, type: node.type, status: 'failed', attempts: 0,
          error: `unresolved node output reference(s): ${unresolved.join(', ')}`,
          startedAt, finishedAt: isoNow(),
        };
        statuses.set(node.id, 'failed');
        this.emit(run);
        return;
      }
      const executor = registry?.get(node.type);
      if (!executor) {
        const onFailure = node.onFailure ?? 'fail';
        run.nodes[node.id] = {
          nodeId: node.id, type: node.type, status: onFailure === 'skip' ? 'skipped' : 'failed',
          attempts: 0, error: `no executor registered for type "${node.type}"`,
          startedAt, finishedAt: isoNow(),
        };
        statuses.set(node.id, run.nodes[node.id]?.status ?? 'failed');
        this.emit(run);
        return;
      }
      const outcome = await this.attempt(run.id, node, executor, inputs, options.batch);
      if (outcome.ok) {
        outputs[node.id] = outcome.output;
        run.nodes[node.id] = {
          nodeId: node.id, type: node.type, status: 'succeeded', attempts: outcome.attempts,
          output: outcome.output, startedAt, finishedAt: isoNow(),
        };
      } else {
        const onFailure = node.onFailure ?? 'fail';
        run.nodes[node.id] = {
          nodeId: node.id, type: node.type, status: onFailure === 'skip' ? 'skipped' : 'failed',
          attempts: outcome.attempts, error: outcome.error, startedAt, finishedAt: isoNow(),
        };
      }
      statuses.set(node.id, run.nodes[node.id]?.status ?? 'failed');
      this.emit(run);
    };

    while (pending.size > 0) {
      // Every node whose dependencies all settled is dispatched in the same wave,
      // so roots and newly unblocked nodes execute concurrently.
      const wave: WorkflowNode[] = [];
      for (const id of pending) {
        const node = nodeMap.get(id) as WorkflowNode;
        if ((node.depends_on ?? []).every((dep) => statuses.has(dep))) wave.push(node);
      }
      if (wave.length === 0) break;
      for (const node of wave) pending.delete(node.id);
      await Promise.all(wave.map((node) => runNode(node)));
    }

    const results = Object.values(run.nodes);
    const failed = results.filter((node) => node.status === 'failed');
    const skipped = results.filter((node) => node.status === 'skipped');
    const succeeded = results.filter((node) => node.status === 'succeeded');
    // A skipped node is a failure that the definition asked us to tolerate.
    const degraded = failed.length > 0 || skipped.length > 0;
    run.status = !degraded ? 'succeeded' : succeeded.length > 0 ? 'partial' : 'failed';
    if (degraded) {
      run.error = [...failed, ...skipped]
        .map((node) => `${node.nodeId}: ${node.error ?? node.status}`)
        .join('; ');
    }
    run.finishedAt = isoNow();
    this.emit(run);
    run.resolve(this.snapshot(run));
  }

  private async attempt(
    workflowId: string,
    node: WorkflowNode,
    executor: Executor,
    inputs: Record<string, unknown>,
    batch: RunBatchContext | undefined,
  ): Promise<AttemptOutcome> {
    const contract = executor.failureContract;
    const maxAttempts = 1 + (contract.retryable ? Math.max(0, contract.maxRetries) : 0);
    const context: ExecutionContext = {
      workflowId,
      nodeId: node.id,
      inputs,
      get: <T>(name: string) => this.ctx.get<T>(name),
      tryGet: <T>(name: string) => this.ctx.tryGet<T>(name),
      ...(batch !== undefined ? { getBatchContext: () => batch } : {}),
    };
    let lastError = '';
    let attempts = 0;
    for (let index = 0; index < maxAttempts; index++) {
      attempts++;
      try {
        const output = await withTimeout(
          executor.execute({ ...inputs, id: node.id }, context),
          contract.timeoutMs,
          node.id,
        );
        return { ok: true, output, attempts };
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        const flagged = (error as { retryable?: unknown } | null)?.retryable;
        if (flagged === false) break;
      }
    }
    return { ok: false, error: lastError || 'executor failed', attempts, retryable: contract.retryable };
  }
}

/** Plugin that publishes the `workflow` service. */
export function createWorkflowEnginePlugin(): Plugin {
  return {
    name: 'workflow-engine',
    inject: [EXECUTOR_REGISTRY_SERVICE],
    apply(ctx: Context): void {
      ctx.effect(() => ctx.provide(WORKFLOW_SERVICE, new WorkflowEngine(ctx)));
    },
  };
}

import { describe, expect, it } from 'vitest';
import { createHost } from '../src/kernel/plugin-host.js';
import type { Context } from '../src/kernel/types.js';
import {
  createExecutorRegistryPlugin,
  EXECUTOR_REGISTRY_SERVICE,
} from '../src/executor/registry.js';
import type { Executor, ExecutorRegistryService } from '../src/executor/types.js';
import { createWorkflowEnginePlugin, WorkflowValidationError } from '../src/workflow/engine.js';
import { WORKFLOW_SERVICE, type WorkflowDefinition, type WorkflowEngineService } from '../src/workflow/types.js';

interface TestHarness {
  host: ReturnType<typeof createHost>;
  registry: ExecutorRegistryService;
  engine: WorkflowEngineService;
}

function setup(): TestHarness {
  const host = createHost();
  host.load(createExecutorRegistryPlugin());
  host.load(createWorkflowEnginePlugin());
  return {
    host,
    registry: host.context.get<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE),
    engine: host.context.get<WorkflowEngineService>(WORKFLOW_SERVICE),
  };
}

/** Register an executor as a plugin so it can be unloaded and reloaded. */
function loadExecutorPlugin(host: TestHarness['host'], executor: Executor): void {
  host.load({
    name: `executor-${executor.type}`,
    inject: [EXECUTOR_REGISTRY_SERVICE],
    apply(ctx: Context) {
      const registry = ctx.get<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE);
      ctx.effect(() => registry.register(executor.type, executor));
    },
  });
}

describe('workflow engine', () => {
  it('dispatches by node type, resolves nodes.<id>.output references, and runs roots concurrently', async () => {
    const { host, engine } = setup();
    const timeline: string[] = [];
    const started: string[] = [];

    loadExecutorPlugin(host, {
      type: 'fast',
      failureContract: { retryable: false, maxRetries: 0, timeoutMs: 2000 },
      async execute(node) {
        const { id } = node as { id: string };
        started.push(id);
        timeline.push(`start:${id}`);
        await new Promise((resolve) => setTimeout(resolve, 30));
        timeline.push(`end:${id}`);
        return { from: id };
      },
    });
    loadExecutorPlugin(host, {
      type: 'merge',
      failureContract: { retryable: false, maxRetries: 0, timeoutMs: 2000 },
      execute(node) {
        const { left, right } = node as { left: { from: string }; right: { from: string } };
        return `${left.from}+${right.from}`;
      },
    });

    const definition: WorkflowDefinition = {
      nodes: [
        { id: 'a', type: 'fast', inputs: {} },
        { id: 'b', type: 'fast', inputs: {} },
        { id: 'c', type: 'fast', depends_on: ['a'], inputs: {} },
        {
          id: 'merge',
          type: 'merge',
          depends_on: ['b', 'c'],
          inputs: {
            left: 'nodes.b.output',
            right: 'nodes.c.output',
          },
        },
      ],
    };
    const run = await engine.run(definition);
    expect(run.status).toBe('succeeded');
    // a and b are the two indegree-0 roots and must start before either finishes.
    expect(started[0]).toBe('a');
    expect(started[1]).toBe('b');
    expect(timeline.indexOf('start:c')).toBeGreaterThan(timeline.indexOf('end:a'));
    expect(run.nodes.merge?.output).toBe('b+c');
    expect(run.nodes.a?.output).toEqual({ from: 'a' });
    expect(run.nodes.merge?.attempts).toBe(1);
  });

  it('retries a retryable executor: fails twice, succeeds on the third attempt', async () => {
    const { host, engine } = setup();
    let attempts = 0;
    loadExecutorPlugin(host, {
      type: 'flaky',
      failureContract: { retryable: true, maxRetries: 2, timeoutMs: 1000 },
      execute() {
        attempts++;
        if (attempts < 3) throw new Error(`boom ${attempts}`);
        return 'recovered';
      },
    });

    const run = await engine.run({ nodes: [{ id: 'call', type: 'flaky', inputs: {} }] });
    expect(attempts).toBe(3);
    expect(run.status).toBe('succeeded');
    expect(run.nodes.call?.attempts).toBe(3);
    expect(run.nodes.call?.output).toBe('recovered');
  });

  it('does not retry when the contract is not retryable', async () => {
    const { host, engine } = setup();
    let attempts = 0;
    loadExecutorPlugin(host, {
      type: 'strict',
      failureContract: { retryable: false, maxRetries: 5, timeoutMs: 1000 },
      execute() {
        attempts++;
        throw new Error('always fails');
      },
    });
    const run = await engine.run({ nodes: [{ id: 'call', type: 'strict', inputs: {} }] });
    expect(attempts).toBe(1);
    expect(run.status).toBe('failed');
    expect(run.nodes.call?.status).toBe('failed');
  });

  it('honors timeoutMs and marks downstream nodes skipped on failure', async () => {
    const { host, engine } = setup();
    loadExecutorPlugin(host, {
      type: 'slow',
      failureContract: { retryable: false, maxRetries: 0, timeoutMs: 25 },
      execute: () => new Promise((resolve) => setTimeout(() => resolve('late'), 200)),
    });
    const run = await engine.run({
      nodes: [
        { id: 'slow', type: 'slow', inputs: {} },
        { id: 'after', type: 'slow', depends_on: ['slow'], inputs: {} },
      ],
    });
    expect(run.status).toBe('failed');
    expect(run.nodes.slow?.error).toContain('timed out');
    expect(run.nodes.after?.status).toBe('skipped');
  });

  it('onFailure=skip lets later nodes continue and reports partial success', async () => {
    const { host, engine } = setup();
    loadExecutorPlugin(host, {
      type: 'fail',
      failureContract: { retryable: false, maxRetries: 0, timeoutMs: 1000 },
      execute: () => {
        throw new Error('nope');
      },
    });
    loadExecutorPlugin(host, {
      type: 'ok',
      failureContract: { retryable: false, maxRetries: 0, timeoutMs: 1000 },
      execute: () => 'fine',
    });
    const run = await engine.run({
      nodes: [
        { id: 'bad', type: 'fail', inputs: {}, onFailure: 'skip' },
        { id: 'good', type: 'ok', inputs: {} },
      ],
    });
    expect(run.status).toBe('partial');
    expect(run.nodes.bad?.status).toBe('skipped');
    expect(run.nodes.good?.status).toBe('succeeded');
    expect(run.nodes.good?.output).toBe('fine');
  });

  it('fails nodes without a registered executor, and rejects invalid definitions', async () => {
    const { engine } = setup();
    const run = await engine.run({ nodes: [{ id: 'x', type: 'missing-type', inputs: {} }] });
    expect(run.status).toBe('failed');
    expect(run.nodes.x?.error).toContain('no executor registered');

    expect(() =>
      engine.start({ nodes: [{ id: 'a', type: 't', depends_on: ['b'] }, { id: 'b', type: 't', depends_on: ['a'] }] }),
    ).toThrow(WorkflowValidationError);
    expect(() => engine.start({ nodes: [{ id: 'a', type: 't', depends_on: ['ghost'] }] })).toThrow(/unknown node/);
  });

  it('hot replaces an executor plugin: unloaded type is no longer dispatched, reload restores it', async () => {
    const { host, engine } = setup();
    let calls = 0;
    const executor: Executor = {
      type: 'echo',
      failureContract: { retryable: false, maxRetries: 0, timeoutMs: 1000 },
      execute: (node) => {
        calls++;
        return { value: (node as { value: string }).value };
      },
    };
    loadExecutorPlugin(host, executor);
    const first = await engine.run({ nodes: [{ id: 'n', type: 'echo', inputs: { value: 'one' } }] });
    expect(first.status).toBe('succeeded');
    expect(calls).toBe(1);

    host.unload('executor-echo');
    const second = await engine.run({ nodes: [{ id: 'n', type: 'echo', inputs: { value: 'two' } }] });
    expect(second.status).toBe('failed');
    expect(second.nodes.n?.error).toContain('no executor registered');
    expect(calls).toBe(1);

    loadExecutorPlugin(host, executor);
    const third = await engine.run({ nodes: [{ id: 'n', type: 'echo', inputs: { value: 'three' } }] });
    expect(third.status).toBe('succeeded');
    expect(third.nodes.n?.output).toEqual({ value: 'three' });
    expect(calls).toBe(2);
  });

  it('stores runs retrievable by id and lists newest first', async () => {
    const { host, engine } = setup();
    loadExecutorPlugin(host, {
      type: 'noop',
      failureContract: { retryable: false, maxRetries: 0, timeoutMs: 1000 },
      execute: (_node, ctx) => ctx.nodeId,
    });
    expect(await engine.run({ nodes: [{ id: 'x', type: 'noop', inputs: {} }] })).toMatchObject({ status: 'succeeded' });
    const first = engine.start({ nodes: [{ id: 'x', type: 'noop', inputs: {} }] });
    const second = engine.start({ nodes: [{ id: 'x', type: 'noop', inputs: {} }] });
    expect(engine.get(first.id)?.id).toBe(first.id);
    expect(engine.list().map((run) => run.id).slice(0, 2)).toEqual([second.id, first.id]);
    expect(engine.get('missing')).toBeUndefined();
  });
});

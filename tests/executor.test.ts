import { describe, expect, it } from 'vitest';
import { createHost } from '../src/kernel/plugin-host.js';
import type { Context, Plugin } from '../src/kernel/types.js';
import {
  createExecutorRegistryPlugin,
  EXECUTOR_REGISTRY_SERVICE,
} from '../src/executor/registry.js';
import type { Executor, ExecutorRegistryService } from '../src/executor/types.js';
import { createHttpExecutorPlugin } from '../src/executors/http.js';
import { createLlmExecutorPlugin, createMockLlmPlugin } from '../src/executors/llm.js';
import { createShellExecutorPlugin } from '../src/executors/shell.js';
import { createSandboxPolicyPlugin } from '../src/rsi/sandbox-policy.js';
import { RSI_TOOL_GUARD_SERVICE, type ToolGuardService } from '../src/rsi/types.js';

/** Inline guard that allows every action; required because executors fail closed without one. */
function allowGuardPlugin(): Plugin {
  return {
    name: 'test-allow-guard',
    inject: [],
    apply(ctx: Context) {
      const guard: ToolGuardService = {
        addRule: () => () => undefined,
        evaluate: () => ({ action: 'allow', reason: 'test', guard: 'test-allow-guard' }),
        listRules: () => [{ name: 'test-allow-guard' }],
      };
      ctx.provide(RSI_TOOL_GUARD_SERVICE, guard);
    },
  };
}

function makeExecutor(type: string): Executor {
  return {
    type,
    failureContract: { retryable: false, maxRetries: 0, timeoutMs: 1000 },
    execute: (node) => node,
  };
}

function loadRegistry(): { host: ReturnType<typeof createHost>; registry: ExecutorRegistryService } {
  const host = createHost();
  host.load(createExecutorRegistryPlugin());
  return { host, registry: host.context.get<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE) };
}

describe('executor registry plugin', () => {
  it('registers, lists, gets and notifies listeners', () => {
    const { registry } = loadRegistry();
    const changes: number[] = [];
    registry.onChange(() => changes.push(registry.list().length));

    const dispose = registry.register('echo', makeExecutor('echo'));
    expect(registry.get('echo')?.type).toBe('echo');
    expect(registry.list().map((item) => item.type)).toEqual(['echo']);
    expect(changes).toEqual([1]);

    dispose();
    expect(registry.get('echo')).toBeUndefined();
    expect(registry.list()).toEqual([]);
    expect(changes).toEqual([1, 0]);
  });

  it('rejects duplicate and mismatched type registrations', () => {
    const { registry } = loadRegistry();
    registry.register('echo', makeExecutor('echo'));
    expect(() => registry.register('echo', makeExecutor('echo'))).toThrow(/already registered/);
    expect(() => registry.register('other', makeExecutor('echo'))).toThrow(/does not match/);
  });
});

describe('executor plugins', () => {
  it('an executor plugin unload removes its type, reload restores it', () => {
    const { host, registry } = loadRegistry();
    expect(registry.get('shell')).toBeUndefined();

    host.load(createShellExecutorPlugin());
    expect(registry.get('shell')?.type).toBe('shell');
    expect(registry.list().map((item) => item.type)).toContain('shell');

    host.unload('executor-shell');
    expect(registry.get('shell')).toBeUndefined();
    expect(registry.list()).toHaveLength(0);

    host.load(createShellExecutorPlugin());
    expect(registry.get('shell')?.type).toBe('shell');
  });

  it('loads http_request, llm_call and shell as independent plugins', () => {
    const { host, registry } = loadRegistry();
    host.load([
      createHttpExecutorPlugin(),
      createMockLlmPlugin(),
      createLlmExecutorPlugin(),
      createShellExecutorPlugin(),
    ]);
    expect(registry.list().map((item) => item.type).sort()).toEqual(['http_request', 'llm_call', 'shell']);

    host.unload('executor-http');
    expect(registry.get('http_request')).toBeUndefined();
    expect(registry.list().map((item) => item.type).sort()).toEqual(['llm_call', 'shell']);

    host.unload('executor-llm');
    expect(registry.list().map((item) => item.type)).toEqual(['shell']);
  });

  it('a custom executor plugin can be loaded without touching the kernel', async () => {
    const { host, registry } = loadRegistry();
    const plugin = {
      name: 'executor-upper',
      inject: [EXECUTOR_REGISTRY_SERVICE],
      apply(ctx: Context) {
        const executor: Executor<string, string> = {
          type: 'upper',
          failureContract: { retryable: false, maxRetries: 0, timeoutMs: 500 },
          execute: (node) => node.toUpperCase(),
        };
        ctx.effect(() => registry.register(executor.type, executor));
      },
    };
    host.load(plugin);
    const executor = registry.get('upper');
    expect(executor).toBeDefined();
    const output = await executor?.execute('hi', {
      workflowId: 'w',
      nodeId: 'n',
      inputs: {},
      get: <T>() => undefined as T,
      tryGet: <T>() => undefined as T,
    });
    expect(output).toBe('HI');
  });
});

describe('executor implementations', () => {
  it('http_request returns status and body', async () => {
    const calls: string[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      calls.push(String(input));
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
    };
    const { host, registry } = loadRegistry();
    host.load(createHttpExecutorPlugin(fakeFetch));
    const executor = registry.get('http_request');
    expect(executor).toBeDefined();
    const output = await executor?.execute(
      { url: 'https://example.test/ping', method: 'GET' },
      { workflowId: 'w', nodeId: 'n', inputs: {}, get: <T>() => undefined as T, tryGet: <T>() => undefined as T },
    );
    expect(calls).toEqual(['https://example.test/ping']);
    expect(output).toEqual({ status: 200, body: 'ok', contentType: 'text/plain' });
  });

  it('llm_call uses the injectable mock llm service and returns text', async () => {
    const { host, registry } = loadRegistry();
    host.load([createMockLlmPlugin(), createLlmExecutorPlugin()]);
    const executor = registry.get('llm_call');
    const output = await executor?.execute(
      { prompt: 'hello world', system: 'be brief' },
      { workflowId: 'w', nodeId: 'n', inputs: {}, get: <T>() => undefined as T, tryGet: <T>() => undefined as T },
    );
    expect(output).toMatchObject({ model: 'mock-llm-1' });
    expect((output as { text: string }).text).toContain('hello world');
  });

  it('shell runs a command and returns stdout/stderr', async () => {
    const { host, registry } = loadRegistry();
    host.load([createSandboxPolicyPlugin(), allowGuardPlugin(), createShellExecutorPlugin()]);
    const executor = registry.get('shell');
    expect(executor).toBeDefined();
    const output = await executor?.execute(
      { command: process.execPath, args: ['-e', 'console.log("hello-shell")'] },
      {
        workflowId: 'w',
        nodeId: 'n',
        inputs: {},
        get: <T>(name: string) => host.context.get<T>(name),
        tryGet: <T>(name: string) => host.context.tryGet<T>(name),
      },
    );
    expect(output).toMatchObject({ stdout: 'hello-shell\n', stderr: '', exitCode: 0 });
  });
});

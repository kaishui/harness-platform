import { describe, expect, it } from 'vitest';
import { createHost } from '../src/kernel/plugin-host.js';
import { createExecutorRegistryPlugin, EXECUTOR_REGISTRY_SERVICE } from '../src/executor/registry.js';
import type { ExecutorRegistryService, ExecutionContext } from '../src/executor/types.js';
import {
  createLlmExecutorPlugin,
  createMockLlmPlugin,
  type LlmCallOutput,
} from '../src/executors/llm.js';
import { NonCanonicalHeaderError } from '../src/rsi/errors.js';
import {
  assertCanonicalRequestHeader,
  canonicalizeRequestHeader,
  isCanonicalRequestHeader,
  requestHeaderFingerprint,
} from '../src/rsi/request-header.js';
import {
  RSI_AUDIT_LOG_SERVICE,
  type RsiAuditEvent,
  type RsiAuditLogService,
} from '../src/rsi/types.js';
import type { Plugin } from '../src/kernel/types.js';

function makeFakeAuditLog(): { service: RsiAuditLogService; events: RsiAuditEvent[] } {
  const events: RsiAuditEvent[] = [];
  const service: RsiAuditLogService = {
    append(input) {
      const event: RsiAuditEvent = {
        ...input,
        seq: events.length + 1,
        id: `audit-${events.length + 1}`,
        at: input.at ?? new Date().toISOString(),
      };
      events.push(event);
      return event;
    },
    list(filter) {
      let result = [...events];
      if (filter?.kind) result = result.filter((event) => event.kind === filter.kind);
      if (filter?.action) result = result.filter((event) => event.action === filter.action);
      if (filter?.limit !== undefined) result = result.slice(-filter.limit);
      return result;
    },
    get(id) {
      return events.find((event) => event.id === id);
    },
    onChange() {
      return () => {};
    },
  };
  return { service, events };
}

function auditPlugin(service: RsiAuditLogService): Plugin {
  return {
    name: 'fake-audit-log',
    inject: [],
    apply(ctx) {
      ctx.provide(RSI_AUDIT_LOG_SERVICE, service);
    },
  };
}

function makeContext(host: ReturnType<typeof createHost>): ExecutionContext {
  return {
    workflowId: 'w',
    nodeId: 'n',
    inputs: {},
    get: <T>(name: string) => host.context.get<T>(name),
    tryGet: <T>(name: string) => host.context.tryGet<T>(name),
  };
}

function loadLlmExecutor(): {
  host: ReturnType<typeof createHost>;
  registry: ExecutorRegistryService;
} {
  const host = createHost();
  host.load(createExecutorRegistryPlugin());
  const registry = host.context.get<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE);
  host.load([createMockLlmPlugin(), createLlmExecutorPlugin()]);
  return { host, registry };
}

describe('canonicalizeRequestHeader', () => {
  it('omits empty tools, empty adapterDefaults and undefined members', () => {
    expect(
      canonicalizeRequestHeader({
        model: 'm1',
        tools: [],
        adapterDefaults: {},
        temperature: undefined,
      }),
    ).toEqual({ model: 'm1' });

    const canonical = canonicalizeRequestHeader({
      model: 'm1',
      tools: [],
      adapterDefaults: {},
    });
    expect(Object.keys(canonical)).toEqual(['model']);
  });

  it('keeps non-empty tools (dropping empty description) and adapterDefaults', () => {
    const canonical = canonicalizeRequestHeader({
      model: 'm1',
      temperature: 0.5,
      tools: [
        { name: 'search', description: 'find things', parameters: { type: 'object' } },
        { name: 'noop', description: '' },
      ],
      adapterDefaults: { top_p: 0.9 },
    });
    expect(canonical).toEqual({
      model: 'm1',
      temperature: 0.5,
      tools: [
        { name: 'search', description: 'find things', parameters: { type: 'object' } },
        { name: 'noop' },
      ],
      adapterDefaults: { top_p: 0.9 },
    });
    expect(Object.keys(canonical)).toEqual([
      'model',
      'temperature',
      'tools',
      'adapterDefaults',
    ]);
  });

  it('normalizes key order deterministically to model, temperature, tools, adapterDefaults', () => {
    const canonical = canonicalizeRequestHeader({
      adapterDefaults: { a: 1 },
      tools: [{ name: 't' }],
      temperature: 0,
      model: 'm1',
    });
    expect(Object.keys(canonical)).toEqual([
      'model',
      'temperature',
      'tools',
      'adapterDefaults',
    ]);
  });

  it.each([
    ['non-object input', 'not-an-object'],
    ['null input', null],
    ['array input', []],
    ['missing model', { temperature: 0.1 }],
    ['empty model', { model: '' }],
    ['non-string model', { model: 42 }],
    ['system field', { model: 'm1', system: 'be nice' }],
    ['unknown field', { model: 'm1', foo: 'bar' }],
    ['non-finite temperature', { model: 'm1', temperature: Number.NaN }],
    ['infinite temperature', { model: 'm1', temperature: Number.POSITIVE_INFINITY }],
    ['non-number temperature', { model: 'm1', temperature: '0.2' }],
    ['non-array tools', { model: 'm1', tools: { name: 'x' } }],
    ['tool without name', { model: 'm1', tools: [{ description: 'x' }] }],
    ['tool with empty name', { model: 'm1', tools: [{ name: '' }] }],
    ['tool that is not an object', { model: 'm1', tools: ['x'] }],
    ['non-object adapterDefaults', { model: 'm1', adapterDefaults: [] }],
  ])('rejects %s with NonCanonicalHeaderError', (_label, input) => {
    expect(() => canonicalizeRequestHeader(input)).toThrow(NonCanonicalHeaderError);
  });

  it('gives the system-field error a clear message', () => {
    expect(() => canonicalizeRequestHeader({ model: 'm1', system: 'x' })).toThrow(
      /system prompt is message content, not header/,
    );
  });
});

describe('requestHeaderFingerprint', () => {
  it('is 64 hex chars and stable across key order', () => {
    const a = requestHeaderFingerprint({
      model: 'm1',
      temperature: 0.2,
      tools: [{ name: 'search', description: 'find' }],
      adapterDefaults: { b: 2, a: 1 },
    });
    const b = requestHeaderFingerprint({
      adapterDefaults: { a: 1, b: 2 },
      tools: [{ description: 'find', name: 'search' }],
      temperature: 0.2,
      model: 'm1',
    });
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).toBe(b);
  });

  it('changes when model, temperature or tools change', () => {
    const base = requestHeaderFingerprint({ model: 'm1', temperature: 0.2, tools: [{ name: 't' }] });
    expect(requestHeaderFingerprint({ model: 'm2', temperature: 0.2, tools: [{ name: 't' }] })).not.toBe(base);
    expect(requestHeaderFingerprint({ model: 'm1', temperature: 0.3, tools: [{ name: 't' }] })).not.toBe(base);
    expect(requestHeaderFingerprint({ model: 'm1', temperature: 0.2, tools: [{ name: 'u' }] })).not.toBe(base);
  });

  it('treats empty tools/adapterDefaults as absent in the fingerprint', () => {
    expect(requestHeaderFingerprint({ model: 'm1', tools: [], adapterDefaults: {} })).toBe(
      requestHeaderFingerprint({ model: 'm1' }),
    );
  });

  it('throws NonCanonicalHeaderError for invalid headers', () => {
    expect(() => requestHeaderFingerprint({ model: 'm1', system: 'x' })).toThrow(
      NonCanonicalHeaderError,
    );
  });
});

describe('assertCanonicalRequestHeader / isCanonicalRequestHeader', () => {
  it('rejects empty tools and empty adapterDefaults', () => {
    expect(isCanonicalRequestHeader({ model: 'm1', tools: [] })).toBe(false);
    expect(isCanonicalRequestHeader({ model: 'm1', adapterDefaults: {} })).toBe(false);
    expect(() => assertCanonicalRequestHeader({ model: 'm1', tools: [] })).toThrow(
      NonCanonicalHeaderError,
    );
    expect(() => assertCanonicalRequestHeader({ model: 'm1', adapterDefaults: {} })).toThrow(
      /non-canonical/,
    );
  });

  it('rejects extra fields and invalid input', () => {
    expect(isCanonicalRequestHeader({ model: 'm1', system: 'x' })).toBe(false);
    expect(isCanonicalRequestHeader(null)).toBe(false);
  });

  it('accepts canonical input in any key order', () => {
    const canonical = {
      model: 'm1',
      temperature: 0.2,
      tools: [{ name: 'search', description: 'find', parameters: { type: 'object' } }],
      adapterDefaults: { top_p: 0.9 },
    };
    expect(isCanonicalRequestHeader(canonical)).toBe(true);
    const reordered = {
      adapterDefaults: { top_p: 0.9 },
      tools: [{ parameters: { type: 'object' }, description: 'find', name: 'search' }],
      temperature: 0.2,
      model: 'm1',
    };
    expect(assertCanonicalRequestHeader(reordered)).toEqual(canonical);
  });
});

describe('llm_call executor request header', () => {
  it('returns requestHeader and headerFingerprint matching the canonical header', async () => {
    const { host, registry } = loadLlmExecutor();
    const executor = registry.get('llm_call');
    const output = await executor?.execute(
      { prompt: 'hello', temperature: 0.2 },
      makeContext(host),
    );
    expect(output).toMatchObject({
      model: 'mock-llm-1',
      requestHeader: { model: 'mock-llm-1', temperature: 0.2 },
      headerFingerprint: requestHeaderFingerprint({ model: 'mock-llm-1', temperature: 0.2 }),
    });
  });

  it('omits temperature from header and fingerprint when not provided', async () => {
    const { host, registry } = loadLlmExecutor();
    const executor = registry.get('llm_call');
    const output = await executor?.execute({ prompt: 'hello' }, makeContext(host));
    expect(output).toMatchObject({
      requestHeader: { model: 'mock-llm-1' },
      headerFingerprint: requestHeaderFingerprint({ model: 'mock-llm-1' }),
    });
  });

  it('appends an llm/request audit event when the audit service is mounted', async () => {
    const { host, registry } = loadLlmExecutor();
    const { service, events } = makeFakeAuditLog();
    host.load(auditPlugin(service));

    const executor = registry.get('llm_call');
    const output = (await executor?.execute(
      { prompt: 'hello', temperature: 0.2 },
      makeContext(host),
    )) as LlmCallOutput | undefined;

    const auditEvents = events.filter((event) => event.kind === 'llm/request');
    expect(auditEvents).toHaveLength(1);
    expect(auditEvents[0]).toMatchObject({
      kind: 'llm/request',
      action: 'llm/complete',
      status: 'recorded',
      summary: 'request header for mock-llm-1',
      details: {
        model: 'mock-llm-1',
        headerFingerprint: requestHeaderFingerprint({ model: 'mock-llm-1', temperature: 0.2 }),
        temperature: 0.2,
      },
    });
    expect(auditEvents[0]?.details?.headerFingerprint).toBe(output?.headerFingerprint);
  });

  it('does not fail when the audit service is absent', async () => {
    const { host, registry } = loadLlmExecutor();
    const executor = registry.get('llm_call');
    const output = (await executor?.execute(
      { prompt: 'hello' },
      makeContext(host),
    )) as LlmCallOutput | undefined;
    expect(output?.headerFingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('does not fail when the audit service throws', async () => {
    const { host, registry } = loadLlmExecutor();
    const broken: RsiAuditLogService = {
      append() {
        throw new Error('audit down');
      },
      list() {
        return [];
      },
      get() {
        return undefined;
      },
      onChange() {
        return () => {};
      },
    };
    host.load(auditPlugin(broken));
    const executor = registry.get('llm_call');
    const output = (await executor?.execute(
      { prompt: 'hello' },
      makeContext(host),
    )) as LlmCallOutput | undefined;
    expect(output?.text).toContain('hello');
  });
});

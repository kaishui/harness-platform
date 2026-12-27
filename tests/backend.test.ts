import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createBackend, listen } from '../src/backend/server.js';
import type { ExecutorRegistryService } from '../src/executor/types.js';
import { EXECUTOR_REGISTRY_SERVICE } from '../src/executor/registry.js';
import { createHttpExecutorPlugin } from '../src/executors/http.js';

let server: Server;
let baseUrl = '';

beforeAll(async () => {
  const { server: srv } = createBackend();
  server = srv;
  const port = await listen(server, 0);
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body === undefined ? { accept: 'application/json' } : { 'content-type': 'application/json', accept: 'application/json' },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : undefined };
}

describe('backend endpoints', () => {
  it('GET /v1/executors lists the registered executors', async () => {
    const { status, json } = await call('GET', '/v1/executors');
    expect(status).toBe(200);
    expect(json.executors.map((entry: { type: string }) => entry.type).sort()).toEqual([
      'compose_article',
      'fin_calculate',
      'fin_ingest',
      'fin_render',
      'fin_result',
      'fin_validate',
      'fin_workpaper',
      'http_request',
      'llm_call',
      'shell',
      'write_file',
    ]);
    expect(json.executors[0].failureContract).toMatchObject({ retryable: expect.any(Boolean) });
  });

  it('GET /v1/executors validates pageSize', async () => {
    const bad = await call('GET', '/v1/executors?pageSize=abc');
    expect(bad.status).toBe(400);
    expect(bad.json).toEqual({
      error: { code: 'INVALID_ARGUMENT', message: '"pageSize" must be a positive integer' },
    });
    const page = await call('GET', '/v1/executors?pageSize=1');
    expect(page.status).toBe(200);
    expect(page.json.executors).toHaveLength(1);
    expect(page.json.nextPageToken).toBe('1');
  });

  it('POST /v1/workflows/run runs a workflow and GET /v1/workflows/:id returns it', async () => {
    const { status, json } = await call('POST', '/v1/workflows/run', {
      nodes: [
        { id: 'first', type: 'shell', inputs: { command: process.execPath, args: ['-e', 'console.log("one")'] } },
        {
          id: 'second',
          type: 'llm_call',
          depends_on: ['first'],
          inputs: { prompt: 'summarize nodes.first.output' },
        },
      ],
    });
    expect(status).toBe(201);
    expect(json.status).toBe('succeeded');
    expect(json.nodes.first.output).toMatchObject({ exitCode: 0, stdout: 'one\n' });
    expect(json.nodes.second.output.text).toContain('Mock response');

    const fetched = await call('GET', `/v1/workflows/${json.id}`);
    expect(fetched.status).toBe(200);
    expect(fetched.json.id).toBe(json.id);
    expect(fetched.json.status).toBe('succeeded');
  });

  it('POST /v1/workflows/run rejects invalid definitions with 400', async () => {
    const empty = await call('POST', '/v1/workflows/run', { nodes: [] });
    expect(empty.status).toBe(400);
    expect(empty.json.error.code).toBe('INVALID_ARGUMENT');

    const cycle = await call('POST', '/v1/workflows/run', {
      nodes: [
        { id: 'a', type: 'shell', depends_on: ['b'], inputs: { command: 'echo' } },
        { id: 'b', type: 'shell', depends_on: ['a'], inputs: { command: 'echo' } },
      ],
    });
    expect(cycle.status).toBe(400);
    expect(cycle.json.error.code).toBe('INVALID_ARGUMENT');

    const malformed = await call('POST', '/v1/workflows/run', '{ "nodes": [ }');
    expect(malformed.status).toBe(400);
    expect(malformed.json.error.code).toBe('INVALID_ARGUMENT');
  });

  it('GET /v1/workflows/:id returns 404 with the unified error body', async () => {
    const { status, json } = await call('GET', '/v1/workflows/does-not-exist');
    expect(status).toBe(404);
    expect(json).toEqual({
      error: { code: 'NOT_FOUND', message: 'Workflow run "does-not-exist" not found' },
    });
  });

  it('unknown route returns 404 and wrong method returns 405 using the same error shape', async () => {
    const missing = await call('GET', '/v1/nope');
    expect(missing.status).toBe(404);
    expect(missing.json.error.code).toBe('NOT_FOUND');
    const wrongMethod = await call('DELETE', '/v1/executors');
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.json.error.code).toBe('METHOD_NOT_ALLOWED');
  });

  it('unloading an executor plugin removes it from GET /v1/executors immediately', async () => {
    const { host } = createBackend();
    const registry = host.context.get<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE);
    expect(registry.get('http_request')).toBeDefined();
    host.unload('executor-http');
    expect(registry.get('http_request')).toBeUndefined();
    // Reloading just that plugin brings the type back without touching the others.
    host.load(createHttpExecutorPlugin());
    expect(registry.get('http_request')).toBeDefined();
    host.dispose();
  });
});

describe('pipeline endpoints (fixed financial report)', () => {
  it('runs the fixed report pipeline through POST /v1/pipelines/:id/run and returns the run ledger', async () => {
    const { status, json } = await call('POST', '/v1/pipelines/monthly-fin-report/run', { trigger: 'http' });
    expect(status).toBe(201);
    expect(json.status).toBe('succeeded');
    expect(json.pipelineId).toBe('monthly-fin-report');
    expect(json.runId).toMatch(/^fin-/);
    expect(json.batchId).toMatch(/^batch-/);
    expect(json.trigger).toMatchObject({ kind: 'http' });
    expect(Object.keys(json.nodes)).toEqual(['ingest', 'validate', 'calculate', 'render', 'workpaper', 'result']);
    for (const node of Object.values(json.nodes) as Array<{ status: string; outputSha256?: string }>) {
      expect(node).toMatchObject({ status: 'succeeded' });
      expect(node.outputSha256).toMatch(/^[0-9a-f]{64}$/);
    }

    const fetched = await call('GET', `/v1/pipelines/runs/${json.id}`);
    expect(fetched.status).toBe(200);
    expect(fetched.json.runId).toBe(json.runId);

    const listed = await call('GET', '/v1/pipelines/runs?pipelineId=monthly-fin-report');
    expect(listed.status).toBe(200);
    expect(listed.json.runs.some((run: { id: string }) => run.id === json.id)).toBe(true);
  });

  it('serves the built-in pipeline definition with its definitionHash', async () => {
    const { status, json } = await call('GET', '/v1/pipelines/monthly-fin-report');
    expect(status).toBe(200);
    expect(json.id).toBe('monthly-fin-report');
    expect(json.definitionHash).toMatch(/^[0-9a-f]{64}$/);
    expect(json.nodes.map((node: { id: string }) => node.id)).toEqual([
      'ingest',
      'validate',
      'calculate',
      'render',
      'workpaper',
      'result',
    ]);
  });

  it('lists registered pipelines and schedules with pagination', async () => {
    const pipelines = await call('GET', '/v1/pipelines?pageSize=1');
    expect(pipelines.status).toBe(200);
    expect(pipelines.json.pipelines).toHaveLength(1);
    const next = await call('GET', `/v1/pipelines?pageSize=1&pageToken=${pipelines.json.nextPageToken ?? '0'}`);
    expect(next.status).toBe(200);

    const schedules = await call('GET', '/v1/schedules');
    expect(schedules.status).toBe(200);
    expect(schedules.json.schedules).toEqual([
      expect.objectContaining({
        pipelineId: 'monthly-fin-report',
        cron: '0 8 * * 1-5',
        timezone: 'Asia/Shanghai',
      }),
    ]);
  });

  it('returns unified errors for unknown pipelines, unknown runs and invalid bodies', async () => {
    const missing = await call('POST', '/v1/pipelines/nope/run', {});
    expect(missing.status).toBe(404);
    expect(missing.json).toEqual({
      error: { code: 'NOT_FOUND', message: 'Pipeline "nope" not found' },
    });

    const missingRun = await call('GET', '/v1/pipelines/runs/nope');
    expect(missingRun.status).toBe(404);

    const badTrigger = await call('POST', '/v1/pipelines/monthly-fin-report/run', { trigger: 'later' });
    expect(badTrigger.status).toBe(400);
    expect(badTrigger.json.error.code).toBe('INVALID_ARGUMENT');

    const badDefine = await call('POST', '/v1/pipelines/define', { id: 'x', nodes: [] });
    expect(badDefine.status).toBe(400);
    expect(badDefine.json.error.code).toBe('INVALID_ARGUMENT');
  });

  it('defines a pipeline from request body and rejects a cyclic definition', async () => {
    const ok = await call('POST', '/v1/pipelines/define', {
      id: 'ad-hoc-report',
      description: 'test',
      nodes: [
        { id: 'ingest', type: 'fin_ingest', inputs: { source: 'fixture' } },
        { id: 'validate', type: 'fin_validate', depends_on: ['ingest'], inputs: { dataset: 'nodes.ingest.output' } },
      ],
    });
    expect(ok.status).toBe(201);
    expect(ok.json.id).toBe('ad-hoc-report');

    const cyclic = await call('POST', '/v1/pipelines/define', {
      id: 'cyclic',
      nodes: [
        { id: 'a', type: 'fin_ingest', depends_on: ['b'] },
        { id: 'b', type: 'fin_validate', depends_on: ['a'] },
      ],
    });
    expect(cyclic.status).toBe(400);
    expect(cyclic.json.error.message).toContain('dependency cycle');
  });
});

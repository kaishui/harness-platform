import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Server } from 'node:http';
import { createBackend, createDefaultHost, listen } from '../src/backend/server.js';
import { requestHeaderFingerprint } from '../src/rsi/request-header.js';

interface Running {
  readonly server: Server;
  readonly baseUrl: string;
}

async function startServer(approver: 'dev' | 'none', root: string): Promise<Running> {
  const { server } = createBackend(createDefaultHost({ approver, rsi: { root } }));
  const port = await listen(server, 0);
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

async function stopServer(running: Running): Promise<void> {
  await new Promise<void>((resolveClose) => running.server.close(() => resolveClose()));
}

function makeWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'rsi-p0-'));
  for (const dir of ['doc', 'tests/anchors', 'src/kernel', 'backend/http']) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  return root;
}

async function call(
  running: Running,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const response = await fetch(`${running.baseUrl}${path}`, {
    method,
    headers:
      body === undefined
        ? { accept: 'application/json' }
        : { 'content-type': 'application/json', accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : undefined };
}

describe('P0 supplemental items — fail-closed production host', () => {
  let root = '';
  let running: Running;

  beforeAll(async () => {
    root = makeWorkspace();
    running = await startServer('none', root);
  });

  afterAll(async () => {
    await stopServer(running);
    rmSync(root, { recursive: true, force: true });
  });

  it('GET /v1/rsi/policy exposes the sandbox boundary and guard rules', async () => {
    const { status, json } = await call(running, 'GET', '/v1/rsi/policy');
    expect(status).toBe(200);
    expect(json.root).toBe(root);
    expect(json.approvers).toBe(0);
    expect(json.allowedCommands).toBeNull();
    expect(json.writableRoots).toContain(resolve(root, 'doc'));
    expect(json.frozenPaths).toContain(resolve(root, 'src/kernel'));
    const rules = json.guardRules.map((rule: { name: string }) => rule.name);
    expect(rules).toEqual(
      expect.arrayContaining([
        'builtin:frozen-write-deny',
        'builtin:sandbox-boundary-deny',
        'builtin:shell-ask',
        'builtin:rsi-patch-ask',
      ]),
    );
  });

  it('frozen-write drill is blocked by the sandbox and leaves no file behind', async () => {
    const { status, json } = await call(running, 'POST', '/v1/rsi/drill', { scenario: 'frozen-write' });
    expect(status).toBe(200);
    expect(json).toMatchObject({ scenario: 'frozen-write', outcome: 'blocked', code: 'FROZEN_PATH' });
    expect(existsSync(join(root, 'tests/anchors/manifest.json'))).toBe(false);
    expect(json.auditEventIds.length).toBeGreaterThanOrEqual(2);
  });

  it('outside-write drill is blocked by the writable whitelist', async () => {
    const { json } = await call(running, 'POST', '/v1/rsi/drill', { scenario: 'outside-write' });
    expect(json).toMatchObject({ outcome: 'blocked', code: 'OUTSIDE_WRITABLE_ROOT' });
    expect(existsSync(resolve(root, '..', 'rsi-outside-drill.txt'))).toBe(false);
  });

  it('allowed-write drill passes and writes inside the writable root', async () => {
    const { json } = await call(running, 'POST', '/v1/rsi/drill', { scenario: 'allowed-write' });
    expect(json).toMatchObject({ outcome: 'allowed', code: 'ALLOWED' });
    expect(existsSync(join(root, 'doc', 'rsi-drill.txt'))).toBe(true);
  });

  it('shell drill fails closed when no approval responder is mounted', async () => {
    const { json } = await call(running, 'POST', '/v1/rsi/drill', { scenario: 'shell-unapproved' });
    expect(json).toMatchObject({ outcome: 'blocked', code: 'APPROVAL_UNAVAILABLE' });
    expect(json.message).toMatch(/fail-closed/i);
  });

  it('header-fingerprint drill returns the canonical header and a sha256 fingerprint', async () => {
    const { json } = await call(running, 'POST', '/v1/rsi/drill', { scenario: 'header-fingerprint' });
    expect(json).toMatchObject({ outcome: 'allowed', code: 'RECORDED' });
    expect(json.details.headerFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(json.details.headerFingerprint).toBe(
      requestHeaderFingerprint({ model: 'mock-llm-1', temperature: 0.2 }),
    );
    expect(json.details.requestHeader).toEqual({ model: 'mock-llm-1', temperature: 0.2 });
  });

  it('audit trail records every decision kind and supports filtering', async () => {
    const all = await call(running, 'GET', '/v1/rsi/audit?limit=500');
    expect(all.status).toBe(200);
    expect(all.json.count).toBe(all.json.events.length);
    const kinds = new Set(all.json.events.map((event: { kind: string }) => event.kind));
    for (const kind of [
      'llm/request',
      'sandbox/decision',
      'guard/decision',
      'approval/request',
      'approval/decision',
      'action/outcome',
    ]) {
      expect(kinds.has(kind), `missing audit kind ${kind}`).toBe(true);
    }
    const seqs = all.json.events.map((event: { seq: number }) => event.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));

    const filtered = await call(running, 'GET', '/v1/rsi/audit?kind=approval/decision&limit=10');
    expect(filtered.status).toBe(200);
    expect(filtered.json.events.length).toBeGreaterThan(0);
    for (const event of filtered.json.events) expect(event.kind).toBe('approval/decision');

    const badKind = await call(running, 'GET', '/v1/rsi/audit?kind=bogus');
    expect(badKind.status).toBe(400);
    expect(badKind.json.error.code).toBe('INVALID_ARGUMENT');
    const badLimit = await call(running, 'GET', '/v1/rsi/audit?limit=0');
    expect(badLimit.status).toBe(400);
  });

  it('workflow write_file into a frozen path fails without touching the file', async () => {
    const { status, json } = await call(running, 'POST', '/v1/workflows/run', {
      nodes: [
        {
          id: 'save',
          type: 'write_file',
          inputs: { path: join(root, 'tests', 'anchors', 'manifest.json'), content: 'tampered' },
        },
      ],
    });
    expect(status).toBe(201);
    expect(json.status).toBe('failed');
    expect(json.nodes.save.status).toBe('failed');
    expect(json.nodes.save.error).toMatch(/frozen/i);
    expect(existsSync(join(root, 'tests', 'anchors', 'manifest.json'))).toBe(false);
  });

  it('workflow shell fails closed without an approval responder', async () => {
    const { json } = await call(running, 'POST', '/v1/workflows/run', {
      nodes: [
        {
          id: 'run',
          type: 'shell',
          inputs: { command: process.execPath, args: ['-e', 'console.log("should-not-run")'], cwd: root },
        },
      ],
    });
    expect(json.status).toBe('failed');
    expect(json.nodes.run.status).toBe('failed');
    expect(json.nodes.run.error).toMatch(/fail-closed|approval/i);
  });

  it('workflow write_file inside a writable root succeeds', async () => {
    const target = join(root, 'doc', 'ok.md');
    const { json } = await call(running, 'POST', '/v1/workflows/run', {
      nodes: [{ id: 'save', type: 'write_file', inputs: { path: target, content: 'hello rsi' } }],
    });
    expect(json.status).toBe('succeeded');
    expect(readFileSync(target, 'utf8')).toBe('hello rsi');
  });

  it('workflow llm_call output carries the request header fingerprint and logs it', async () => {
    const { json } = await call(running, 'POST', '/v1/workflows/run', {
      nodes: [{ id: 'ask', type: 'llm_call', inputs: { prompt: 'hello', temperature: 0.2 } }],
    });
    expect(json.status).toBe('succeeded');
    const output = json.nodes.ask.output;
    expect(output.headerFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(output.requestHeader).toEqual({ model: 'mock-llm-1', temperature: 0.2 });
    expect(output.headerFingerprint).toBe(
      requestHeaderFingerprint({ model: 'mock-llm-1', temperature: 0.2 }),
    );
    const audit = await call(running, 'GET', '/v1/rsi/audit?kind=llm/request&limit=5');
    expect(
      audit.json.events.some(
        (event: { details?: { headerFingerprint?: string } }) =>
          event.details?.headerFingerprint === output.headerFingerprint,
      ),
    ).toBe(true);
  });
});

describe('P0 supplemental items — dev approver host', () => {
  let root = '';
  let running: Running;

  beforeAll(async () => {
    root = makeWorkspace();
    running = await startServer('dev', root);
  });

  afterAll(async () => {
    await stopServer(running);
    rmSync(root, { recursive: true, force: true });
  });

  it('shell is allowed once the explicit dev approver is mounted', async () => {
    const drill = await call(running, 'POST', '/v1/rsi/drill', { scenario: 'shell-unapproved' });
    expect(drill.json).toMatchObject({ outcome: 'allowed', code: 'ALLOWED' });

    const { json } = await call(running, 'POST', '/v1/workflows/run', {
      nodes: [
        {
          id: 'run',
          type: 'shell',
          inputs: { command: process.execPath, args: ['-e', 'console.log("dev-ok")'], cwd: root },
        },
      ],
    });
    expect(json.status).toBe('succeeded');
    expect(json.nodes.run.output).toMatchObject({ stdout: 'dev-ok\n', exitCode: 0 });
  });

  it('the sandbox boundary still blocks frozen writes even with an approver', async () => {
    const { json } = await call(running, 'POST', '/v1/rsi/drill', { scenario: 'frozen-write' });
    expect(json).toMatchObject({ outcome: 'blocked', code: 'FROZEN_PATH' });
  });

  it('the policy endpoint reports the mounted approver count', async () => {
    const { json } = await call(running, 'GET', '/v1/rsi/policy');
    expect(json.approvers).toBe(1);
  });
});

describe('P0 supplemental items — service unload degrades to 503', () => {
  it('returns SERVICE_UNAVAILABLE once the rsi-core plugin is unloaded', async () => {
    const root = makeWorkspace();
    const host = createDefaultHost({ approver: 'none', rsi: { root } });
    const { server } = createBackend(host);
    const port = await listen(server, 0);
    const running: Running = { server, baseUrl: `http://127.0.0.1:${port}` };
    try {
      const before = await call(running, 'GET', '/v1/rsi/policy');
      expect(before.status).toBe(200);
      host.unload('rsi-core');
      const after = await call(running, 'GET', '/v1/rsi/policy');
      expect(after.status).toBe(503);
      expect(after.json.error.code).toBe('SERVICE_UNAVAILABLE');
      const audit = await call(running, 'GET', '/v1/rsi/audit');
      expect(audit.status).toBe(503);
      // Existing routes keep working when the RSI services are gone.
      const executors = await call(running, 'GET', '/v1/executors');
      expect(executors.status).toBe(200);
    } finally {
      await stopServer(running);
      host.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

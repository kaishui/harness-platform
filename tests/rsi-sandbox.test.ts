import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHost } from '../src/kernel/plugin-host.js';
import type { Context, Plugin, PluginHost } from '../src/kernel/types.js';
import { createExecutorRegistryPlugin, EXECUTOR_REGISTRY_SERVICE } from '../src/executor/registry.js';
import type { ExecutionContext, Executor, ExecutorRegistryService } from '../src/executor/types.js';
import { createShellExecutorPlugin } from '../src/executors/shell.js';
import { createWriteFileExecutorPlugin } from '../src/executors/write-file.js';
import { ApprovalRequiredError, SandboxViolationError, ToolGuardError } from '../src/rsi/errors.js';
import {
  createSandboxPolicy,
  createSandboxPolicyPlugin,
  DEFAULT_FROZEN_PATHS,
  DEFAULT_WRITABLE_ROOTS,
} from '../src/rsi/sandbox-policy.js';
import {
  RSI_APPROVAL_SERVICE,
  RSI_AUDIT_LOG_SERVICE,
  RSI_SANDBOX_POLICY_SERVICE,
  RSI_TOOL_GUARD_SERVICE,
  type ApprovalRequest,
  type ApprovalService,
  type ApprovalStatus,
  type GuardAction,
  type RsiAuditEvent,
  type RsiAuditLogService,
  type SandboxPolicyOptions,
  type SandboxPolicyService,
  type ToolGuardService,
} from '../src/rsi/types.js';

const tempDirs: string[] = [];

function makeTempRoot(prefix = 'rsi-sandbox-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Inline fake services (deliberately independent of other RSI modules)
// ---------------------------------------------------------------------------

interface FakeServicesOptions {
  readonly root?: string;
  /** Sandbox policy options, or `false` to leave the policy service unmounted. */
  readonly policy?: SandboxPolicyOptions | false;
  readonly guard?: GuardAction;
  readonly approval?: 'allow' | 'deny' | 'cancel';
  readonly events?: RsiAuditEvent[];
}

function fakeServicesPlugin(options: FakeServicesOptions = {}): Plugin {
  return {
    name: 'test-fake-rsi-services',
    inject: [],
    apply(ctx: Context): void {
      if (options.policy !== false) {
        void createSandboxPolicyPlugin(options.policy ?? { root: options.root }).apply(ctx);
      }

      const guardAction: GuardAction = options.guard ?? 'allow';
      const guard: ToolGuardService = {
        addRule: () => () => undefined,
        evaluate: () => ({ action: guardAction, reason: 'test-guard', guard: 'test-guard' }),
        listRules: () => [{ name: 'test-guard' }],
      };
      ctx.provide(RSI_TOOL_GUARD_SERVICE, guard);

      const events = options.events ?? [];
      const audit: RsiAuditLogService = {
        append: (input) => {
          const event: RsiAuditEvent = {
            ...input,
            seq: events.length + 1,
            id: `evt-${events.length + 1}`,
            at: input.at ?? new Date().toISOString(),
          };
          events.push(event);
          return event;
        },
        list: (filter) =>
          events
            .filter(
              (event) =>
                (filter?.kind === undefined || event.kind === filter.kind) &&
                (filter?.action === undefined || event.action === filter.action),
            )
            .slice(0, filter?.limit ?? events.length),
        get: (id) => events.find((event) => event.id === id),
        onChange: () => () => undefined,
      };
      ctx.provide(RSI_AUDIT_LOG_SERVICE, audit);

      if (options.approval !== undefined) {
        const outcome = options.approval;
        const status: ApprovalStatus =
          outcome === 'allow' ? 'allowed' : outcome === 'deny' ? 'denied' : 'cancelled';
        const approval: ApprovalService = {
          request: async (_request: ApprovalRequest) => ({
            status,
            outcome,
            reason: 'test-approval',
            responder: 'test-responder',
            decidedAt: new Date().toISOString(),
          }),
          addResponder: () => () => undefined,
          responderCount: () => 1,
        };
        ctx.provide(RSI_APPROVAL_SERVICE, approval);
      }
    },
  };
}

function execContext(host: PluginHost, workflowId = 'w', nodeId = 'n'): ExecutionContext {
  return {
    workflowId,
    nodeId,
    inputs: {},
    get: <T>(name: string) => host.context.get<T>(name),
    tryGet: <T>(name: string) => host.context.tryGet<T>(name),
  };
}

function createExecutorHost(
  root: string,
  fakeOptions: FakeServicesOptions = {},
): { host: PluginHost; registry: ExecutorRegistryService } {
  const host = createHost();
  host.load([
    createExecutorRegistryPlugin(),
    createWriteFileExecutorPlugin(root),
    createShellExecutorPlugin(),
    fakeServicesPlugin({ root, ...fakeOptions }),
  ]);
  return { host, registry: host.context.get<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE) };
}

function getExecutor(registry: ExecutorRegistryService, type: string): Executor {
  const executor = registry.get(type);
  if (!executor) throw new Error(`executor "${type}" not registered`);
  return executor;
}

// ---------------------------------------------------------------------------
// Sandbox policy service
// ---------------------------------------------------------------------------

describe('sandbox policy — checkWrite / assertWrite', () => {
  it('exposes defaults and resolved configuration', () => {
    const root = makeTempRoot();
    const policy = createSandboxPolicy({ root });
    expect(policy.root).toBe(resolve(root));
    expect(policy.writableRoots).toEqual(DEFAULT_WRITABLE_ROOTS.map((entry) => resolve(root, entry)));
    expect(policy.frozenPaths).toEqual(DEFAULT_FROZEN_PATHS.map((entry) => resolve(root, entry)));
    expect(policy.allowedCommands).toBeNull();
  });

  it('allows writes inside a writable root and returns the normalized path', () => {
    const root = makeTempRoot();
    const policy = createSandboxPolicy({ root, writableRoots: ['doc'] });
    const decision = policy.checkWrite('doc/notes/../a.md');
    expect(decision).toEqual({
      allowed: true,
      code: null,
      reason: 'within writable root',
      normalizedPath: resolve(root, 'doc/a.md'),
    });
    expect(policy.assertWrite('doc/a.md')).toBe(resolve(root, 'doc/a.md'));
  });

  it('rejects writes outside every writable root', () => {
    const root = makeTempRoot();
    const policy = createSandboxPolicy({ root, writableRoots: ['doc'] });
    const decision = policy.checkWrite('other/a.md');
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('OUTSIDE_WRITABLE_ROOT');
    expect(decision.normalizedPath).toBe(resolve(root, 'other/a.md'));
    expect(() => policy.assertWrite('other/a.md')).toThrow(SandboxViolationError);
  });

  it('rejects frozen paths with FROZEN_PATH and never mistakes a sibling prefix for frozen', () => {
    const root = makeTempRoot();
    const policy = createSandboxPolicy({ root });
    for (const target of [
      'src/kernel/plugin-host.ts',
      'tests/anchors/a.json',
      'backend/http/router.ts',
      'src/rsi/sandbox-policy.ts',
      '.git/config',
      // traversal into a frozen path is still frozen
      'doc/../src/kernel/x.ts',
    ]) {
      const decision = policy.checkWrite(target);
      expect(decision.allowed).toBe(false);
      expect(decision.code).toBe('FROZEN_PATH');
      expect(decision.reason.toLowerCase()).toContain('frozen');
      expect(decision.normalizedPath).toBe(resolve(root, target));
    }
    expect(policy.isFrozen('src/kernel')).toBe(true);
    expect(policy.isFrozen('src/kernel/any/deep/file.ts')).toBe(true);
    expect(policy.isFrozen('src/kernel-extra/file.ts')).toBe(false);
    const sibling = policy.checkWrite('src/kernel-extra/file.ts');
    expect(sibling.code).toBe('OUTSIDE_WRITABLE_ROOT');
  });

  it('blocks `../` traversal that escapes the writable root', () => {
    const root = makeTempRoot();
    const policy = createSandboxPolicy({ root, writableRoots: ['doc'] });
    expect(policy.checkWrite('doc/../../outside.txt').code).toBe('OUTSIDE_WRITABLE_ROOT');
    expect(policy.checkWrite(join(root, 'doc', '..', 'outside.txt')).code).toBe(
      'OUTSIDE_WRITABLE_ROOT',
    );
    expect(policy.checkWrite(resolve(root, '..', 'outside.txt')).code).toBe(
      'OUTSIDE_WRITABLE_ROOT',
    );
    expect(policy.isFrozen('../outside.txt')).toBe(false);
  });

  it('rejects empty or non-string paths with INVALID_INPUT', () => {
    const root = makeTempRoot();
    const policy = createSandboxPolicy({ root });
    for (const target of ['', '   ', undefined as unknown as string, 42 as unknown as string]) {
      const decision = policy.checkWrite(target);
      expect(decision.allowed).toBe(false);
      expect(decision.code).toBe('INVALID_INPUT');
      expect(decision.reason).toBe('write target must be a non-empty path');
      expect(typeof decision.normalizedPath).toBe('string');
    }
    expect(() => policy.assertWrite('')).toThrow(SandboxViolationError);
  });

  it('supports wildcard frozen patterns (`**` spans directories, `*` stays in one segment)', () => {
    const root = makeTempRoot();
    const policy = createSandboxPolicy({
      root,
      writableRoots: ['.'],
      frozenPaths: ['src/**/secret.ts', 'config/*.key', 'vault/**'],
    });
    expect(policy.isFrozen('src/secret.ts')).toBe(true);
    expect(policy.isFrozen('src/a/b/secret.ts')).toBe(true);
    expect(policy.isFrozen('src/a/other.ts')).toBe(false);
    expect(policy.isFrozen('config/prod.key')).toBe(true);
    expect(policy.isFrozen('config/nested/prod.key')).toBe(false);
    expect(policy.isFrozen('vault')).toBe(true);
    expect(policy.isFrozen('vault/deep/file')).toBe(true);
    expect(policy.isFrozen('vaults/file')).toBe(false);

    const blocked = policy.checkWrite('src/a/secret.ts');
    expect(blocked.allowed).toBe(false);
    expect(blocked.code).toBe('FROZEN_PATH');
    // globbed paths are frozen even when they sit inside a writable root
    const wildcardInWritable = createSandboxPolicy({
      root,
      writableRoots: ['doc'],
      frozenPaths: ['doc/**/draft.md'],
    });
    expect(wildcardInWritable.checkWrite('doc/sub/draft.md').code).toBe('FROZEN_PATH');
    expect(wildcardInWritable.checkWrite('doc/final.md').allowed).toBe(true);
  });
});

describe('sandbox policy — checkShell / assertShell', () => {
  it('allows cwd inside root, defaults to root and normalizes the path', () => {
    const root = makeTempRoot();
    const policy = createSandboxPolicy({ root });
    const defaulted = policy.checkShell({ file: 'node', args: [] });
    expect(defaulted).toEqual({
      allowed: true,
      code: null,
      reason: 'command within sandbox policy',
      normalizedPath: resolve(root),
    });
    const normalized = policy.assertShell({ file: 'node', args: ['-v'], cwd: 'sub/../tmp' });
    expect(normalized).toEqual({ file: 'node', args: ['-v'], cwd: resolve(root, 'tmp') });
    // args are copied, not aliased
    const args = ['-v'];
    const asserted = policy.assertShell({ file: 'node', args, cwd: '.' });
    args.push('mutated');
    expect(asserted.args).toEqual(['-v']);
  });

  it('rejects empty commands and cwd escaping the root', () => {
    const root = makeTempRoot();
    const policy = createSandboxPolicy({ root });
    expect(policy.checkShell({ file: '', args: [] }).code).toBe('INVALID_INPUT');
    expect(policy.checkShell({ file: '   ', args: [] }).code).toBe('INVALID_INPUT');
    for (const cwd of ['..', '../sibling', '/']) {
      const decision = policy.checkShell({ file: 'node', args: [], cwd });
      expect(decision.allowed).toBe(false);
      expect(decision.code).toBe('CWD_OUTSIDE_ROOT');
    }
    expect(() => policy.assertShell({ file: 'node', args: [], cwd: '..' })).toThrow(
      SandboxViolationError,
    );
  });

  it('enforces allowedCommands, matching basename or full file', () => {
    const root = makeTempRoot();
    const restricted = createSandboxPolicy({ root, allowedCommands: ['node', '/usr/bin/git'] });
    expect(restricted.checkShell({ file: 'node', args: [] }).allowed).toBe(true);
    expect(restricted.checkShell({ file: '/usr/local/bin/node', args: [] }).allowed).toBe(true);
    expect(restricted.checkShell({ file: '/usr/bin/git', args: ['status'] }).allowed).toBe(true);
    const denied = restricted.checkShell({ file: 'rm', args: ['-rf', '/'] });
    expect(denied.allowed).toBe(false);
    expect(denied.code).toBe('DENIED_COMMAND');
    expect(() => restricted.assertShell({ file: 'rm', args: [] })).toThrow(SandboxViolationError);

    const open = createSandboxPolicy({ root, allowedCommands: null });
    expect(open.checkShell({ file: 'anything', args: [] }).allowed).toBe(true);
    expect(open.allowedCommands).toBeNull();
  });
});

describe('sandbox policy plugin', () => {
  it('provides the service on load and removes it on unload', () => {
    const root = makeTempRoot();
    const host = createHost();
    host.load(createSandboxPolicyPlugin({ root, writableRoots: ['doc'] }));
    expect(host.states().find((state) => state.name === 'rsi-sandbox-policy')?.status).toBe('active');

    const service = host.context.get<SandboxPolicyService>(RSI_SANDBOX_POLICY_SERVICE);
    expect(service.root).toBe(resolve(root));
    expect(service.writableRoots).toEqual([resolve(root, 'doc')]);

    host.unload('rsi-sandbox-policy');
    expect(host.context.tryGet(RSI_SANDBOX_POLICY_SERVICE)).toBeUndefined();
    host.dispose();
  });
});

// ---------------------------------------------------------------------------
// Executor integration
// ---------------------------------------------------------------------------

describe('write_file executor with sandbox enforcement', () => {
  it('writes inside a writable root and records sandbox/guard/outcome audit events', async () => {
    const root = makeTempRoot();
    const events: RsiAuditEvent[] = [];
    const { host, registry } = createExecutorHost(root, { events });
    const executor = getExecutor(registry, 'write_file');

    const output = await executor.execute(
      { path: 'doc/hello.md', content: { text: 'hello rsi' } },
      execContext(host),
    );
    expect(output).toEqual({ path: resolve(root, 'doc/hello.md'), bytes: 9 });
    expect(readFileSync(join(root, 'doc/hello.md'), 'utf8')).toBe('hello rsi');

    expect(events.map((event) => event.kind)).toEqual([
      'sandbox/decision',
      'guard/decision',
      'action/outcome',
    ]);
    expect(events[0]).toMatchObject({ kind: 'sandbox/decision', status: 'allowed' });
    expect(events[1]).toMatchObject({ kind: 'guard/decision', status: 'allow' });
    expect(events[2]).toMatchObject({
      kind: 'action/outcome',
      action: 'file/write',
      status: 'executed',
      details: { path: resolve(root, 'doc/hello.md'), bytes: 9 },
    });
    host.dispose();
  });

  it('rejects frozen paths with SandboxViolationError and creates no file', async () => {
    const root = makeTempRoot();
    const events: RsiAuditEvent[] = [];
    const { host, registry } = createExecutorHost(root, { events });
    const executor = getExecutor(registry, 'write_file');

    for (const target of ['tests/anchors/x.json', 'src/kernel/x.ts']) {
      await expect(
        executor.execute({ path: target, content: 'nope' }, execContext(host)),
      ).rejects.toMatchObject({ name: 'SandboxViolationError', code: 'FROZEN_PATH' });
      expect(existsSync(join(root, target))).toBe(false);
    }
    expect(existsSync(join(root, 'tests'))).toBe(false);
    expect(existsSync(join(root, 'src'))).toBe(false);
    expect(events.some((event) => event.kind === 'sandbox/decision' && event.status === 'blocked')).toBe(
      true,
    );
    host.dispose();
  });

  it('rejects paths outside the writable roots and traversal escapes', async () => {
    const root = makeTempRoot();
    const { host, registry } = createExecutorHost(root);
    const executor = getExecutor(registry, 'write_file');

    await expect(
      executor.execute({ path: 'outside.txt', content: 'nope' }, execContext(host)),
    ).rejects.toMatchObject({ code: 'OUTSIDE_WRITABLE_ROOT' });
    expect(existsSync(join(root, 'outside.txt'))).toBe(false);

    const outsideName = `${root.split('/').pop() ?? 'rsi'}-escape.txt`;
    const traversalTarget = join(root, '..', outsideName);
    await expect(
      executor.execute({ path: `../${outsideName}`, content: 'nope' }, execContext(host)),
    ).rejects.toBeInstanceOf(SandboxViolationError);
    expect(existsSync(traversalTarget)).toBe(false);
    host.dispose();
  });

  it('fails closed when no sandbox policy service is mounted', async () => {
    const root = makeTempRoot();
    const { host, registry } = createExecutorHost(root, { policy: false });
    const executor = getExecutor(registry, 'write_file');

    await expect(
      executor.execute({ path: 'doc/x.md', content: 'nope' }, execContext(host)),
    ).rejects.toMatchObject({
      name: 'SandboxViolationError',
      code: 'INVALID_INPUT',
      message: expect.stringContaining('fail-closed'),
    });
    expect(existsSync(join(root, 'doc'))).toBe(false);
    host.dispose();
  });

  it('a guard denial raises ToolGuardError and writes nothing', async () => {
    const root = makeTempRoot();
    const events: RsiAuditEvent[] = [];
    const { host, registry } = createExecutorHost(root, { guard: 'deny', events });
    const executor = getExecutor(registry, 'write_file');

    await expect(
      executor.execute({ path: 'doc/denied.md', content: 'nope' }, execContext(host)),
    ).rejects.toBeInstanceOf(ToolGuardError);
    expect(existsSync(join(root, 'doc/denied.md'))).toBe(false);
    expect(events.map((event) => event.kind)).toEqual(['sandbox/decision', 'guard/decision']);
    expect(events[1]).toMatchObject({ kind: 'guard/decision', status: 'deny' });
    host.dispose();
  });

  it('guard ask without an approval service raises ApprovalRequiredError(unavailable) and writes nothing', async () => {
    const root = makeTempRoot();
    const events: RsiAuditEvent[] = [];
    const { host, registry } = createExecutorHost(root, { guard: 'ask', events });
    const executor = getExecutor(registry, 'write_file');

    await expect(
      executor.execute({ path: 'doc/ask.md', content: 'nope' }, execContext(host)),
    ).rejects.toMatchObject({ name: 'ApprovalRequiredError', status: 'unavailable' });
    expect(existsSync(join(root, 'doc/ask.md'))).toBe(false);
    expect(events.map((event) => event.kind)).toEqual([
      'sandbox/decision',
      'guard/decision',
      'approval/request',
      'approval/decision',
    ]);
    expect(events[3]).toMatchObject({ kind: 'approval/decision', status: 'unavailable' });
    host.dispose();
  });

  it('guard ask proceeds only when an approval service allows it', async () => {
    const root = makeTempRoot();
    const events: RsiAuditEvent[] = [];
    const { host, registry } = createExecutorHost(root, {
      guard: 'ask',
      approval: 'allow',
      events,
    });
    const executor = getExecutor(registry, 'write_file');

    const output = (await executor.execute(
      { path: 'doc/approved.md', content: 'ok' },
      execContext(host),
    )) as { path: string; bytes: number };
    expect(output.path).toBe(resolve(root, 'doc/approved.md'));
    expect(readFileSync(join(root, 'doc/approved.md'), 'utf8')).toBe('ok');
    expect(events.some((event) => event.kind === 'approval/decision' && event.status === 'allowed')).toBe(
      true,
    );
    host.dispose();
  });

  it('guard ask with a denying approval service writes nothing', async () => {
    const root = makeTempRoot();
    const { host, registry } = createExecutorHost(root, { guard: 'ask', approval: 'deny' });
    const executor = getExecutor(registry, 'write_file');

    await expect(
      executor.execute({ path: 'doc/denied-approval.md', content: 'nope' }, execContext(host)),
    ).rejects.toMatchObject({ name: 'ApprovalRequiredError', status: 'denied' });
    expect(existsSync(join(root, 'doc/denied-approval.md'))).toBe(false);
    host.dispose();
  });
});

describe('shell executor with sandbox enforcement', () => {
  it('runs an allowed command inside root and records audit events', async () => {
    const root = makeTempRoot();
    const events: RsiAuditEvent[] = [];
    const { host, registry } = createExecutorHost(root, { events });
    const executor = getExecutor(registry, 'shell');

    const output = (await executor.execute(
      { command: process.execPath, args: ['-e', 'console.log("sandbox-shell-ok")'], cwd: root },
      execContext(host),
    )) as { stdout: string; stderr: string; exitCode: number };
    expect(output).toMatchObject({ stdout: 'sandbox-shell-ok\n', stderr: '', exitCode: 0 });

    expect(events.map((event) => event.kind)).toEqual([
      'sandbox/decision',
      'guard/decision',
      'action/outcome',
    ]);
    expect(events[0]).toMatchObject({ kind: 'sandbox/decision', status: 'allowed' });
    expect(events[2]).toMatchObject({
      kind: 'action/outcome',
      action: 'shell/execute',
      status: 'executed',
      summary: 'exit 0',
      details: { file: process.execPath, exitCode: 0 },
    });
    host.dispose();
  });

  it('fails closed when no sandbox policy service is mounted and does not spawn', async () => {
    const root = makeTempRoot();
    const marker = join(root, 'tmp', 'marker.txt');
    const { host, registry } = createExecutorHost(root, { policy: false });
    const executor = getExecutor(registry, 'shell');

    await expect(
      executor.execute(
        {
          command: process.execPath,
          args: ['-e', 'require("node:fs").writeFileSync(process.argv[1], "ran")', marker],
          cwd: root,
        },
        execContext(host),
      ),
    ).rejects.toMatchObject({
      name: 'SandboxViolationError',
      code: 'INVALID_INPUT',
      message: expect.stringContaining('fail-closed'),
    });
    expect(existsSync(marker)).toBe(false);
    host.dispose();
  });

  it('guard ask without approval raises ApprovalRequiredError and never runs the command', async () => {
    const root = makeTempRoot();
    const marker = join(root, 'tmp', 'marker.txt');
    const events: RsiAuditEvent[] = [];
    const { host, registry } = createExecutorHost(root, { guard: 'ask', events });
    const executor = getExecutor(registry, 'shell');

    await expect(
      executor.execute(
        {
          command: process.execPath,
          args: ['-e', 'require("node:fs").writeFileSync(process.argv[1], "ran")', marker],
          cwd: root,
        },
        execContext(host),
      ),
    ).rejects.toMatchObject({ name: 'ApprovalRequiredError', status: 'unavailable' });
    expect(existsSync(marker)).toBe(false);
    expect(events.map((event) => event.kind)).toEqual([
      'sandbox/decision',
      'guard/decision',
      'approval/request',
      'approval/decision',
    ]);
    host.dispose();
  });

  it('policy rejections (cwd escape, denied command) stop the command before spawn', async () => {
    const root = makeTempRoot();
    const marker = join(root, 'tmp', 'marker.txt');
    const sideEffectArgs = [
      '-e',
      'require("node:fs").writeFileSync(process.argv[1], "ran")',
      marker,
    ];
    const cwdHost = createExecutorHost(root);
    await expect(
      getExecutor(cwdHost.registry, 'shell').execute(
        { command: process.execPath, args: sideEffectArgs, cwd: '..' },
        execContext(cwdHost.host),
      ),
    ).rejects.toMatchObject({ code: 'CWD_OUTSIDE_ROOT' });
    cwdHost.host.dispose();

    const commandHost = createExecutorHost(root, {
      policy: { root, allowedCommands: ['git'] },
    });
    await expect(
      getExecutor(commandHost.registry, 'shell').execute(
        { command: process.execPath, args: sideEffectArgs, cwd: root },
        execContext(commandHost.host),
      ),
    ).rejects.toMatchObject({ code: 'DENIED_COMMAND' });
    commandHost.host.dispose();

    expect(existsSync(marker)).toBe(false);
  });

  it('reports process failure in the audit log while preserving the error contract', async () => {
    const root = makeTempRoot();
    const events: RsiAuditEvent[] = [];
    const { host, registry } = createExecutorHost(root, { events });
    const executor = getExecutor(registry, 'shell');

    await expect(
      executor.execute(
        { command: process.execPath, args: ['-e', 'console.error("boom"); process.exit(3)'], cwd: root },
        execContext(host),
      ),
    ).rejects.toMatchObject({ stderr: 'boom\n', exitCode: 3 });
    const outcome = events.find((event) => event.kind === 'action/outcome');
    expect(outcome).toMatchObject({
      kind: 'action/outcome',
      action: 'shell/execute',
      status: 'failed',
      summary: 'exit 3',
      details: { file: process.execPath, exitCode: 3 },
    });
    host.dispose();
  });
});

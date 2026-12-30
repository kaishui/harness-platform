import { execFile } from 'node:child_process';
import type { Context, Plugin } from '../kernel/types.js';
import { EXECUTOR_REGISTRY_SERVICE } from '../executor/registry.js';
import type { ExecutionContext, Executor, ExecutorRegistryService } from '../executor/types.js';
import { SandboxViolationError } from '../rsi/errors.js';
import { enforceToolAction } from '../rsi/enforce.js';
import {
  RSI_AUDIT_LOG_SERVICE,
  RSI_SANDBOX_POLICY_SERVICE,
  type GuardContext,
  type RsiAuditLogService,
  type SandboxPolicyService,
  type ShellInvocation,
} from '../rsi/types.js';

export interface ShellInput {
  /** Command to execute. Uses `command` when provided, otherwise `cmd`. */
  readonly cmd?: string;
  readonly command?: string;
  /** Arguments passed directly to the process (no shell interpolation). */
  readonly args?: readonly string[];
  /** Working directory; defaults to the current process directory. */
  readonly cwd?: string;
  /** Optional stdin written to the child process. */
  readonly stdin?: string;
}

export interface ShellOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
}

export interface ShellOptions {
  /** Hard timeout for the child process, milliseconds. */
  readonly timeoutMs: number;
  /** Maximum characters retained for stdout/stderr. */
  readonly maxBuffer: number;
}

const DEFAULT_OPTIONS: ShellOptions = { timeoutMs: 10_000, maxBuffer: 1024 * 1024 };

function splitCommand(cmd: string): { file: string; args: string[] } {
  const trimmed = cmd.trim();
  if (!trimmed) throw new Error('shell executor requires a non-empty command');
  const parts = trimmed.split(/\s+/);
  return { file: parts[0] ?? '', args: parts.slice(1) };
}

/**
 * `shell` executor: runs a command with `execFile` (no shell interpolation of
 * `args`). Failure contract: not retryable, 10s timeout per attempt.
 *
 * Every invocation passes the shared RSI boundary before a process is spawned:
 * sandbox policy (fail-closed when the service is absent) → guard → approval.
 */
export function createShellExecutor(options: Partial<ShellOptions> = {}): Executor<ShellInput, ShellOutput> {
  const settings = { ...DEFAULT_OPTIONS, ...options };
  return {
    type: 'shell',
    failureContract: { retryable: false, maxRetries: 0, timeoutMs: settings.timeoutMs },
    async execute(node: ShellInput, context: ExecutionContext): Promise<ShellOutput> {
      const raw = node.command ?? node.cmd;
      if (!raw) throw new Error('shell executor requires "command" (or "cmd")');
      let file: string;
      let args: string[];
      if (node.command && !node.args) {
        const split = splitCommand(node.command);
        file = split.file;
        args = split.args;
      } else {
        file = raw.split(/\s+/)[0] ?? raw;
        args = node.args ? [...node.args] : splitCommand(raw).args;
      }

      const policy = context.tryGet<SandboxPolicyService>(RSI_SANDBOX_POLICY_SERVICE);
      if (!policy) {
        throw new SandboxViolationError(
          'INVALID_INPUT',
          'no rsiSandboxPolicy service available (fail-closed)',
        );
      }

      const invocation: ShellInvocation = { file, args, cwd: node.cwd };
      const sandbox = policy.checkShell(invocation);
      let normalized: ShellInvocation | undefined;
      if (sandbox.allowed) normalized = policy.assertShell(invocation);

      const guardContext: GuardContext = {
        action: 'shell/execute',
        summary: 'run ' + file + (args.length ? ' ' + args.join(' ') : ''),
        risk: 'high',
        command: normalized ?? { file, args: [...args], cwd: node.cwd },
        details: { file, argCount: args.length },
      };
      await enforceToolAction(context, guardContext, { sandbox });

      const cwd = normalized?.cwd ?? node.cwd;
      const audit = context.tryGet<RsiAuditLogService>(RSI_AUDIT_LOG_SERVICE);
      const recordOutcome = (status: string, summary: string, exitCode: number | null): void => {
        try {
          audit?.append({
            kind: 'action/outcome',
            action: 'shell/execute',
            status,
            summary,
            details: { file, exitCode },
          });
        } catch {
          // Audit failures must never affect the primary execution path.
        }
      };

      return new Promise<ShellOutput>((resolve, reject) => {
        const child = execFile(
          file,
          args,
          {
            cwd,
            maxBuffer: settings.maxBuffer,
            timeout: settings.timeoutMs,
            windowsHide: true,
          },
          (error, stdout, stderr) => {
            if (error) {
              const exitCode = typeof (error as { code?: unknown }).code === 'number'
                ? (error as { code: number }).code
                : null;
              recordOutcome('failed', `exit ${exitCode}`, exitCode);
              reject(Object.assign(new Error(error.message), { stdout, stderr, exitCode }));
              return;
            }
            recordOutcome('executed', 'exit 0', 0);
            resolve({ stdout: String(stdout), stderr: String(stderr), exitCode: 0 });
          },
        );
        if (node.stdin !== undefined) {
          child.stdin?.end(node.stdin);
        }
      });
    },
  };
}

/** Plugin that registers the `shell` executor. */
export function createShellExecutorPlugin(options?: Partial<ShellOptions>): Plugin {
  return {
    name: 'executor-shell',
    inject: [EXECUTOR_REGISTRY_SERVICE],
    apply(ctx: Context): void {
      const registry = ctx.get<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE);
      const executor = createShellExecutor(options);
      ctx.effect(() => registry.register(executor.type, executor));
    },
  };
}

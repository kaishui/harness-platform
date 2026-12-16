import { execFile } from 'node:child_process';
import type { Context, Plugin } from '../kernel/types.js';
import { EXECUTOR_REGISTRY_SERVICE } from '../executor/registry.js';
import type { ExecutionContext, Executor, ExecutorRegistryService } from '../executor/types.js';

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
 */
export function createShellExecutor(options: Partial<ShellOptions> = {}): Executor<ShellInput, ShellOutput> {
  const settings = { ...DEFAULT_OPTIONS, ...options };
  return {
    type: 'shell',
    failureContract: { retryable: false, maxRetries: 0, timeoutMs: settings.timeoutMs },
    async execute(node: ShellInput, _context: ExecutionContext): Promise<ShellOutput> {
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
      return new Promise<ShellOutput>((resolve, reject) => {
        const child = execFile(
          file,
          args,
          {
            cwd: node.cwd,
            maxBuffer: settings.maxBuffer,
            timeout: settings.timeoutMs,
            windowsHide: true,
          },
          (error, stdout, stderr) => {
            if (error) {
              const exitCode = typeof (error as { code?: unknown }).code === 'number'
                ? (error as { code: number }).code
                : null;
              reject(Object.assign(new Error(error.message), { stdout, stderr, exitCode }));
              return;
            }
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

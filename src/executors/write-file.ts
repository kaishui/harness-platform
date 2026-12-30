import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Context, Plugin } from '../kernel/types.js';
import { EXECUTOR_REGISTRY_SERVICE } from '../executor/registry.js';
import type { ExecutionContext, Executor, ExecutorRegistryService } from '../executor/types.js';
import { SandboxViolationError } from '../rsi/errors.js';
import { enforceToolAction } from '../rsi/enforce.js';
import {
  RSI_AUDIT_LOG_SERVICE,
  RSI_SANDBOX_POLICY_SERVICE,
  type RsiAuditLogService,
  type SandboxPolicyService,
} from '../rsi/types.js';

/**
 * `write_file` executor: persists text to disk. It understands both a plain
 * string and the `{ text, model }` shape returned by `llm_call`, so a workflow
 * can pipe an LLM node's output (`nodes.<id>.output`) straight to disk.
 *
 * Writes pass the shared RSI boundary first: sandbox policy (fail-closed when
 * the service is absent) → guard → approval.
 */
export interface WriteFileInput {
  /** Relative or absolute file path. */
  readonly path: string;
  /** Content to write: a string, or a `{ text, ... }` object. */
  readonly content: string | { readonly text: string };
}

export interface WriteFileOutput {
  readonly path: string;
  readonly bytes: number;
}

export function createWriteFileExecutor(baseDir?: string): Executor<WriteFileInput, WriteFileOutput> {
  return {
    type: 'write_file',
    failureContract: { retryable: false, maxRetries: 0, timeoutMs: 5_000 },
    async execute(node: WriteFileInput, context: ExecutionContext): Promise<WriteFileOutput> {
      if (!node.path) throw new Error('write_file requires a "path"');
      const text = typeof node.content === 'string' ? node.content : node.content?.text;
      if (typeof text !== 'string') {
        throw new Error('write_file requires string content or { text }');
      }
      const absolute = resolve(baseDir ?? process.cwd(), node.path);

      const policy = context.tryGet<SandboxPolicyService>(RSI_SANDBOX_POLICY_SERVICE);
      if (!policy) {
        throw new SandboxViolationError(
          'INVALID_INPUT',
          'no rsiSandboxPolicy service available (fail-closed)',
        );
      }
      const sandbox = policy.checkWrite(absolute);
      let target = absolute;
      if (sandbox.allowed) target = policy.assertWrite(absolute);

      const bytes = Buffer.byteLength(text);
      await enforceToolAction(
        context,
        {
          action: 'file/write',
          summary: 'write ' + absolute,
          risk: 'medium',
          path: absolute,
          details: { bytes },
        },
        { sandbox },
      );

      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, text, 'utf8');

      const audit = context.tryGet<RsiAuditLogService>(RSI_AUDIT_LOG_SERVICE);
      try {
        audit?.append({
          kind: 'action/outcome',
          action: 'file/write',
          status: 'executed',
          summary: `wrote ${bytes} bytes`,
          details: { path: absolute, bytes },
        });
      } catch {
        // Audit failures must never affect the primary write path.
      }

      return { path: absolute, bytes };
    },
  };
}

/** Plugin registering the `write_file` executor. */
export function createWriteFileExecutorPlugin(baseDir?: string): Plugin {
  return {
    name: 'executor-write-file',
    inject: [EXECUTOR_REGISTRY_SERVICE],
    apply(ctx: Context): void {
      const registry = ctx.get<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE);
      const executor = createWriteFileExecutor(baseDir);
      ctx.effect(() => registry.register(executor.type, executor));
    },
  };
}

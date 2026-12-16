import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Context, Plugin } from '../kernel/types.js';
import { EXECUTOR_REGISTRY_SERVICE } from '../executor/registry.js';
import type { ExecutionContext, Executor, ExecutorRegistryService } from '../executor/types.js';

/**
 * `write_file` executor: persists text to disk. It understands both a plain
 * string and the `{ text, model }` shape returned by `llm_call`, so a workflow
 * can pipe an LLM node's output (`nodes.<id>.output`) straight to disk.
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
    execute(node: WriteFileInput, _context: ExecutionContext): WriteFileOutput {
      if (!node.path) throw new Error('write_file requires a "path"');
      const text = typeof node.content === 'string' ? node.content : node.content?.text;
      if (typeof text !== 'string') {
        throw new Error('write_file requires string content or { text }');
      }
      const absolute = resolve(baseDir ?? process.cwd(), node.path);
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, text, 'utf8');
      return { path: absolute, bytes: Buffer.byteLength(text) };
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

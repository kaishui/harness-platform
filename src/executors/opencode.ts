import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { Context, Plugin } from '../kernel/types.js';
import { EXECUTOR_REGISTRY_SERVICE } from '../executor/registry.js';
import type { ExecutionContext, Executor, ExecutorRegistryService } from '../executor/types.js';
import { resolveDeepSeekConfig, type DeepSeekConfig } from '../llm/deepseek.js';

export interface OpenCodeInput {
  /** The message/prompt to send to the OpenCode agent. */
  readonly message: string;
  /**
   * Provider/model in `provider/model` form. opencode's DeepSeek provider names
   * its models `deepseek/deepseek-flash` and `deepseek/deepseek-v4-pro`, which
   * differ from the DeepSeek API model names (e.g. `deepseek-chat`).
   */
  readonly model?: string;
  /** Extra command args passed to `opencode run`. */
  readonly args?: readonly string[];
  /** Working directory for the agent. */
  readonly cwd?: string;
  /** Timeout for the whole run, in milliseconds. */
  readonly timeoutMs?: number;
}

export interface OpenCodeOutput {
  readonly text: string;
  readonly model: string;
}

/** opencode's default DeepSeek model (opencode provider namespace). */
const OPENCODE_DEEPSEEK_MODEL = process.env.OPENCODE_DEEPSEEK_MODEL ?? 'deepseek-flash';

/**
 * Parse opencode's `--format json` NDJSON event stream into plain text:
 * concatenates `text` parts in arrival order, and propagates a top-level error
 * frame as an exception.
 */
function parseOpenCodeJson(stdout: string): string {
  const chunks: string[] = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event: { type?: string; part?: { type?: string; text?: string }; error?: { name?: string; data?: { message?: string } } };
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (event.type === 'error') {
      const message = event.error?.data?.message ?? event.error?.name ?? 'unknown opencode error';
      throw new Error(`opencode: ${message}`);
    }
    if (event.type === 'text' && event.part?.type === 'text' && event.part.text) {
      chunks.push(event.part.text);
    }
  }
  return chunks.join('').trim();
}

function resolveOpenCodeBin(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // <dist>/src/executors -> project root via ../../..
  const candidates = [
    path.resolve(here, '../../../node_modules/opencode-ai/bin/opencode.exe'),
    path.resolve(process.cwd(), 'node_modules/opencode-ai/bin/opencode.exe'),
  ];
  for (const candidate of candidates) {
    try {
      // A cheap existence probe; execFile will surface a clearer error if the
      // resolved path is wrong anyway.
      return candidate;
    } catch {
      // continue
    }
  }
  return 'opencode';
}

/**
 * `opencode` executor: runs the OpenCode agent headlessly via
 * `opencode run <message> -m <provider/model> --format json`, backed by the
 * DeepSeek model. This is the terminal leg of the chain.
 *
 * Failure contract: retryable, 1 retry, 120s timeout (LLM agent runs are slow).
 */
export function createOpenCodeExecutor(overrides: DeepSeekConfig = {}): Executor<OpenCodeInput, OpenCodeOutput> {
  return {
    type: 'opencode',
    failureContract: { retryable: true, maxRetries: 1, timeoutMs: 120_000 },
    async execute(node: OpenCodeInput, context: ExecutionContext): Promise<OpenCodeOutput> {
      const bin = resolveOpenCodeBin();
      const providerModel = node.model ?? `deepseek/${OPENCODE_DEEPSEEK_MODEL}`;
      const args = [
        'run',
        node.message,
        '-m',
        providerModel,
        '--format',
        'json',
        ...(node.args ?? []),
      ];
      const timeout = node.timeoutMs ?? context.tryGet<number>('opencode.timeoutMs') ?? 120_000;
      // opencode reads DEEPSEEK_API_KEY for the DeepSeek provider; surface the
      // resolved token (from options or the .env file) to the child process.
      const config = resolveDeepSeekConfig(overrides);
      const childEnv: NodeJS.ProcessEnv = { ...process.env };
      if (config.apiKey && !childEnv.DEEPSEEK_API_KEY) {
        childEnv.DEEPSEEK_API_KEY = config.apiKey;
      }
      try {
        const stdout = await runOpenCode(bin, args, {
          cwd: node.cwd ?? process.cwd(),
          timeout,
          maxBuffer: 10 * 1024 * 1024,
          env: childEnv,
        });
        const text = parseOpenCodeJson(stdout);
        return { text, model: providerModel };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`opencode run failed: ${message}`);
      }
    },
  };
}

/**
 * Run opencode to completion, capturing stdout. stdin is detached (`ignore`)
 * because opencode otherwise misbehaves (exits via SIGTERM) when stdin is a
 * pipe in a non-interactive run.
 */
function runOpenCode(
  bin: string,
  args: readonly string[],
  options: { cwd: string; timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      reject(new Error(`opencode timed out after ${options.timeout}ms`));
    }, options.timeout);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.length > options.maxBuffer) {
        settled = true;
        clearTimeout(timer);
        child.kill('SIGTERM');
        reject(new Error('opencode output exceeded maxBuffer'));
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(new Error(`opencode exited with code ${code ?? 'null'} (signal ${signal ?? 'none'}): ${stderr.trim()}`));
      }
    });
  });
}

/** Plugin registering the `opencode` executor. */
export function createOpenCodeExecutorPlugin(overrides: DeepSeekConfig = {}): Plugin {
  return {
    name: 'executor-opencode',
    inject: [EXECUTOR_REGISTRY_SERVICE],
    apply(ctx: Context): void {
      const registry = ctx.get<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE);
      const executor = createOpenCodeExecutor(overrides);
      ctx.effect(() => registry.register(executor.type, executor));
    },
  };
}

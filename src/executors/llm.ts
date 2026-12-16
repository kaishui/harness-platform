import type { Context, Plugin } from '../kernel/types.js';
import { EXECUTOR_REGISTRY_SERVICE } from '../executor/registry.js';
import type { ExecutionContext, Executor, ExecutorRegistryService } from '../executor/types.js';

export interface LlmCallInput {
  readonly prompt: string;
  readonly model?: string;
  readonly temperature?: number;
  /** Optional system prompt prepended to the user prompt. */
  readonly system?: string;
}

export interface LlmCallOutput {
  readonly text: string;
  readonly model: string;
}

/** Mock LLM service, injectable as the `llm` service. */
export interface LlmService {
  complete(input: { prompt: string; model?: string; system?: string; temperature?: number }): Promise<{ text: string; model: string }>;
}

export const LLM_SERVICE = 'llm';

/** Deterministic in-memory LLM used for tests and the demo. */
export function createMockLlm(): LlmService {
  return {
    async complete(input) {
      const model = input.model ?? 'mock-llm-1';
      const lines = input.prompt.split('\n').map((line) => line.trim()).filter(Boolean);
      const summary = lines.slice(0, 5).join(' | ');
      const prefix = input.system ? `${input.system.trim()} ` : '';
      return {
        text: `${prefix}Mock response from ${model}: ${summary}`.trim(),
        model,
      };
    },
  };
}

/**
 * `llm_call` executor: calls the injectable `llm` service and returns text.
 * Failure contract: retryable, 1 retry, 30s timeout per attempt.
 */
export function createLlmExecutor(llm: LlmService): Executor<LlmCallInput, LlmCallOutput> {
  return {
    type: 'llm_call',
    failureContract: { retryable: true, maxRetries: 1, timeoutMs: 30_000 },
    async execute(node: LlmCallInput, _context: ExecutionContext): Promise<LlmCallOutput> {
      const result = await llm.complete({
        prompt: node.prompt,
        model: node.model,
        system: node.system,
        temperature: node.temperature,
      });
      return { text: result.text, model: result.model };
    },
  };
}

/** Plugin that registers the `llm_call` executor using the `llm` service or a mock fallback. */
export function createLlmExecutorPlugin(llmService?: LlmService): Plugin {
  return {
    name: 'executor-llm',
    inject: [EXECUTOR_REGISTRY_SERVICE],
    apply(ctx: Context): void {
      const registry = ctx.get<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE);
      const llm = llmService ?? ctx.tryGet<LlmService>(LLM_SERVICE) ?? createMockLlm();
      const executor = createLlmExecutor(llm);
      ctx.effect(() => registry.register(executor.type, executor));
    },
  };
}

/** Plugin that publishes the mock `llm` service. */
export function createMockLlmPlugin(service: LlmService = createMockLlm()): Plugin {
  return {
    name: 'llm-mock',
    inject: [],
    apply(ctx: Context): void {
      ctx.provide(LLM_SERVICE, service);
    },
  };
}

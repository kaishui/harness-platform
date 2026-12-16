import { ChatOpenAI } from '@langchain/openai';
import type { Context, Plugin } from '../kernel/types.js';
import type { LlmService } from '../executors/llm.js';

/**
 * Service name for the DeepSeek-backed LLM. It implements the same `LlmService`
 * contract as the mock `llm` service, so the existing `llm_call` executor can
 * consume either one transparently.
 */
export const DEEPSEEK_SERVICE = 'deepseek';

export interface DeepSeekConfig {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly model?: string;
  readonly temperature?: number;
}

function env(name: string): string | undefined {
  return process.env[name]?.trim() || undefined;
}

/**
 * Best-effort load of a local `.env` file (Node >= 22). Never throws; if the
 * file is absent or the loader is unavailable, environment variables already
 * exported to the process are used as-is.
 */
function loadDotEnvOnce(): void {
  const load = (process as { loadEnvFile?: (path?: string) => void }).loadEnvFile;
  if (typeof load !== 'function') return;
  try {
    load();
  } catch {
    // Ignore: no .env file, or it is not required.
  }
}

/** Resolve DeepSeek configuration from explicit options, then environment. */
export function resolveDeepSeekConfig(overrides: DeepSeekConfig = {}): Required<DeepSeekConfig> {
  loadDotEnvOnce();
  const apiKey =
    overrides.apiKey ??
    env('DEEPSEEK_API_KEY') ??
    env('deepseek_auth_token') ??
    '';
  const baseUrl =
    overrides.baseUrl ?? env('DEEPSEEK_BASE_URL') ?? 'https://api.deepseek.com';
  const model =
    overrides.model ?? env('DEEPSEEK_MODEL') ?? 'deepseek-chat';
  const temperature =
    overrides.temperature ?? 0;
  return { apiKey, baseUrl, model, temperature };
}

/**
 * DeepSeek-backed `LlmService`, backed by LangChain's `ChatOpenAI` (OpenAI
 * wire-compatible, pointed at DeepSeek's endpoint). This is the "LangChain"
 * leg of the chain.
 */
export function createDeepSeekLlm(overrides: DeepSeekConfig = {}): LlmService {
  const config = resolveDeepSeekConfig(overrides);
  if (!config.apiKey) {
    throw new Error(
      'DEEPSEEK_API_KEY is not set. Copy .env.example to .env and fill in your key.',
    );
  }
  const chat = new ChatOpenAI({
    apiKey: config.apiKey,
    model: config.model,
    temperature: config.temperature,
    configuration: { baseURL: config.baseUrl },
  });

  return {
    async complete(input) {
      const messages: { role: 'system' | 'user'; content: string }[] = [];
      if (input.system) messages.push({ role: 'system', content: input.system });
      messages.push({ role: 'user', content: input.prompt });
      const response = await chat.invoke(messages);
      const text = typeof response.content === 'string' ? response.content : String(response.content);
      return { text, model: config.model };
    },
  };
}

/**
 * Plugin publishing the `deepseek` service. When `DEEPSEEK_API_KEY` is absent
 * it still activates but the service factory will throw on first use, so tests
 * without a key can load the plugin and assert activation without a live call.
 */
export function createDeepSeekPlugin(overrides: DeepSeekConfig = {}): Plugin {
  return {
    name: 'deepseek',
    inject: [],
    apply(ctx: Context): void {
      const config = resolveDeepSeekConfig(overrides);
      const service = config.apiKey
        ? createDeepSeekLlm(overrides)
        : undefined;
      // Provide the config so dependents can introspect without forcing a key.
      ctx.provide('deepseek.config', config);
      if (service) ctx.provide(DEEPSEEK_SERVICE, service);
    },
  };
}

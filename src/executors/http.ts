import type { Context, Plugin } from '../kernel/types.js';
import { EXECUTOR_REGISTRY_SERVICE } from '../executor/registry.js';
import type { ExecutionContext, Executor, ExecutorRegistryService } from '../executor/types.js';

export interface HttpRequestInput {
  readonly url: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
  readonly timeoutMs?: number;
}

export interface HttpRequestOutput {
  readonly status: number;
  readonly body: string;
  readonly contentType: string | null;
}

/**
 * `http_request` executor: performs a `fetch` call and returns status and body.
 * Failure contract: retryable, up to 2 retries, 10s timeout per attempt.
 */
export function createHttpExecutor(fetcher: typeof fetch = fetch): Executor<HttpRequestInput, HttpRequestOutput> {
  return {
    type: 'http_request',
    failureContract: { retryable: true, maxRetries: 2, timeoutMs: 10_000 },
    async execute(node: HttpRequestInput, context: ExecutionContext): Promise<HttpRequestOutput> {
      const method = (node.method ?? 'GET').toUpperCase();
      const headers: Record<string, string> = { ...(node.headers ?? {}) };
      let body: string | undefined;
      if (node.body !== undefined && method !== 'GET' && method !== 'HEAD') {
        body = typeof node.body === 'string' ? node.body : JSON.stringify(node.body);
        if (!Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')) {
          headers['content-type'] = 'application/json';
        }
      }
      const controller = new AbortController();
      const timeout = context.tryGet<number>('httpRequest.timeoutMs') ?? node.timeoutMs ?? 10_000;
      const timer = setTimeout(() => controller.abort(), timeout);
      try {
        const response = await fetcher(node.url, { method, headers, body, signal: controller.signal });
        const text = await response.text();
        if (!response.ok && response.status >= 500) {
          throw new Error(`HTTP ${response.status} from ${node.url}`);
        }
        return { status: response.status, body: text, contentType: response.headers.get('content-type') };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** Plugin that registers the `http_request` executor. */
export function createHttpExecutorPlugin(fetcher?: typeof fetch): Plugin {
  return {
    name: 'executor-http',
    inject: [EXECUTOR_REGISTRY_SERVICE],
    apply(ctx: Context): void {
      const registry = ctx.get<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE);
      const executor = createHttpExecutor(fetcher);
      ctx.effect(() => registry.register(executor.type, executor));
    },
  };
}

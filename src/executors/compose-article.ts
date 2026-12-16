import type { Context, Plugin } from '../kernel/types.js';
import { EXECUTOR_REGISTRY_SERVICE } from '../executor/registry.js';
import type { ExecutionContext, Executor, ExecutorRegistryService } from '../executor/types.js';

/**
 * `compose_article` executor: joins a list of section outputs into one
 * markdown article. Each section may be a plain string or the `{ text }` shape
 * returned by `llm_call`, so `nodes.<id>.output` references resolve cleanly.
 */
export interface ComposeArticleInput {
  /** Article title (used as the H1 heading). */
  readonly title: string;
  /** Ordered sections; each is a string or `{ text }` from an llm_call node. */
  readonly sections: ReadonlyArray<string | { readonly text: string }>;
}

export interface ComposeArticleOutput {
  readonly text: string;
  readonly sectionCount: number;
}

function toText(section: string | { readonly text: string }): string {
  if (typeof section === 'string') return section;
  return typeof section?.text === 'string' ? section.text : '';
}

export function createComposeArticleExecutor(): Executor<ComposeArticleInput, ComposeArticleOutput> {
  return {
    type: 'compose_article',
    failureContract: { retryable: false, maxRetries: 0, timeoutMs: 5_000 },
    execute(node: ComposeArticleInput, _context: ExecutionContext): ComposeArticleOutput {
      if (!node.title) throw new Error('compose_article requires a "title"');
      const parts: string[] = [`# ${node.title}\n`];
      for (const section of node.sections ?? []) {
        parts.push(toText(section), '');
      }
      const text = parts.join('\n').trim() + '\n';
      return { text, sectionCount: (node.sections ?? []).length };
    },
  };
}

/** Plugin registering the `compose_article` executor. */
export function createComposeArticleExecutorPlugin(): Plugin {
  return {
    name: 'executor-compose-article',
    inject: [EXECUTOR_REGISTRY_SERVICE],
    apply(ctx: Context): void {
      const registry = ctx.get<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE);
      const executor = createComposeArticleExecutor();
      ctx.effect(() => registry.register(executor.type, executor));
    },
  };
}

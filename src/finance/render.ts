import type { Context, Plugin } from '../kernel/types.js';
import { EXECUTOR_REGISTRY_SERVICE } from '../executor/registry.js';
import type { ExecutionContext, Executor, ExecutorRegistryService } from '../executor/types.js';
import { sha256 } from '../kernel/canonical.js';
import { renderReportText } from './logic.js';
import type { ComputedStatement, RenderedReport } from './types.js';
import { expectDataset } from './util.js';

/**
 * `fin_render` — report-rendering node (node 4 of the pipeline).
 *
 * Rendering is byte-deterministic: the same validated input produces exactly
 * the same bytes, with no timestamps, no random ids and a fixed line order.
 * That is what lets the evidence manifest bind the report by its SHA-256.
 */
export interface RenderInput {
  /** Output of the upstream `fin_calculate` node. */
  readonly dataset: ComputedStatement;
  /** Report title, e.g. "月度固定报表". */
  readonly title: string;
  /** Output path; defaults to `report/<title>.md`. */
  readonly fileName?: string;
}

export function createFinanceRenderExecutor(): Executor<RenderInput, RenderedReport> {
  return {
    type: 'fin_render',
    failureContract: { retryable: false, maxRetries: 0, timeoutMs: 10_000 },
    execute(node: RenderInput, _context: ExecutionContext): RenderedReport {
      if (!node?.title) throw new Error('fin_render requires a "title"');
      const dataset = expectDataset<ComputedStatement>(node.dataset, 'fin_render');
      const content = renderReportText(dataset, node.title);
      return {
        format: 'markdown',
        fileName: node.fileName ?? `report/${node.title}.md`,
        content,
        sha256: sha256(content),
        lineCount: content.split('\n').length - 1,
      };
    },
  };
}

/** Plugin registering the `fin_render` executor. */
export function createFinanceRenderExecutorPlugin(): Plugin {
  return {
    name: 'executor-fin-render',
    inject: [EXECUTOR_REGISTRY_SERVICE],
    apply(ctx: Context): void {
      const registry = ctx.get<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE);
      const executor = createFinanceRenderExecutor();
      ctx.effect(() => registry.register(executor.type, executor));
    },
  };
}

import type { Context, Plugin } from '../kernel/types.js';
import { EXECUTOR_REGISTRY_SERVICE } from '../executor/registry.js';
import type { ExecutionContext, Executor, ExecutorRegistryService } from '../executor/types.js';
import { sha256 } from '../kernel/canonical.js';
import { readBatchContext } from './batch.js';
import { renderWorkpaperText } from './logic.js';
import type { ComputedStatement, RenderedReport, Workpaper } from './types.js';
import type { IngestOutput } from './ingest.js';
import { expectDataset } from './util.js';

/**
 * `fin_workpaper` — workpaper node (node 5 of the pipeline).
 *
 * It renders the audit workpaper: input hash and batch, validation findings,
 * the check-by-check reconciliation trail, the report hash and the run
 * environment. When someone questions a figure, the workpaper — not a re-run
 * — is the answer.
 */
export interface WorkpaperInput {
  readonly ingest: IngestOutput;
  readonly validated: ComputedStatement;
  readonly report: RenderedReport;
  readonly runId?: string;
}

export interface WorkpaperOptions {
  readonly environment?: () => Readonly<Record<string, string>>;
}

export function createFinanceWorkpaperExecutor(options: WorkpaperOptions = {}): Executor<WorkpaperInput, Workpaper> {
  const environment = options.environment ?? (() => ({
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
  }));
  return {
    type: 'fin_workpaper',
    failureContract: { retryable: false, maxRetries: 0, timeoutMs: 10_000 },
    execute(node: WorkpaperInput, context: ExecutionContext): Workpaper {
      const ingest = node?.ingest;
      if (!ingest || typeof ingest.payloadSha256 !== 'string') {
        throw new Error('fin_workpaper requires the upstream "ingest" output');
      }
      const validated = expectDataset<ComputedStatement>(node.validated, 'fin_workpaper');
      if (!node.report || typeof node.report.sha256 !== 'string') {
        throw new Error('fin_workpaper requires the upstream "report" output');
      }
      const batch = readBatchContext(context);
      const runId = node.runId ?? batch?.runId ?? context.workflowId;
      const env = { ...environment(), workflowId: context.workflowId, nodeId: context.nodeId };
      const content = renderWorkpaperText({
        runId,
        batchId: validated.snapshot.batchId,
        payloadSha256: ingest.payloadSha256,
        recordCount: ingest.recordCount,
        validation: validated.validation,
        checks: validated.reconciliation.checks,
        reportSha256: node.report.sha256,
        reportBytes: Buffer.byteLength(node.report.content, 'utf8'),
        environment: env,
      });
      return { title: '工作底稿', content, sha256: sha256(content) };
    },
  };
}

/** Plugin registering the `fin_workpaper` executor. */
export function createFinanceWorkpaperExecutorPlugin(options: WorkpaperOptions = {}): Plugin {
  return {
    name: 'executor-fin-workpaper',
    inject: [EXECUTOR_REGISTRY_SERVICE],
    apply(ctx: Context): void {
      const registry = ctx.get<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE);
      const executor = createFinanceWorkpaperExecutor(options);
      ctx.effect(() => registry.register(executor.type, executor));
    },
  };
}

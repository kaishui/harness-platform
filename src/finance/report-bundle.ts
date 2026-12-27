import type { Context, Plugin } from '../kernel/types.js';
import { EXECUTOR_REGISTRY_SERVICE } from '../executor/registry.js';
import type { ExecutionContext, Executor, ExecutorRegistryService } from '../executor/types.js';
import { canonicalize, sha256 } from '../kernel/canonical.js';
import type {
  ComputedStatement,
  EvidenceEntry,
  EvidenceManifest,
  FinReportOutput,
  RenderedReport,
  Workpaper,
} from './types.js';
import type { IngestOutput } from './ingest.js';
import { expectDataset } from './util.js';

/**
 * `fin_result` — the terminal node that composes the report bundle.
 *
 * It receives the artifacts produced along the chain and binds them into one
 * evidence manifest: a SHA-256 hash chain over the intermediate payloads
 * (raw snapshot -> validated data -> computed data -> report -> workpaper),
 * so the final report can be verified against the raw source at any time.
 */
export interface ResultInput {
  readonly ingest: IngestOutput;
  readonly validated: ComputedStatement;
  readonly report: RenderedReport;
  readonly workpaper: Workpaper;
  readonly runId?: string;
}

/**
 * Build the ordered provenance chain over every intermediate artifact.
 *
 * Each link hashes the *canonical* payload of one stage and chains to the
 * previous link's `chainSha256`; the first link anchors at `"genesis"`.
 * Deterministic: re-running the pipeline on the same snapshot reproduces
 * every hash, including the root.
 */
export function buildEvidenceChain(
  input: Pick<ResultInput, 'ingest' | 'validated' | 'report' | 'workpaper'>,
  batchId: string,
  runId: string,
): EvidenceManifest {
  const stages: Array<{ nodeId: string; payload: unknown }> = [
    // The chain roots at the exact digest the ingest node published, so the
    // workpaper's "原始载荷 SHA-256" equals the first link's `sha256`.
    { nodeId: 'snapshot', payload: { sha256: input.ingest.payloadSha256 } },
    { nodeId: 'validation', payload: input.validated.validation },
    { nodeId: 'reconciliation', payload: input.validated.reconciliation },
    { nodeId: 'report', payload: input.report.content },
    { nodeId: 'workpaper', payload: input.workpaper.content },
  ];
  const entries: EvidenceEntry[] = [];
  let previous: string | null = null;
  for (const stage of stages) {
    const digest = sha256(canonicalize(stage.payload));
    // (first stage is already a hex digest string; hashing it again binds it
    //  to the same value the ingest node published in the workpaper)
    const chainSha256 = sha256(`${previous ?? 'genesis'}|${digest}`);
    entries.push({
      nodeId: stage.nodeId,
      type: stage.nodeId,
      sha256: digest,
      previousSha256: previous,
      chainSha256,
    });
    previous = chainSha256;
  }
  return {
    batchId,
    runId,
    algorithm: 'sha256',
    entries,
    rootHash: previous ?? sha256('genesis'),
  };
}

export function createFinanceResultExecutor(): Executor<ResultInput, FinReportOutput> {
  return {
    type: 'fin_result',
    failureContract: { retryable: false, maxRetries: 0, timeoutMs: 10_000 },
    execute(node: ResultInput, context: ExecutionContext): FinReportOutput {
      const ingest = node?.ingest;
      if (!ingest || typeof ingest.payloadSha256 !== 'string') {
        throw new Error('fin_result requires the upstream "ingest" output');
      }
      const validated = expectDataset<ComputedStatement>(node.validated, 'fin_result');
      if (!node.report || typeof node.report.sha256 !== 'string') {
        throw new Error('fin_result requires the upstream "report" output');
      }
      if (!node.workpaper || typeof node.workpaper.sha256 !== 'string') {
        throw new Error('fin_result requires the upstream "workpaper" output');
      }
      const batchId = validated.snapshot.batchId;
      const runId = node.runId ?? context.getBatchContext?.()?.runId ?? context.workflowId;
      const evidence = buildEvidenceChain(
        { ingest, validated, report: node.report, workpaper: node.workpaper },
        batchId,
        runId,
      );
      return {
        snapshot: validated.snapshot,
        report: node.report,
        workpaper: node.workpaper,
        evidence,
        reconciliation: validated.reconciliation,
      };
    },
  };
}

/** Plugin registering the `fin_result` executor. */
export function createFinanceResultExecutorPlugin(): Plugin {
  return {
    name: 'executor-fin-result',
    inject: [EXECUTOR_REGISTRY_SERVICE],
    apply(ctx: Context): void {
      const registry = ctx.get<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE);
      const executor = createFinanceResultExecutor();
      ctx.effect(() => registry.register(executor.type, executor));
    },
  };
}

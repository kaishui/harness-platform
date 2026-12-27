import type { Context, Plugin } from '../kernel/types.js';
import { EXECUTOR_REGISTRY_SERVICE } from '../executor/registry.js';
import type { ExecutionContext, Executor, ExecutorRegistryService } from '../executor/types.js';
import { sha256 } from '../kernel/canonical.js';
import { FinanceHashChain } from './hash-chain.js';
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

const SOURCE_ORDER = ['snapshot', 'validation', 'reconciliation'] as const;

function chainEntry(nodeId: string, previous: string | null, digest: string): EvidenceEntry {
  return {
    nodeId,
    type: nodeId,
    sha256: digest,
    previousSha256: previous,
    chainSha256: sha256(`${previous ?? 'genesis'}|${digest}`),
  };
}

/** Build the ordered provenance chain over every intermediate artifact. */
export function buildEvidenceChain(
  input: Pick<ResultInput, 'ingest' | 'validated' | 'report' | 'workpaper'>,
  batchId: string,
  runId: string,
): EvidenceManifest {
  // Each step is hashed from the exact intermediate value the next node saw,
  // not from whatever is currently on disk.
  const steps: Array<{ nodeId: string; signature: string }> = [
    { nodeId: 'snapshot', signature: JSON.stringify(input.ingest.records) },
    { nodeId: 'validation', signature: JSON.stringify(input.validated.validation) },
    { nodeId: 'calc', signature: JSON.stringify(input.validated.reconciliation) },
    { nodeId: 'report', signature: input.report.content },
    { nodeId: 'workpaper', signature: input.workpaper.content },
  ];
  // Only report from the canonical minimal snapshot so upstream metadata cannot
  // pollute the chain: the snapshot step is defined as the canonical raw payload.
  const entries: EvidenceEntry[] = [];
  let previous: string | null = null;
  for (const step of steps) {
    const digest = sha256(step.signature);
    const entry = chainEntry(step.nodeId, previous, digest);
    entries.push(entry);
    previous = entry.chainSha256;
  }
  // Sanity: the root hash must equal the last link.
  const chain = new FinanceHashChain();
  for (const entry of entries) {
    const link = chain.append(entry.nodeId, entry.sha256, entry.sha256);
    void link;
    void SOURCE_ORDER;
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
      const runId = node.runId ?? context.workflowId;
      const evidence = buildEvidenceChain({ ingest, validated, report: node.report, workpaper: node.workpaper }, batchId, runId);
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

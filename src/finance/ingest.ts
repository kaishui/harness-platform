import type { Context, Plugin } from '../kernel/types.js';
import { EXECUTOR_REGISTRY_SERVICE } from '../executor/registry.js';
import type { ExecutionContext, Executor, ExecutorRegistryService } from '../executor/types.js';
import { canonicalize, sha256 } from '../kernel/canonical.js';
import { readBatchContext } from './batch.js';
import type { FinanceDataset, SourceSnapshot, StatementRecord } from './types.js';

/**
 * `fin_ingest` — data-ingest node (node 1 of the fixed pipeline).
 *
 * It fetches the raw statement records from a registered source provider and
 * pins them into an immutable snapshot: the batch id, the capture time and a
 * SHA-256 of the canonical raw payload. The snapshot travels into every later
 * node, so the whole run is traceable back to exactly these bytes.
 */
export interface IngestInput {
  /** Which registered source provider to read, e.g. "fixture". */
  readonly source: string;
  /** Optional source-specific parameters (path, cutoff, ...). */
  readonly params?: Readonly<Record<string, unknown>>;
  /** Optional explicit batch id; otherwise the runner's batch context is used. */
  readonly batchId?: string;
}

export interface IngestOutput extends FinanceDataset {
  readonly recordCount: number;
  /** SHA-256 of the canonical raw payload (sourceId + records), the chain root. */
  readonly payloadSha256: string;
}

/** A raw data-source adapter. Ingest plugins depend on this seam, not on a source. */
export interface FinanceSourceProvider {
  readonly id: string;
  fetch(params?: Readonly<Record<string, unknown>>): Promise<readonly StatementRecord[]> | readonly StatementRecord[];
}

/** Service holding the configured source providers. */
export interface FinanceSourceRegistryService {
  register(provider: FinanceSourceProvider): () => void;
  get(id: string): FinanceSourceProvider | undefined;
  list(): readonly string[];
}

export const FINANCE_SOURCE_SERVICE = 'financeSource';

export class FinanceSourceRegistry implements FinanceSourceRegistryService {
  private readonly providers = new Map<string, FinanceSourceProvider>();

  register(provider: FinanceSourceProvider): () => void {
    if (!provider?.id) throw new Error('finance source provider requires an "id"');
    if (this.providers.has(provider.id)) {
      throw new Error(`finance source provider "${provider.id}" is already registered`);
    }
    this.providers.set(provider.id, provider);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (this.providers.get(provider.id) === provider) this.providers.delete(provider.id);
    };
  }

  get(id: string): FinanceSourceProvider | undefined {
    return this.providers.get(id);
  }

  list(): string[] {
    return [...this.providers.keys()];
  }
}

export function createFinanceSourcePlugin(): Plugin {
  return {
    name: 'finance-source-registry',
    inject: [],
    apply(ctx: Context): void {
      ctx.effect(() => ctx.provide(FINANCE_SOURCE_SERVICE, new FinanceSourceRegistry()));
    },
  };
}

/**
 * Minimal JSON source: serves canonical statement records shipped with the
 * repository, so the demo pipeline runs fully offline and deterministically.
 */
export function createFixtureSourceProvider(
  id = 'fixture',
  defaults: Readonly<Record<string, readonly StatementRecord[]>> = {},
): FinanceSourceProvider {
  return {
    id,
    fetch(params = {}) {
      const dataset = (params.dataset ?? 'default') as string;
      const records = defaults[dataset];
      if (!records) throw new Error(`fixture source "${id}" has no dataset "${dataset}"`);
      return records;
    },
  };
}

export interface FinanceIngestOptions {
  /** Injectable clock, defaults to `new Date().toISOString()`. */
  readonly now?: () => string;
}

export function createFinanceIngestExecutor(options: FinanceIngestOptions = {}): Executor<IngestInput, IngestOutput> {
  const now = options.now ?? (() => new Date().toISOString());
  return {
    type: 'fin_ingest',
    // Ingest is a transport step: network sources may be retried.
    failureContract: { retryable: true, maxRetries: 2, timeoutMs: 30_000 },
    async execute(node: IngestInput, context: ExecutionContext): Promise<IngestOutput> {
      if (!node?.source) throw new Error('fin_ingest requires a "source"');
      const registry = context.get<FinanceSourceRegistryService>(FINANCE_SOURCE_SERVICE);
      const provider = registry.get(node.source);
      if (!provider) {
        throw new Error(`unknown finance source "${node.source}" (available: ${registry.list().join(', ') || 'none'})`);
      }
      const records = await provider.fetch(node.params);
      if (!Array.isArray(records)) throw new Error(`finance source "${node.source}" returned no records`);

      // The snapshot is immutable: all downstream nodes receive these same
      // bytes and the same batch id.
      const payload = canonicalize({ sourceId: node.source, records });
      const payloadSha256 = sha256(payload);
      const batch = readBatchContext(context);
      const batchId = node.batchId ?? batch?.batchId ?? `batch-${payloadSha256.slice(0, 12)}`;
      const snapshot: SourceSnapshot = {
        batchId,
        sourceId: node.source,
        capturedAt: now(),
      };
      return {
        snapshot,
        records,
        recordCount: records.length,
        payloadSha256,
      };
    },
  };
}

/** Plugin registering the `fin_ingest` executor. */
export function createFinanceIngestExecutorPlugin(options: FinanceIngestOptions = {}): Plugin {
  return {
    name: 'executor-fin-ingest',
    inject: [EXECUTOR_REGISTRY_SERVICE],
    apply(ctx: Context): void {
      const registry = ctx.get<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE);
      const executor = createFinanceIngestExecutor(options);
      ctx.effect(() => registry.register(executor.type, executor));
    },
  };
}

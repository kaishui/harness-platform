/**
 * Core data model for the fixed financial-report pipeline.
 *
 * Numbers are carried as decimal strings, never floats, so deterministic code
 * can sum them with integer arithmetic (see `decimal.ts`).
 */

/** Decimal amount as a string with optional sign, e.g. "-1234.56". */
export type Decimal = string;

/** Three statement kinds that make up a standard financial report. */
export type StatementKind = 'balance_sheet' | 'income_statement' | 'cash_flow';

export const STATEMENT_KINDS: readonly StatementKind[] = [
  'balance_sheet',
  'income_statement',
  'cash_flow',
];

/** One immutable snapshot of a data source, captured by an ingest node. */
export interface SourceSnapshot {
  readonly batchId: string;
  readonly sourceId: string;
  readonly capturedAt: string;
}

export interface StatementRecord {
  readonly statement: StatementKind;
  /** Period key, e.g. "2025-01" or "2025". */
  readonly period: string;
  readonly lineItem: string;
  readonly value: Decimal;
  /** Currency of the amount; defaults to CNY. */
  readonly currency?: string;
  /** Unit the amount is expressed in; defaults to "yuan". */
  readonly unit?: string;
}

/** Everything the pipeline carries between nodes. */
export interface FinanceDataset {
  readonly snapshot: SourceSnapshot;
  readonly records: readonly StatementRecord[];
}

/** A validation rule evaluated by the `fin_validate` node. */
export interface ValidationRule {
  readonly id: string;
  /** Head of the rule; shown in the workpaper. */
  readonly title: string;
  /** `missing` flags unset values; `pattern` flags mismatched strings. */
  readonly kind: 'missing' | 'pattern';
  readonly field: string;
  /** Required when `kind === 'pattern'`. */
  readonly pattern?: string;
  readonly severity: 'error' | 'warning';
}

export interface ValidationFinding {
  readonly ruleId: string;
  readonly title: string;
  readonly severity: 'error' | 'warning';
  readonly recordIndex: number;
  readonly field: string;
  readonly message: string;
}

export interface ValidationReport {
  readonly ok: boolean;
  readonly checked: number;
  readonly findings: readonly ValidationFinding[];
  /** Number of records dropped from the output because of errors. */
  readonly rejected: number;
}

export interface ValidatedDataset extends FinanceDataset {
  readonly validation: ValidationReport;
}

/** A declared cross-statement reconciliation relation. */
export interface ReconciliationRule {
  readonly id: string;
  readonly title: string;
  /** Formula string; terms are `statement[.period].lineItem`, e.g. `balance_sheet.assets_total - income_statement.net_profit`. */
  readonly formula: string;
  /** Maximum allowed |expected - actual|; defaults to "0". */
  readonly tolerance?: Decimal;
}

export interface ReconciliationCheck {
  readonly id: string;
  readonly title: string;
  readonly expected: Decimal;
  readonly actual: Decimal;
  readonly difference: Decimal;
  readonly tolerance: Decimal;
  readonly passed: boolean;
}

export interface ReconciliationResult {
  readonly ok: boolean;
  readonly checks: readonly ReconciliationCheck[];
}

export interface ComputedStatement extends ValidatedDataset {
  readonly reconciliation: ReconciliationResult;
}

export interface RenderedReport {
  readonly format: 'markdown';
  readonly fileName: string;
  /** Exact report bytes as UTF-8 text. */
  readonly content: string;
  readonly sha256: string;
  readonly lineCount: number;
}

export interface WorkpaperSection {
  readonly title: string;
  readonly lines: readonly string[];
}

export interface Workpaper {
  readonly title: string;
  readonly content: string;
  readonly sha256: string;
}

/** Ordered provenance list: every node output binds its content hash. */
export interface EvidenceEntry {
  readonly nodeId: string;
  readonly type: string;
  readonly sha256: string;
  readonly previousSha256: string | null;
  readonly chainSha256: string;
}

export interface EvidenceManifest {
  readonly batchId: string;
  readonly runId: string;
  readonly algorithm: 'sha256';
  readonly entries: readonly EvidenceEntry[];
  readonly rootHash: string;
}

export interface FinReportOutput {
  readonly snapshot: SourceSnapshot;
  readonly report: RenderedReport;
  readonly workpaper: Workpaper;
  readonly evidence: EvidenceManifest;
  readonly reconciliation: ReconciliationResult;
}

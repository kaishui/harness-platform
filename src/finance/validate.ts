import type { Context, Plugin } from '../kernel/types.js';
import { EXECUTOR_REGISTRY_SERVICE } from '../executor/registry.js';
import type { ExecutionContext, Executor, ExecutorRegistryService } from '../executor/types.js';
import { isDecimal } from './decimal.js';
import { DEFAULT_VALIDATION_RULES } from './validation.js';
import {
  STATEMENT_KINDS,
  type FinanceDataset,
  type StatementKind,
  type StatementRecord,
  type ValidatedDataset,
  type ValidationFinding,
  type ValidationReport,
  type ValidationRule,
} from './types.js';

/**
 * `fin_validate` — cleaning and validation node (node 2 of the pipeline).
 *
 * Every dirty-data pattern is a declarative rule. Validation runs *before*
 * computation and fails closed: any `error`-severity finding aborts the run
 * (the node throws and downstream nodes are skipped by the workflow engine),
 * so a bad month can never silently reach the report. `warning` findings are
 * recorded and counted, never swallowed.
 */
export interface ValidateInput {
  /** Output of the upstream `fin_ingest` node. */
  readonly dataset: FinanceDataset;
  /** Declarative rules evaluated against each record. */
  readonly rules: readonly ValidationRule[];
  /** Known enum values for the `statement` field; defaults to the three statements. */
  readonly statements?: readonly StatementKind[];
  /** Accepted currencies; defaults to `["CNY"]`. */
  readonly currencies?: readonly string[];
  /** Accepted units; defaults to `["yuan"]`. */
  readonly units?: readonly string[];
  /** Hard cap on records; exceeding it is an error (guards runaway inputs). */
  readonly maxRecords?: number;
}

const DEFAULT_CURRENCIES = ['CNY'] as const;
const DEFAULT_UNITS = ['yuan'] as const;

function fieldValue(record: StatementRecord, field: string): unknown {
  return (record as unknown as Record<string, unknown>)[field];
}

/** Evaluate the built-in structural checks plus the caller's rules. */
function collectFindings(
  records: readonly StatementRecord[],
  input: ValidateInput,
): ValidationFinding[] {
  const findings: ValidationFinding[] = [];
  const statements = input.statements ?? STATEMENT_KINDS;
  const currencies = input.currencies ?? DEFAULT_CURRENCIES;
  const units = input.units ?? DEFAULT_UNITS;
  const rules = input.rules ?? DEFAULT_VALIDATION_RULES;
  const maxRecords = input.maxRecords ?? 100_000;

  records.forEach((record, index) => {
    const add = (ruleId: string, title: string, field: string, message: string, severity: 'error' | 'warning' = 'error') =>
      findings.push({ ruleId, title, severity, recordIndex: index, field, message });

    if (typeof record.statement !== 'string' || !statements.includes(record.statement)) {
      add('statement_enum', 'Statement must be a known statement kind', 'statement',
        `unsupported statement "${String(record.statement)}"`);
    }
    if (typeof record.period !== 'string' || record.period.trim() === '') {
      add('period_required', 'Period must be set', 'period', 'period is empty');
    }
    if (typeof record.lineItem !== 'string' || record.lineItem.trim() === '') {
      add('lineItem_required', 'Line item must be set', 'lineItem', 'lineItem is empty');
    }
    if (typeof record.value !== 'string' || !isDecimal(record.value)) {
      add('value_decimal', 'Amount must be a decimal string', 'value',
        `amount "${String(record.value)}" is not a decimal`);
    }
    if (record.currency !== undefined && !currencies.includes(record.currency)) {
      add('currency_enum', 'Currency must be a supported currency', 'currency',
        `unsupported currency "${record.currency}"`);
    }
    if (record.unit !== undefined && !units.includes(record.unit)) {
      add('unit_enum', 'Unit must be a supported unit', 'unit', `unsupported unit "${record.unit}"`);
    }

    for (const rule of rules) {
      const value = fieldValue(record, rule.field);
      if (rule.kind === 'missing') {
        if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
          add(rule.id, rule.title, rule.field, `"${rule.field}" is missing`, rule.severity);
        }
        continue;
      }
      if (rule.kind === 'pattern') {
        if (rule.pattern === undefined) {
          add(rule.id, rule.title, rule.field, `rule "${rule.id}" has no pattern`, 'error');
          continue;
        }
        let pattern: RegExp;
        try {
          pattern = new RegExp(rule.pattern);
        } catch {
          add(rule.id, rule.title, rule.field, `rule "${rule.id}" has an invalid pattern`, 'error');
          continue;
        }
        if (typeof value !== 'string' || !pattern.test(value)) {
          add(rule.id, rule.title, rule.field,
            `"${rule.field}" does not match ${rule.pattern}`, rule.severity);
        }
      }
    }
  });

  // Duplicate (statement, period, lineItem) tuples are a data-quality defect:
  // summing both rows would double-count. Reported as an error and counted.
  const seen = new Map<string, number>();
  records.forEach((record, index) => {
    const key = `${record.statement}|${record.period}|${record.lineItem}`;
    const first = seen.get(key);
    if (first === undefined) {
      seen.set(key, index);
      return;
    }
    findings.push({
      ruleId: 'duplicate_record',
      title: 'Duplicate (statement, period, lineItem) record',
      severity: 'error',
      recordIndex: index,
      field: 'lineItem',
      message: `duplicate of record ${first} for ${key}`,
    });
  });

  if (records.length > maxRecords) {
    findings.push({
      ruleId: 'record_limit',
      title: 'Record count exceeds the configured limit',
      severity: 'error',
      recordIndex: -1,
      field: 'records',
      message: `${records.length} records exceed maxRecords=${maxRecords}`,
    });
  }
  return findings;
}

export function createFinanceValidateExecutor(): Executor<ValidateInput, ValidatedDataset> {
  return {
    type: 'fin_validate',
    // Validation is deterministic local work; retrying would only repeat it.
    failureContract: { retryable: false, maxRetries: 0, timeoutMs: 10_000 },
    execute(node: ValidateInput, _context: ExecutionContext): ValidatedDataset {
      if (!node?.dataset || !Array.isArray(node.dataset.records)) {
        throw new Error('fin_validate requires an upstream dataset with a "records" array');
      }
      const findings = collectFindings(node.dataset.records, node);
      const errors = findings.filter((finding) => finding.severity === 'error');
      const report: ValidationReport = {
        ok: errors.length === 0,
        checked: node.dataset.records.length,
        findings,
        rejected: errors.length > 0 ? node.dataset.records.length : 0,
      };
      if (!report.ok) {
        const sample = errors
          .slice(0, 5)
          .map((finding) => `[${finding.ruleId}] record ${finding.recordIndex}: ${finding.message}`)
          .join('; ');
        throw new Error(`fin_validate blocked the run: ${errors.length} error(s): ${sample}`);
      }
      return { ...node.dataset, validation: report };
    },
  };
}

/** Plugin registering the `fin_validate` executor. */
export function createFinanceValidateExecutorPlugin(): Plugin {
  return {
    name: 'executor-fin-validate',
    inject: [EXECUTOR_REGISTRY_SERVICE],
    apply(ctx: Context): void {
      const registry = ctx.get<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE);
      const executor = createFinanceValidateExecutor();
      ctx.effect(() => registry.register(executor.type, executor));
    },
  };
}

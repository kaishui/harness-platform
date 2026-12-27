import type { Context, Plugin } from '../kernel/types.js';
import { EXECUTOR_REGISTRY_SERVICE } from '../executor/registry.js';
import type { ExecutionContext, Executor, ExecutorRegistryService } from '../executor/types.js';
import { evaluateReconciliations, type ParsedRule } from './logic.js';
import type { ComputedStatement, ReconciliationRule, ValidatedDataset } from './types.js';
import { expectDataset } from './util.js';

/**
 * `fin_calculate` — core computation node (node 3 of the pipeline).
 *
 * It is pure arithmetic over the validated dataset: no model, no heuristics,
 * no source access. Each reconciliation rule is a formula; every evaluation
 * records `expected`, `actual`, `difference` and `tolerance`, so the
 * workpaper carries a check-by-check trail for every number. A table whose
 * reconciliation does not hold is blocked — it never reaches rendering.
 */
export interface CalculateInput {
  /** Output of the upstream `fin_validate` node. */
  readonly dataset: ValidatedDataset;
  /** Reconciliation rules, each with a formula string (see logic.ts). */
  readonly rules: readonly ReconciliationRule[];
  /** Default period when a rule's terms omit it. */
  readonly period?: string;
}

export function createFinanceCalculateExecutor(): Executor<CalculateInput, ComputedStatement> {
  return {
    type: 'fin_calculate',
    failureContract: { retryable: false, maxRetries: 0, timeoutMs: 10_000 },
    execute(node: CalculateInput, _context: ExecutionContext): ComputedStatement {
      const dataset = expectDataset<ValidatedDataset>(node?.dataset, 'fin_calculate');
      if (!Array.isArray(node.rules) || node.rules.length === 0) {
        throw new Error('fin_calculate requires a non-empty "rules" array');
      }
      const period = node.period ?? dataset.records[0]?.period;
      if (!period) throw new Error('fin_calculate cannot determine a default period');
      const rules: ParsedRule[] = node.rules.map((rule) => ({
        id: rule.id,
        title: rule.title,
        formula: rule.formula,
        tolerance: rule.tolerance ?? '0',
      }));
      const { result } = evaluateReconciliations(dataset, rules, period);
      if (!result.ok) {
        const failed = result.checks.filter((check) => !check.passed);
        const detail = failed
          .map(
            (check) =>
              `[${check.id}] ${check.title}: expected=${check.expected} actual=${check.actual} difference=${check.difference} tolerance=${check.tolerance}`,
          )
          .join('; ');
        throw new Error(`fin_calculate reconciliation failed: ${failed.length} check(s): ${detail}`);
      }
      return { ...dataset, reconciliation: result };
    },
  };
}

/** Plugin registering the `fin_calculate` executor. */
export function createFinanceCalculateExecutorPlugin(): Plugin {
  return {
    name: 'executor-fin-calculate',
    inject: [EXECUTOR_REGISTRY_SERVICE],
    apply(ctx: Context): void {
      const registry = ctx.get<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE);
      const executor = createFinanceCalculateExecutor();
      ctx.effect(() => registry.register(executor.type, executor));
    },
  };
}

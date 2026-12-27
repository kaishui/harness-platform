import type { StatementRecord } from './types.js';

/**
 * A small, self-consistent three-statement dataset for one month.
 *
 * Every number is chosen so the fifteen reconciliation checks hold exactly:
 * totals equal the sum of their components, period-ending balances equal
 * period-starting balances plus flows, and the cash-flow statement reconciles
 * to the change in cash. It is data, not logic — the pipeline's correctness
 * never depends on it being "nice", only that the checks pass or fail honestly.
 */
const PERIOD = '2025-01';

function row(statement: StatementRecord['statement'], lineItem: string, value: string): StatementRecord {
  return { statement, period: PERIOD, lineItem, value, currency: 'CNY', unit: 'yuan' };
}

/** The canonical healthy dataset: assets = liabilities + equity, all checks pass. */
export const SAMPLE_STATEMENTS: readonly StatementRecord[] = [
  // --- balance sheet: assets -------------------------------------------------
  row('balance_sheet', 'cash', '1200'),
  row('balance_sheet', 'receivables', '800'),
  row('balance_sheet', 'inventory', '500'),
  row('balance_sheet', 'current_assets_total', '2500'), // 1200+800+500
  row('balance_sheet', 'fixed_assets', '1500'),
  row('balance_sheet', 'total_assets', '4000'), // 2500+1500

  // --- balance sheet: liabilities & equity -----------------------------------
  row('balance_sheet', 'short_term_debt', '600'),
  row('balance_sheet', 'payables', '400'),
  row('balance_sheet', 'current_liabilities_total', '1000'), // 600+400
  row('balance_sheet', 'long_term_debt', '500'),
  row('balance_sheet', 'total_liabilities', '1500'), // 1000+500
  row('balance_sheet', 'share_capital', '2000'),
  row('balance_sheet', 'retained_earnings', '500'),
  row('balance_sheet', 'total_equity', '2500'), // 2000+500
  row('balance_sheet', 'liabilities_and_equity', '4000'), // 1500+2500

  // --- income statement ------------------------------------------------------
  row('income_statement', 'revenue', '3000'),
  row('income_statement', 'cost_of_sales', '1800'),
  row('income_statement', 'gross_profit', '1200'), // 3000-1800
  row('income_statement', 'operating_expenses', '700'),
  row('income_statement', 'operating_profit', '500'), // 1200-700
  row('income_statement', 'interest_expense', '100'),
  row('income_statement', 'profit_before_tax', '400'), // 500-100
  row('income_statement', 'tax_expense', '100'),
  row('income_statement', 'net_profit', '300'), // 400-100

  // --- cash flow statement ---------------------------------------------------
  row('cash_flow', 'operating_cash_flow', '250'),
  row('cash_flow', 'investing_cash_flow', '-100'),
  row('cash_flow', 'financing_cash_flow', '0'),
  row('cash_flow', 'net_cash_change', '150'), // 250-100+0
  row('cash_flow', 'beginning_cash', '1050'),
  row('cash_flow', 'ending_cash', '1200'), // 1050+150, equals balance-sheet cash
];

/** Every dataset the fixture source serves; keyed by `params.dataset`. */
export const FIXTURE_DATASETS: Readonly<Record<string, readonly StatementRecord[]>> = {
  default: SAMPLE_STATEMENTS,
};

/** Clone a dataset so no caller can mutate the fixture in place. */
export function cloneStatements(records: readonly StatementRecord[]): StatementRecord[] {
  return records.map((record) => ({ ...record }));
}

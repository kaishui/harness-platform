import type { WorkflowNode } from '../workflow/types.js';
import type { DefinePipelineRequest } from '../pipeline/types.js';
import type { ValidationRule } from './types.js';
import { DEFAULT_VALIDATION_RULES as DEFAULT_RULES } from './validation.js';

/**
 * The fixed monthly report pipeline.
 *
 * Pipeline-as-configuration: the node sequence, the validation rules and the
 * reconciliation formulas are plain data. The pipeline kernel never knows what
 * a "balance sheet" is — it only walks the node list in the same order every
 * time. Changing a rule or a node is a data edit with a new definition hash.
 */
export const FIXED_REPORT_PIPELINE_ID = 'monthly-fin-report';

export const DEFAULT_TITLE = '月度固定报表';

export { DEFAULT_VALIDATION_RULES } from './validation.js';

/**
 * Fifteen reconciliation checks for the three statements (five per statement).
 * A formula's first term is the expected side, the rest sum to `actual`, and
 * `expected - actual` must be within the (zero) tolerance unless stated.
 */
export const DEFAULT_RECONCILIATION_RULES = [
  // --- balance sheet (5): A - B - C = 0 means A = B + C ---
  { id: 'bs-01', title: '流动资产合计 = 货币资金 + 应收款 + 存货', formula: 'balance_sheet.current_assets_total - balance_sheet.cash - balance_sheet.receivables - balance_sheet.inventory', tolerance: '0' },
  { id: 'bs-02', title: '资产总计 = 流动资产合计 + 非流动资产', formula: 'balance_sheet.total_assets - balance_sheet.current_assets_total - balance_sheet.fixed_assets', tolerance: '0' },
  { id: 'bs-03', title: '流动负债合计 = 短期借款 + 应付款', formula: 'balance_sheet.current_liabilities_total - balance_sheet.short_term_debt - balance_sheet.payables', tolerance: '0' },
  { id: 'bs-04', title: '负债合计 = 流动负债合计 + 长期负债', formula: 'balance_sheet.total_liabilities - balance_sheet.current_liabilities_total - balance_sheet.long_term_debt', tolerance: '0' },
  { id: 'bs-05', title: '负债和所有者权益 = 负债合计 + 所有者权益合计', formula: 'balance_sheet.liabilities_and_equity - balance_sheet.total_liabilities - balance_sheet.total_equity', tolerance: '0' },
  // --- income statement (5) ---
  { id: 'is-01', title: '毛利 = 营业收入 - 营业成本', formula: 'income_statement.gross_profit - income_statement.revenue + income_statement.cost_of_sales', tolerance: '0' },
  { id: 'is-02', title: '营业利润 = 毛利 - 期间费用', formula: 'income_statement.operating_profit - income_statement.gross_profit + income_statement.operating_expenses', tolerance: '0' },
  { id: 'is-03', title: '税前利润 = 营业利润 - 利息费用', formula: 'income_statement.profit_before_tax - income_statement.operating_profit + income_statement.interest_expense', tolerance: '0' },
  { id: 'is-04', title: '净利润 = 税前利润 - 所得税', formula: 'income_statement.net_profit - income_statement.profit_before_tax + income_statement.tax_expense', tolerance: '0' },
  { id: 'is-05', title: '营业收入 - 营业成本 - 期间费用 = 营业利润', formula: 'income_statement.revenue - income_statement.cost_of_sales - income_statement.operating_expenses - income_statement.operating_profit', tolerance: '0' },
  // --- cash flow statement (5) ---
  { id: 'cf-01', title: '现金净变动 = 经营 + 投资 + 筹资现金流', formula: 'cash_flow.net_cash_change - cash_flow.operating_cash_flow - cash_flow.investing_cash_flow + cash_flow.financing_cash_flow', tolerance: '0' },
  { id: 'cf-02', title: '期末现金 = 期初现金 + 现金净变动', formula: 'cash_flow.ending_cash - cash_flow.beginning_cash - cash_flow.net_cash_change', tolerance: '0' },
  { id: 'cf-03', title: '期末现金 = 资产负债表货币资金（跨表勾稽）', formula: 'cash_flow.ending_cash - balance_sheet.cash', tolerance: '0' },
  { id: 'cf-04', title: '所有者权益合计 = 股本 + 留存收益', formula: 'balance_sheet.total_equity - balance_sheet.share_capital - balance_sheet.retained_earnings', tolerance: '0' },
  { id: 'cf-05', title: '资产总计 = 负债合计 + 所有者权益合计（跨表勾稽）', formula: 'balance_sheet.total_assets - balance_sheet.total_liabilities - balance_sheet.total_equity', tolerance: '0' },
] as const;

export interface FixedReportPipelineOptions {
  readonly pipelineId?: string;
  readonly source?: string;
  readonly dataset?: string;
  readonly title?: string;
  readonly fileName?: string;
  readonly validationRules?: readonly ValidationRule[];
  readonly reconciliationRules?: typeof DEFAULT_RECONCILIATION_RULES;
  readonly scheduleId?: string;
}

/**
 * Build the fixed pipeline definition.
 *
 * The node order is fixed: ingest -> validate -> calculate -> render ->
 * workpaper -> result. Later nodes read earlier ones only through the
 * anchored `nodes.<id>.output` references.
 */
export function buildFixedReportPipeline(options: FixedReportPipelineOptions = {}): DefinePipelineRequest {
  const source = options.source ?? 'fixture';
  const dataset = options.dataset ?? 'default';
  const title = options.title ?? DEFAULT_TITLE;
  const nodes: WorkflowNode[] = [
    {
      id: 'ingest',
      type: 'fin_ingest',
      inputs: { source, params: { dataset } },
    },
    {
      id: 'validate',
      type: 'fin_validate',
      depends_on: ['ingest'],
      inputs: {
        dataset: 'nodes.ingest.output',
        rules: options.validationRules ?? DEFAULT_RULES,
      },
    },
    {
      id: 'calculate',
      type: 'fin_calculate',
      depends_on: ['validate'],
      inputs: {
        dataset: 'nodes.validate.output',
        rules: options.reconciliationRules ?? DEFAULT_RECONCILIATION_RULES,
      },
    },
    {
      id: 'render',
      type: 'fin_render',
      depends_on: ['calculate'],
      inputs: {
        dataset: 'nodes.calculate.output',
        title,
        ...(options.fileName !== undefined ? { fileName: options.fileName } : {}),
      },
    },
    {
      id: 'workpaper',
      type: 'fin_workpaper',
      depends_on: ['calculate', 'render', 'ingest'],
      inputs: {
        ingest: 'nodes.ingest.output',
        validated: 'nodes.calculate.output',
        report: 'nodes.render.output',
      },
    },
    {
      id: 'result',
      type: 'fin_result',
      depends_on: ['workpaper', 'render', 'ingest', 'calculate'],
      inputs: {
        ingest: 'nodes.ingest.output',
        validated: 'nodes.calculate.output',
        report: 'nodes.render.output',
        workpaper: 'nodes.workpaper.output',
      },
    },
  ];
  return {
    id: options.pipelineId ?? FIXED_REPORT_PIPELINE_ID,
    description: '固定金融报表：接入 → 校验 → 勾稽 → 渲染 → 底稿 → 证据',
    nodes,
  };
}

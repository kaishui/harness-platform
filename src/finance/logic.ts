import { formatDecimal, parseDecimal, subtractDecimals, sumDecimals } from './decimal.js';
import type {
  ComputedStatement,
  ReconciliationCheck,
  ReconciliationResult,
  ReconciliationRule,
  StatementRecord,
  ValidatedDataset,
} from './types.js';

/**
 * Pure finance logic: reconciliation evaluation, deterministic rendering and
 * workpaper text. No kernel state, no I/O — every function here is a pure
 * function of its inputs, so the same bytes always produce the same output.
 */

/** One term in a reconciliation formula, flagged if an input record is absent. */
interface TermSource {
  readonly statement: StatementRecord['statement'];
  readonly period: string;
  readonly lineItem: string;
}

export interface FormulaContext {
  readonly records: readonly StatementRecord[];
  /** Default period used when a rule omits `period`. */
  readonly period: string;
}

export interface CheckOutcome {
  readonly id: string;
  readonly title: string;
  readonly passed: boolean;
  readonly expected: string;
  readonly actual: string;
  readonly difference: string;
  readonly tolerance: string;
  readonly missingInputs: readonly string[];
}

function sourceKey(source: TermSource): string {
  return `${source.statement}|${source.period}|${source.lineItem}`;
}

/** Lookup one line item; throws with the exact key when it is absent. */
export function lookupItem(
  records: readonly StatementRecord[],
  statement: StatementRecord['statement'],
  period: string,
  lineItem: string,
): string {
  const found = records.find(
    (record) => record.statement === statement && record.period === period && record.lineItem === lineItem,
  );
  if (!found) throw new Error(`missing line item "${statement}|${period}|${lineItem}"`);
  return found.value;
}

/**
 * Evaluate one reconciliation formula (a string) under a context.
 *
 * Grammar: signed sums of terms joined by `+` or `-`. Terms are:
 *   - a numeric literal (e.g. `0`), or
 *   - `statement.period.lineItem` (period may be omitted to use the context's
 *     default period).
 * The left-most term is the LHS (`expected`), every following term forms the
 * RHS (`actual = sum(sign * value)`), and `difference = LHS - actual`.
 */
export interface ParsedRule {
  readonly id: string;
  readonly title: string;
  readonly formula: string;
  readonly tolerance: string;
}

export function evaluateFormula(rule: ParsedRule, context: FormulaContext): CheckOutcome {
  const tokens = tokenizeFormula(rule.formula);
  if (tokens.length === 0) throw new Error(`rule "${rule.id}" has an empty formula`);
  const byKey = new Map<string, string>();
  for (const record of context.records) {
    const key = sourceKey({ statement: record.statement, period: record.period, lineItem: record.lineItem });
    if (byKey.has(key)) throw new Error(`duplicate record for ${key}`);
    byKey.set(key, record.value);
  }

  const missing: string[] = [];
  const resolveValue = (term: string): string => {
    if (/^[+-]?\d+(?:\.\d+)?$/.test(term)) return term;
    // statement.lineItem (period defaults to the context period) or
    // statement.period.lineItem for an explicit period.
    const parts = term.split('.');
    if (parts.length !== 2 && parts.length !== 3) {
      throw new Error(`rule "${rule.id}" has invalid term "${term}"`);
    }
    const statement = parts[0] as StatementRecord['statement'];
    const period = parts.length === 3 ? (parts[1] as string) : context.period;
    const lineItem = parts.length === 3 ? (parts[2] as string) : (parts[1] as string);
    const key = sourceKey({ statement, period, lineItem });
    const value = byKey.get(key);
    if (value === undefined) {
      missing.push(key);
      return '0';
    }
    return value;
  };

  // The formula is an accounting identity written as `A - B - C ... = 0`.
  // `expected` is the left-most term; every later term is part of the
  // right-hand side with the sign it carries in the text, so for `A - B - C`
  // actual = B + C and difference = A - (B + C). A `+` term counts as RHS too.
  const first = tokens[0] as { sign: 1 | -1; term: string };
  const firstValue = resolveValue(first.term);
  const expected = first.sign === -1 ? negate(firstValue) : firstValue;

  // Residual of the identity: expected + sum(sign_i * value_i) must be zero.
  // For `A - B - C` that is A - B - C (negative balances keep their own sign,
  // so a `-100` investing flow is subtracted as +100, exactly like accounting).
  const residualTerms: string[] = [expected];
  for (const token of tokens.slice(1)) {
    const value = resolveValue(token.term);
    residualTerms.push(token.sign === -1 ? negate(value) : value);
  }
  const difference = sumDecimals(residualTerms);
  // `actual` is the right-hand side of the identity, i.e. expected - difference.
  const actual = subtractDecimals(expected, difference);
  const tolerance = rule.tolerance;
  const absDifference = parseDecimal(difference) < 0n ? parseDecimal(difference) * -1n : parseDecimal(difference);
  const passed = absDifference <= parseDecimal(tolerance) && missing.length === 0;
  return {
    id: rule.id,
    title: rule.title,
    passed,
    expected,
    actual,
    difference,
    tolerance,
    missingInputs: missing,
  };
}

function tokenizeFormula(formula: string): Array<{ sign: 1 | -1; term: string }> {
  const trimmed = formula.trim();
  const tokens: Array<{ sign: 1 | -1; term: string }> = [];
  // Match terms individually so a sign attached to a term (e.g. `-a`) and a
  // bare minus operator (`- a`) are both parsed the same way.
  const re = /([+-]?)\s*([^\s+-]+)/g;
  let match: RegExpExecArray | null;
  let index = 0;
  while ((match = re.exec(trimmed)) !== null) {
    const sign: 1 | -1 = match[1] === '-' ? -1 : 1;
    tokens.push({ sign, term: match[2] as string });
    index = re.lastIndex;
  }
  if (index < trimmed.length) throw new Error(`cannot tokenize formula "${formula}"`);
  return tokens;
}

function negate(value: string): string {
  return value.startsWith('-') ? value.slice(1) : `-${value}`;
}

/** Evaluate every rule, returning the aggregate reconciliation result. */
export function evaluateReconciliations(
  dataset: ValidatedDataset,
  rules: readonly ParsedRule[],
  period: string,
): { result: ReconciliationResult; outcomes: readonly CheckOutcome[] } {
  const outcomes = rules.map((rule) =>
    evaluateFormula(rule, { records: dataset.records, period }),
  );
  const checks: ReconciliationCheck[] = outcomes.map((outcome) => ({
    id: outcome.id,
    title: outcome.title,
    expected: outcome.expected,
    actual: outcome.actual,
    difference: outcome.difference,
    tolerance: outcome.tolerance,
    passed: outcome.passed,
  }));
  const result: ReconciliationResult = { ok: checks.every((check) => check.passed), checks };
  return { result, outcomes };
}

/** Deterministic report text: same validated data => identical bytes. */
export function renderReportText(dataset: ComputedStatement, title: string): string {
  // Deterministic by construction: the report carries the data and the check
  // results only — not the run/batch ids or capture time, which belong to
  // the workpaper and the evidence manifest. Same input => identical bytes.
  const letters: string[] = [`# ${title}`, ''];
  letters.push(`- 数据源：${dataset.snapshot.sourceId}`);
  letters.push(`- 记录数：${dataset.records.length}`);
  letters.push(`- 勾稽检查：${dataset.reconciliation.checks.length} 项，全部通过`);
  letters.push('');

  const statements: Array<{ kind: StatementRecord['statement']; label: string }> = [
    { kind: 'balance_sheet', label: '资产负债表' },
    { kind: 'income_statement', label: '利润表' },
    { kind: 'cash_flow', label: '现金流量表' },
  ];
  for (const { kind, label } of statements) {
    letters.push(`## ${label}`, '');
    const rows = dataset.records
      .filter((record) => record.statement === kind)
      .slice()
      .sort((a, b) => a.period.localeCompare(b.period) || a.lineItem.localeCompare(b.lineItem));
    if (rows.length === 0) {
      letters.push('_（无数据）_', '');
      continue;
    }
    letters.push('| 期间 | 科目 | 金额 | 币种 | 单位 |');
    letters.push('| --- | --- | ---: | --- | --- |');
    for (const row of rows) {
      letters.push(`| ${row.period} | ${row.lineItem} | ${row.value} | ${row.currency ?? 'CNY'} | ${row.unit ?? 'yuan'} |`);
    }
    letters.push('');
  }
  return letters.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

/** Deterministic workpaper text: every check records expected/actual/difference. */
export function renderWorkpaperText(input: {
  readonly runId: string;
  readonly batchId: string;
  readonly payloadSha256: string;
  readonly recordCount: number;
  readonly validation: ValidatedDataset['validation'];
  readonly checks: readonly ReconciliationCheck[];
  readonly reportSha256: string;
  readonly reportBytes: number;
  readonly environment: Readonly<Record<string, string>>;
}): string {
  const lines: string[] = ['# 工作底稿', ''];
  lines.push('## 一、输入与批次', '');
  lines.push(`- runId：${input.runId}`);
  lines.push(`- batchId：${input.batchId}`);
  lines.push(`- 原始载荷 SHA-256：${input.payloadSha256}`);
  lines.push(`- 记录数：${input.recordCount}`);
  lines.push('');
  lines.push('## 二、清洗与校验', '');
  lines.push(`- 校验记录数：${input.validation.checked}`);
  lines.push(`- 错误：${input.validation.findings.filter((f) => f.severity === 'error').length}，警告：${input.validation.findings.filter((f) => f.severity === 'warning').length}`);
  for (const finding of input.validation.findings) {
    lines.push(`  - [${finding.severity}] ${finding.ruleId} @ record ${finding.recordIndex}: ${finding.message}`);
  }
  lines.push('');
  lines.push('## 三、勾稽检查逐项结果', '');
  for (const check of input.checks) {
    lines.push(`- ${check.id} ${check.title}：expected=${check.expected} actual=${check.actual} difference=${check.difference} tolerance=${check.tolerance} -> ${check.passed ? 'PASS' : 'FAIL'}`);
  }
  lines.push('');
  lines.push('## 四、报表产物', '');
  lines.push(`- 报表 SHA-256：${input.reportSha256}`);
  lines.push(`- 报表字节数：${input.reportBytes}`);
  lines.push('');
  lines.push('## 五、运行环境', '');
  for (const key of Object.keys(input.environment).sort()) {
    lines.push(`- ${key}：${input.environment[key]}`);
  }
  return lines.join('\n').trimEnd() + '\n';
}

export { sumDecimals };

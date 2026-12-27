import type { ValidationRule } from './types.js';

/** Clean-and-validate rules: fail closed on any error-severity finding. */
export const DEFAULT_VALIDATION_RULES: readonly ValidationRule[] = [
  { id: 'statement_enum', title: '报表类型必须合法', kind: 'missing', field: 'statement', severity: 'error' },
  { id: 'period_pattern', title: '期间格式必须为 YYYY-MM', kind: 'pattern', field: 'period', pattern: '^\\d{4}-\\d{2}$', severity: 'error' },
  { id: 'line_item_required', title: '科目不能为空', kind: 'missing', field: 'lineItem', severity: 'error' },
  { id: 'value_required', title: '金额不能为空', kind: 'missing', field: 'value', severity: 'error' },
  { id: 'value_decimal', title: '金额必须为十进制数字', kind: 'pattern', field: 'value', pattern: '^-?\\d+(?:\\.\\d+)?$', severity: 'error' },
  { id: 'currency_enum', title: '币种必须为支持币种', kind: 'missing', field: 'currency', severity: 'warning' },
  { id: 'unit_enum', title: '单位必须为支持单位', kind: 'missing', field: 'unit', severity: 'warning' },
];

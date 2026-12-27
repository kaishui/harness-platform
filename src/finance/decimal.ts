/**
 * Exact decimal arithmetic for financial amounts.
 *
 * Amounts travel as decimal strings (see `types.ts`) and are converted to
 * BigInt scaled by a fixed number of decimal places, so sums and
 * reconciliations are exact and platform-independent — never binary floats.
 */

const DECIMAL_PATTERN = /^([+-]?)(\d+)(?:\.(\d+))?$/;

/** Number of decimal places the pipeline keeps. */
export const SCALE = 4;
const SCALE_FACTOR = 10n ** BigInt(SCALE);

/** Parse a decimal string into a scaled BigInt; throws on malformed input. */
export function parseDecimal(value: string): bigint {
  const trimmed = value.trim();
  const match = DECIMAL_PATTERN.exec(trimmed);
  if (!match) throw new Error(`invalid decimal amount "${value}"`);
  const sign = match[1] === '-' ? -1n : 1n;
  const whole = BigInt(match[2] as string);
  const fraction = (match[3] ?? '').padEnd(SCALE, '0').slice(0, SCALE);
  return sign * (whole * SCALE_FACTOR + BigInt(fraction || '0'));
}

/** Format a scaled BigInt back into a canonical decimal string. */
export function formatDecimal(value: bigint): string {
  const negative = value < 0n;
  const magnitude = negative ? -value : value;
  const whole = magnitude / SCALE_FACTOR;
  const fraction = (magnitude % SCALE_FACTOR).toString().padStart(SCALE, '0').replace(/0+$/, '');
  const body = fraction ? `${whole}.${fraction}` : `${whole}`;
  return negative ? `-${body}` : body;
}

/** Sum decimal strings and return the canonical decimal string. */
export function sumDecimals(values: readonly string[]): string {
  let total = 0n;
  for (const value of values) total += parseDecimal(value);
  return formatDecimal(total);
}

/** Add two decimal strings. */
export function addDecimals(a: string, b: string): string {
  return formatDecimal(parseDecimal(a) + parseDecimal(b));
}

/** Subtract two decimal strings: a - b. */
export function subtractDecimals(a: string, b: string): string {
  return formatDecimal(parseDecimal(a) - parseDecimal(b));
}

/** True when a decimal string is well-formed. */
export function isDecimal(value: string): boolean {
  return DECIMAL_PATTERN.test(value.trim());
}

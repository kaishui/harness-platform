import { createHash } from 'node:crypto';

/**
 * Deterministic JSON serialization: object keys are sorted, array order is
 * preserved, `undefined` object entries are omitted. Two structurally equal
 * values produce byte-identical output, which is what the finance hash chain
 * relies on when it hashes a payload and expects the same bytes on re-run.
 */
export function canonicalize(value: unknown): string {
  return JSON.stringify(normalize(value));
}

/** Normalize a value into a JSON-safe form whose key order is deterministic. */
export function normalize(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((item) => normalize(item));
  if (typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const entry = source[key];
      if (entry === undefined) continue;
      sorted[key] = normalize(entry);
    }
    return sorted;
  }
  return value;
}

/** SHA-256 hex digest of a string or raw bytes. */
export function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

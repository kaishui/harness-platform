import { canonicalize, sha256 } from '../kernel/canonical.js';
import { NonCanonicalHeaderError } from './errors.js';
import type { CanonicalRequestHeader, RequestToolSpec } from './types.js';

const ALLOWED_HEADER_KEYS: ReadonlySet<string> = new Set([
  'model',
  'temperature',
  'tools',
  'adapterDefaults',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function normalizeTool(raw: unknown, index: number): RequestToolSpec {
  if (!isPlainObject(raw)) {
    throw new NonCanonicalHeaderError(`request header: tools[${index}] must be an object`);
  }
  const { name, description, parameters } = raw;
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new NonCanonicalHeaderError(
      `request header: tools[${index}].name must be a non-empty string`,
    );
  }
  const tool: { name: string; description?: string; parameters?: unknown } = { name };
  if (typeof description === 'string' && description.length > 0) {
    tool.description = description;
  }
  if (parameters !== undefined) {
    tool.parameters = parameters;
  }
  return tool;
}

/**
 * Normalize a raw model request header into canonical form:
 *
 * - top-level keys are limited to `model`, `temperature`, `tools`,
 *   `adapterDefaults`; `system` and any unknown key are rejected;
 * - `tools: []` and `adapterDefaults: {}` are omitted (empty means absent);
 * - tools are reduced to `{ name, description?, parameters? }`, dropping
 *   empty descriptions and `undefined` members;
 * - output key order is fixed: model, temperature, tools, adapterDefaults.
 */
export function canonicalizeRequestHeader(input: unknown): CanonicalRequestHeader {
  if (!isPlainObject(input)) {
    throw new NonCanonicalHeaderError('request header must be a plain object');
  }

  for (const key of Object.keys(input)) {
    if (key === 'system') {
      throw new NonCanonicalHeaderError(
        'request header: system prompt is message content, not header',
      );
    }
    if (!ALLOWED_HEADER_KEYS.has(key)) {
      throw new NonCanonicalHeaderError(`request header: unknown field "${key}"`);
    }
  }

  const { model, temperature, tools, adapterDefaults } = input;

  if (typeof model !== 'string' || model.trim().length === 0) {
    throw new NonCanonicalHeaderError('request header: model must be a non-empty string');
  }

  const canonical: {
    model: string;
    temperature?: number;
    tools?: readonly RequestToolSpec[];
    adapterDefaults?: Readonly<Record<string, unknown>>;
  } = { model };

  if (temperature !== undefined) {
    if (typeof temperature !== 'number' || !Number.isFinite(temperature)) {
      throw new NonCanonicalHeaderError('request header: temperature must be a finite number');
    }
    canonical.temperature = temperature;
  }

  if (tools !== undefined) {
    if (!Array.isArray(tools)) {
      throw new NonCanonicalHeaderError('request header: tools must be an array');
    }
    if (tools.length > 0) {
      canonical.tools = tools.map((tool, index) => normalizeTool(tool, index));
    }
  }

  if (adapterDefaults !== undefined) {
    if (!isPlainObject(adapterDefaults)) {
      throw new NonCanonicalHeaderError('request header: adapterDefaults must be a plain object');
    }
    const entries: Record<string, unknown> = {};
    let count = 0;
    for (const key of Object.keys(adapterDefaults)) {
      const value = adapterDefaults[key];
      if (value === undefined) continue;
      entries[key] = value;
      count += 1;
    }
    if (count > 0) {
      canonical.adapterDefaults = entries;
    }
  }

  return canonical;
}

function safeCanonicalize(value: unknown): string {
  try {
    return canonicalize(value);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new NonCanonicalHeaderError(`request header cannot be serialized: ${reason}`);
  }
}

/**
 * Strict variant: the input must already be canonical. Inputs carrying empty
 * `tools: []`, empty `adapterDefaults: {}`, redundant fields, or non-canonical
 * tool shapes are rejected instead of silently normalized.
 */
export function assertCanonicalRequestHeader(value: unknown): CanonicalRequestHeader {
  const canonical = canonicalizeRequestHeader(value);
  if (safeCanonicalize(canonical) !== safeCanonicalize(value)) {
    throw new NonCanonicalHeaderError(
      'request header is non-canonical: expected no empty tools/adapterDefaults or extra fields',
    );
  }
  return canonical;
}

/** Non-throwing predicate for {@link assertCanonicalRequestHeader}. */
export function isCanonicalRequestHeader(value: unknown): boolean {
  try {
    assertCanonicalRequestHeader(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Deterministic sha256 (64-char hex) of the canonicalized header. Equivalent
 * inputs regardless of key order yield the same fingerprint; invalid headers
 * throw {@link NonCanonicalHeaderError}.
 */
export function requestHeaderFingerprint(input: unknown): string {
  const canonical = canonicalizeRequestHeader(input);
  return sha256(canonicalize(canonical));
}

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Disposer, Plugin } from '../kernel/types.js';
import {
  RSI_AUDIT_LOG_SERVICE,
  type RsiAuditEvent,
  type RsiAuditKind,
  type RsiAuditLogService,
} from './types.js';

export interface AuditLogOptions {
  /** Maximum number of events kept in memory (oldest are dropped first). */
  readonly maxEvents?: number;
  /** Optional JSONL file. Events are appended synchronously and reloaded on start. */
  readonly persistPath?: string;
}

const DEFAULT_MAX_EVENTS = 2_000;

function isAuditEvent(value: unknown): value is RsiAuditEvent {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.seq === 'number' &&
    typeof record.id === 'string' &&
    typeof record.at === 'string' &&
    typeof record.kind === 'string' &&
    typeof record.action === 'string' &&
    typeof record.status === 'string' &&
    typeof record.summary === 'string'
  );
}

/**
 * Append-only in-memory audit trail with optional JSONL persistence.
 *
 * Every P0 decision (sandbox verdict, guard verdict, approval request/decision,
 * LLM request fingerprint, action outcome) lands here. The log is the single
 * source for the audit API and for the cloud mirror in the web console.
 */
export function createAuditLog(options: AuditLogOptions = {}): RsiAuditLogService {
  const maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
  const events: RsiAuditEvent[] = [];
  const listeners = new Set<(event: RsiAuditEvent) => void>();
  let seq = 0;

  if (options.persistPath && existsSync(options.persistPath)) {
    const lines = readFileSync(options.persistPath, 'utf8').split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isAuditEvent(parsed)) {
          events.push(parsed);
          seq = Math.max(seq, parsed.seq);
        }
      } catch {
        // A corrupt line is skipped on reload; the file stays untouched for inspection.
      }
    }
    if (events.length > maxEvents) events.splice(0, events.length - maxEvents);
  }

  const persist = (event: RsiAuditEvent): void => {
    if (!options.persistPath) return;
    try {
      mkdirSync(dirname(options.persistPath), { recursive: true });
      appendFileSync(options.persistPath, `${JSON.stringify(event)}\n`, 'utf8');
    } catch {
      // Persistence must never break the enforced action.
    }
  };

  return {
    append(input) {
      seq += 1;
      const event: RsiAuditEvent = {
        seq,
        id: `evt-${seq}`,
        at: input.at ?? new Date().toISOString(),
        kind: input.kind,
        action: input.action,
        status: input.status,
        summary: input.summary,
        ...(input.details !== undefined ? { details: input.details } : {}),
      };
      events.push(event);
      if (events.length > maxEvents) events.splice(0, events.length - maxEvents);
      persist(event);
      for (const listener of [...listeners]) {
        try {
          listener(event);
        } catch {
          // Listener failures never affect the enforced action.
        }
      }
      return event;
    },
    list(filter) {
      let result = events;
      if (filter?.kind !== undefined) result = result.filter((event) => event.kind === filter.kind);
      if (filter?.action !== undefined) result = result.filter((event) => event.action === filter.action);
      if (filter?.limit !== undefined) result = result.slice(Math.max(0, result.length - filter.limit));
      return [...result];
    },
    get(id) {
      return events.find((event) => event.id === id);
    },
    onChange(listener: (event: RsiAuditEvent) => void): Disposer {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const AUDIT_KINDS: readonly RsiAuditKind[] = [
  'llm/request',
  'sandbox/decision',
  'guard/decision',
  'approval/request',
  'approval/decision',
  'action/outcome',
];

/** Plugin that publishes the `rsiAuditLog` service. */
export function createAuditLogPlugin(options: AuditLogOptions = {}): Plugin {
  return {
    name: 'rsi-audit-log',
    inject: [],
    apply(ctx) {
      ctx.provide(RSI_AUDIT_LOG_SERVICE, createAuditLog(options));
    },
  };
}

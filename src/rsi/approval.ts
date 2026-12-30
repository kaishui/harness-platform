import type { Context, Disposer, Plugin } from '../kernel/types.js';
import {
  RSI_APPROVAL_SERVICE,
  type ApprovalDecision,
  type ApprovalOutcome,
  type ApprovalReply,
  type ApprovalRequest,
  type ApprovalResponder,
  type ApprovalService,
} from './types.js';

const APPROVAL_OUTCOMES: readonly ApprovalOutcome[] = ['allow', 'deny', 'ask', 'cancel'];

function isApprovalOutcome(value: unknown): value is ApprovalOutcome {
  return typeof value === 'string' && (APPROVAL_OUTCOMES as readonly string[]).includes(value);
}

/** A responder that crashed or answered garbage is treated as an explicit denial. */
function invalidReply(detail: string): ApprovalReply {
  return {
    outcome: 'deny',
    reason: `responder error: ${detail}`,
    responder: 'throwing-responder',
  };
}

function normalizeReply(raw: unknown): ApprovalReply {
  if (typeof raw !== 'object' || raw === null) return invalidReply('invalid approval reply');
  const reply = raw as Partial<ApprovalReply>;
  if (!isApprovalOutcome(reply.outcome)) {
    return invalidReply(`invalid approval outcome "${String(reply.outcome)}"`);
  }
  if (typeof reply.reason !== 'string') return invalidReply('approval reply is missing a reason');
  return {
    outcome: reply.outcome,
    reason: reply.reason,
    ...(typeof reply.responder === 'string' ? { responder: reply.responder } : {}),
  };
}

interface ResponderEntry {
  readonly responder: ApprovalResponder;
}

function nowIso(): string {
  return new Date().toISOString();
}

export function createApproval(): ApprovalService {
  const entries: ResponderEntry[] = [];

  return {
    addResponder(responder: ApprovalResponder): Disposer {
      if (typeof responder !== 'function') {
        throw new Error('approval responder must be a function');
      }
      const entry: ResponderEntry = { responder };
      entries.push(entry);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        const index = entries.indexOf(entry);
        if (index !== -1) entries.splice(index, 1);
      };
    },

    responderCount(): number {
      return entries.length;
    },

    async request(request: ApprovalRequest): Promise<ApprovalDecision> {
      // Snapshot: responders added/removed while a request is in flight must
      // not change who gets asked.
      const snapshot = entries.map((entry) => entry.responder);

      // 1. No responder at all → fail-closed, never auto-allow.
      if (snapshot.length === 0) {
        return {
          status: 'unavailable',
          outcome: 'unavailable',
          reason: 'no approval responder registered (fail-closed)',
          decidedAt: nowIso(),
        };
      }

      // 2. Ask every responder concurrently; thrown errors and malformed
      // replies count as denials.
      const replies: ApprovalReply[] = await Promise.all(
        snapshot.map(async (responder) => {
          try {
            const raw = await responder(request);
            return normalizeReply(raw);
          } catch (error) {
            return invalidReply(error instanceof Error ? error.message : String(error));
          }
        }),
      );

      const decidedAt = nowIso();

      // 3. Combine with deny > cancel > ask(→ unavailable) > allow.
      const denied = replies.find((reply) => reply.outcome === 'deny');
      if (denied) {
        return {
          status: 'denied',
          outcome: 'deny',
          reason: denied.reason,
          ...(denied.responder !== undefined ? { responder: denied.responder } : {}),
          decidedAt,
        };
      }

      const cancelled = replies.find((reply) => reply.outcome === 'cancel');
      if (cancelled) {
        return {
          status: 'cancelled',
          outcome: 'cancel',
          reason: cancelled.reason,
          ...(cancelled.responder !== undefined ? { responder: cancelled.responder } : {}),
          decidedAt,
        };
      }

      const asked = replies.find((reply) => reply.outcome === 'ask');
      if (asked) {
        // An `ask` means a responder wants human confirmation, but nobody in
        // this seam can answer it: unavailable, not allowed.
        return {
          status: 'unavailable',
          outcome: 'ask',
          reason: `responder requested human confirmation: ${asked.reason}`,
          ...(asked.responder !== undefined ? { responder: asked.responder } : {}),
          decidedAt,
        };
      }

      // Every reply was `allow` (there is at least one). The first one speaks
      // for the decision.
      const allowed = replies.find((reply) => reply.outcome === 'allow') ?? replies[0];
      return {
        status: 'allowed',
        outcome: 'allow',
        reason: allowed.reason,
        responder: allowed.responder ?? 'responder',
        decidedAt,
      };
    },
  };
}

/** Plugin that publishes the approval seam as `rsiApproval`. */
export function createApprovalPlugin(): Plugin {
  return {
    name: 'rsi-approval',
    inject: [],
    apply(ctx: Context) {
      ctx.provide(RSI_APPROVAL_SERVICE, createApproval());
    },
  };
}

export interface DevApproverOptions {
  readonly name?: string;
  readonly reason?: string;
}

/**
 * Development-only plugin that registers a catch-all `allow` responder.
 *
 * WARNING: for local development only — production assemblies MUST NOT load
 * this plugin. Without it and without a real responder, every `ask` decision
 * resolves to `unavailable` (fail-closed).
 */
export function createDevApproverPlugin(options: DevApproverOptions = {}): Plugin {
  const name = options.name ?? 'rsi-dev-approver';
  const reply: ApprovalReply = {
    outcome: 'allow',
    reason: options.reason ?? 'dev approver auto-allow',
    responder: 'dev-approver',
  };
  return {
    name,
    inject: [RSI_APPROVAL_SERVICE],
    apply(ctx: Context) {
      const approval = ctx.get<ApprovalService>(RSI_APPROVAL_SERVICE);
      ctx.effect(() => approval.addResponder(() => reply));
    },
  };
}

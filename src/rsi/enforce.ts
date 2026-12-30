import { ApprovalRequiredError, SandboxViolationError, ToolGuardError } from './errors.js';
import {
  RSI_APPROVAL_SERVICE,
  RSI_AUDIT_LOG_SERVICE,
  RSI_TOOL_GUARD_SERVICE,
  type ApprovalDecision,
  type ApprovalService,
  type GuardContext,
  type GuardVerdict,
  type RsiAuditLogService,
  type SandboxDecision,
  type ToolGuardService,
} from './types.js';

/** Anything with `tryGet` — `ExecutionContext` and `Context` both satisfy it. */
export interface ServiceLookup {
  tryGet<T = unknown>(name: string): T | undefined;
}

export interface EnforceOptions {
  /** Result of the sandbox policy check for this action, when one applies. */
  readonly sandbox?: SandboxDecision;
}

/**
 * Single choke point for high-risk actions (shell execution, file writes,
 * self-modification patches). Order is deliberate and non-negotiable:
 *
 *   1. sandbox policy  — hard boundary, never overridable by approval;
 *   2. monotonic guard — deny / cancel short-circuit, allow passes, ask escalates;
 *   3. approval seam   — no responder means `unavailable` (fail-closed);
 *
 * Every step is written to the audit log before the action may run, so a
 * blocked attempt is still observable afterwards.
 */
export async function enforceToolAction(
  services: ServiceLookup,
  context: GuardContext,
  options: EnforceOptions = {},
): Promise<GuardVerdict> {
  const audit = services.tryGet<RsiAuditLogService>(RSI_AUDIT_LOG_SERVICE);

  // 1. Sandbox policy: hard boundary.
  if (options.sandbox) {
    const sandbox = options.sandbox;
    audit?.append({
      kind: 'sandbox/decision',
      action: context.action,
      status: sandbox.allowed ? 'allowed' : 'blocked',
      summary: sandbox.reason,
      details: {
        code: sandbox.code ?? 'OK',
        ...(sandbox.normalizedPath !== undefined ? { path: sandbox.normalizedPath } : {}),
      },
    });
    if (!sandbox.allowed) {
      throw new SandboxViolationError(
        sandbox.code ?? 'INVALID_INPUT',
        sandbox.reason,
        sandbox.normalizedPath,
      );
    }
  }

  // 2. Monotonic guard: deny > cancel > ask > allow.
  const guard = services.tryGet<ToolGuardService>(RSI_TOOL_GUARD_SERVICE);
  const verdict: GuardVerdict = guard
    ? guard.evaluate(context)
    : {
        action: 'ask',
        reason: `no ${RSI_TOOL_GUARD_SERVICE} service available (fail-closed)`,
        guard: 'missing-guard',
      };
  audit?.append({
    kind: 'guard/decision',
    action: context.action,
    status: verdict.action,
    summary: verdict.reason,
    details: { guard: verdict.guard, risk: context.risk },
  });
  if (verdict.action === 'deny') {
    throw new ToolGuardError('GUARD_DENIED', 'deny', verdict.guard, verdict.reason);
  }
  if (verdict.action === 'cancel') {
    throw new ToolGuardError('GUARD_CANCELLED', 'cancel', verdict.guard, verdict.reason);
  }
  if (verdict.action === 'allow') return verdict;

  // 3. ask → approval seam; no responder (or no service) means unavailable.
  const approval = services.tryGet<ApprovalService>(RSI_APPROVAL_SERVICE);
  const requestDetails: Record<string, unknown> = {
    ...(context.details ?? {}),
    ...(context.path !== undefined ? { path: context.path } : {}),
  };
  audit?.append({
    kind: 'approval/request',
    action: context.action,
    status: 'pending',
    summary: context.summary,
    details: {
      risk: context.risk,
      ...(Object.keys(requestDetails).length > 0 ? { details: requestDetails } : {}),
    },
  });
  let decision: ApprovalDecision;
  if (!approval) {
    decision = {
      status: 'unavailable',
      outcome: 'unavailable',
      reason: `no ${RSI_APPROVAL_SERVICE} service available (fail-closed)`,
      decidedAt: new Date().toISOString(),
    };
  } else {
    decision = await approval.request({
      action: context.action,
      summary: context.summary,
      risk: context.risk,
      requester: 'tool-pipeline',
      details: requestDetails,
    });
  }
  audit?.append({
    kind: 'approval/decision',
    action: context.action,
    status: decision.status,
    summary: decision.reason,
    details: {
      outcome: decision.outcome,
      ...(decision.responder !== undefined ? { responder: decision.responder } : {}),
    },
  });
  if (decision.status !== 'allowed') {
    throw new ApprovalRequiredError(decision.status, context.action, decision.reason, decision.responder);
  }
  return { action: 'allow', reason: decision.reason, guard: decision.responder ?? 'approval' };
}

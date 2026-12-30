import type { ApprovalStatus, GuardAction, SandboxDenyCode } from './types.js';

/** Raised when a sandbox policy check rejects a write or shell invocation. */
export class SandboxViolationError extends Error {
  readonly code: SandboxDenyCode;
  readonly path: string | undefined;

  constructor(code: SandboxDenyCode, reason: string, path?: string) {
    super(reason);
    this.name = 'SandboxViolationError';
    this.code = code;
    this.path = path;
  }
}

export type ToolGuardErrorCode = 'GUARD_DENIED' | 'GUARD_CANCELLED';

/** Raised when a monotonic guard rule denies or cancels an action outright. */
export class ToolGuardError extends Error {
  readonly code: ToolGuardErrorCode;
  readonly action: GuardAction;
  readonly guard: string;

  constructor(code: ToolGuardErrorCode, action: GuardAction, guard: string, reason: string) {
    super(reason);
    this.name = 'ToolGuardError';
    this.code = code;
    this.action = action;
    this.guard = guard;
  }
}

export type ApprovalRequiredErrorCode =
  | 'APPROVAL_UNAVAILABLE'
  | 'APPROVAL_DENIED'
  | 'APPROVAL_CANCELLED';

/**
 * Raised when an action needs approval and the approval seam did not allow it:
 * no responder (`unavailable`), explicit denial, or cancellation.
 */
export class ApprovalRequiredError extends Error {
  readonly code: ApprovalRequiredErrorCode;
  readonly status: ApprovalStatus;
  readonly action: string;
  readonly responder: string | undefined;

  constructor(
    status: ApprovalStatus,
    action: string,
    reason: string,
    responder?: string,
  ) {
    super(reason);
    this.name = 'ApprovalRequiredError';
    this.action = action;
    this.status = status;
    this.responder = responder;
    this.code =
      status === 'denied'
        ? 'APPROVAL_DENIED'
        : status === 'cancelled'
          ? 'APPROVAL_CANCELLED'
          : 'APPROVAL_UNAVAILABLE';
  }
}

/** Raised when a header is not in canonical form (e.g. carries a `system` field). */
export class NonCanonicalHeaderError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'NonCanonicalHeaderError';
  }
}

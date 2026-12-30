import type { Disposer } from '../kernel/types.js';

/**
 * P0 supplemental contracts for the AI RSI foundation (see
 * doc/ai-rsi-deepseek-harness-implementation.md §4):
 *
 *   1. canonical `request/header` + sha256 fingerprint (pairing / replay)
 *   2. `sandboxPolicy` + writable-path whitelist (shell and file writes share one boundary)
 *   3. monotonic `ToolGuard` (tighten-only) + `allow/deny/ask/cancel` approval semantics
 *
 * Service names carry the `rsi` prefix so they never collide with the `sessions` /
 * `approval` seams planned in docs/agent-loop.md.
 */
export const RSI_SANDBOX_POLICY_SERVICE = 'rsiSandboxPolicy';
export const RSI_APPROVAL_SERVICE = 'rsiApproval';
export const RSI_TOOL_GUARD_SERVICE = 'rsiToolGuard';
export const RSI_AUDIT_LOG_SERVICE = 'rsiAuditLog';

// ---------------------------------------------------------------------------
// 1. request/header — canonical form and fingerprint
// ---------------------------------------------------------------------------

/** A tool declaration carried in a model request header. */
export interface RequestToolSpec {
  readonly name: string;
  readonly description?: string;
  readonly parameters?: unknown;
}

/**
 * Raw header input accepted from callers. `system` is deliberately absent:
 * the system prompt is message content, not header configuration, and the
 * canonicalizer rejects it (DSH `request/header` rule).
 */
export interface RequestHeaderInput {
  readonly model: string;
  readonly temperature?: number;
  readonly tools?: readonly RequestToolSpec[];
  readonly adapterDefaults?: Readonly<Record<string, unknown>>;
}

/**
 * Canonical header: `tools: []` and `adapterDefaults: {}` are omitted, keys are
 * deterministically ordered, and no `system` field may appear.
 */
export interface CanonicalRequestHeader {
  readonly model: string;
  readonly temperature?: number;
  readonly tools?: readonly RequestToolSpec[];
  readonly adapterDefaults?: Readonly<Record<string, unknown>>;
}

// ---------------------------------------------------------------------------
// 2. sandboxPolicy — one boundary for shell and file writes
// ---------------------------------------------------------------------------

export type SandboxDenyCode =
  | 'INVALID_INPUT'
  | 'OUTSIDE_WRITABLE_ROOT'
  | 'FROZEN_PATH'
  | 'CWD_OUTSIDE_ROOT'
  | 'DENIED_COMMAND';

export interface SandboxDecision {
  readonly allowed: boolean;
  readonly code: SandboxDenyCode | null;
  readonly reason: string;
  /** Resolved absolute path when the check involved one. */
  readonly normalizedPath?: string;
}

export interface ShellInvocation {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd?: string;
}

export interface SandboxPolicyOptions {
  /** Workspace root. Every resolved path is constrained relative to it. */
  readonly root?: string;
  /** Directories (relative to root, or absolute) that may be written. */
  readonly writableRoots?: readonly string[];
  /** Paths/globs (relative to root) that are frozen: never writable by any caller. */
  readonly frozenPaths?: readonly string[];
  /** Executable allow-list. `null` means any command passes the policy (guard still applies). */
  readonly allowedCommands?: readonly string[] | null;
}

export interface SandboxPolicyService {
  readonly root: string;
  readonly writableRoots: readonly string[];
  readonly frozenPaths: readonly string[];
  readonly allowedCommands: readonly string[] | null;
  /** Check whether a write to `targetPath` is inside the writable whitelist and not frozen. */
  checkWrite(targetPath: string): SandboxDecision;
  /** Throwing variant: returns the resolved absolute path or throws SandboxViolationError. */
  assertWrite(targetPath: string): string;
  /** Check a shell invocation against the shared root and command policy. */
  checkShell(invocation: ShellInvocation): SandboxDecision;
  /** Throwing variant: returns the normalized invocation or throws SandboxViolationError. */
  assertShell(invocation: ShellInvocation): ShellInvocation;
  /** Whether a path resolves into a frozen location. */
  isFrozen(targetPath: string): boolean;
}

// ---------------------------------------------------------------------------
// 3. ToolGuard + approval
// ---------------------------------------------------------------------------

/** Decision vocabulary shared by the guard and the approval seam. */
export type GuardAction = 'allow' | 'deny' | 'ask' | 'cancel';

export type RiskLevel = 'low' | 'medium' | 'high';

/** Context passed to every guard rule and to the approval seam. */
export interface GuardContext {
  /** Action id, e.g. `shell/execute`, `file/write`, `rsi/applyPatch`. */
  readonly action: string;
  readonly summary: string;
  readonly risk: RiskLevel;
  /** Target path for file actions (absolute when known). */
  readonly path?: string;
  /** Command details for shell actions. */
  readonly command?: ShellInvocation;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface GuardVerdict {
  readonly action: GuardAction;
  readonly reason: string;
  /** Name of the rule that produced the deciding verdict. */
  readonly guard: string;
}

export interface GuardRule {
  readonly name: string;
  /** Return a decision, or `null` to abstain. */
  evaluate(context: GuardContext): GuardAction | null;
}

export interface ToolGuardService {
  /** Register a rule. Duplicate names are rejected. Returns a disposer. */
  addRule(rule: GuardRule): Disposer;
  /**
   * Evaluate every rule and combine monotonically: deny > cancel > ask > allow.
   * A later-registered rule can never weaken an earlier denial.
   */
  evaluate(context: GuardContext): GuardVerdict;
  listRules(): ReadonlyArray<{ readonly name: string }>;
}

export type ApprovalOutcome = 'allow' | 'deny' | 'ask' | 'cancel';

export type ApprovalStatus = 'allowed' | 'denied' | 'unavailable' | 'cancelled';

export interface ApprovalRequest {
  readonly action: string;
  readonly summary: string;
  readonly risk: RiskLevel;
  readonly requester?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface ApprovalReply {
  readonly outcome: ApprovalOutcome;
  readonly reason: string;
  readonly responder?: string;
}

export type ApprovalResponder = (request: ApprovalRequest) => ApprovalReply | Promise<ApprovalReply>;

export interface ApprovalDecision {
  /** `allowed` only when at least one responder allowed and none denied/cancelled. */
  readonly status: ApprovalStatus;
  readonly outcome: ApprovalOutcome | 'unavailable';
  readonly reason: string;
  readonly responder?: string;
  readonly decidedAt: string;
}

export interface ApprovalService {
  /**
   * Ask every registered responder. No responder → `unavailable` (fail-closed).
   * Combination: deny > cancel > ask(→ unavailable) > allow.
   */
  request(request: ApprovalRequest): Promise<ApprovalDecision>;
  addResponder(responder: ApprovalResponder): Disposer;
  responderCount(): number;
}

// ---------------------------------------------------------------------------
// 4. audit log — the append-only trail behind every P0 decision
// ---------------------------------------------------------------------------

export type RsiAuditKind =
  | 'llm/request'
  | 'sandbox/decision'
  | 'guard/decision'
  | 'approval/request'
  | 'approval/decision'
  | 'action/outcome';

export interface RsiAuditEvent {
  readonly seq: number;
  readonly id: string;
  readonly at: string;
  readonly kind: RsiAuditKind;
  readonly action: string;
  readonly status: string;
  readonly summary: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface RsiAuditLogService {
  append(input: Omit<RsiAuditEvent, 'seq' | 'id' | 'at'> & { readonly at?: string }): RsiAuditEvent;
  list(filter?: {
    readonly kind?: RsiAuditKind;
    readonly action?: string;
    readonly limit?: number;
  }): RsiAuditEvent[];
  get(id: string): RsiAuditEvent | undefined;
  onChange(listener: (event: RsiAuditEvent) => void): Disposer;
}

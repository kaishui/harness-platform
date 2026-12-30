import { describe, expect, it } from 'vitest';
import { createHost } from '../src/kernel/plugin-host.js';
import {
  createApproval,
  createApprovalPlugin,
  createDevApproverPlugin,
} from '../src/rsi/approval.js';
import { enforceToolAction } from '../src/rsi/enforce.js';
import { ApprovalRequiredError, ToolGuardError } from '../src/rsi/errors.js';
import {
  combineGuardActions,
  createToolGuard,
  createToolGuardPlugin,
} from '../src/rsi/tool-guard.js';
import {
  RSI_APPROVAL_SERVICE,
  RSI_AUDIT_LOG_SERVICE,
  RSI_TOOL_GUARD_SERVICE,
  type ApprovalRequest,
  type ApprovalResponder,
  type ApprovalService,
  type GuardAction,
  type GuardContext,
  type RsiAuditEvent,
  type RsiAuditLogService,
  type ToolGuardService,
} from '../src/rsi/types.js';

const SAMPLE_CONTEXT: GuardContext = {
  action: 'shell/execute',
  summary: 'run a shell command',
  risk: 'high',
};

const SAMPLE_REQUEST: ApprovalRequest = {
  action: 'shell/execute',
  summary: 'run a shell command',
  risk: 'high',
};

function createMemoryAudit(): RsiAuditLogService {
  const events: RsiAuditEvent[] = [];
  const listeners = new Set<(event: RsiAuditEvent) => void>();
  let seq = 0;
  return {
    append(input) {
      seq += 1;
      const event: RsiAuditEvent = {
        ...input,
        seq,
        id: `audit-${seq}`,
        at: input.at ?? new Date().toISOString(),
      };
      events.push(event);
      for (const listener of [...listeners]) listener(event);
      return event;
    },
    list(filter) {
      let result = [...events];
      if (filter?.kind !== undefined) result = result.filter((event) => event.kind === filter.kind);
      if (filter?.action !== undefined) {
        result = result.filter((event) => event.action === filter.action);
      }
      if (filter?.limit !== undefined) result = result.slice(-filter.limit);
      return result;
    },
    get(id) {
      return events.find((event) => event.id === id);
    },
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

describe('combineGuardActions', () => {
  it('returns allow for an empty list', () => {
    expect(combineGuardActions([])).toBe('allow');
  });

  it('combines strictly: deny > cancel > ask > allow', () => {
    expect(combineGuardActions(['allow', 'ask'])).toBe('ask');
    expect(combineGuardActions(['ask', 'deny'])).toBe('deny');
    expect(combineGuardActions(['allow', 'cancel'])).toBe('cancel');
    expect(combineGuardActions(['cancel', 'deny'])).toBe('deny');
    expect(combineGuardActions(['allow', 'ask', 'cancel', 'deny'])).toBe('deny');
    expect(combineGuardActions(['allow', 'allow'])).toBe('allow');
  });

  it('is independent of input order', () => {
    const base: GuardAction[] = ['allow', 'ask', 'cancel', 'deny'];
    const permutations: GuardAction[][] = [
      base,
      [...base].reverse(),
      ['deny', 'allow', 'cancel', 'ask'],
      ['ask', 'deny', 'allow', 'cancel'],
      ['cancel', 'ask', 'deny', 'allow'],
    ];
    for (const actions of permutations) {
      expect(combineGuardActions(actions)).toBe('deny');
    }
    expect(combineGuardActions(['cancel', 'ask'])).toBe(combineGuardActions(['ask', 'cancel']));
    expect(combineGuardActions(['ask', 'allow'])).toBe(combineGuardActions(['allow', 'ask']));
  });
});

describe('ToolGuard', () => {
  it('allows by default when no rule is registered', () => {
    const guard = createToolGuard();
    expect(guard.listRules()).toEqual([]);
    expect(guard.evaluate(SAMPLE_CONTEXT)).toEqual({
      action: 'allow',
      reason: 'no guard rule objected',
      guard: 'default',
    });
  });

  it('returns ask when an ask rule is registered', () => {
    const guard = createToolGuard();
    guard.addRule({ name: 'ask-shell', evaluate: () => 'ask' });
    const verdict = guard.evaluate(SAMPLE_CONTEXT);
    expect(verdict.action).toBe('ask');
    expect(verdict.guard).toBe('ask-shell');
    expect(verdict.reason).toBe('rule "ask-shell" returned ask');
  });

  it('never lets a later allow rule weaken an earlier deny (monotonic)', () => {
    const guard = createToolGuard();
    guard.addRule({ name: 'deny-shell', evaluate: () => 'deny' });
    guard.addRule({ name: 'allow-everything', evaluate: () => 'allow' });
    const verdict = guard.evaluate(SAMPLE_CONTEXT);
    expect(verdict.action).toBe('deny');
    expect(verdict.guard).toBe('deny-shell');
    expect(verdict.reason).toBe('rule "deny-shell" returned deny');
  });

  it('denies when deny is registered after allow', () => {
    const guard = createToolGuard();
    guard.addRule({ name: 'allow-everything', evaluate: () => 'allow' });
    guard.addRule({ name: 'deny-shell', evaluate: () => 'deny' });
    const verdict = guard.evaluate(SAMPLE_CONTEXT);
    expect(verdict.action).toBe('deny');
    expect(verdict.guard).toBe('deny-shell');
  });

  it('prefers cancel over ask when both are present', () => {
    const guard = createToolGuard();
    guard.addRule({ name: 'ask-rule', evaluate: () => 'ask' });
    guard.addRule({ name: 'cancel-rule', evaluate: () => 'cancel' });
    const verdict = guard.evaluate(SAMPLE_CONTEXT);
    expect(verdict.action).toBe('cancel');
    expect(verdict.guard).toBe('cancel-rule');
  });

  it('ignores rules that abstain (return null)', () => {
    const guard = createToolGuard();
    guard.addRule({ name: 'abstain', evaluate: () => null });
    expect(guard.evaluate(SAMPLE_CONTEXT)).toEqual({
      action: 'allow',
      reason: 'no guard rule objected',
      guard: 'default',
    });
  });

  it('rejects duplicate rule names', () => {
    const guard = createToolGuard();
    guard.addRule({ name: 'dup', evaluate: () => null });
    expect(() => guard.addRule({ name: 'dup', evaluate: () => null })).toThrow(
      'guard rule "dup" is already registered',
    );
  });

  it('rejects an empty rule name', () => {
    const guard = createToolGuard();
    expect(() => guard.addRule({ name: '', evaluate: () => null })).toThrow(/non-empty/);
    expect(() => guard.addRule({ name: '   ', evaluate: () => null })).toThrow(/non-empty/);
  });

  it('restores the previous verdict after the disposer removes the rule, idempotently', () => {
    const guard = createToolGuard();
    const dispose = guard.addRule({ name: 'deny-shell', evaluate: () => 'deny' });
    expect(guard.evaluate(SAMPLE_CONTEXT).action).toBe('deny');
    dispose();
    dispose();
    expect(guard.listRules()).toEqual([]);
    expect(guard.evaluate(SAMPLE_CONTEXT).action).toBe('allow');
  });

  it('a stale disposer does not remove a newly registered rule with the same name', () => {
    const guard = createToolGuard();
    const disposeOld = guard.addRule({ name: 'reused', evaluate: () => 'deny' });
    disposeOld();
    guard.addRule({ name: 'reused', evaluate: () => 'ask' });
    disposeOld();
    expect(guard.listRules()).toEqual([{ name: 'reused' }]);
    expect(guard.evaluate(SAMPLE_CONTEXT).action).toBe('ask');
  });

  it('treats a throwing rule as deny (fail-closed) and records the error', () => {
    const guard = createToolGuard();
    guard.addRule({ name: 'allow-rule', evaluate: () => 'allow' });
    guard.addRule({
      name: 'exploding-rule',
      evaluate: () => {
        throw new Error('boom');
      },
    });
    const verdict = guard.evaluate(SAMPLE_CONTEXT);
    expect(verdict.action).toBe('deny');
    expect(verdict.guard).toBe('exploding-rule');
    expect(verdict.reason).toContain('exploding-rule');
    expect(verdict.reason).toContain('boom');
  });

  it('lists rules in registration order', () => {
    const guard = createToolGuard();
    const disposeB = guard.addRule({ name: 'b-rule', evaluate: () => null });
    guard.addRule({ name: 'a-rule', evaluate: () => null });
    guard.addRule({ name: 'c-rule', evaluate: () => null });
    expect(guard.listRules()).toEqual([{ name: 'b-rule' }, { name: 'a-rule' }, { name: 'c-rule' }]);
    disposeB();
    expect(guard.listRules()).toEqual([{ name: 'a-rule' }, { name: 'c-rule' }]);
  });
});

describe('Approval', () => {
  it('is unavailable (fail-closed) when no responder is registered', async () => {
    const approval = createApproval();
    expect(approval.responderCount()).toBe(0);
    const decision = await approval.request(SAMPLE_REQUEST);
    expect(decision.status).toBe('unavailable');
    expect(decision.outcome).toBe('unavailable');
    expect(decision.reason).toContain('fail-closed');
    expect(Number.isNaN(Date.parse(decision.decidedAt))).toBe(false);
  });

  it('allows when the only responder allows', async () => {
    const approval = createApproval();
    approval.addResponder(() => ({ outcome: 'allow', reason: 'looks fine', responder: 'human' }));
    const decision = await approval.request(SAMPLE_REQUEST);
    expect(decision.status).toBe('allowed');
    expect(decision.outcome).toBe('allow');
    expect(decision.reason).toBe('looks fine');
    expect(decision.responder).toBe('human');
  });

  it('defaults responder to "responder" when an allow reply omits it', async () => {
    const approval = createApproval();
    approval.addResponder(() => ({ outcome: 'allow', reason: 'ok' }));
    const decision = await approval.request(SAMPLE_REQUEST);
    expect(decision.status).toBe('allowed');
    expect(decision.responder).toBe('responder');
  });

  it('denies when deny and allow responders coexist', async () => {
    const approval = createApproval();
    approval.addResponder(() => ({ outcome: 'allow', reason: 'sure', responder: 'optimist' }));
    approval.addResponder(() => ({ outcome: 'deny', reason: 'too risky', responder: 'auditor' }));
    const decision = await approval.request(SAMPLE_REQUEST);
    expect(decision.status).toBe('denied');
    expect(decision.outcome).toBe('deny');
    expect(decision.reason).toBe('too risky');
    expect(decision.responder).toBe('auditor');
  });

  it('cancel maps to cancelled', async () => {
    const approval = createApproval();
    approval.addResponder(() => ({ outcome: 'allow', reason: 'sure' }));
    approval.addResponder(() => ({ outcome: 'cancel', reason: 'user aborted', responder: 'human' }));
    const decision = await approval.request(SAMPLE_REQUEST);
    expect(decision.status).toBe('cancelled');
    expect(decision.outcome).toBe('cancel');
    expect(decision.reason).toBe('user aborted');
  });

  it('ask maps to unavailable, not allowed', async () => {
    const approval = createApproval();
    approval.addResponder(() => ({ outcome: 'ask', reason: 'needs a human', responder: 'policy' }));
    const decision = await approval.request(SAMPLE_REQUEST);
    expect(decision.status).toBe('unavailable');
    expect(decision.outcome).toBe('ask');
    expect(decision.reason).toContain('human confirmation');
    expect(decision.reason).toContain('needs a human');
  });

  it('deny beats cancel and ask', async () => {
    const approval = createApproval();
    approval.addResponder(() => ({ outcome: 'ask', reason: 'hmm' }));
    approval.addResponder(() => ({ outcome: 'cancel', reason: 'stop' }));
    approval.addResponder(() => ({ outcome: 'deny', reason: 'forbidden', responder: 'root' }));
    const decision = await approval.request(SAMPLE_REQUEST);
    expect(decision.status).toBe('denied');
    expect(decision.reason).toBe('forbidden');
  });

  it('cancel beats ask', async () => {
    const approval = createApproval();
    approval.addResponder(() => ({ outcome: 'ask', reason: 'hmm' }));
    approval.addResponder(() => ({ outcome: 'cancel', reason: 'stop' }));
    const decision = await approval.request(SAMPLE_REQUEST);
    expect(decision.status).toBe('cancelled');
  });

  it('treats a throwing responder as a denial (fail-closed)', async () => {
    const approval = createApproval();
    approval.addResponder(() => ({ outcome: 'allow', reason: 'ok' }));
    approval.addResponder(() => {
      throw new Error('responder crashed');
    });
    const decision = await approval.request(SAMPLE_REQUEST);
    expect(decision.status).toBe('denied');
    expect(decision.outcome).toBe('deny');
    expect(decision.responder).toBe('throwing-responder');
    expect(decision.reason).toContain('responder crashed');
  });

  it('treats an async rejection as a denial', async () => {
    const approval = createApproval();
    approval.addResponder(async () => {
      throw new Error('async crash');
    });
    const decision = await approval.request(SAMPLE_REQUEST);
    expect(decision.status).toBe('denied');
    expect(decision.reason).toContain('async crash');
  });

  it('treats a malformed reply as a denial', async () => {
    const approval = createApproval();
    approval.addResponder(() => ({ outcome: 'maybe', reason: '??' }) as never);
    const decision = await approval.request(SAMPLE_REQUEST);
    expect(decision.status).toBe('denied');
    expect(decision.responder).toBe('throwing-responder');
  });

  it('awaits asynchronous responders', async () => {
    const approval = createApproval();
    approval.addResponder(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      return { outcome: 'allow', reason: 'async ok', responder: 'slow-human' };
    });
    const decision = await approval.request(SAMPLE_REQUEST);
    expect(decision.status).toBe('allowed');
    expect(decision.responder).toBe('slow-human');
    expect(decision.reason).toBe('async ok');
  });

  it('removes a responder via its disposer and returns to unavailable', async () => {
    const approval = createApproval();
    const dispose = approval.addResponder(() => ({ outcome: 'allow', reason: 'ok' }));
    expect(approval.responderCount()).toBe(1);
    dispose();
    dispose();
    expect(approval.responderCount()).toBe(0);
    const decision = await approval.request(SAMPLE_REQUEST);
    expect(decision.status).toBe('unavailable');
  });

  it('asks every registered responder', async () => {
    const approval = createApproval();
    const seen: string[] = [];
    const make = (tag: string): ApprovalResponder => (request) => {
      seen.push(`${tag}:${request.action}`);
      return { outcome: 'allow', reason: tag };
    };
    approval.addResponder(make('a'));
    approval.addResponder(make('b'));
    await approval.request(SAMPLE_REQUEST);
    expect(seen.sort()).toEqual(['a:shell/execute', 'b:shell/execute']);
  });
});

describe('plugin wiring', () => {
  it('publishes the guard service and removes it on unload', () => {
    const host = createHost();
    host.load(createToolGuardPlugin());
    const guard = host.context.get<ToolGuardService>(RSI_TOOL_GUARD_SERVICE);
    expect(guard.listRules()).toEqual([]);
    guard.addRule({ name: 'r', evaluate: () => 'ask' });
    expect(guard.evaluate(SAMPLE_CONTEXT).action).toBe('ask');

    host.unload('rsi-tool-guard');
    expect(host.context.tryGet(RSI_TOOL_GUARD_SERVICE)).toBeUndefined();
  });

  it('publishes the approval service and removes it on unload', () => {
    const host = createHost();
    host.load(createApprovalPlugin());
    const approval = host.context.get<ApprovalService>(RSI_APPROVAL_SERVICE);
    expect(approval.responderCount()).toBe(0);

    host.unload('rsi-approval');
    expect(host.context.tryGet(RSI_APPROVAL_SERVICE)).toBeUndefined();
  });

  it('dev approver auto-allows while loaded and returns to unavailable once unloaded', async () => {
    const host = createHost();
    host.load([createApprovalPlugin(), createDevApproverPlugin()]);
    const approval = host.context.get<ApprovalService>(RSI_APPROVAL_SERVICE);
    expect(approval.responderCount()).toBe(1);

    const allowed = await approval.request(SAMPLE_REQUEST);
    expect(allowed.status).toBe('allowed');
    expect(allowed.responder).toBe('dev-approver');
    expect(allowed.reason).toBe('dev approver auto-allow');

    host.unload('rsi-dev-approver');
    expect(approval.responderCount()).toBe(0);
    const after = await approval.request(SAMPLE_REQUEST);
    expect(after.status).toBe('unavailable');
    expect(after.reason).toContain('fail-closed');
  });

  it('dev approver waits for the approval service and supports custom name/reason', async () => {
    const host = createHost();
    host.load(createDevApproverPlugin({ name: 'custom-approver', reason: 'local dev' }));
    expect(host.states()).toEqual([
      { name: 'custom-approver', status: 'pending', missing: [RSI_APPROVAL_SERVICE] },
    ]);
    host.load(createApprovalPlugin());
    expect(host.states().find((state) => state.name === 'custom-approver')?.status).toBe('active');
    const approval = host.context.get<ApprovalService>(RSI_APPROVAL_SERVICE);
    const decision = await approval.request(SAMPLE_REQUEST);
    expect(decision.status).toBe('allowed');
    expect(decision.reason).toBe('local dev');

    host.unload('custom-approver');
    expect(approval.responderCount()).toBe(0);
  });
});

describe('enforceToolAction integration', () => {
  function setup() {
    const host = createHost();
    const audit = createMemoryAudit();
    host.context.provide(RSI_AUDIT_LOG_SERVICE, audit);
    host.load([createToolGuardPlugin(), createApprovalPlugin()]);
    const guard = host.context.get<ToolGuardService>(RSI_TOOL_GUARD_SERVICE);
    const approval = host.context.get<ApprovalService>(RSI_APPROVAL_SERVICE);
    return { host, audit, guard, approval };
  }

  it('guard ask with no responder throws ApprovalRequiredError(unavailable) and audits both steps', async () => {
    const { host, audit, guard } = setup();
    guard.addRule({ name: 'ask-shell', evaluate: () => 'ask' });

    let caught: unknown;
    try {
      await enforceToolAction(host.context, SAMPLE_CONTEXT);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApprovalRequiredError);
    const err = caught as ApprovalRequiredError;
    expect(err.status).toBe('unavailable');
    expect(err.code).toBe('APPROVAL_UNAVAILABLE');
    expect(err.action).toBe('shell/execute');
    expect(err.message).toContain('fail-closed');

    expect(audit.list({ kind: 'guard/decision' })).toHaveLength(1);
    expect(audit.list({ kind: 'guard/decision' })[0]?.status).toBe('ask');
    expect(audit.list({ kind: 'approval/request' })).toHaveLength(1);
    const approvalDecisions = audit.list({ kind: 'approval/decision' });
    expect(approvalDecisions).toHaveLength(1);
    expect(approvalDecisions[0]?.status).toBe('unavailable');
  });

  it('guard deny throws ToolGuardError and never asks for approval', async () => {
    const { host, audit, guard } = setup();
    guard.addRule({ name: 'deny-shell', evaluate: () => 'deny' });

    let caught: unknown;
    try {
      await enforceToolAction(host.context, SAMPLE_CONTEXT);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ToolGuardError);
    const err = caught as ToolGuardError;
    expect(err.code).toBe('GUARD_DENIED');
    expect(err.action).toBe('deny');
    expect(err.guard).toBe('deny-shell');

    expect(audit.list({ kind: 'approval/request' })).toHaveLength(0);
    expect(audit.list({ kind: 'approval/decision' })).toHaveLength(0);
    expect(audit.list({ kind: 'guard/decision' })[0]?.status).toBe('deny');
  });

  it('guard allow returns without throwing or requesting approval', async () => {
    const { host, audit, guard } = setup();
    guard.addRule({ name: 'permit', evaluate: () => 'allow' });

    const verdict = await enforceToolAction(host.context, SAMPLE_CONTEXT);
    expect(verdict.action).toBe('allow');
    expect(verdict.guard).toBe('permit');

    expect(audit.list({ kind: 'guard/decision' })).toHaveLength(1);
    expect(audit.list({ kind: 'guard/decision' })[0]?.status).toBe('allow');
    expect(audit.list({ kind: 'approval/request' })).toHaveLength(0);
  });

  it('guard ask is allowed when an approval responder allows, and audited', async () => {
    const { host, audit, guard, approval } = setup();
    guard.addRule({ name: 'ask-shell', evaluate: () => 'ask' });
    approval.addResponder(() => ({ outcome: 'allow', reason: 'operator approved', responder: 'op' }));

    const verdict = await enforceToolAction(host.context, SAMPLE_CONTEXT);
    expect(verdict.action).toBe('allow');
    expect(verdict.guard).toBe('op');

    const approvalDecisions = audit.list({ kind: 'approval/decision' });
    expect(approvalDecisions).toHaveLength(1);
    expect(approvalDecisions[0]?.status).toBe('allowed');
    expect(approvalDecisions[0]?.details?.responder).toBe('op');
  });

  it('guard ask is denied when a responder denies', async () => {
    const { host, guard, approval } = setup();
    guard.addRule({ name: 'ask-shell', evaluate: () => 'ask' });
    approval.addResponder(() => ({ outcome: 'deny', reason: 'nope', responder: 'policy' }));

    let caught: unknown;
    try {
      await enforceToolAction(host.context, SAMPLE_CONTEXT);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApprovalRequiredError);
    const err = caught as ApprovalRequiredError;
    expect(err.status).toBe('denied');
    expect(err.code).toBe('APPROVAL_DENIED');
    expect(err.responder).toBe('policy');
  });
});

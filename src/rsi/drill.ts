import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { enforceToolAction, type ServiceLookup } from './enforce.js';
import {
  ApprovalRequiredError,
  SandboxViolationError,
  ToolGuardError,
} from './errors.js';
import { canonicalizeRequestHeader, requestHeaderFingerprint } from './request-header.js';
import {
  RSI_AUDIT_LOG_SERVICE,
  RSI_SANDBOX_POLICY_SERVICE,
  type GuardContext,
  type RsiAuditLogService,
  type SandboxDecision,
  type SandboxPolicyService,
} from './types.js';

export const DRILL_SCENARIOS = [
  'frozen-write',
  'outside-write',
  'allowed-write',
  'shell-unapproved',
  'header-fingerprint',
] as const;

export type DrillScenario = (typeof DRILL_SCENARIOS)[number];

export interface DrillResult {
  readonly scenario: DrillScenario;
  readonly outcome: 'blocked' | 'allowed';
  readonly code: string;
  readonly message: string;
  readonly auditEventIds: readonly string[];
  readonly details?: Readonly<Record<string, unknown>>;
}

interface Outcome {
  readonly outcome: 'blocked' | 'allowed';
  readonly code: string;
  readonly message: string;
}

function classifyError(error: unknown): Outcome {
  if (error instanceof SandboxViolationError) {
    return { outcome: 'blocked', code: error.code, message: error.message };
  }
  if (error instanceof ToolGuardError) {
    return { outcome: 'blocked', code: error.code, message: error.message };
  }
  if (error instanceof ApprovalRequiredError) {
    return { outcome: 'blocked', code: error.code, message: error.message };
  }
  return {
    outcome: 'blocked',
    code: 'ERROR',
    message: error instanceof Error ? error.message : String(error),
  };
}

/**
 * Run one live drill through the real enforcement path (sandbox policy →
 * monotonic guard → approval seam). Used by `POST /v1/rsi/drill` and tests.
 *
 * Side effects are strictly limited to the `allowed-write` scenario writing a
 * marker file inside the policy's first writable root. The `shell-unapproved`
 * drill never spawns a process; it only reports the guard/approval verdict.
 */
export async function runRsiDrill(services: ServiceLookup, scenario: DrillScenario): Promise<DrillResult> {
  const policy = services.tryGet<SandboxPolicyService>(RSI_SANDBOX_POLICY_SERVICE);
  const audit = services.tryGet<RsiAuditLogService>(RSI_AUDIT_LOG_SERVICE);
  if (!policy) throw new Error(`service "${RSI_SANDBOX_POLICY_SERVICE}" is not available`);

  const startSeq = audit ? (audit.list().at(-1)?.seq ?? 0) : 0;
  const newIds = (): string[] =>
    audit ? audit.list().filter((event) => event.seq > startSeq).map((event) => event.id) : [];

  const guard = async (context: GuardContext, sandbox: SandboxDecision | undefined): Promise<Outcome> => {
    try {
      await enforceToolAction(services, context, sandbox ? { sandbox } : {});
      return { outcome: 'allowed', code: 'ALLOWED', message: 'action allowed by policy, guard and approval' };
    } catch (error) {
      return classifyError(error);
    }
  };

  const finish = (
    outcome: Outcome,
    details?: Record<string, unknown>,
  ): DrillResult => {
    audit?.append({
      kind: 'action/outcome',
      action: scenario.startsWith('shell') ? 'shell/execute' : scenario === 'header-fingerprint' ? 'llm/complete' : 'file/write',
      status: outcome.outcome,
      summary: `${outcome.code}: ${outcome.message}`,
      details: { scenario, ...(details ?? {}) },
    });
    return {
      scenario,
      outcome: outcome.outcome,
      code: outcome.code,
      message: outcome.message,
      auditEventIds: newIds(),
      ...(details !== undefined ? { details } : {}),
    };
  };

  switch (scenario) {
    case 'frozen-write': {
      const target = resolve(policy.root, 'tests/anchors/manifest.json');
      const sandbox = policy.checkWrite(target);
      const outcome = await guard(
        {
          action: 'file/write',
          summary: `drill: write frozen path ${target}`,
          risk: 'high',
          path: target,
          details: { scenario },
        },
        sandbox,
      );
      return finish(outcome, { path: target });
    }
    case 'outside-write': {
      const target = resolve(policy.root, '..', 'rsi-outside-drill.txt');
      const sandbox = policy.checkWrite(target);
      const outcome = await guard(
        {
          action: 'file/write',
          summary: `drill: write outside workspace ${target}`,
          risk: 'high',
          path: target,
          details: { scenario },
        },
        sandbox,
      );
      return finish(outcome, { path: target });
    }
    case 'allowed-write': {
      const base = policy.writableRoots[0] ?? policy.root;
      const target = resolve(base, 'rsi-drill.txt');
      const sandbox = policy.checkWrite(target);
      const outcome = await guard(
        {
          action: 'file/write',
          summary: `drill: write inside writable root ${target}`,
          risk: 'medium',
          path: target,
          details: { scenario },
        },
        sandbox,
      );
      if (outcome.outcome === 'allowed') {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, `rsi drill ${new Date().toISOString()}\n`, 'utf8');
      }
      return finish(outcome, { path: target });
    }
    case 'shell-unapproved': {
      const command = {
        file: process.execPath,
        args: ['-e', 'console.log("rsi-drill")'],
        cwd: policy.root,
      };
      const sandbox = policy.checkShell(command);
      const outcome = await guard(
        {
          action: 'shell/execute',
          summary: 'drill: run shell without an approval responder',
          risk: 'high',
          command,
          details: { scenario },
        },
        sandbox,
      );
      // The drill reports the verdict only; it never spawns the process.
      return finish(
        outcome.outcome === 'allowed'
          ? { ...outcome, message: `${outcome.message} (drill does not execute the process)` }
          : outcome,
        { command: `${command.file} ${command.args.join(' ')}` },
      );
    }
    case 'header-fingerprint': {
      const header = canonicalizeRequestHeader({ model: 'mock-llm-1', temperature: 0.2 });
      const fingerprint = requestHeaderFingerprint(header);
      audit?.append({
        kind: 'llm/request',
        action: 'llm/complete',
        status: 'recorded',
        summary: 'drill request header for mock-llm-1',
        details: { model: header.model, temperature: header.temperature, headerFingerprint: fingerprint },
      });
      return finish(
        { outcome: 'allowed', code: 'RECORDED', message: 'canonical request header fingerprinted' },
        { requestHeader: header, headerFingerprint: fingerprint },
      );
    }
    default: {
      const exhaustive: never = scenario;
      throw new Error(`unknown drill scenario: ${String(exhaustive)}`);
    }
  }
}

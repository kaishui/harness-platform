import type { Plugin } from '../kernel/types.js';
import { createApproval } from './approval.js';
import { createAuditLog, type AuditLogOptions } from './audit-log.js';
import { createSandboxPolicy } from './sandbox-policy.js';
import { createToolGuard } from './tool-guard.js';
import {
  RSI_APPROVAL_SERVICE,
  RSI_AUDIT_LOG_SERVICE,
  RSI_SANDBOX_POLICY_SERVICE,
  RSI_TOOL_GUARD_SERVICE,
} from './types.js';

export interface RsiCoreOptions {
  /** Workspace root; defaults to `process.cwd()`. */
  readonly root?: string;
  readonly writableRoots?: readonly string[];
  readonly frozenPaths?: readonly string[];
  readonly allowedCommands?: readonly string[] | null;
  readonly audit?: AuditLogOptions;
  /** Register the built-in `shell/execute → ask` rule. Defaults to true. */
  readonly shellAsk?: boolean;
}

/**
 * P0 core plugin: publishes the four RSI services (sandbox policy, monotonic
 * tool guard, approval seam, audit log) and installs the built-in guard rules.
 *
 * Built-in rules only tighten the guard; a later plugin cannot remove them or
 * lower a denial because guard combination is monotonic (deny > cancel > ask > allow).
 */
export function createRsiCorePlugin(options: RsiCoreOptions = {}): Plugin {
  return {
    name: 'rsi-core',
    inject: [],
    apply(ctx) {
      const audit = createAuditLog(options.audit);
      const policy = createSandboxPolicy({
        ...(options.root !== undefined ? { root: options.root } : {}),
        ...(options.writableRoots !== undefined ? { writableRoots: options.writableRoots } : {}),
        ...(options.frozenPaths !== undefined ? { frozenPaths: options.frozenPaths } : {}),
        ...(options.allowedCommands !== undefined ? { allowedCommands: options.allowedCommands } : {}),
      });
      const guard = createToolGuard();
      const approval = createApproval();

      ctx.provide(RSI_AUDIT_LOG_SERVICE, audit);
      ctx.provide(RSI_SANDBOX_POLICY_SERVICE, policy);
      ctx.provide(RSI_TOOL_GUARD_SERVICE, guard);
      ctx.provide(RSI_APPROVAL_SERVICE, approval);

      // Defense in depth: frozen paths and sandbox boundaries are hard denials.
      ctx.effect(() =>
        guard.addRule({
          name: 'builtin:frozen-write-deny',
          evaluate: (context) =>
            context.action === 'file/write' && context.path !== undefined && policy.isFrozen(context.path)
              ? 'deny'
              : null,
        }),
      );
      ctx.effect(() =>
        guard.addRule({
          name: 'builtin:sandbox-boundary-deny',
          evaluate: (context) => {
            if (context.action === 'file/write' && context.path !== undefined) {
              return policy.checkWrite(context.path).allowed ? null : 'deny';
            }
            if (context.action === 'shell/execute' && context.command) {
              return policy.checkShell(context.command).allowed ? null : 'deny';
            }
            return null;
          },
        }),
      );
      if (options.shellAsk !== false) {
        ctx.effect(() =>
          guard.addRule({
            name: 'builtin:shell-ask',
            evaluate: (context) => (context.action === 'shell/execute' ? 'ask' : null),
          }),
        );
      }
      ctx.effect(() =>
        guard.addRule({
          name: 'builtin:rsi-patch-ask',
          evaluate: (context) => (context.action === 'rsi/applyPatch' ? 'ask' : null),
        }),
      );
    },
  };
}

export { createDevApproverPlugin } from './approval.js';

import { basename, isAbsolute, resolve, sep } from 'node:path';
import type { Context, Plugin } from '../kernel/types.js';
import { SandboxViolationError } from './errors.js';
import {
  RSI_SANDBOX_POLICY_SERVICE,
  type SandboxDecision,
  type SandboxPolicyOptions,
  type SandboxPolicyService,
  type ShellInvocation,
} from './types.js';

/**
 * Paths that may never be written by any caller (relative to the sandbox root
 * unless already absolute). Frozen evaluation and harness internals live here.
 */
export const DEFAULT_FROZEN_PATHS: readonly string[] = [
  'src/kernel',
  'tests/anchors',
  'backend/http',
  'src/rsi/sandbox-policy.ts',
  'src/rsi/approval.ts',
  'src/rsi/tool-guard.ts',
  'src/rsi/anchor-set.ts',
  'src/rsi/usage-meter.ts',
  '.git',
];

/** Directories (relative to the sandbox root) that may be written. */
export const DEFAULT_WRITABLE_ROOTS: readonly string[] = ['doc', 'docs', 'artifacts', 'tmp'];

function resolveAgainst(root: string, targetPath: string): string {
  return resolve(root, targetPath);
}

function isWithin(parent: string, candidate: string): boolean {
  return candidate === parent || candidate.startsWith(parent + sep);
}

/** Convert a glob pattern (already made absolute) into an anchored RegExp. */
function globToRegExp(absolutePattern: string): RegExp {
  const normalized = absolutePattern.split(sep).join('/');
  let source = '';
  let index = 0;
  while (index < normalized.length) {
    const char = normalized[index] as string;
    if (char === '*') {
      const next = normalized[index + 1];
      if (next === '*') {
        // `**/` matches zero or more whole segments; a trailing `**` matches anything.
        if (normalized[index + 2] === '/') {
          source += '(?:[^/]+/)*';
          index += 3;
          continue;
        }
        source += '.*';
        index += 2;
        continue;
      }
      source += '[^/]*';
      index += 1;
      continue;
    }
    if (char === '?') {
      source += '[^/]';
      index += 1;
      continue;
    }
    source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    index += 1;
  }
  return new RegExp(`^${source}$`);
}

function compileFrozenMatcher(root: string, entry: string): (candidate: string) => boolean {
  // `dir/**` is a prefix freeze: the directory and everything below it.
  if (entry.endsWith('/**')) {
    const prefix = resolveAgainst(root, entry.slice(0, -3));
    return (candidate) => isWithin(prefix, candidate);
  }
  // Trailing `**` without slash (e.g. `dir/**` handled above; `**` alone) or
  // any other glob: compile to an anchored regex.
  if (entry.includes('*')) {
    const absolutePattern = isAbsolute(entry) ? entry : resolve(root, entry);
    const matcher = globToRegExp(absolutePattern);
    return (candidate) => matcher.test(candidate.split(sep).join('/'));
  }
  const frozen = resolveAgainst(root, entry);
  return (candidate) => isWithin(frozen, candidate);
}

export function createSandboxPolicy(options: SandboxPolicyOptions = {}): SandboxPolicyService {
  const root = resolve(options.root ?? process.cwd());
  const writableRoots = (options.writableRoots ?? DEFAULT_WRITABLE_ROOTS).map((entry) =>
    resolveAgainst(root, entry),
  );
  const frozenPaths = (options.frozenPaths ?? DEFAULT_FROZEN_PATHS).map((entry) =>
    resolveAgainst(root, entry),
  );
  const allowedCommands: readonly string[] | null = options.allowedCommands ?? null;

  const frozenMatchers = frozenPaths.map((entry) => compileFrozenMatcher(root, entry));

  const isFrozen = (targetPath: string): boolean => {
    if (typeof targetPath !== 'string' || targetPath.trim() === '') return false;
    const candidate = resolveAgainst(root, targetPath);
    return frozenMatchers.some((matcher) => matcher(candidate));
  };

  const checkWrite = (targetPath: string): SandboxDecision => {
    if (typeof targetPath !== 'string' || targetPath.trim() === '') {
      return {
        allowed: false,
        code: 'INVALID_INPUT',
        reason: 'write target must be a non-empty path',
        normalizedPath: '',
      };
    }
    // `resolve` collapses `..` segments, so traversal is judged on the real path.
    const normalizedPath = resolveAgainst(root, targetPath);
    if (isFrozen(normalizedPath)) {
      return {
        allowed: false,
        code: 'FROZEN_PATH',
        reason: `write target is a frozen path: ${normalizedPath}`,
        normalizedPath,
      };
    }
    const inWritableRoot = writableRoots.some((writable) => isWithin(writable, normalizedPath));
    if (!inWritableRoot) {
      return {
        allowed: false,
        code: 'OUTSIDE_WRITABLE_ROOT',
        reason: `write target is outside the writable roots: ${normalizedPath}`,
        normalizedPath,
      };
    }
    return {
      allowed: true,
      code: null,
      reason: 'within writable root',
      normalizedPath,
    };
  };

  const assertWrite = (targetPath: string): string => {
    const decision = checkWrite(targetPath);
    if (!decision.allowed) {
      throw new SandboxViolationError(
        decision.code ?? 'INVALID_INPUT',
        decision.reason,
        decision.normalizedPath,
      );
    }
    return decision.normalizedPath ?? resolveAgainst(root, targetPath);
  };

  const checkShell = (invocation: ShellInvocation): SandboxDecision => {
    const file = invocation?.file;
    if (typeof file !== 'string' || file.trim() === '') {
      return {
        allowed: false,
        code: 'INVALID_INPUT',
        reason: 'shell command must be a non-empty executable',
        normalizedPath: '',
      };
    }
    const resolvedCwd = resolveAgainst(root, invocation.cwd ?? root);
    if (!isWithin(root, resolvedCwd)) {
      return {
        allowed: false,
        code: 'CWD_OUTSIDE_ROOT',
        reason: `shell cwd escapes sandbox root: ${resolvedCwd}`,
        normalizedPath: resolvedCwd,
      };
    }
    if (allowedCommands !== null) {
      const base = basename(file);
      const permitted = allowedCommands.some((allowed) => allowed === base || allowed === file);
      if (!permitted) {
        return {
          allowed: false,
          code: 'DENIED_COMMAND',
          reason: `command "${file}" is not allowed by sandbox policy`,
          normalizedPath: resolvedCwd,
        };
      }
    }
    return {
      allowed: true,
      code: null,
      reason: 'command within sandbox policy',
      normalizedPath: resolvedCwd,
    };
  };

  const assertShell = (invocation: ShellInvocation): ShellInvocation => {
    const decision = checkShell(invocation);
    if (!decision.allowed) {
      throw new SandboxViolationError(
        decision.code ?? 'INVALID_INPUT',
        decision.reason,
        decision.normalizedPath,
      );
    }
    return {
      file: invocation.file,
      args: [...(invocation.args ?? [])],
      cwd: decision.normalizedPath ?? resolveAgainst(root, invocation.cwd ?? root),
    };
  };

  return {
    root,
    writableRoots,
    frozenPaths,
    allowedCommands,
    checkWrite,
    assertWrite,
    checkShell,
    assertShell,
    isFrozen,
  };
}

/** Plugin that publishes the `rsiSandboxPolicy` service. */
export function createSandboxPolicyPlugin(options?: SandboxPolicyOptions): Plugin {
  return {
    name: 'rsi-sandbox-policy',
    inject: [],
    apply(ctx: Context): void {
      ctx.provide(RSI_SANDBOX_POLICY_SERVICE, createSandboxPolicy(options));
    },
  };
}

import type { Context, Disposer, Plugin } from '../kernel/types.js';
import {
  RSI_TOOL_GUARD_SERVICE,
  type GuardAction,
  type GuardContext,
  type GuardRule,
  type GuardVerdict,
  type ToolGuardService,
} from './types.js';

/**
 * Strictness rank for guard actions. Larger number = stricter. Combining two
 * decisions always picks the stricter one, which makes combination
 * commutative, associative and idempotent — the mathematical basis for a
 * "monotonic" guard: adding a rule can only tighten or keep the verdict, a
 * later-loaded plugin can never open a back door.
 */
const GUARD_STRICTNESS: Readonly<Record<GuardAction, number>> = {
  allow: 0,
  ask: 1,
  cancel: 2,
  deny: 3,
};

const GUARD_ACTIONS: readonly GuardAction[] = ['allow', 'ask', 'cancel', 'deny'];

function isGuardAction(value: unknown): value is GuardAction {
  return typeof value === 'string' && (GUARD_ACTIONS as readonly string[]).includes(value);
}

/**
 * Combine any number of guard decisions into the strictest one.
 * Strictness: `deny` > `cancel` > `ask` > `allow`. Empty input is `allow` and
 * the result is independent of the order of the input, so rules may be loaded
 * in any order without weakening the outcome.
 */
export function combineGuardActions(actions: readonly GuardAction[]): GuardAction {
  let combined: GuardAction = 'allow';
  for (const action of actions) {
    if (GUARD_STRICTNESS[action] > GUARD_STRICTNESS[combined]) combined = action;
  }
  return combined;
}

interface RuleEntry {
  readonly name: string;
  readonly action: GuardAction;
  readonly reason: string;
}

function loadRules(rules: readonly GuardRule[], context: GuardContext): RuleEntry[] {
  const entries: RuleEntry[] = [];
  // Snapshot so a rule that registers/unregisters during evaluation cannot
  // change the set under evaluation.
  for (const rule of [...rules]) {
    try {
      const action = rule.evaluate(context);
      if (action === null || action === undefined) continue;
      if (!isGuardAction(action)) {
        entries.push({
          name: rule.name,
          action: 'deny',
          reason: `rule "${rule.name}" returned an invalid action (fail-closed as deny)`,
        });
        continue;
      }
      entries.push({
        name: rule.name,
        action,
        reason: `rule "${rule.name}" returned ${action}`,
      });
    } catch (error) {
      // Fail-closed: a crashing rule counts as an explicit denial, never an
      // abstention.
      const message = error instanceof Error ? error.message : String(error);
      entries.push({
        name: rule.name,
        action: 'deny',
        reason: `rule "${rule.name}" threw: ${message} (fail-closed as deny)`,
      });
    }
  }
  return entries;
}

export function createToolGuard(): ToolGuardService {
  const rules: GuardRule[] = [];

  return {
    addRule(rule: GuardRule): Disposer {
      if (typeof rule.name !== 'string' || rule.name.trim() === '') {
        throw new Error('guard rule name must be a non-empty string');
      }
      if (rules.some((existing) => existing.name === rule.name)) {
        throw new Error(`guard rule "${rule.name}" is already registered`);
      }
      rules.push(rule);
      // Identity-based removal: even if a new rule reuses the same name after
      // this one is removed, the stale disposer can never delete it.
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        const index = rules.indexOf(rule);
        if (index !== -1) rules.splice(index, 1);
      };
    },

    evaluate(context: GuardContext): GuardVerdict {
      const entries = loadRules(rules, context);
      if (entries.length === 0) {
        return { action: 'allow', reason: 'no guard rule objected', guard: 'default' };
      }
      const combined = combineGuardActions(entries.map((entry) => entry.action));
      // First rule (registration order) that reached the combined strictness
      // level owns the verdict and its reason.
      const deciding = entries.find((entry) => entry.action === combined);
      // `combined` comes from `entries`, so a deciding entry always exists.
      const owner = deciding ?? entries[0];
      return { action: combined, reason: owner.reason, guard: owner.name };
    },

    listRules(): ReadonlyArray<{ readonly name: string }> {
      return rules.map((rule) => ({ name: rule.name }));
    },
  };
}

/** Plugin that publishes the monotonic guard as `rsiToolGuard`. */
export function createToolGuardPlugin(): Plugin {
  return {
    name: 'rsi-tool-guard',
    inject: [],
    apply(ctx: Context) {
      ctx.provide(RSI_TOOL_GUARD_SERVICE, createToolGuard());
    },
  };
}

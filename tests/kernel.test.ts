import { describe, expect, it } from 'vitest';
import { createContext } from '../src/kernel/context.js';
import { createHost } from '../src/kernel/plugin-host.js';
import type { Context } from '../src/kernel/types.js';

describe('effect', () => {
  it('unwinds disposers in reverse order on reset', () => {
    const scope = createContext('root');
    const order: string[] = [];
    scope.effect(() => () => order.push('first'));
    scope.effect(() => () => order.push('second'));
    scope.effect(() => () => order.push('third'));
    scope.reset();
    expect(order).toEqual(['third', 'second', 'first']);
  });

  it('nests a registration made through effect, so reset tears it down first', () => {
    const scope = createContext('root');
    const order: string[] = [];
    scope.effect(() => {
      order.push('outer');
      return () => order.push('outer-dispose');
    });
    scope.effect(() => {
      order.push('inner');
      return () => order.push('inner-dispose');
    });
    scope.reset();
    expect(order).toEqual(['outer', 'inner', 'inner-dispose', 'outer-dispose']);
  });

  it('does not run a disposer twice when called manually and then reset', () => {
    const scope = createContext('root');
    let count = 0;
    const dispose = scope.effect(() => () => count++);
    dispose();
    scope.reset();
    expect(count).toBe(1);
  });
});

describe('provide / get / inject', () => {
  it('activate when dependencies are ready, deactivate on removal, reactivate on restore', () => {
    const scope = createContext('root');
    const events: string[] = [];
    scope.inject(['config'], (config) => {
      events.push(`active:${(config as { region: string }).region}`);
      return () => events.push('inactive');
    });
    expect(events).toEqual([]);

    const dispose = scope.provide('config', { region: 'cn-north' });
    expect(events).toEqual(['active:cn-north']);

    dispose();
    expect(events).toEqual(['active:cn-north', 'inactive']);

    scope.provide('config', { region: 'cn-south' });
    expect(events).toEqual(['active:cn-north', 'inactive', 'active:cn-south']);
  });

  it('waits for all dependencies before activating', () => {
    const scope = createContext('root');
    const seen: string[] = [];
    scope.inject(['a', 'b'], (a, b) => {
      seen.push(`${(a as { v: string }).v}-${(b as { v: string }).v}`);
      return () => seen.pop();
    });
    scope.provide('a', { v: 'A' });
    expect(seen).toEqual([]);
    scope.provide('b', { v: 'B' });
    expect(seen).toEqual(['A-B']);
  });

  it('get throws for an unknown service and tryGet returns undefined', () => {
    const scope = createContext('root');
    expect(scope.tryGet('missing')).toBeUndefined();
    expect(() => scope.get('missing')).toThrow(/not available/);
  });
});

describe('isolate', () => {
  it('child provide/get prefers the child scope and never mutates the parent', () => {
    const parent = createContext('parent');
    parent.provide('settings', { theme: 'parent' });
    const child = parent.isolate('child');

    // Inherited before the child provides its own value.
    expect(child.get<{ theme: string }>('settings').theme).toBe('parent');

    child.provide('settings', { theme: 'child' });
    child.provide('childOnly', { ok: true });

    expect(child.get<{ theme: string }>('settings').theme).toBe('child');
    expect(parent.get<{ theme: string }>('settings').theme).toBe('parent');
    expect(parent.tryGet('childOnly')).toBeUndefined();
    expect(child.tryGet('childOnly')).toEqual({ ok: true });
  });

  it('child disposal does not affect the parent scope', () => {
    const parent = createContext('parent');
    parent.provide('svc', 1);
    const child = parent.isolate('child');
    child.provide('svc', 2);
    child.dispose();
    expect(parent.get('svc')).toBe(1);
    expect(child.tryGet('svc')).toBe(1);
  });
});

describe('plugin host', () => {
  it('runs apply when dependencies resolve, rolls back when the provider unloads, reruns when it returns', () => {
    const host = createHost();
    const log: string[] = [];

    host.load({
      name: 'provider',
      apply(ctx: Context) {
        ctx.provide('config', { value: 1 });
      },
    });
    host.load({
      name: 'consumer',
      inject: ['config'],
      apply(ctx: Context) {
        log.push('apply');
        ctx.inject(['config'], (config) => {
          log.push(`active:${(config as { value: number }).value}`);
          return () => log.push('inactive');
        });
        return () => log.push('unloaded');
      },
    });

    expect(host.states().map((state) => [state.name, state.status])).toEqual([
      ['provider', 'active'],
      ['consumer', 'active'],
    ]);
    expect(log).toEqual(['apply', 'active:1']);

    host.unload('provider');
    expect(host.states()).toEqual([{ name: 'consumer', status: 'pending', missing: ['config'] }]);
    expect(log).toContain('inactive');
    expect(host.context.tryGet('config')).toBeUndefined();

    host.load({
      name: 'provider',
      apply(ctx: Context) {
        ctx.provide('config', { value: 2 });
      },
    });
    expect(host.states().find((state) => state.name === 'consumer')).toEqual({
      name: 'consumer',
      status: 'active',
      missing: [],
    });
    expect(log).toContain('active:2');
  });

  it('waits while dependencies are missing and reports them', () => {
    const host = createHost();
    let applied = false;
    host.load({
      name: 'late-consumer',
      inject: ['missing'],
      apply() {
        applied = true;
      },
    });
    expect(applied).toBe(false);
    expect(host.states()[0]).toEqual({ name: 'late-consumer', status: 'pending', missing: ['missing'] });
  });

  it('unloading a plugin removes every service it provided', () => {
    const host = createHost();
    host.load({
      name: 'clock',
      apply(ctx) {
        ctx.provide('clock', { now: () => 0 });
      },
    });
    expect(host.context.tryGet('clock')).toBeDefined();
    host.unload('clock');
    expect(host.context.tryGet('clock')).toBeUndefined();
  });
});

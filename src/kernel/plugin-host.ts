import { createContext, type ContextImpl } from './context.js';
import type { Context, Disposer, Plugin, PluginHost, PluginState } from './types.js';

interface Fiber {
  readonly plugin: Plugin;
  /** Detached scope owned by this plugin instance. */
  readonly scope: ContextImpl;
  /** Facade handed to `apply`: writes go to `scope`, reads resolve the host. */
  readonly ctx: Context;
  status: 'pending' | 'active' | 'disposed';
  missing: string[];
}

const NO_DEPS: readonly string[] = [];

interface PublishedService {
  readonly owner: string;
  readonly value: unknown;
}

/**
 * Plugin host and fiber lifecycle manager.
 *
 * A loaded plugin becomes a `Fiber` with a detached scope. `apply` runs once
 * every `inject` dependency resolves: a name is available when some active
 * fiber published it or the host context already has it.
 *
 * If a dependency disappears the fiber is rolled back: its scope resets
 * (effects undone in reverse order) and every service it published is removed
 * from the host, which cascades to dependents. When the dependency returns the
 * fiber's `apply` runs again on a fresh scope.
 */
export class PluginHostImpl implements PluginHost {
  readonly context: ContextImpl;
  private readonly fibers = new Map<string, Fiber>();
  private readonly listeners = new Set<(states: readonly PluginState[]) => void>();
  private readonly published = new Map<string, PublishedService>();
  private evaluating = false;

  constructor(root?: ContextImpl) {
    this.context = root ?? createContext('root');
  }

  load(plugin: Plugin | Plugin[]): void {
    for (const item of Array.isArray(plugin) ? plugin : [plugin]) this.loadOne(item);
  }

  unload(name: string): void {
    const fiber = this.fibers.get(name);
    if (!fiber) return;
    fiber.status = 'disposed';
    fiber.scope.dispose();
    this.fibers.delete(name);
    this.removePublished(name);
    this.evaluate();
  }

  /** Remove host publications owned by `owner` (after its scope has unwound). */
  private removePublished(owner: string): void {
    for (const [name, entry] of [...this.published]) {
      if (entry.owner !== owner) continue;
      this.published.delete(name);
      this.context.removeService(name);
    }
  }

  states(): PluginState[] {
    return [...this.fibers.values()].map((fiber) => ({
      name: fiber.plugin.name,
      status: fiber.status === 'active' ? 'active' : 'pending',
      missing: [...fiber.missing],
    }));
  }

  onStateChange(listener: (states: readonly PluginState[]) => void): Disposer {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    for (const name of [...this.fibers.keys()]) this.unload(name);
    this.listeners.clear();
    this.context.dispose();
  }

  private loadOne(plugin: Plugin): void {
    if (this.fibers.has(plugin.name)) {
      throw new Error(`Plugin "${plugin.name}" is already loaded`);
    }
    const scope = this.context.createDetached(`plugin:${plugin.name}`);
    const fiber: Fiber = {
      plugin,
      scope,
      ctx: this.createFacade(plugin.name, scope),
      status: 'pending',
      missing: [],
    };
    this.fibers.set(plugin.name, fiber);
    this.evaluate();
  }

  private createFacade(pluginName: string, scope: ContextImpl): Context {
    const host = this;
    return {
      get name(): string {
        return scope.name;
      },
      effect: (fn) => scope.effect(fn),
      provide: (name, service) => host.provideFor(pluginName, scope, name, service),
      get: (name) => host.context.get(name),
      tryGet: (name) => host.context.tryGet(name),
      inject: (names, callback) => scope.inject(names, callback),
      isolate: (name) => scope.isolate(name),
      reset: () => {
        scope.reset();
      },
      dispose: () => {
        scope.dispose();
      },
    };
  }

  /** Register a service on the fiber scope and publish it on the host. */
  private provideFor(pluginName: string, scope: ContextImpl, name: string, service: unknown): Disposer {
    const own = scope.provide(name, service);
    this.published.set(name, { owner: pluginName, value: service });
    // Publish on the host context so `host.context.get(name)` works, but the
    // authoritative availability check is `this.published`.
    const mirror = this.context.provide(name, service);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      own();
      mirror();
      const entry = this.published.get(name);
      if (entry && entry.owner === pluginName && entry.value === service) {
        this.published.delete(name);
      }
    };
  }

  private evaluate(): void {
    if (this.evaluating) return;
    this.evaluating = true;
    try {
      // Repeat until a full pass changes nothing, so a plugin publishing a
      // service can unblock dependent plugins in the same evaluation.
      for (let pass = 0; pass < 100; pass++) {
        let progressed = false;
        for (const fiber of [...this.fibers.values()]) {
          if (fiber.status === 'disposed') continue;
          const deps = fiber.plugin.inject ?? NO_DEPS;
          const missing = deps.filter((dep) => !this.published.has(dep));
          fiber.missing = missing;
          if (missing.length > 0) {
            if (fiber.status === 'active') {
              this.rollback(fiber);
              progressed = true;
            }
          } else if (fiber.status === 'pending') {
            this.activate(fiber);
            progressed = true;
          }
        }
        if (!progressed) break;
      }
    } finally {
      this.evaluating = false;
    }
    this.notify();
  }

  private notify(): void {
    const snapshot = this.states();
    for (const listener of [...this.listeners]) listener(snapshot);
  }

  private activate(fiber: Fiber): void {
    fiber.status = 'active';
    try {
      const disposer = fiber.plugin.apply(fiber.ctx);
      if (typeof disposer === 'function') {
        fiber.scope.effect(() => disposer);
      }
    } catch (error) {
      this.dropFiberServices(fiber);
      fiber.status = 'pending';
      throw error;
    }
  }

  private rollback(fiber: Fiber): void {
    if (fiber.status !== 'active') return;
    fiber.status = 'pending';
    this.dropFiberServices(fiber);
  }

  /** Undo a fiber's registrations and remove everything it published. */
  private dropFiberServices(fiber: Fiber): void {
    fiber.scope.reset();
    for (const [name, entry] of [...this.published]) {
      if (entry.owner !== fiber.plugin.name) continue;
      this.published.delete(name);
      this.context.removeService(name);
    }
  }
}

export function createHost(root?: ContextImpl): PluginHostImpl {
  return new PluginHostImpl(root);
}

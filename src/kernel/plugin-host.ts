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

interface Mirror {
  readonly owner: string;
  readonly dispose: Disposer;
}

/**
 * Plugin host and fiber lifecycle manager.
 *
 * A loaded plugin becomes a `Fiber` with a detached scope. `apply` runs when
 * every `inject` dependency resolves on the host context. If a dependency
 * disappears, the fiber scope is reset (all effects undone in reverse order)
 * and the fiber becomes pending; when the dependency returns, `apply` runs
 * again on a fresh scope. Services a plugin provides are mirrored onto the
 * host context for the lifetime of the activation.
 */
export class PluginHostImpl implements PluginHost {
  readonly context: ContextImpl;
  private readonly fibers = new Map<string, Fiber>();
  private readonly listeners = new Set<(states: readonly PluginState[]) => void>();
  private readonly mirrors = new Map<string, Mirror>();
  private evaluating = false;

  constructor(root?: ContextImpl) {
    this.context = root ?? createContext('root');
    this.context.onChange(() => this.evaluate());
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
    this.dropMirrors(name);
    this.evaluate();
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
      provide: (name, service) => host.provideMirrored(pluginName, scope, name, service),
      get: (name) => host.context.get(name),
      tryGet: ((name: string) => {
        const value = scope.resolveInHost(name);
        return value === undefined ? host.context.tryGet(name) : value;
      }) as Context['tryGet'],
      inject: (names, callback) => scope.inject(names, callback),
      isolate: (name) => scope.isolate(name),
      reset: () => scope.reset(),
      dispose: () => scope.dispose(),
    };
  }

  private provideMirrored(
    pluginName: string,
    scope: ContextImpl,
    name: string,
    service: unknown,
  ): Disposer {
    const own = scope.provide(name, service);
    const mirror = this.context.provide(name, service);
    this.mirrors.set(name, { owner: pluginName, dispose: mirror });
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      own();
      mirror();
      if (this.mirrors.get(name)?.dispose === mirror) this.mirrors.delete(name);
      this.evaluate();
    };
  }

  private evaluate(): void {
    if (this.evaluating) return;
    this.evaluating = true;
    try {
      for (let pass = 0; pass < 100; pass++) {
        let progressed = false;
        for (const fiber of [...this.fibers.values()]) {
          if (fiber.status === 'disposed') continue;
          const deps = fiber.plugin.inject ?? NO_DEPS;
          const missing = deps.filter((dep) => this.resolveFor(dep) === undefined);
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

  /** Resolve a dependency name on the host, skipping the fibers' private scopes. */
  private resolveFor(name: string): unknown {
    for (const fiber of this.fibers.values()) {
      if (fiber.status !== 'active') continue;
      const own = fiber.scope.resolveInScope(name);
      if (own !== undefined) return own;
    }
    return this.context.tryGet(name);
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
      fiber.scope.reset();
      this.dropMirrors(fiber.plugin.name);
      fiber.status = 'pending';
      throw error;
    }
  }

  private rollback(fiber: Fiber): void {
    if (fiber.status !== 'active') return;
    fiber.status = 'pending';
    fiber.scope.reset();
    this.dropMirrors(fiber.plugin.name);
  }

  private dropMirrors(owner: string): void {
    for (const [name, entry] of [...this.mirrors]) {
      if (entry.owner !== owner) continue;
      this.mirrors.delete(name);
      entry.dispose();
    }
  }
}

export function createHost(root?: ContextImpl): PluginHostImpl {
  return new PluginHostImpl(root);
}

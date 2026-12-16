/**
 * Kernel contracts: disposers, contexts, plugins and plugin hosts.
 * The kernel has no knowledge of executors, workflows, or HTTP.
 */
export type Disposer = () => void;

export type ServiceName = string;

/** Callback invoked with resolved dependency values, in declared order. */
export type InjectCallback = (...services: unknown[]) => void | Disposer | Promise<void | Disposer>;

/**
 * A Context is a scope that owns registrations and resolves services.
 *
 * - `effect` registers a reversible side effect on this scope's stack.
 * - `provide` publishes a service from this scope; the returned disposer
 *   removes it.
 * - `get` / `tryGet` resolve from this scope first, then from parent scopes.
 * - `inject` runs `callback` whenever every named service resolves, and runs
 *   the disposer returned by `callback` as soon as any dependency disappears.
 *   Once all dependencies return, `callback` runs again.
 * - `isolate` creates a child scope. The child can read its parent's services
 *   and shadow them with its own `provide`; the parent never sees the child's
 *   services.
 */
export interface Context {
  readonly name: string;
  /** Register a reversible side effect. Disposers run in reverse order. */
  effect(fn: () => Disposer): Disposer;
  /** Register a service in this scope and return its disposer. */
  provide<V>(name: ServiceName, service: V): Disposer;
  /** Read a service visible from this scope; throws when unavailable. */
  get<V = unknown>(name: ServiceName): V;
  /** Read a service visible from this scope; undefined when unavailable. */
  tryGet<V = unknown>(name: ServiceName): V | undefined;
  /** Run `callback` while all named services resolve. */
  inject(names: readonly string[], callback: InjectCallback): Disposer;
  /** Create a child scope whose registrations do not affect the parent. */
  isolate(name?: string): Context;
  /** Undo every effect on this scope in reverse order. */
  reset(): void;
  /** Reset this scope and dispose it permanently. */
  dispose(): void;
}

export interface Plugin {
  readonly name: string;
  readonly inject?: readonly string[];
  apply(ctx: Context): void | Disposer | Promise<void | Disposer>;
}

export interface PluginState {
  readonly name: string;
  readonly status: 'pending' | 'active';
  readonly missing: readonly string[];
}

export interface PluginHost {
  readonly context: Context;
  load(plugin: Plugin | Plugin[]): void;
  unload(name: string): void;
  states(): PluginState[];
  onStateChange(listener: (states: readonly PluginState[]) => void): Disposer;
  dispose(): void;
}

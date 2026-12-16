import type { Context, Disposer, InjectCallback, ServiceName } from './types.js';

interface EffectEntry {
  fn: Disposer;
  done: boolean;
}

interface ConsumerRecord {
  readonly names: readonly string[];
  readonly callback: InjectCallback;
  active: boolean;
  running: boolean;
  generation: number;
  disposer: Disposer | undefined;
}

interface ScopeNode {
  readonly services: Map<ServiceName, unknown>;
  readonly consumers: Set<ConsumerRecord>;
  readonly children: Set<ContextImpl>;
  readonly listeners: Set<() => void>;
  disposed: boolean;
}

let nextScopeId = 1;

function isThenable(value: unknown): value is Promise<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * Scope implementation. `provide`, `inject` and explicit `effect` calls are
 * kept on one effect stack, so `reset()` unwinds them in reverse order.
 *
 * Service lookup walks from this scope up through its parents; the nearest
 * scope holding the service wins. A detached scope (used by the plugin host
 * for isolated fibers) does not inherit any parent service. Any add/remove
 * of a service re-evaluates `inject` consumers across the whole tree.
 */
export class ContextImpl implements Context {
  readonly name: string;
  private readonly node: ScopeNode;
  private readonly parent: ContextImpl | undefined;
  private readonly detached: boolean;
  private readonly effects: EffectEntry[] = [];

  constructor(name?: string, parent?: ContextImpl, detached = false) {
    this.name = name ?? `scope-${nextScopeId++}`;
    this.parent = parent;
    this.detached = detached;
    this.node = {
      services: new Map(),
      consumers: new Set(),
      children: new Set(),
      listeners: new Set(),
      disposed: false,
    };
    parent?.node.children.add(this);
  }

  effect(fn: () => Disposer): Disposer {
    this.assertUsable();
    // Run first, push second: anything `fn` registers lands below this entry,
    // so reverse-order unwinding tears the inner registration down before the
    // outer disposer runs.
    const disposer = fn();
    const entry: EffectEntry = { fn: disposer, done: false };
    this.effects.push(entry);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      const index = this.effects.indexOf(entry);
      if (index >= 0) this.effects.splice(index, 1);
      if (entry.done) return;
      entry.done = true;
      disposer();
    };
  }

  provide<V>(name: ServiceName, service: V): Disposer {
    this.assertUsable();
    this.node.services.set(name, service);
    const entry: EffectEntry = {
      fn: () => {
        if (this.node.services.get(name) === service) this.node.services.delete(name);
      },
      done: false,
    };
    this.effects.push(entry);
    this.notify();
    return () => {
      if (entry.done) return;
      entry.done = true;
      const index = this.effects.indexOf(entry);
      if (index >= 0) this.effects.splice(index, 1);
      if (this.node.services.get(name) === service) this.node.services.delete(name);
      this.notify();
    };
  }

  get<V = unknown>(name: ServiceName): V {
    const owner = this.lookup(name);
    if (!owner) throw new Error(`Service "${name}" is not available in scope "${this.name}"`);
    return owner.get(name) as V;
  }

  tryGet<V = unknown>(name: ServiceName): V | undefined {
    const owner = this.lookup(name);
    return owner ? (owner.get(name) as V | undefined) : undefined;
  }

  inject(names: readonly string[], callback: InjectCallback): Disposer {
    this.assertUsable();
    const record: ConsumerRecord = {
      names: [...names],
      callback,
      active: false,
      running: false,
      generation: 0,
      disposer: undefined,
    };
    this.node.consumers.add(record);
    const entry: EffectEntry = { fn: () => this.dropConsumer(record), done: false };
    this.effects.push(entry);
    this.sync(record);
    return () => {
      if (entry.done) return;
      entry.done = true;
      const index = this.effects.indexOf(entry);
      if (index >= 0) this.effects.splice(index, 1);
      this.dropConsumer(record);
    };
  }

  isolate(name?: string): Context {
    this.assertUsable();
    return new ContextImpl(name ?? `${this.name}/child`, this, false);
  }

  reset(): void {
    if (this.node.disposed) return;
    for (const child of [...this.node.children]) child.dispose();
    for (const record of [...this.node.consumers]) this.dropConsumer(record);
    while (this.effects.length > 0) {
      const entry = this.effects.pop();
      if (entry && !entry.done) {
        entry.done = true;
        entry.fn();
      }
    }
    this.node.services.clear();
  }

  dispose(): void {
    if (this.node.disposed) return;
    this.reset();
    this.node.disposed = true;
    this.parent?.node.children.delete(this);
    this.notify();
  }

  /** Internal: subscribe to service changes in this scope's tree. */
  onChange(listener: () => void): Disposer {
    this.node.listeners.add(listener);
    return () => {
      this.node.listeners.delete(listener);
    };
  }

  /** Internal: create a detached child scope that inherits no parent services. */
  createDetached(name?: string): ContextImpl {
    this.assertUsable();
    return new ContextImpl(name ?? `${this.name}/detached`, this, true);
  }

  /** Internal: remove a service on this scope (used to roll back mirrors). */
  removeService(name: ServiceName): void {
    if (!this.node.services.has(name)) return;
    this.node.services.delete(name);
    this.notify();
  }

  private assertUsable(): void {
    if (this.node.disposed) throw new Error(`Scope "${this.name}" is disposed`);
  }

  private root(): ContextImpl {
    let scope: ContextImpl = this;
    while (scope.parent) scope = scope.parent;
    return scope;
  }

  private lookup(name: ServiceName, crossDetached = false): Map<ServiceName, unknown> | undefined {
    if (this.node.services.has(name)) return this.node.services;
    if (this.detached && !crossDetached) return undefined;
    return this.parent?.lookup(name, crossDetached);
  }

  /** Internal: lookup used by the plugin host facade to resolve dependencies. */
  resolveInHost(name: ServiceName): unknown | undefined {
    let scope: ContextImpl | undefined = this;
    while (scope) {
      if (scope.node.services.has(name)) return scope.node.services.get(name);
      scope = scope.parent;
    }
    return undefined;
  }

  /** Internal: a service registered directly on this scope. */
  resolveInScope(name: ServiceName): unknown | undefined {
    return this.node.services.has(name) ? this.node.services.get(name) : undefined;
  }

  private resolve(names: readonly string[], scope: ContextImpl): unknown[] | undefined {
    const values: unknown[] = [];
    for (const name of names) {
      // A consumer inside an isolated fiber may consume services published by
      // the host (mirrored services), but must not see unrelated parent state.
      const store = scope.lookup(name, scope.detached);
      if (!store || !store.has(name)) return undefined;
      values.push(store.get(name));
    }
    return values;
  }

  /** Re-evaluate every consumer in the tree and fire change listeners. */
  private notify(): void {
    const root = this.root();
    const visit = (scope: ContextImpl): void => {
      if (scope.node.disposed) return;
      for (const record of [...scope.node.consumers]) {
        if (record.running) continue;
        scope.sync(record);
      }
      for (const child of [...scope.node.children]) visit(child);
      for (const listener of [...scope.node.listeners]) listener();
    };
    visit(root);
  }

  private dropConsumer(record: ConsumerRecord): void {
    if (!this.node.consumers.delete(record)) return;
    this.deactivate(record, true);
  }

  private sync(record: ConsumerRecord): void {
    if (record.running || this.node.disposed) return;
    const values = this.resolve(record.names, this);
    if (!values) {
      this.deactivate(record, false);
      return;
    }
    if (record.active) return;
    const generation = ++record.generation;
    record.running = true;
    let result: void | Disposer | Promise<void | Disposer>;
    try {
      result = record.callback(...values);
    } catch (error) {
      record.running = false;
      throw error;
    }
    const finish = (disposer: Disposer | undefined): void => {
      record.running = false;
      if (
        generation !== record.generation ||
        this.node.disposed ||
        !this.resolve(record.names, this)
      ) {
        disposer?.();
        return;
      }
      record.disposer = disposer;
      record.active = true;
    };
    if (isThenable(result)) {
      result.then(
        (disposer) => finish(typeof disposer === 'function' ? disposer : undefined),
        (error: unknown) => {
          record.running = false;
          throw error;
        },
      );
    } else {
      finish(typeof result === 'function' ? result : undefined);
    }
  }

  private deactivate(record: ConsumerRecord, force: boolean): void {
    const wasActive = record.active;
    record.active = false;
    record.generation++;
    const disposer = record.disposer;
    record.disposer = undefined;
    if ((wasActive || force) && disposer) disposer();
  }
}

export function createContext(name?: string): ContextImpl {
  return new ContextImpl(name);
}

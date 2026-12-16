import type { Context, Disposer, Plugin } from '../kernel/types.js';
import type {
  Executor,
  ExecutorChangeListener,
  ExecutorInfo,
  ExecutorRegistryService,
} from './types.js';

export const EXECUTOR_REGISTRY_SERVICE = 'executorRegistry';

/**
 * Registry of executors keyed by node type.
 *
 * The registry itself owns no cleanup magic: callers wrap `register()` in
 * `ctx.effect`, so unloading the plugin that registered an executor removes
 * the type again.
 */
export class ExecutorRegistry implements ExecutorRegistryService {
  private readonly executors = new Map<string, Executor>();
  private readonly listeners = new Set<ExecutorChangeListener>();

  register(type: string, executor: Executor): Disposer {
    if (!type) throw new Error('Executor type must be a non-empty string');
    if (executor.type !== type) {
      throw new Error(`Executor type "${executor.type}" does not match registered key "${type}"`);
    }
    if (this.executors.has(type)) {
      throw new Error(`Executor type "${type}" is already registered`);
    }
    this.executors.set(type, executor);
    this.emit();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (this.executors.get(type) !== executor) return;
      this.executors.delete(type);
      this.emit();
    };
  }

  get(type: string): Executor | undefined {
    return this.executors.get(type);
  }

  list(): ExecutorInfo[] {
    return [...this.executors.values()].map((executor) => ({
      type: executor.type,
      failureContract: executor.failureContract,
    }));
  }

  onChange(listener: ExecutorChangeListener): Disposer {
    this.listeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

/** Plugin that publishes the `executorRegistry` service. */
export function createExecutorRegistryPlugin(): Plugin {
  return {
    name: 'executor-registry',
    inject: [],
    apply(ctx: Context): void {
      ctx.provide(EXECUTOR_REGISTRY_SERVICE, new ExecutorRegistry());
    },
  };
}

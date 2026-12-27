import { createHost, type PluginHostImpl } from '../kernel/plugin-host.js';
import { createExecutorRegistryPlugin, EXECUTOR_REGISTRY_SERVICE } from '../executor/registry.js';
import type { ExecutorRegistryService } from '../executor/types.js';
import { createWorkflowEnginePlugin } from '../workflow/engine.js';
import { createPipelineKernelPlugin, PipelineError } from '../pipeline/kernel.js';
import { PIPELINE_KERNEL_SERVICE, type PipelineKernelService } from '../pipeline/types.js';
import {
  createFinanceSourcePlugin,
  createFixtureSourceProvider,
  createFinanceIngestExecutorPlugin,
  FINANCE_SOURCE_SERVICE,
  type FinanceSourceProvider,
  type FinanceSourceRegistryService,
} from './ingest.js';
import { FIXTURE_DATASETS } from './fixture.js';
import { createFinanceValidateExecutorPlugin } from './validate.js';
import { createFinanceCalculateExecutorPlugin } from './calculate.js';
import { createFinanceRenderExecutorPlugin } from './render.js';
import { createFinanceWorkpaperExecutorPlugin } from './workpaper.js';
import { createFinanceResultExecutorPlugin } from './report-bundle.js';
import { buildFixedReportPipeline, FIXED_REPORT_PIPELINE_ID } from './pipeline.js';
import {
  createFinanceSchedulePlugin,
  SCHEDULE_SERVICE,
  type ScheduleService,
} from './schedule.js';

/**
 * Boot order for the everything-is-a-plugin kernel:
 *
 *  1. services first — executor registry, workflow engine, pipeline kernel,
 *     finance source registry, schedule;
 *  2. then executor plugins, each `inject: [executorRegistry]` so the host
 *     activates them once the registry is published;
 *  3. finally the pipeline definition (configuration data) and the schedule.
 *
 * Loading order inside one programmatic `load()` call does not matter because
 * the host re-evaluates dependencies until nothing is pending — but keeping
 * this order explicit makes the dependency graph obvious to a reader.
 */
export interface FinanceReportHostOptions {
  /** Extra source providers registered alongside the fixture source. */
  readonly sources?: readonly FinanceSourceProvider[];
  /** When true, also register the fixed pipeline definition. Defaults to true. */
  readonly definePipeline?: boolean;
  /** Schedule entries for the pipeline (cron), if any. */
  readonly schedules?: readonly import('./schedule.js').ScheduleEntry[];
}

/** Install every fixed-report plugin into an existing host. */
export function installFinanceReportPlugins(host: PluginHostImpl, options: FinanceReportHostOptions = {}): void {
  const ensureService = (name: string, plugin: import('../kernel/types.js').Plugin): void => {
    if (!host.context.tryGet(name)) host.load(plugin);
  };
  ensureService(EXECUTOR_REGISTRY_SERVICE, createExecutorRegistryPlugin());
  ensureService('workflow', createWorkflowEnginePlugin());
  ensureService(PIPELINE_KERNEL_SERVICE, createPipelineKernelPlugin());
  ensureService(FINANCE_SOURCE_SERVICE, createFinanceSourcePlugin());
  ensureService(SCHEDULE_SERVICE, createFinanceSchedulePlugin({ entries: options.schedules ?? [] }));

  // Executor plugins. If a same-named plugin is already loaded (for example
  // the backend's default host), loading again is a no-op.
  const pluginNames = new Set(host.states().map((state) => state.name));
  const executorPlugins = [
    createFinanceIngestExecutorPlugin(),
    createFinanceValidateExecutorPlugin(),
    createFinanceCalculateExecutorPlugin(),
    createFinanceRenderExecutorPlugin(),
    createFinanceWorkpaperExecutorPlugin(),
    createFinanceResultExecutorPlugin(),
  ];
  for (const plugin of executorPlugins) {
    if (!pluginNames.has(plugin.name)) host.load(plugin);
  }

  // Source providers: the fixture source, plus anything the caller supplies.
  const registry = host.context.tryGet<FinanceSourceRegistryService>(FINANCE_SOURCE_SERVICE);
  if (registry) {
    const add = (provider: FinanceSourceProvider): void => {
      if (registry.get(provider.id)) return;
      const dispose = registry.register(provider);
      host.context.effect(() => dispose);
    };
    add(createFixtureSourceProvider('fixture', FIXTURE_DATASETS));
    for (const provider of options.sources ?? []) add(provider);
  }

  if (options.definePipeline !== false) {
    const kernel = host.context.tryGet<PipelineKernelService>(PIPELINE_KERNEL_SERVICE);
    if (kernel && !kernel.get(FIXED_REPORT_PIPELINE_ID)) kernel.define(buildFixedReportPipeline());
  }
}

/** Build a host containing the kernel services plus the fixed-report plugins. */
/** Build a host containing the kernel services plus the fixed-report plugins. */
export function createFinanceReportHost(options: FinanceReportHostOptions = {}): PluginHostImpl {
  const host = createHost();
  installFinanceReportPlugins(host, options);
  const executors = host.context.tryGet<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE);
  for (const type of ['fin_ingest', 'fin_validate', 'fin_calculate', 'fin_render', 'fin_workpaper', 'fin_result']) {
    if (!executors?.get(type)) throw new Error(`finance plugin "${type}" did not activate`);
  }
  return host;
}

export { FIXED_REPORT_PIPELINE_ID, PipelineError };

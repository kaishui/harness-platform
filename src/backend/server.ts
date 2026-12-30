import { createServer, type Server } from 'node:http';
import { createHost, type PluginHostImpl } from '../kernel/plugin-host.js';
import { createExecutorRegistryPlugin } from '../executor/registry.js';
import { createHttpExecutorPlugin } from '../executors/http.js';
import { createMockLlm, createMockLlmPlugin, createLlmExecutorPlugin } from '../executors/llm.js';
import { createShellExecutorPlugin } from '../executors/shell.js';
import { createComposeArticleExecutorPlugin } from '../executors/compose-article.js';
import { createWriteFileExecutorPlugin } from '../executors/write-file.js';
import { createWorkflowEnginePlugin } from '../workflow/engine.js';
import { createPipelineKernelPlugin } from '../pipeline/kernel.js';
import { createFinanceSourcePlugin, createFinanceIngestExecutorPlugin, createFixtureSourceProvider, FINANCE_SOURCE_SERVICE, type FinanceSourceRegistryService } from '../finance/ingest.js';
import { FIXTURE_DATASETS } from '../finance/fixture.js';
import { createFinanceValidateExecutorPlugin } from '../finance/validate.js';
import { createFinanceCalculateExecutorPlugin } from '../finance/calculate.js';
import { createFinanceRenderExecutorPlugin } from '../finance/render.js';
import { createFinanceWorkpaperExecutorPlugin } from '../finance/workpaper.js';
import { createFinanceResultExecutorPlugin } from '../finance/report-bundle.js';
import { buildFixedReportPipeline, FIXED_REPORT_PIPELINE_ID } from '../finance/pipeline.js';
import { createFinanceSchedulePlugin, dailyReportSchedule, SCHEDULE_SERVICE, type ScheduleService } from '../finance/schedule.js';
import { PIPELINE_KERNEL_SERVICE, type PipelineKernelService } from '../pipeline/types.js';
import type { Plugin } from '../kernel/types.js';
import { createRsiCorePlugin, createDevApproverPlugin, type RsiCoreOptions } from '../rsi/rsi-plugin.js';
import { resolve } from 'node:path';
import { BackendServer } from './app.js';

export interface BackendOptions {
  readonly port?: number;
  readonly hostname?: string;
}

export interface HostOptions {
  /**
   * `'dev'` mounts the explicit auto-allow dev approver; `'none'` leaves the
   * approval seam without responders so high-risk actions fail closed.
   * Defaults to `'dev'` for tests, demos and the local dev server.
   */
  readonly approver?: 'dev' | 'none';
  /** Options for the P0 RSI core plugin (sandbox policy, guard, audit). */
  readonly rsi?: RsiCoreOptions;
}

/** Assemble a host with the default plugin set (dev approver enabled unless told otherwise). */
export function createDefaultHost(options: HostOptions = {}): PluginHostImpl {
  const host = createHost();
  host.load([
    createExecutorRegistryPlugin(),
    createWorkflowEnginePlugin(),
    createHttpExecutorPlugin(),
    createMockLlmPlugin(createMockLlm()),
    createLlmExecutorPlugin(),
    createShellExecutorPlugin(),
    createComposeArticleExecutorPlugin(),
    createWriteFileExecutorPlugin(),
    // Fixed financial-report stack: kernel, source registry, five node
    // executors, the provenance node and the cron schedule.
    createPipelineKernelPlugin(),
    createFinanceSourcePlugin(),
    createFinanceIngestExecutorPlugin(),
    createFinanceValidateExecutorPlugin(),
    createFinanceCalculateExecutorPlugin(),
    createFinanceRenderExecutorPlugin(),
    createFinanceWorkpaperExecutorPlugin(),
    createFinanceResultExecutorPlugin(),
    createFinanceSchedulePlugin({ entries: [dailyReportSchedule(FIXED_REPORT_PIPELINE_ID)] }),
    // P0 RSI foundation: sandboxPolicy + monotonic ToolGuard + approval seam + audit log.
    createRsiCorePlugin(options.rsi),
  ]);
  // The dev approver is explicit and dev-only: production hosts leave the
  // approval seam without responders so unattended high-risk actions fail closed.
  if (options.approver !== 'none') host.load(createDevApproverPlugin());
  // Register the offline fixture source and the fixed pipeline definition.
  const sources = host.context.tryGet<FinanceSourceRegistryService>(FINANCE_SOURCE_SERVICE);
  if (sources && !sources.get('fixture')) {
    const dispose = sources.register(createFixtureSourceProvider('fixture', FIXTURE_DATASETS));
    host.context.effect(() => dispose);
  }
  const pipelines = host.context.tryGet<PipelineKernelService>(PIPELINE_KERNEL_SERVICE);
  if (pipelines && !pipelines.get(FIXED_REPORT_PIPELINE_ID)) {
    pipelines.define(buildFixedReportPipeline());
  }
  return host;
}

export function createBackend(host: PluginHostImpl = createDefaultHost()): {
  server: Server;
  backend: BackendServer;
  host: PluginHostImpl;
} {
  const backend = new BackendServer(host);
  const server = createServer((req, res) => {
    void backend.handle(req, res);
  });
  return { server, backend, host };
}

export async function listen(server: Server, port: number, hostname = '127.0.0.1'): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, hostname, () => resolve());
  });
  const address = server.address();
  return typeof address === 'object' && address ? address.port : port;
}

const isMain = process.argv[1]?.endsWith('server.js') || process.argv[1]?.endsWith('server.ts');
if (isMain) {
  const rawPort = process.env.PORT?.trim();
  const parsedPort = rawPort ? Number.parseInt(rawPort, 10) : Number.NaN;
  const port = Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 8080;
  const hostname = process.env.HOST?.trim() || '0.0.0.0';
  // Startup diagnostics go to stderr so a hosting sandbox can surface them on failure.
  console.error(`[harness] boot: PORT=${JSON.stringify(process.env.PORT ?? null)} -> ${hostname}:${port}`);
  // Production default is fail-closed: only an explicit RSI_APPROVER=dev mounts
  // the auto-allow approver (pnpm start / pnpm dev set it locally).
  const approver = process.env.RSI_APPROVER === 'dev' ? 'dev' : 'none';
  const auditPath = process.env.RSI_AUDIT_LOG ?? resolve(process.cwd(), 'tmp', 'rsi-audit.jsonl');
  const { server, host } = createBackend(
    createDefaultHost({ approver, rsi: { root: process.cwd(), audit: { persistPath: auditPath } } }),
  );
  listen(server, port, hostname).then((actual) => {
    console.log(`Harness backend listening on http://${hostname}:${actual} (approver=${approver})`);
    console.log(`Executors: ${JSON.stringify(host.context.tryGet<{ list(): unknown }>('executorRegistry')?.list())}`);
  });
}

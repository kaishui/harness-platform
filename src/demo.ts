import { createHost } from './kernel/plugin-host.js';

import { createExecutorRegistryPlugin, EXECUTOR_REGISTRY_SERVICE } from './executor/registry.js';
import type { ExecutorRegistryService } from './executor/types.js';
import { createHttpExecutorPlugin } from './executors/http.js';
import { createMockLlmPlugin, createLlmExecutorPlugin } from './executors/llm.js';
import { createShellExecutorPlugin } from './executors/shell.js';
import { createWorkflowEnginePlugin } from './workflow/engine.js';
import { WORKFLOW_SERVICE, type WorkflowDefinition, type WorkflowEngineService } from './workflow/types.js';
import { createRsiCorePlugin, createDevApproverPlugin } from './rsi/rsi-plugin.js';

/** Demo DAG: http_request -> llm_call -> shell. */
export const demoWorkflow: WorkflowDefinition = {
  id: 'demo-http-llm-shell',
  nodes: [
    {
      id: 'fetch',
      type: 'http_request',
      inputs: {
        url: 'https://example.com',
        method: 'GET',
      },
    },
    {
      id: 'summarize',
      type: 'llm_call',
      depends_on: ['fetch'],
      inputs: {
        prompt: 'Summarize the fetched page: nodes.fetch.output',
        system: 'You are a concise assistant.',
      },
    },
    {
      id: 'report',
      type: 'shell',
      depends_on: ['summarize'],
      inputs: {
        command: 'echo',
        args: ['workflow-complete'],
      },
    },
  ],
};

async function main(): Promise<void> {
  const host = createHost();
  host.load([
    createExecutorRegistryPlugin(),
    createWorkflowEnginePlugin(),
    createHttpExecutorPlugin(),
    createMockLlmPlugin(),
    createLlmExecutorPlugin(),
    createShellExecutorPlugin(),
    // Dev demo: mount the P0 RSI core plus the explicit dev approver (auto-allow).
    createRsiCorePlugin(),
    createDevApproverPlugin(),
  ]);
  const registry = host.context.get<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE);
  console.log('Loaded executors:', registry.list().map((entry) => entry.type).join(', '));

  const engine = host.context.get<WorkflowEngineService>(WORKFLOW_SERVICE);
  const run = await engine.run(demoWorkflow);
  console.log(JSON.stringify(run, (key, value: unknown) => {
    // Keep the demo output readable: truncate large HTTP bodies.
    if (key === 'body' && typeof value === 'string' && value.length > 120) {
      return `${value.slice(0, 120)}...`;
    }
    return value;
  }, 2));
  host.dispose();
}

if (process.argv[1]?.endsWith('demo.js') || process.argv[1]?.endsWith('demo.ts')) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}

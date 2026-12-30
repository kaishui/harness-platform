import { createHost } from '../kernel/plugin-host.js';
import { createExecutorRegistryPlugin, EXECUTOR_REGISTRY_SERVICE } from '../executor/registry.js';
import type { ExecutorRegistryService } from '../executor/types.js';
import { createMockLlm, createMockLlmPlugin, createLlmExecutorPlugin } from '../executors/llm.js';
import { createComposeArticleExecutorPlugin } from '../executors/compose-article.js';
import { createWriteFileExecutorPlugin } from '../executors/write-file.js';
import { createWorkflowEnginePlugin } from '../workflow/engine.js';
import { WORKFLOW_SERVICE, type WorkflowEngineService } from '../workflow/types.js';
import { articleWorkflow, UI_TUTORIAL_SPEC } from './workflow.js';
import { createRsiCorePlugin, createDevApproverPlugin } from '../rsi/rsi-plugin.js';

/** Runs the "write a technical getting-started article" workflow end to end. */
async function main(): Promise<void> {
  const host = createHost();
  host.load([
    createExecutorRegistryPlugin(),
    createWorkflowEnginePlugin(),
    createMockLlmPlugin(createMockLlm()),
    createLlmExecutorPlugin(),
    createComposeArticleExecutorPlugin(),
    createWriteFileExecutorPlugin(),
    // Dev demo: mount the P0 RSI core plus the explicit dev approver (auto-allow).
    createRsiCorePlugin(),
    createDevApproverPlugin(),
  ]);

  const registry = host.context.get<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE);
  console.log('Executors:', registry.list().map((entry) => entry.type).join(', '));
  console.log('Topic:', `${UI_TUTORIAL_SPEC.topic}（${UI_TUTORIAL_SPEC.audience}）`);
  console.log('Sections:', UI_TUTORIAL_SPEC.sections.join(' / '));

  const engine = host.context.get<WorkflowEngineService>(WORKFLOW_SERVICE);
  const run = await engine.run(articleWorkflow);
  console.log(`\nRun ${run.id} -> status=${run.status}`);
  for (const node of Object.values(run.nodes)) {
    console.log(`  ${node.nodeId.padEnd(10)} ${node.type.padEnd(10)} ${node.status} (attempts=${node.attempts})`);
  }
  const save = run.nodes['save'];
  if (save?.status === 'succeeded') {
    const output = save.output as { path: string; bytes: number } | undefined;
    console.log(`\nArticle saved to ${output?.path} (${output?.bytes} bytes)`);
  }
  host.dispose();
}

if (process.argv[1]?.endsWith('demo.js') || process.argv[1]?.endsWith('demo.ts')) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}

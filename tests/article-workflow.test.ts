import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHost } from '../src/kernel/plugin-host.js';
import { createExecutorRegistryPlugin, EXECUTOR_REGISTRY_SERVICE } from '../src/executor/registry.js';
import type { ExecutorRegistryService } from '../src/executor/types.js';
import { createMockLlm, createMockLlmPlugin, createLlmExecutorPlugin } from '../src/executors/llm.js';
import { createComposeArticleExecutorPlugin } from '../src/executors/compose-article.js';
import { createWriteFileExecutorPlugin } from '../src/executors/write-file.js';
import { createWorkflowEnginePlugin } from '../src/workflow/engine.js';
import { WORKFLOW_SERVICE, type WorkflowEngineService } from '../src/workflow/types.js';
import { articleWorkflow, buildArticleWorkflow, UI_TUTORIAL_SPEC } from '../src/article/workflow.js';
import { createSandboxPolicyPlugin } from '../src/rsi/sandbox-policy.js';
import { RSI_TOOL_GUARD_SERVICE, type ToolGuardService } from '../src/rsi/types.js';
import type { Context, Plugin } from '../src/kernel/types.js';

/** Inline guard that allows every action; executors fail closed without a guard. */
function allowGuardPlugin(): Plugin {
  return {
    name: 'test-allow-guard',
    inject: [],
    apply(ctx: Context) {
      const guard: ToolGuardService = {
        addRule: () => () => undefined,
        evaluate: () => ({ action: 'allow', reason: 'test', guard: 'test-allow-guard' }),
        listRules: () => [{ name: 'test-allow-guard' }],
      };
      ctx.provide(RSI_TOOL_GUARD_SERVICE, guard);
    },
  };
}

function loadHost(baseDir: string) {
  const host = createHost();
  host.load([
    createExecutorRegistryPlugin(),
    createWorkflowEnginePlugin(),
    createMockLlmPlugin(createMockLlm()),
    createLlmExecutorPlugin(),
    createComposeArticleExecutorPlugin(),
    createWriteFileExecutorPlugin(baseDir),
    createSandboxPolicyPlugin({ root: baseDir, writableRoots: ['.'] }),
    allowGuardPlugin(),
  ]);
  return host;
}

describe('article workflow definition', () => {
  it('builds a valid DAG with one section node per heading', () => {
    const definition = buildArticleWorkflow(UI_TUTORIAL_SPEC);
    const ids = definition.nodes.map((node) => node.id);
    expect(ids[0]).toBe('outline');
    expect(ids).toContain('section1');
    expect(ids).toContain('section5');
    expect(ids).toContain('assemble');
    expect(ids).toContain('save');

    const assemble = definition.nodes.find((node) => node.id === 'assemble');
    expect(assemble?.type).toBe('compose_article');
    expect(assemble?.depends_on).toHaveLength(UI_TUTORIAL_SPEC.sections.length);
    const save = definition.nodes.find((node) => node.id === 'save');
    expect(save?.type).toBe('write_file');
  });

  it('sections run in parallel after outline, then assemble, then save', () => {
    const definition = articleWorkflow;
    const sections = definition.nodes.filter((node) => node.id.startsWith('section'));
    // Every section depends only on outline -> they are in the same wave.
    for (const section of sections) {
      expect(section.depends_on).toEqual(['outline']);
    }
    const assemble = definition.nodes.find((node) => node.id === 'assemble');
    expect([...(assemble?.depends_on ?? [])].sort()).toEqual(sections.map((s) => s.id).sort());
  });
});

describe('article workflow execution', () => {
  it('runs end to end and writes the assembled article to disk', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'article-'));
    try {
      const host = loadHost(baseDir);
      const registry = host.context.get<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE);
      expect(registry.list().map((entry) => entry.type)).toContain('write_file');
      expect(registry.list().map((entry) => entry.type)).toContain('compose_article');

      const engine = host.context.get<WorkflowEngineService>(WORKFLOW_SERVICE);
      const run = await engine.run(articleWorkflow);

      expect(run.status).toBe('succeeded');
      for (const node of Object.values(run.nodes)) {
        expect(node.status).toBe('succeeded');
      }

      const save = run.nodes['save'];
      const output = save?.output as { path: string; bytes: number } | undefined;
      expect(output?.path).toBe(join(baseDir, 'doc/article.md'));
      const article = readFileSync(output?.path ?? '', 'utf8');
      expect(article.length).toBeGreaterThan(0);
      expect(article).toContain('UI 入门');
      host.dispose();
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it('propagates outline output into section prompts via node references', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'article-'));
    try {
      const host = loadHost(baseDir);
      const engine = host.context.get<WorkflowEngineService>(WORKFLOW_SERVICE);
      const run = await engine.run(articleWorkflow);
      // The mock LLM echoes the (resolved) prompt into its text; the outline
      // node's output is an object, so section prompts reference it and the
      // engine must have substituted it before execution (no "unresolved" error).
      expect(run.status).toBe('succeeded');
      expect(run.error).toBeUndefined();
      host.dispose();
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });
});

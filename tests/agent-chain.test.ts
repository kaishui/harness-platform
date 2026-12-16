import { describe, expect, it } from 'vitest';
import { createHost } from '../src/kernel/plugin-host.js';
import { createLangGraphPlugin, AGENT_GRAPH_SERVICE, type AgentGraphService } from '../src/agent/langgraph.js';
import { createDeepAgentsPlugin, DEEPAGENTS_SERVICE, type DeepAgentsService } from '../src/agent/deepagents.js';
import { createAcpPlugin, ACP_SERVICE, type AcpService } from '../src/agent/acp.js';
import { createDeepSeekPlugin, DEEPSEEK_SERVICE, resolveDeepSeekConfig } from '../src/llm/deepseek.js';
import type { LlmService } from '../src/executors/llm.js';
import {
  createExecutorRegistryPlugin,
  EXECUTOR_REGISTRY_SERVICE,
} from '../src/executor/registry.js';
import type { ExecutorRegistryService } from '../src/executor/types.js';
import { createOpenCodeExecutorPlugin } from '../src/executors/opencode.js';

function fakeLlm(replies: readonly string[]): LlmService {
  let i = 0;
  return {
    async complete(input) {
      const text = replies[i] ?? replies[replies.length - 1] ?? 'ANSWER done';
      i += 1;
      return { text, model: 'fake' };
    },
  };
}

describe('langgraph agentGraph service', () => {
  it('compiles and runs a small graph', async () => {
    const host = createHost();
    host.load(createLangGraphPlugin());
    const graph = host.context.get<AgentGraphService>(AGENT_GRAPH_SERVICE);

    const run = graph.compile<{ value: number }>({
      entry: 'inc',
      nodes: {
        inc: (state) => ({ value: state.value + 1 }),
      },
      edges: {},
    });
    expect(await run({ value: 41 })).toEqual({ value: 42 });
    host.dispose();
  });

  it('follows explicit edges between nodes', async () => {
    const host = createHost();
    host.load(createLangGraphPlugin());
    const graph = host.context.get<AgentGraphService>(AGENT_GRAPH_SERVICE);

    const run = graph.compile<{ trace: string[] }>({
      entry: 'a',
      nodes: {
        a: (s) => ({ trace: [...s.trace, 'a'] }),
        b: (s) => ({ trace: [...s.trace, 'b'] }),
      },
      edges: { a: 'b' },
    });
    expect(await run({ trace: [] })).toEqual({ trace: ['a', 'b'] });
    host.dispose();
  });
});

describe('deepagents orchestrator', () => {
  it('activates only when agentGraph and deepseek resolve', () => {
    const host = createHost();
    host.load([createLangGraphPlugin(), createDeepSeekPlugin({ apiKey: '' })]);
    host.load(createDeepAgentsPlugin());
    // With an explicitly empty API key the deepseek service is absent, so
    // deepagents must remain pending (missing deepseek).
    expect(host.states().find((s) => s.name === 'deepagents')?.status).toBe('pending');
    host.dispose();
  });

  it('runs a reasoning loop to a final answer', async () => {
    const host = createHost();
    host.load(createLangGraphPlugin());
    // Provide a fake llm under the deepseek name to avoid a real key.
    host.load({
      name: 'fake-deepseek',
      inject: [],
      apply(ctx) {
        ctx.provide(DEEPSEEK_SERVICE, fakeLlm(['ANSWER hello']));
      },
    });
    host.load(createDeepAgentsPlugin());

    const service = host.context.get<DeepAgentsService>(DEEPAGENTS_SERVICE);
    const result = await service.run({ goal: 'Say hello' });
    expect(result.answer).toBe('hello');
    host.dispose();
  });
});

describe('acp adapter', () => {
  it('serializes a run into frames and parses them back', () => {
    const host = createHost();
    host.load(createAcpPlugin());
    const acp = host.context.get<AcpService>(ACP_SERVICE);

    const frames = acp.toFrames({
      goal: 'compute',
      steps: [{ thought: 'call add', tool: 'add', observation: '3' }],
      answer: '3',
    });
    const types = frames.map((f) => f.type);
    expect(types).toEqual(['message', 'tool_call', 'message', 'tool_result', 'final']);
    expect(acp.parse(frames[1])).toMatchObject({ type: 'tool_call', name: 'add' });
    expect(acp.requestFrame('hi')).toEqual({ type: 'message', message: { role: 'user', content: 'hi' } });
    host.dispose();
  });
});

describe('opencode executor', () => {
  it('registers the opencode executor type', () => {
    const host = createHost();
    host.load([createExecutorRegistryPlugin(), createOpenCodeExecutorPlugin()]);
    const registry = host.context.get<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE);
    expect(registry.get('opencode')?.type).toBe('opencode');
    host.dispose();
  });
});

describe('end-to-end chain (real DeepSeek, skipped without key)', () => {
  const hasKey = Boolean(resolveDeepSeekConfig().apiKey);

  it.skipIf(!hasKey)('runs deepagents against real DeepSeek and returns an answer', async () => {
    const host = createHost();
    host.load([createLangGraphPlugin(), createDeepSeekPlugin(), createDeepAgentsPlugin(), createAcpPlugin()]);
    const llm = host.context.get<LlmService>(DEEPSEEK_SERVICE);
    const direct = await llm.complete({ prompt: 'Reply with the single word: pong', system: 'You reply tersely.' });
    expect(direct.text.toLowerCase()).toContain('pong');

    const service = host.context.get<DeepAgentsService>(DEEPAGENTS_SERVICE);
    const result = await service.run({ goal: 'Reply with the single word: ok', maxSteps: 2 });
    expect(result.answer.length).toBeGreaterThan(0);

    const acp = host.context.get<AcpService>(ACP_SERVICE);
    const frames = acp.toFrames(result);
    expect(frames[frames.length - 1].type).toBe('final');
    host.dispose();
  }, 60_000);
});

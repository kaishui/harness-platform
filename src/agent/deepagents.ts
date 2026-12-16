import type { Context, Plugin } from '../kernel/types.js';
import type { LlmService } from '../executors/llm.js';
import type { AgentGraphService } from './langgraph.js';
import { AGENT_GRAPH_SERVICE } from './langgraph.js';
import { DEEPSEEK_SERVICE } from '../llm/deepseek.js';

/**
 * The `deepagents` orchestration leg. It injects the LangGraph service and the
 * LLM, then composes a small reasoning loop (think -> act -> reflect) as a
 * LangGraph state machine. It stays framework-agnostic about *how* a tool is
 * executed: that is the ACP -> OpenCode leg further down the chain.
 */
export const DEEPAGENTS_SERVICE = 'deepagents';

export interface AgentTool {
  readonly name: string;
  readonly description: string;
  run(input: string): Promise<string>;
}

export interface AgentStep {
  readonly thought: string;
  readonly tool?: string;
  readonly observation?: string;
}

export interface AgentRunRequest {
  readonly goal: string;
  readonly tools?: readonly AgentTool[];
  /** Max reasoning steps before the loop gives up. */
  readonly maxSteps?: number;
}

export interface AgentRunResult {
  readonly goal: string;
  readonly steps: readonly AgentStep[];
  readonly answer: string;
}

interface AgentState {
  readonly goal: string;
  readonly steps: readonly AgentStep[];
  readonly answer?: string;
  readonly done: boolean;
}

/** Orchestrator backed by a LangGraph reasoning loop. */
export interface DeepAgentsService {
  run(request: AgentRunRequest): Promise<AgentRunResult>;
}

/**
 * Create the deepagents orchestrator. The loop is intentionally minimal and
 * deterministic: each step calls the LLM once to decide the next action, runs
 * at most one tool, and stops when the LLM returns a final answer.
 */
export function createDeepAgentsService(
  graph: AgentGraphService,
  llm: LlmService,
): DeepAgentsService {
  async function decide(state: AgentState): Promise<Partial<AgentState>> {
    const toolList = state.steps.length === 0 ? [] : [];
    // The list of available tools is carried via the request, not the state
    // schema, so we keep the decision prompt self-contained from the goal.
    const prompt = [
      `Goal: ${state.goal}`,
      `You are an agent that plans one step at a time.`,
      `Respond with exactly one line. To use a tool write: TOOL <name> <input>.`,
      `To finish, write: ANSWER <final answer>.`,
    ].join('\n');
    const result = await llm.complete({ prompt, system: 'You are a precise planning agent.' });
    const line = result.text.trim();
    if (line.startsWith('ANSWER ')) {
      return { answer: line.slice('ANSWER '.length), done: true };
    }
    if (line.startsWith('TOOL ')) {
      const rest = line.slice('TOOL '.length);
      const space = rest.indexOf(' ');
      const name = space >= 0 ? rest.slice(0, space) : rest;
      const input = space >= 0 ? rest.slice(space + 1) : '';
      return { steps: [...state.steps, { thought: `invoke ${name}`, tool: name }] } as Partial<AgentState>;
    }
    return { answer: line, done: true };
  }

  const run = graph.compile<AgentState>({
    entry: 'decide',
    nodes: {
      decide,
    },
    edges: {},
  });

  return {
    async run(request) {
      const tools = request.tools ?? [];
      const maxSteps = request.maxSteps ?? 5;
      let steps: AgentStep[] = [];
      let answer: string | undefined;
      let done = false;
      const goal = request.goal;

      for (let i = 0; i < maxSteps; i++) {
        const next = await run({ goal, steps, answer, done });
        if (next.done && next.answer) {
          return { goal, steps: next.steps, answer: next.answer };
        }
        // Execute the pending tool call (the ACP -> OpenCode leg handles the
        // actual tool dispatch; here we execute in-process tools directly).
        const last = next.steps[next.steps.length - 1];
        if (last?.tool) {
          const tool = tools.find((t) => t.name === last.tool);
          const observation = tool
            ? await tool.run(last.tool ?? '')
            : `No such tool: ${last.tool}`;
          steps = [...next.steps.slice(0, -1), { ...last, observation }];
        } else {
          steps = [...next.steps];
        }
        answer = next.answer;
        done = next.done;
      }
      return { goal, steps, answer: answer ?? 'No answer produced.' };
    },
  };
}

/** Plugin publishing the `deepagents` orchestrator. */
export function createDeepAgentsPlugin(): Plugin {
  return {
    name: 'deepagents',
    inject: [AGENT_GRAPH_SERVICE, DEEPSEEK_SERVICE],
    apply(ctx: Context): void {
      const graph = ctx.get<AgentGraphService>(AGENT_GRAPH_SERVICE);
      const llm = ctx.get<LlmService>(DEEPSEEK_SERVICE);
      ctx.provide(DEEPAGENTS_SERVICE, createDeepAgentsService(graph, llm));
    },
  };
}

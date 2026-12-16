import { Annotation, StateGraph, START, END } from '@langchain/langgraph';
import type { Context, Plugin } from '../kernel/types.js';

type GraphState = { values: Record<string, unknown> };

/**
 * LangGraph is the state-machine leg of the chain. We wrap a compiled
 * `StateGraph` behind a narrow `AgentGraphService` so the rest of the platform
 * never depends on LangGraph's concrete types.
 */
export const AGENT_GRAPH_SERVICE = 'agentGraph';

/** A single node step: receives current state, returns a partial update. */
export type GraphNodeFn<S> = (state: S) => Promise<Partial<S>> | Partial<S>;

export interface AgentGraphDefinition<S> {
  /** Entry node id. */
  readonly entry: string;
  /** Node id -> reducer. */
  readonly nodes: Readonly<Record<string, GraphNodeFn<S>>>;
  /**
   * Edge table: node id -> next node id(s). `END` and `START` are supported
   * as terminal / initial markers by the caller when wiring the graph.
   */
  readonly edges: Readonly<Record<string, string | readonly string[]>>;
}

export interface AgentGraphService {
  /**
   * Build and compile a graph once, returning an invoker keyed by an opaque
   * handle. `invoke` runs the graph to completion with the given state.
   */
  compile<S>(definition: AgentGraphDefinition<S>): (state: S) => Promise<S>;
}

/**
 * A tiny LangGraph adapter. This is intentionally thin: LangGraph already
 * provides concurrency, checkpointing and conditional routing; we only expose
 * the `build -> invoke` shape the `deepagents` orchestrator needs.
 */
export function createLangGraphService(): AgentGraphService {
  return {
    compile<S>(definition: AgentGraphDefinition<S>): (state: S) => Promise<S> {
      const State = Annotation.Root({
        // A single generic channel is not possible across arbitrary states,
        // so we model the graph state as an opaque object with a values field.
        values: Annotation<Record<string, unknown>>,
      });

      // N = string pins the node-name type so edges can use dynamic ids.
      type AnyStateGraph = StateGraph<typeof State, GraphState, Partial<GraphState>, string>;
      let builder: AnyStateGraph = new StateGraph(State) as AnyStateGraph;

      for (const [id, fn] of Object.entries(definition.nodes)) {
        builder = builder.addNode(id, async (state: GraphState) => {
          const current = state.values as unknown as S;
          const update = await fn(current);
          return { values: { ...(state.values ?? {}), ...update } as unknown as Record<string, unknown> };
        }) as AnyStateGraph;
      }

      // Wire edges from the definition; terminal nodes have no outgoing edge
      // and are implicitly joined to END.
      const hasOutgoing = new Set<string>(Object.keys(definition.edges));
      for (const [from, to] of Object.entries(definition.edges)) {
        const targets = Array.isArray(to) ? to : [to];
        for (const target of targets) {
          builder = builder.addEdge(from, target) as AnyStateGraph;
        }
      }
      const terminalNodes = Object.keys(definition.nodes).filter((id) => !hasOutgoing.has(id));
      for (const id of terminalNodes) {
        builder = builder.addEdge(id, END) as AnyStateGraph;
      }
      builder = builder.addEdge(START, definition.entry) as AnyStateGraph;

      const compiled = builder.compile();

      return async (state: S): Promise<S> => {
        const input = { values: state as unknown as Record<string, unknown> };
        const result = await compiled.invoke(input);
        return result.values as unknown as S;
      };
    },
  };
}

/** Plugin publishing the `agentGraph` service. */
export function createLangGraphPlugin(): Plugin {
  return {
    name: 'langgraph',
    inject: [],
    apply(ctx: Context): void {
      ctx.provide(AGENT_GRAPH_SERVICE, createLangGraphService());
    },
  };
}

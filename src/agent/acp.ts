import type { Context, Plugin } from '../kernel/types.js';
import type { AgentRunResult } from './deepagents.js';
import { DEEPAGENTS_SERVICE, type DeepAgentsService } from './deepagents.js';

/**
 * ACP (Agent Client Protocol) adapter leg.
 *
 * ACP is the wire protocol between an agent and its client. This adapter
 * serializes a `deepagents` run result into ACP-shaped frames (agent message,
 * tool call, tool result) and back, so the OpenCode executor can consume the
 * chain as a protocol stream rather than a raw object.
 */
export const ACP_SERVICE = 'acp';

export type AcpRole = 'user' | 'assistant' | 'tool';

export interface AcpMessage {
  readonly role: AcpRole;
  readonly content: string;
}

export interface AcpToolCall {
  readonly id: string;
  readonly name: string;
  readonly input: string;
}

export interface AcpFrame {
  readonly type: 'message' | 'tool_call' | 'tool_result' | 'final';
  readonly message?: AcpMessage;
  readonly toolCall?: AcpToolCall;
  readonly content?: string;
}

export interface AcpService {
  /** Serialize a deepagents run into an ACP frame stream. */
  toFrames(result: AgentRunResult): AcpFrame[];
  /** Parse an ACP frame back into a plain object the platform can consume. */
  parse(frame: AcpFrame): Record<string, unknown>;
  /** Convert an agent goal into an ACP `user` message frame. */
  requestFrame(goal: string): AcpFrame;
}

export function createAcpService(): AcpService {
  return {
    requestFrame(goal) {
      return { type: 'message', message: { role: 'user', content: goal } };
    },
    toFrames(result) {
      const frames: AcpFrame[] = [this.requestFrame(result.goal)];
      for (let i = 0; i < result.steps.length; i++) {
        const step = result.steps[i];
        if (step.tool) {
          frames.push({
            type: 'tool_call',
            toolCall: { id: `call-${i}`, name: step.tool, input: step.observation ?? '' },
          });
        }
        frames.push({
          type: 'message',
          message: { role: 'assistant', content: step.thought },
        });
        if (step.observation) {
          frames.push({ type: 'tool_result', content: step.observation });
        }
      }
      frames.push({ type: 'final', message: { role: 'assistant', content: result.answer } });
      return frames;
    },
    parse(frame) {
      switch (frame.type) {
        case 'tool_call':
          return { type: frame.type, ...(frame.toolCall ?? {}) };
        case 'message':
          return { type: frame.type, ...(frame.message ?? {}) };
        default:
          return { type: frame.type, content: frame.content ?? '' };
      }
    },
  };
}

/** Plugin publishing the `acp` service. */
export function createAcpPlugin(): Plugin {
  return {
    name: 'acp',
    inject: [],
    apply(ctx: Context): void {
      ctx.provide(ACP_SERVICE, createAcpService());
    },
  };
}

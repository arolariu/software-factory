import type { Requester } from '../../../shared/core/types.js';
import type { Runtime } from './runtime.js';

/** Minimal Copilot SDK session event observed during tool-less proposal generation. */
export interface GenerationEvent {
  type: string;
  id?: string;
  agentId?: string;
  timestamp?: string;
  data?: {
    producer?: string;
    clientTurnId?: string;
    messageId?: string;
    turnId?: string;
    interactionId?: string;
    parentToolCallId?: string;
    infoType?: string;
    url?: string;
    content?: string;
    toolName?: string;
    toolRequests?: readonly unknown[];
    errorType?: string;
    errorCode?: string;
    warningType?: string;
    originatingMessageId?: string;
    requestId?: string;
    mode?: string;
    aborted?: boolean;
    reason?: string;
  };
}

/** Denied permission result returned by the tool-less generation, drafting and job sessions. */
export type DenyPermission = { kind: 'denied-no-approval-rule-and-could-not-request-from-user' };

/** Tool-less Copilot SDK session that generates one proposal. */
export interface GenerationSession {
  on(handler: (event: GenerationEvent) => void): () => void;
  send(input: { prompt: string; clientTurnId: string }): Promise<string>;
}

/** Copilot SDK runtime client capable of opening a tool-less proposal session. */
export interface GenerationClient extends Runtime {
  createSession(config: { availableTools: []; onPermissionRequest: () => DenyPermission }): Promise<GenerationSession>;
}

/** Async function generating a validated Markdown proposal, such as `SKILL.md`, without persisting it. */
export interface MarkdownGenerator {
  (requester: Requester, description: string, signal?: AbortSignal): Promise<string>;
}

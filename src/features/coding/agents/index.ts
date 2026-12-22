import type { CodingAgent } from './agent-types.js';
import { CodexAgent } from './codex-cli.js';

export type { CodingAgent, AgentTask, AgentResult, CodingProgress, ProgressCallback } from './agent-types.js';

/** Returns the coding agent (Codex CLI). */
export function getAgent(): CodingAgent {
  return new CodexAgent();
}

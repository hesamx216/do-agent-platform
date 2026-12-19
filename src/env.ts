import type { ProviderEnv } from "./llm";

export interface Env extends ProviderEnv {
  AGENT_SESSION: DurableObjectNamespace<import("./agent/session").AgentSession>;
  /** Self service binding: the agent reaches the MCP server through the Worker's own fetch handler. */
  SELF?: Fetcher;
  JWT_SECRET: string;
  /** Optional external MCP server; defaults to this Worker's own `/mcp` via `SELF`. */
  MCP_URL?: string;
  APPROVAL_TIMEOUT_SECONDS?: string;
  /** Enables `POST /dev/token`. Must be "false" in production; tokens come from your auth backend. */
  ALLOW_DEV_TOKENS?: string;
}

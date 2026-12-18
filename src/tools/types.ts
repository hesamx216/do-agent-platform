import type { Principal } from "../auth/token";
import type { JsonSchema, ToolSpec } from "../llm/types";

export interface ToolContext {
  principal: Principal;
  /** The raw delegation token, forwarded to downstream services (e.g. the MCP server) so they can re-verify it. */
  token: string;
}

export interface ToolResult {
  content: string;
  isError?: boolean;
}

export interface Tool {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  /** Scope the delegation token must carry. Checked by the agent loop before every call. */
  scope?: string;
  /** Pause for a human approve/reject before executing. */
  requiresApproval?: boolean;
  source: "local" | "mcp";
  execute(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

export const toSpec = (t: Tool): ToolSpec => ({ name: t.name, description: t.description, inputSchema: t.inputSchema });

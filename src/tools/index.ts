import type { Env } from "../env";
import { LOCAL_TOOLS } from "./local";
import { connectMcp } from "./mcp";
import type { Tool } from "./types";

export interface Toolset {
  tools: Tool[];
  warnings: string[];
  close(): Promise<void>;
}

/** Local tools plus everything the MCP server exposes, connected with the caller's delegation token. */
export async function loadTools(env: Env, token: string): Promise<Toolset> {
  const self = env.SELF;
  try {
    const conn = await connectMcp({
      url: env.MCP_URL ?? "https://self.internal/mcp",
      token,
      ...(!env.MCP_URL && self && { fetch: ((input, init) => self.fetch(input, init)) as typeof fetch }),
    });
    return { tools: [...LOCAL_TOOLS, ...conn.tools], warnings: [], close: () => conn.close() };
  } catch (err) {
    // Degrade instead of failing the turn: e.g. an approval timeout firing after the user's token expired.
    const message = err instanceof Error ? err.message : String(err);
    return { tools: [...LOCAL_TOOLS], warnings: [`MCP server unavailable: ${message}`], close: async () => {} };
  }
}

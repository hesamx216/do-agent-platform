import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import { META_APPROVAL, META_SCOPE } from "../mcp/server";
import type { Tool } from "./types";

export interface McpConnection {
  tools: Tool[];
  close(): Promise<void>;
}

export interface McpClientOptions {
  url: string;
  token: string;
  /** Override transport fetch, e.g. to call an in-process handler or a service binding instead of the network. */
  fetch?: typeof fetch;
}

/**
 * Connects to an MCP server as a client and adapts its tools to the agent's `Tool` interface.
 * Scope and approval policy come from the server's `_meta`. Tools without a declared scope require `mcp:<name>`,
 * and any tool not explicitly read-only requires approval (side effects are opt-out, not opt-in).
 */
export async function connectMcp(opts: McpClientOptions): Promise<McpConnection> {
  const transport = new StreamableHTTPClientTransport(new URL(opts.url), {
    requestInit: { headers: { Authorization: `Bearer ${opts.token}` } },
    ...(opts.fetch && { fetch: opts.fetch }),
  });
  const client = new Client(
    { name: "do-agent-platform", version: "0.1.0" },
    { jsonSchemaValidator: new CfWorkerJsonSchemaValidator() },
  );
  await client.connect(transport);
  const { tools } = await client.listTools();

  return {
    tools: tools.map((t): Tool => {
      const meta = t._meta ?? {};
      const scope = meta[META_SCOPE];
      return {
        name: t.name,
        description: t.description ?? "",
        inputSchema: t.inputSchema,
        // Default-deny: a tool without declared scope metadata needs an explicit per-tool scope.
        scope: typeof scope === "string" ? scope : `mcp:${t.name}`,
        requiresApproval: meta[META_APPROVAL] === true || t.annotations?.readOnlyHint !== true,
        source: "mcp",
        async execute(input) {
          const result = await client.callTool({ name: t.name, arguments: input });
          const content = Array.isArray(result.content)
            ? (result.content as { type: string; text?: string }[])
                .map((c) => (c.type === "text" ? (c.text ?? "") : `[${c.type}]`))
                .join("\n")
            : JSON.stringify(result.structuredContent ?? result);
          return { content, ...(result.isError === true && { isError: true }) };
        },
      };
    }),
    close: () => client.close(),
  };
}

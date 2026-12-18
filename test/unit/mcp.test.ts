import { describe, expect, it } from "vitest";
import { issueToken } from "../../src/auth/token";
import { OUTBOX } from "../../src/mcp/data";
import { handleMcpRequest } from "../../src/mcp/server";
import { connectMcp } from "../../src/tools/mcp";
import type { ToolContext } from "../../src/tools/types";

const SECRET = "unit-test-secret-unit-test-secret-0123";
const inProcessFetch = (async (url: string | URL | Request, init?: RequestInit) =>
  handleMcpRequest(new Request(url, init), SECRET)) as typeof fetch;

async function connect(scopes: string[]) {
  const token = await issueToken(SECRET, { userId: "u1", actor: "agent:test", scopes });
  return connectMcp({ url: "https://agent.local/mcp", token, fetch: inProcessFetch });
}
const ctx = {} as ToolContext;

describe("accounting MCP server + client", () => {
  it("exposes tools with scope and approval metadata", async () => {
    const conn = await connect(["customers:read", "invoices:read"]);
    const byName = Object.fromEntries(conn.tools.map((t) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual(["list_customers", "lookup_invoice", "send_payment_reminder"]);
    expect(byName.lookup_invoice).toMatchObject({ scope: "invoices:read", requiresApproval: false, source: "mcp" });
    expect(byName.send_payment_reminder).toMatchObject({ scope: "invoices:write", requiresApproval: true });
    expect(byName.lookup_invoice?.inputSchema).toMatchObject({ type: "object", required: ["invoice_id"] });
    await conn.close();
  });

  it("calls tools over the protocol", async () => {
    const conn = await connect(["customers:read", "invoices:read"]);
    const lookup = conn.tools.find((t) => t.name === "lookup_invoice")!;
    const res = await lookup.execute({ invoice_id: "INV-1002" }, ctx);
    expect(JSON.parse(res.content)).toMatchObject({ id: "INV-1002", status: "overdue", customer: { name: "Fjord Logistics A/S" } });

    const list = conn.tools.find((t) => t.name === "list_customers")!;
    const overdue = JSON.parse((await list.execute({ status: "overdue" }, ctx)).content) as { id: string }[];
    expect(overdue.map((c) => c.id)).toEqual(["C-002", "C-003"]);

    const missing = await lookup.execute({ invoice_id: "INV-9999" }, ctx);
    expect(missing).toMatchObject({ isError: true, content: "invoice INV-9999 not found" });
  });

  it("re-checks scopes server-side", async () => {
    const conn = await connect(["invoices:read"]);
    const remind = conn.tools.find((t) => t.name === "send_payment_reminder")!;
    const before = OUTBOX.length;
    const res = await remind.execute({ invoice_id: "INV-1002" }, ctx);
    expect(res).toMatchObject({ isError: true, content: 'forbidden: token lacks scope "invoices:write"' });
    expect(OUTBOX.length).toBe(before);
  });

  it("rejects requests without a valid token", async () => {
    const res = await handleMcpRequest(
      new Request("https://agent.local/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      SECRET,
    );
    expect(res.status).toBe(401);
  });
});

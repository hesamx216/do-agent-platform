import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import { z } from "zod";
import { bearer, type Principal, TokenError, verifyToken } from "../auth/token";
import { CUSTOMERS, INVOICES, OUTBOX } from "./data";

/** `_meta` keys the agent reads to enforce scopes and approval before it even calls the server. */
export const META_SCOPE = "do-agent-platform/scope";
export const META_APPROVAL = "do-agent-platform/requiresApproval";

const json = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const fail = (message: string): CallToolResult => ({ content: [{ type: "text", text: message }], isError: true });

/** Builds an MCP server bound to one caller. Every tool re-checks scope server-side (defense in depth). */
export function createAccountingServer(principal: Principal): McpServer {
  const server = new McpServer(
    { name: "fake-accounting", version: "0.1.0" },
    { jsonSchemaValidator: new CfWorkerJsonSchemaValidator() },
  );
  const guard = (scope: string): CallToolResult | null =>
    principal.scopes.includes(scope) ? null : fail(`forbidden: token lacks scope "${scope}"`);

  server.registerTool(
    "list_customers",
    {
      description: "List customers with their outstanding balance. Optionally only customers with overdue invoices.",
      inputSchema: { status: z.enum(["all", "overdue"]).optional() },
      annotations: { readOnlyHint: true },
      _meta: { [META_SCOPE]: "customers:read" },
    },
    async ({ status }) => {
      const denied = guard("customers:read");
      if (denied) return denied;
      const rows = CUSTOMERS.map((c) => {
        const open = INVOICES.filter((i) => i.customerId === c.id && i.status !== "paid");
        return {
          id: c.id,
          name: c.name,
          email: c.email,
          outstandingInvoices: open.map((i) => i.id),
          hasOverdue: open.some((i) => i.status === "overdue"),
        };
      });
      return json(status === "overdue" ? rows.filter((r) => r.hasOverdue) : rows);
    },
  );

  server.registerTool(
    "lookup_invoice",
    {
      description: "Look up an invoice by id (e.g. INV-1002): amount, due date, status and customer contact.",
      inputSchema: { invoice_id: z.string().regex(/^INV-\d+$/) },
      annotations: { readOnlyHint: true },
      _meta: { [META_SCOPE]: "invoices:read" },
    },
    async ({ invoice_id }) => {
      const denied = guard("invoices:read");
      if (denied) return denied;
      const inv = INVOICES.find((i) => i.id === invoice_id);
      if (!inv) return fail(`invoice ${invoice_id} not found`);
      const customer = CUSTOMERS.find((c) => c.id === inv.customerId);
      return json({ ...inv, customer: customer && { name: customer.name, email: customer.email, phone: customer.phone } });
    },
  );

  server.registerTool(
    "send_payment_reminder",
    {
      description: "Email a payment reminder for an unpaid invoice to the customer's billing contact.",
      inputSchema: { invoice_id: z.string().regex(/^INV-\d+$/) },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      _meta: { [META_SCOPE]: "invoices:write", [META_APPROVAL]: true },
    },
    async ({ invoice_id }) => {
      const denied = guard("invoices:write");
      if (denied) return denied;
      const inv = INVOICES.find((i) => i.id === invoice_id);
      if (!inv) return fail(`invoice ${invoice_id} not found`);
      if (inv.status === "paid") return fail(`invoice ${invoice_id} is already paid`);
      const to = CUSTOMERS.find((c) => c.id === inv.customerId)?.email ?? "unknown";
      OUTBOX.push({ invoiceId: inv.id, to, sentBy: principal.actor, onBehalfOf: principal.userId, at: new Date().toISOString() });
      return json({ sent: true, invoice_id, to });
    },
  );

  return server;
}

/**
 * Stateless Streamable HTTP endpoint: a fresh server + transport per request, JSON responses, bearer-token auth.
 * Stateless mode fits Workers (no sticky sessions) and keeps the server trivially horizontally scalable.
 */
export async function handleMcpRequest(request: Request, jwtSecret: string): Promise<Response> {
  const token = bearer(request);
  let principal: Principal;
  try {
    if (!token) throw new TokenError("missing bearer token");
    principal = await verifyToken(jwtSecret, token);
  } catch (err) {
    const message = err instanceof TokenError ? err.message : "unauthorized";
    return Response.json(
      { jsonrpc: "2.0", error: { code: -32001, message }, id: null },
      { status: 401, headers: { "WWW-Authenticate": 'Bearer error="invalid_token"' } },
    );
  }
  const server = createAccountingServer(principal);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request);
}

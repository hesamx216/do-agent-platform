import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { AgentSession, ServerMessage } from "../../src/agent/session";
import { issueToken } from "../../src/auth/token";

const ALL = ["customers:read", "invoices:read", "invoices:write"];
let n = 0;
const newSession = () => `s${Date.now()}-${++n}`;
const token = (sessionId: string, scopes = ALL, userId = "alice") =>
  issueToken(env.JWT_SECRET, { userId, actor: `agent:${sessionId}`, scopes });
const stubFor = (sessionId: string) => env.AGENT_SESSION.get(env.AGENT_SESSION.idFromName(sessionId));

/** Opens a socket and collects server messages; `until` resolves once a message matching the predicate arrives. */
async function connect(sessionId: string, tok: string) {
  const res = await exports.default.fetch(`https://agent.test/agents/${sessionId}/ws?token=${tok}`, {
    headers: { Upgrade: "websocket" },
  });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  const messages: ServerMessage[] = [];
  const waiters: { pred: (m: ServerMessage) => boolean; resolve: (m: ServerMessage) => void }[] = [];
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data as string) as ServerMessage;
    messages.push(m);
    for (const w of [...waiters]) if (w.pred(m)) (waiters.splice(waiters.indexOf(w), 1), w.resolve(m));
  });
  const until = <T extends ServerMessage["type"]>(type: T, from = 0) =>
    new Promise<Extract<ServerMessage, { type: T }>>((resolve, reject) => {
      const hit = messages.slice(from).find((m) => m.type === type);
      if (hit) return resolve(hit as Extract<ServerMessage, { type: T }>);
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${type}: ${JSON.stringify(messages)}`)), 5000);
      waiters.push({ pred: (m) => m.type === type, resolve: (m) => (clearTimeout(timer), resolve(m as Extract<ServerMessage, { type: T }>)) });
    });
  const send = (m: object) => ws.send(JSON.stringify(m));
  return { ws, messages, until, send };
}

describe("worker routing and auth", () => {
  it("rejects missing, invalid and cross-session tokens", async () => {
    const sid = newSession();
    const ws = { headers: { Upgrade: "websocket" } };
    expect((await exports.default.fetch(`https://agent.test/agents/${sid}/ws`, ws)).status).toBe(401);
    expect((await exports.default.fetch(`https://agent.test/agents/${sid}/ws?token=nope`, ws)).status).toBe(401);
    const other = await token("another-session");
    expect((await exports.default.fetch(`https://agent.test/agents/${sid}/ws?token=${other}`, ws)).status).toBe(403);
  });

  it("binds a session to its first user", async () => {
    const sid = newSession();
    const alice = await token(sid);
    const mallory = await token(sid, ALL, "mallory");
    const get = (t: string) => exports.default.fetch(`https://agent.test/agents/${sid}/history`, { headers: { Authorization: `Bearer ${t}` } });
    expect((await get(alice)).status).toBe(200);
    expect((await get(mallory)).status).toBe(403);
  });

  it("rejects a token refresh minted for another session", async () => {
    const sid = newSession();
    const c = await connect(sid, await token(sid));
    await c.until("ready");
    c.send({ type: "auth", token: await token("some-other-session") });
    expect((await c.until("error")).message).toContain("not issued for this agent session");
    c.ws.close();
  });
});

describe("AgentSession durable object", () => {
  it("streams a turn that calls the MCP server and persists it in SQLite", async () => {
    const sid = newSession();
    const c = await connect(sid, await token(sid));
    await c.until("ready");
    c.send({ type: "message", text: "List overdue customers" });
    const done = await c.until("done");

    expect(c.messages.some((m) => m.type === "text_delta")).toBe(true);
    expect(c.messages.find((m) => m.type === "tool_call")).toMatchObject({ name: "list_customers", input: { status: "overdue" } });
    const result = c.messages.find((m) => m.type === "tool_result");
    expect(result).toMatchObject({ name: "list_customers", isError: false });
    expect(done.content).toContain("Fjord Logistics");

    const rows = await runInDurableObject(stubFor(sid), (_: AgentSession, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM messages").one(),
    );
    expect(rows.n).toBe(4);
    c.ws.close();
  });

  it("pauses for approval, survives eviction, and resumes on approve", async () => {
    const sid = newSession();
    const tok = await token(sid);
    const c = await connect(sid, tok);
    await c.until("ready");
    c.send({ type: "message", text: "Send a payment reminder for INV-1002" });
    const req = await c.until("approval_request");
    expect(req).toMatchObject({ tool: "send_payment_reminder", input: { invoice_id: "INV-1002" } });
    expect(c.messages.some((m) => m.type === "done")).toBe(false);

    // Tear down the instance (in-memory state gone, socket hibernated); state must come back from SQLite.
    await evictDurableObject(stubFor(sid));
    const c2 = await connect(sid, tok);
    const ready = await c2.until("ready");
    expect(ready.pending).toMatchObject({ id: req.id, tool: "send_payment_reminder" });
    expect(ready.history).toHaveLength(2);

    c2.send({ type: "approve", id: req.id });
    await c2.until("done");
    expect(c2.messages.find((m) => m.type === "tool_result")).toMatchObject({ name: "send_payment_reminder", isError: false });

    const audit = (await (
      await exports.default.fetch(`https://agent.test/agents/${sid}/audit`, { headers: { Authorization: `Bearer ${tok}` } })
    ).json()) as { tool: string; decision: string; actor: string; onBehalfOf: string }[];
    expect(audit.map((a) => a.decision)).toEqual(["approved", "pending"]);
    expect(audit[0]).toMatchObject({ tool: "send_payment_reminder", actor: `agent:${sid}`, onBehalfOf: "alice" });
    c.ws.close();
    c2.ws.close();
  });

  it("times out a pending approval through the alarm", async () => {
    const sid = newSession();
    const c = await connect(sid, await token(sid));
    await c.until("ready");
    c.send({ type: "message", text: "Remind INV-1004" });
    const req = await c.until("approval_request");
    expect(req.expiresAt - Date.now()).toBeGreaterThan(50_000);

    // Make the approval overdue, then fire the alarm.
    await runInDurableObject(stubFor(sid), (_: AgentSession, state) => {
      state.storage.sql.exec(
        "UPDATE kv SET value = json_set(value, '$.expiresAt', ?) WHERE key = 'pending'",
        Date.now() - 1,
      );
    });
    expect(await runDurableObjectAlarm(stubFor(sid))).toBe(true);
    const resolved = await c.until("approval_resolved");
    expect(resolved).toMatchObject({ id: req.id, decision: "timeout" });
    await c.until("done");
    const pending = await runInDurableObject(stubFor(sid), (_: AgentSession, state) =>
      state.storage.sql.exec("SELECT * FROM kv WHERE key = 'pending'").toArray(),
    );
    expect(pending).toEqual([]);
    c.ws.close();
  });

  it("waits before retrying when an approval timeout cannot be processed", async () => {
    const sid = newSession();
    const c = await connect(sid, await token(sid));
    await c.until("ready");
    c.send({ type: "message", text: "Remind INV-1004" });
    await c.until("approval_request");
    await runInDurableObject(stubFor(sid), (instance: AgentSession, state) => {
      state.storage.sql.exec("UPDATE kv SET value = json_set(value, '$.expiresAt', ?) WHERE key = 'pending'", Date.now() - 1);
      // A deploy that selects a provider without its API key.
      Object.assign(instance, { env: { ...env, LLM_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "" } });
    });
    expect(await runDurableObjectAlarm(stubFor(sid))).toBe(true);
    const next = await runInDurableObject(stubFor(sid), (_: AgentSession, state) => state.storage.getAlarm());
    expect(next! - Date.now()).toBeGreaterThan(30_000);
    c.ws.close();
  });

  it("denies tools outside the token's scopes", async () => {
    const sid = newSession();
    const c = await connect(sid, await token(sid, ["customers:read"]));
    await c.until("ready");
    c.send({ type: "message", text: "Look up INV-1001" });
    await c.until("done");
    expect(c.messages.find((m) => m.type === "tool_result")).toMatchObject({
      name: "lookup_invoice",
      isError: true,
      content: 'Forbidden: token lacks scope "invoices:read".',
    });
    c.ws.close();
  });

  it("runs scheduled prompts from the alarm with a scoped standing delegation", async () => {
    const sid = newSession();
    const tok = await token(sid, ["customers:read", "invoices:read", "schedules:write"]);
    const url = `https://agent.test/agents/${sid}/schedules`;
    const auth = { Authorization: `Bearer ${tok}`, "content-type": "application/json" };

    const escalate = await exports.default.fetch(url, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ prompt: "x", spec: "daily@08:00", scopes: ["invoices:write"] }),
    });
    expect(escalate.status).toBe(403);

    const created = await exports.default.fetch(url, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ prompt: "Daily check: list overdue customers", spec: "daily@08:00" }),
    });
    expect(created.status).toBe(201);
    const schedule = (await created.json()) as { id: string; scopes: string[]; nextRunAt: number };
    expect(schedule.scopes).toEqual(["customers:read", "invoices:read"]);

    await runInDurableObject(stubFor(sid), (_: AgentSession, state) => {
      state.storage.sql.exec("UPDATE schedules SET next_run_at = ?", Date.now() - 1);
    });
    expect(await runDurableObjectAlarm(stubFor(sid))).toBe(true);

    const history = (await (
      await exports.default.fetch(`https://agent.test/agents/${sid}/history`, { headers: auth })
    ).json()) as { messages: { role: string; content: string }[] };
    expect(history.messages[0]).toMatchObject({ role: "user", content: "Daily check: list overdue customers" });
    expect(history.messages.at(-1)?.content).toContain("Fjord Logistics");

    const audit = (await (await exports.default.fetch(`https://agent.test/agents/${sid}/audit`, { headers: auth })).json()) as {
      actor: string;
    }[];
    expect(audit[0]?.actor).toBe(`agent:${sid}/schedule:${schedule.id}`);

    const [next] = (await (await exports.default.fetch(url, { headers: auth })).json()) as { nextRunAt: number }[];
    expect(next?.nextRunAt).toBeGreaterThan(Date.now());

    const readOnly = await token(sid, ["customers:read"]);
    const del = (t: string) =>
      exports.default.fetch(`${url}/${schedule.id}`, { method: "DELETE", headers: { Authorization: `Bearer ${t}` } });
    expect((await del(readOnly)).status).toBe(403);
    expect((await del(tok)).status).toBe(204);
  });
});

describe("MCP endpoint", () => {
  it("serves the accounting tools over Streamable HTTP", async () => {
    const tok = await token("mcp-test");
    const res = await exports.default.fetch("https://agent.test/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${tok}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((t) => t.name).sort()).toEqual(["list_customers", "lookup_invoice", "send_payment_reminder"]);
  });
});

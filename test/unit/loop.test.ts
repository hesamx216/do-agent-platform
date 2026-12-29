import { describe, expect, it } from "vitest";
import { buildAgent } from "../../src/agent/build";
import type { AgentEvent } from "../../src/agent/loop";
import { MemoryStore } from "../../src/agent/store";
import { MemoryAuditSink } from "../../src/auth/audit";
import type { Principal } from "../../src/auth/token";
import type { ChatRequest, ChatResponse, LLMProvider } from "../../src/llm/types";
import type { Tool, ToolContext } from "../../src/tools/types";

const principal = (scopes: string[], expiresAt = Date.now() + 60_000): Principal => ({
  userId: "user-1",
  actor: "agent:s1",
  scopes,
  expiresAt,
  tokenId: "jti-1",
});
const ctx = (scopes: string[], userId = "user-1"): ToolContext => ({ principal: { ...principal(scopes), userId }, token: "t" });

/** Replays scripted responses and records what it was sent. */
function scripted(...responses: Partial<ChatResponse>[]): LLMProvider & { requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  return {
    name: "scripted",
    requests,
    async chat(req) {
      requests.push(structuredClone(req));
      const r = responses.shift() ?? { content: "done" };
      return { content: r.content ?? "", toolCalls: r.toolCalls ?? [], stopReason: r.stopReason ?? (r.toolCalls?.length ? "tool_use" : "end_turn") };
    },
  };
}

function tool(name: string, opts: Partial<Tool> = {}): Tool & { calls: Record<string, unknown>[] } {
  const calls: Record<string, unknown>[] = [];
  return {
    name,
    description: name,
    inputSchema: { type: "object" },
    calls,
    async execute(input) {
      calls.push(input);
      return { content: `${name} ok` };
    },
    ...opts,
  };
}

function setup(provider: LLMProvider, tools: Tool[], now = () => Date.now()) {
  const store = new MemoryStore();
  const audit = new MemoryAuditSink();
  const events: AgentEvent[] = [];
  const make = () =>
    buildAgent({ provider, store, tools, audit, emit: (e) => events.push(e), approvalTimeoutMs: 1000, now });
  return { store, audit, events, agent: make(), make };
}

describe("AgentRunner", () => {
  it("runs tools and feeds results back to the model", async () => {
    const lookup = tool("lookup", { scope: "r" });
    const provider = scripted({ toolCalls: [{ id: "a", name: "lookup", input: { q: 1 } }] }, { content: "all good" });
    const { agent, events, audit, store } = setup(provider, [lookup]);
    const out = await agent.sendUserMessage("hi", ctx(["r"]));
    expect(out).toEqual({ status: "done", content: "all good" });
    expect(lookup.calls).toEqual([{ q: 1 }]);
    expect(provider.requests[1]?.messages.at(-1)).toMatchObject({ role: "tool", content: "lookup ok" });
    expect(events.map((e) => e.type)).toEqual(["tool_call", "tool_result", "done"]);
    expect(audit.events[0]).toMatchObject({ actor: "agent:s1", onBehalfOf: "user-1", tool: "lookup", decision: "allowed" });
    expect(store.messages()).toHaveLength(4);
  });

  it("hides out-of-scope tools from the model and denies them if called anyway", async () => {
    const write = tool("write", { scope: "w" });
    const provider = scripted({ toolCalls: [{ id: "a", name: "write", input: {} }] });
    const { agent, audit } = setup(provider, [write, tool("read", { scope: "r" })]);
    await agent.sendUserMessage("hi", ctx(["r"]));
    expect(provider.requests[0]?.tools.map((t) => t.name)).toEqual(["read"]);
    expect(write.calls).toEqual([]);
    expect(audit.events[0]).toMatchObject({ tool: "write", decision: "denied", detail: 'token lacks scope "w"' });
    expect(provider.requests[1]?.messages.at(-1)).toMatchObject({ role: "tool", isError: true });
  });

  it("denies every tool once the delegation token has expired", async () => {
    const read = tool("read");
    const { agent, audit } = setup(scripted({ toolCalls: [{ id: "a", name: "read", input: {} }] }), [read]);
    const expired: ToolContext = { principal: principal([], Date.now() - 1), token: "t" };
    await agent.sendUserMessage("hi", expired);
    expect(read.calls).toEqual([]);
    expect(audit.events[0]?.detail).toBe("delegation token expired");
  });

  it("pauses for approval, persists state and resumes after approve (even in a new runner)", async () => {
    const send = tool("send", { requiresApproval: true, scope: "w" });
    const read = tool("read");
    const provider = scripted(
      { toolCalls: [{ id: "a", name: "send", input: { to: "x" } }, { id: "b", name: "read", input: {} }] },
      { content: "sent" },
    );
    const { agent, store, events, make } = setup(provider, [send, read]);
    const first = await agent.sendUserMessage("send it", ctx(["w"]));
    expect(first.status).toBe("awaiting_approval");
    expect(send.calls).toEqual([]);
    expect(read.calls).toEqual([]);
    expect(store.pending()).toMatchObject({ id: "a", remaining: [{ id: "b" }] });
    expect(events.at(-1)).toMatchObject({ type: "approval_request", id: "a", tool: "send" });
    await expect(agent.sendUserMessage("again", ctx(["w"]))).rejects.toThrow("approval is pending");

    // Simulate a Durable Object restart: a fresh runner over the same persisted store.
    const resumed = await make().resolveApproval("a", "approved", ctx(["w"]));
    expect(resumed).toEqual({ status: "done", content: "sent" });
    expect(send.calls).toEqual([{ to: "x" }]);
    expect(read.calls).toEqual([{}]);
    expect(store.pending()).toBeNull();
  });

  it("does not execute on reject or timeout, and tells the model why", async () => {
    for (const decision of ["rejected", "timeout"] as const) {
      const send = tool("send", { requiresApproval: true });
      const after = tool("after");
      const provider = scripted(
        { toolCalls: [{ id: "a", name: "send", input: {} }, { id: "b", name: "after", input: {} }] },
        { content: "ok" },
      );
      const { agent, audit } = setup(provider, [send, after]);
      await agent.sendUserMessage("go", ctx([]));
      await agent.resolveApproval("a", decision, ctx([]));
      expect(send.calls).toEqual([]);
      const toolMsgs = provider.requests[1]?.messages.filter((m) => m.role === "tool");
      expect(toolMsgs?.[0]).toMatchObject({ isError: true });
      expect(audit.events.some((e) => e.decision === (decision === "timeout" ? "timeout" : "rejected"))).toBe(true);
      expect(after.calls).toEqual(decision === "timeout" ? [] : [{}]);
    }
  });

  it("gives the model no tools after a timeout, and attributes the timeout to the requester", async () => {
    const send = tool("send", { requiresApproval: true });
    const free = tool("free");
    const provider = scripted({ toolCalls: [{ id: "a", name: "send", input: {} }] }, { toolCalls: [{ id: "b", name: "free", input: {} }] });
    const { agent, audit } = setup(provider, [send, free]);
    await agent.sendUserMessage("go", ctx([]));
    const wrapUp: ToolContext = { principal: { ...principal([]), actor: "agent:s1/wrap-up" }, token: "t" };
    await agent.resolveApproval("a", "timeout", wrapUp);
    expect(provider.requests[1]?.tools).toEqual([]);
    expect(free.calls).toEqual([]);
    expect(audit.events.find((e) => e.decision === "timeout")?.actor).toBe("agent:s1");
  });

  it("reports an approved call whose tool vanished as an error, not a rejection", async () => {
    const send = tool("send", { requiresApproval: true });
    const provider = scripted({ toolCalls: [{ id: "a", name: "send", input: {} }] });
    const { agent, audit, store, events } = setup(provider, [send]);
    await agent.sendUserMessage("go", ctx([]));
    const withoutTool = buildAgent({ provider, store, tools: [], audit, emit: (e) => events.push(e), approvalTimeoutMs: 1000 });
    await withoutTool.resolveApproval("a", "approved", ctx([]));
    expect(audit.events.at(-1)).toMatchObject({ decision: "error", detail: "approved, but the tool is currently unavailable" });
    expect(audit.events.some((e) => e.decision === "rejected")).toBe(false);
  });

  it("only lets the delegating user resolve an approval", async () => {
    const send = tool("send", { requiresApproval: true });
    const { agent } = setup(scripted({ toolCalls: [{ id: "a", name: "send", input: {} }] }), [send]);
    await agent.sendUserMessage("go", ctx([]));
    await expect(agent.resolveApproval("a", "approved", ctx([], "mallory"))).rejects.toThrow("only the user");
    await expect(agent.resolveApproval("zzz", "approved", ctx([]))).rejects.toThrow("no pending approval");
  });

  it("redacts PII before the model and in the audit log, but tools get real values", async () => {
    const send = tool("email");
    const provider = scripted({ toolCalls: [{ id: "a", name: "email", input: { to: "[EMAIL_1]" } }] }, { content: "Mailed [EMAIL_1]" });
    const { agent, audit } = setup(provider, [send]);
    const out = await agent.sendUserMessage("Email jane@acme.dk, my CPR is 010190-1234", ctx([]));
    expect(JSON.stringify(provider.requests)).not.toMatch(/jane@acme\.dk|010190-1234/);
    expect(send.calls).toEqual([{ to: "jane@acme.dk" }]);
    expect(audit.events[0]?.args).toBe('{"to":"[EMAIL_1]"}');
    expect(out).toEqual({ status: "done", content: "Mailed jane@acme.dk" });
  });

  it("redacts PII in audited tool errors", async () => {
    const mail = tool("email", { execute: async (input) => { throw new Error(`no mailbox ${String(input.to)}`); } });
    const { agent, audit } = setup(scripted({ toolCalls: [{ id: "a", name: "email", input: { to: "[EMAIL_1]" } }] }), [mail]);
    await agent.sendUserMessage("Email jane@acme.dk", ctx([]));
    expect(audit.events[0]).toMatchObject({ decision: "error", detail: "no mailbox [EMAIL_1]" });
  });

  it("sends only the newest whole turns once the history is too long", async () => {
    const provider = scripted({ content: "fine" });
    const { agent, store } = setup(provider, []);
    const big = "x".repeat(70_000);
    for (const id of ["old", "mid", "new"]) {
      store.append({ role: "user", content: id });
      store.append({ role: "assistant", content: "", toolCalls: [{ id, name: "t", input: {} }] });
      store.append({ role: "tool", toolCallId: id, name: "t", content: big });
    }
    await agent.sendUserMessage("latest", ctx([]));
    const sent = provider.requests[0]!.messages;
    expect(sent.filter((m) => m.role === "user").map((m) => m.content)).toEqual(["mid", "new", "latest"]);
    expect(sent[0]?.role).toBe("user");
    expect(store.messages()[0]).toMatchObject({ content: "old" }); // trimmed for the model only, not deleted
  });

  it("always sends the current turn, even if it is too long on its own", async () => {
    const provider = scripted({ content: "fine" });
    const { agent } = setup(provider, []);
    await agent.sendUserMessage("x".repeat(300_000), ctx([]));
    expect(provider.requests[0]?.messages).toHaveLength(1);
  });

  it.each(["max_tokens", "other"] as const)("fails instead of accepting an unfinished answer (%s)", async (stopReason) => {
    const send = tool("send");
    const provider = scripted({ content: "You owe 48", toolCalls: [{ id: "a", name: "send", input: {} }], stopReason });
    const { agent, store, events } = setup(provider, [send]);
    await expect(agent.sendUserMessage("hi", ctx([]))).rejects.toThrow("before finishing");
    expect(send.calls).toEqual([]);
    expect(events.some((e) => e.type === "done")).toBe(false);
    expect(store.messages()).toHaveLength(1);
  });

  it("does not store an empty answer", async () => {
    const { agent, store } = setup(scripted({ content: "" }), []);
    expect(await agent.sendUserMessage("hi", ctx([]))).toEqual({ status: "done", content: "" });
    expect(store.messages()).toHaveLength(1);
  });

  it("closes dangling tool calls left by a crash", async () => {
    const provider = scripted({ content: "fine" });
    const { agent, store } = setup(provider, []);
    store.append({ role: "user", content: "x" });
    store.append({ role: "assistant", content: "", toolCalls: [{ id: "lost", name: "t", input: {} }] });
    await agent.sendUserMessage("hello?", ctx([]));
    expect(provider.requests[0]?.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "user"]);
  });
});

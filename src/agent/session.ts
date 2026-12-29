import { DurableObject } from "cloudflare:workers";
import { consoleAuditSink, fanOut } from "../auth/audit";
import { issueToken, type Principal, TokenError, verifyToken } from "../auth/token";
import type { Env } from "../env";
import { createProvider } from "../llm";
import { loadTools } from "../tools";
import type { ToolContext } from "../tools/types";
import { buildAgent } from "./build";
import { type AgentEvent, AgentRunner, ApprovalError } from "./loop";
import { nextRun, validateSpec } from "./schedule";
import { type PendingApproval, SqlStore } from "./store";

type ClientMessage =
  | { type: "message"; text: string }
  | { type: "approve" | "reject"; id: string }
  | { type: "auth"; token: string };

export type ServerMessage =
  | AgentEvent
  | { type: "ready"; sessionId: string; history: unknown[]; pending: PublicPending | null }
  | { type: "warning"; message: string };

interface PublicPending {
  id: string;
  tool: string;
  input: Record<string, unknown>;
  expiresAt: number;
}

interface Attachment {
  token: string;
  expiresAt: number;
}

const SCHEDULE_SCOPE = "schedules:write";
const SCHEDULED_TOKEN_TTL = 5 * 60;
const ALARM_RETRY_MS = 60_000;

/**
 * One Durable Object per agent session. It owns the conversation (SQLite), the WebSocket connections
 * (hibernatable, so idle sessions cost nothing) and a single alarm multiplexed between approval timeouts
 * and scheduled runs. All agent work is serialized through `enqueue`, so turns never interleave.
 */
export class AgentSession extends DurableObject<Env> {
  private readonly store: SqlStore;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new SqlStore(ctx.storage.sql);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // ---- HTTP (forwarded by the Worker, which has already verified the token) -------------------------------

  override async fetch(request: Request): Promise<Response> {
    const sessionId = request.headers.get("X-Session-Id");
    const token = request.headers.get("X-Delegation-Token");
    if (!sessionId || !token) return new Response("bad request", { status: 400 });

    let principal: Principal;
    try {
      const stored = this.store.getKv<string>("session_id");
      if (stored !== null && stored !== sessionId) throw new TokenError("session id mismatch");
      principal = await this.authenticate(token, sessionId);
      if (stored === null) this.store.setKv("session_id", sessionId);
    } catch (err) {
      return new Response(err instanceof Error ? err.message : "unauthorized", { status: 403 });
    }

    const path = new URL(request.url).pathname.split("/").slice(3).join("/");
    if (path === "ws") return this.acceptSocket(token, principal);
    if (path === "audit" && request.method === "GET") return Response.json(this.store.audit());
    if (path === "history" && request.method === "GET") {
      return Response.json({ messages: this.store.messages(), pending: this.publicPending() });
    }
    if (path === "schedules") {
      if (request.method === "GET") return Response.json(this.store.schedules());
      if (request.method === "POST") return this.createSchedule(request, principal);
    }
    const del = /^schedules\/([\w-]+)$/.exec(path);
    const scheduleId = del?.[1];
    if (scheduleId && request.method === "DELETE") {
      if (!principal.scopes.includes(SCHEDULE_SCOPE)) return new Response(`token lacks scope "${SCHEDULE_SCOPE}"`, { status: 403 });
      const ok = await this.enqueue(async () => {
        const deleted = this.store.deleteSchedule(scheduleId);
        await this.armAlarm();
        return deleted;
      });
      return new Response(null, { status: ok ? 204 : 404 });
    }
    return new Response("not found", { status: 404 });
  }

  /** Verifies the token, checks it was minted for this session, and binds the session to its first user. */
  private async authenticate(token: string, sessionId = this.sessionId()): Promise<Principal> {
    const principal = await verifyToken(this.env.JWT_SECRET, token);
    if (principal.actor !== `agent:${sessionId}`) throw new TokenError("token was not issued for this agent session");
    const owner = this.store.getKv<string>("owner");
    if (owner === null) this.store.setKv("owner", principal.userId);
    else if (owner !== principal.userId) throw new TokenError("session belongs to another user");
    return principal;
  }

  private acceptSocket(token: string, principal: Principal): Response {
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ token, expiresAt: principal.expiresAt } satisfies Attachment);
    this.send(server, {
      type: "ready",
      sessionId: this.sessionId(),
      history: this.store.messages(),
      pending: this.publicPending(),
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  private async createSchedule(request: Request, principal: Principal): Promise<Response> {
    if (!principal.scopes.includes(SCHEDULE_SCOPE)) {
      return new Response(`token lacks scope "${SCHEDULE_SCOPE}"`, { status: 403 });
    }
    const body = (await request.json().catch(() => null)) as { prompt?: unknown; spec?: unknown; scopes?: unknown } | null;
    if (typeof body?.prompt !== "string" || !body.prompt.trim() || typeof body.spec !== "string") {
      return new Response('expected {"prompt": string, "spec": string, "scopes"?: string[]}', { status: 400 });
    }
    const specError = validateSpec(body.spec);
    if (specError) return new Response(specError, { status: 400 });
    // A schedule can never hold more than the token that created it, and cannot create further schedules.
    const granted = principal.scopes.filter((s) => s !== SCHEDULE_SCOPE);
    const scopes = Array.isArray(body.scopes) ? body.scopes.filter((s): s is string => typeof s === "string") : granted;
    const escalation = scopes.filter((s) => !granted.includes(s));
    if (escalation.length) return new Response(`cannot grant scopes not held: ${escalation.join(", ")}`, { status: 403 });

    const schedule = {
      id: crypto.randomUUID().slice(0, 8),
      prompt: body.prompt,
      spec: body.spec,
      nextRunAt: nextRun(body.spec, Date.now()),
      userId: principal.userId,
      scopes,
    };
    await this.enqueue(async () => {
      this.store.upsertSchedule(schedule);
      await this.armAlarm();
    });
    return Response.json(schedule, { status: 201 });
  }

  // ---- WebSocket (hibernation API) ------------------------------------------------------------------------

  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    let msg: ClientMessage;
    try {
      msg = parseClientMessage(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch (err) {
      return this.send(ws, { type: "error", message: err instanceof Error ? err.message : "bad message" });
    }

    const attachment = ws.deserializeAttachment() as Attachment | null;
    try {
      if (msg.type === "auth") {
        const refreshed = await this.authenticate(msg.token);
        ws.serializeAttachment({ token: msg.token, expiresAt: refreshed.expiresAt } satisfies Attachment);
        return;
      }
      if (!attachment?.token) throw new TokenError("socket is not authenticated");
      const principal = await this.authenticate(attachment.token);
      const ctx: ToolContext = { principal, token: attachment.token };
      await this.enqueue(() =>
        this.withAgent(ctx, (agent) =>
          msg.type === "message"
            ? agent.sendUserMessage(msg.text, ctx)
            : agent.resolveApproval(msg.id, msg.type === "approve" ? "approved" : "rejected", ctx),
        ),
      );
    } catch (err) {
      const message =
        err instanceof TokenError ? `${err.message}; send {"type":"auth","token":...} with a fresh token`
        : err instanceof Error ? err.message
        : String(err);
      this.send(ws, { type: "error", message });
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  // ---- Alarms: approval timeouts + scheduled runs ---------------------------------------------------------

  /**
   * Each due item is handled independently: one failing run (e.g. an LLM outage) is reported and does not block the
   * others, and the alarm is always re-armed. Schedules advance before running, so a failed run is not retried in a
   * loop; it simply runs again at its next slot.
   */
  override async alarm(): Promise<void> {
    await this.enqueue(async () => {
      try {
        const pending = this.store.pending();
        if (pending && pending.expiresAt <= Date.now()) {
          await this.report("approval timeout", async () => {
            // The approver is gone; the wrap-up turn gets a scope-less token and no tools.
            const ctx = await this.mintContext(pending.principal.userId, [], `agent:${this.sessionId()}`);
            await this.withAgent(ctx, (agent) => agent.resolveApproval(pending.id, "timeout", ctx));
          });
        }
        for (const s of this.store.schedules()) {
          const now = Date.now();
          if (s.nextRunAt > now) continue;
          this.store.upsertSchedule({ ...s, nextRunAt: nextRun(s.spec, now) });
          await this.report(`scheduled run ${s.id}`, async () => {
            const ctx = await this.mintContext(s.userId, s.scopes, `agent:${this.sessionId()}/schedule:${s.id}`);
            await this.withAgent(ctx, (agent) => agent.sendUserMessage(s.prompt, ctx));
          });
        }
      } finally {
        await this.armAlarm();
      }
    });
  }

  private async report(label: string, task: () => Promise<void>): Promise<void> {
    try {
      await task();
    } catch (err) {
      const message = `${label} failed: ${err instanceof Error ? err.message : String(err)}`;
      if (!(err instanceof ApprovalError)) console.error(message);
      this.broadcast({ type: "warning", message });
    }
  }

  /** Scheduled runs act on a standing delegation: a fresh short-lived token, limited to the schedule's scopes. */
  private async mintContext(userId: string, scopes: string[], actor: string): Promise<ToolContext> {
    const token = await issueToken(this.env.JWT_SECRET, { userId, actor, scopes, ttlSeconds: SCHEDULED_TOKEN_TTL });
    return { principal: await verifyToken(this.env.JWT_SECRET, token), token };
  }

  private async armAlarm(): Promise<void> {
    const times = [this.store.pending()?.expiresAt, ...this.store.schedules().map((s) => s.nextRunAt)].filter(
      (t): t is number => typeof t === "number",
    );
    if (!times.length) return this.ctx.storage.deleteAlarm();
    const now = Date.now();
    // Overdue means handling it just failed (e.g. a missing API key): wait, or the alarm would fire in a tight loop.
    await this.ctx.storage.setAlarm(Math.min(...times.map((t) => (t > now ? t : now + ALARM_RETRY_MS))));
  }

  // ---- plumbing -------------------------------------------------------------------------------------------

  private async withAgent<T>(ctx: ToolContext, fn: (agent: AgentRunner) => Promise<T>): Promise<T> {
    const toolset = await loadTools(this.env, ctx.token);
    for (const message of toolset.warnings) this.broadcast({ type: "warning", message });
    try {
      const agent = buildAgent({
        provider: createProvider(this.env),
        store: this.store,
        tools: toolset.tools,
        audit: fanOut(this.store, consoleAuditSink),
        emit: (e) => this.broadcast(e),
        approvalTimeoutMs: Number(this.env.APPROVAL_TIMEOUT_SECONDS ?? 300) * 1000,
      });
      return await fn(agent);
    } finally {
      await toolset.close();
      await this.armAlarm();
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private sessionId(): string {
    return this.store.getKv<string>("session_id") ?? "unknown";
  }

  private publicPending(): PublicPending | null {
    const p: PendingApproval | null = this.store.pending();
    return p && { id: p.id, tool: p.toolCall.name, input: p.toolCall.input, expiresAt: p.expiresAt };
  }

  /** Only sockets whose delegation token is still valid receive live output (which can contain restored PII). */
  private broadcast(message: ServerMessage): void {
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as Attachment | null;
      if (attachment && attachment.expiresAt > now) this.send(ws, message);
    }
  }

  private send(ws: WebSocket, message: ServerMessage): void {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      // socket closing; the client re-syncs from `ready.history` on reconnect
    }
  }
}

function parseClientMessage(raw: string): ClientMessage {
  const m = JSON.parse(raw) as Record<string, unknown>;
  if (m.type === "message" && typeof m.text === "string" && m.text.trim()) return { type: "message", text: m.text };
  if ((m.type === "approve" || m.type === "reject") && typeof m.id === "string") return { type: m.type, id: m.id };
  if (m.type === "auth" && typeof m.token === "string") return { type: "auth", token: m.token };
  throw new Error('expected {"type":"message","text"} | {"type":"approve"|"reject","id"} | {"type":"auth","token"}');
}

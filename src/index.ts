import { bearer, issueToken, MAX_TTL_SECONDS, type Principal, TokenError, verifyToken } from "./auth/token";
import type { Env } from "./env";
import { handleMcpRequest } from "./mcp/server";
import { DEMO_HTML } from "./ui";

export { AgentSession } from "./agent/session";

const SESSION_ROUTE = /^\/agents\/([A-Za-z0-9_-]{1,64})\/(ws|history|audit|schedules(?:\/[\w-]+)?)$/;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") return handleMcpRequest(request, env.JWT_SECRET);
    if (url.pathname === "/" && request.method === "GET") {
      return new Response(DEMO_HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (url.pathname === "/dev/token" && request.method === "POST") return devToken(request, env);

    const route = SESSION_ROUTE.exec(url.pathname);
    if (!route?.[1]) return new Response("not found", { status: 404 });
    const sessionId = route[1];
    const isSocket = route[2] === "ws";
    if (isSocket && request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected a WebSocket upgrade", { status: 426 });
    }

    // Browsers cannot set headers on a WebSocket handshake, so the socket route also accepts ?token=.
    const token = bearer(request) ?? (isSocket ? url.searchParams.get("token") : null);
    let principal: Principal;
    try {
      if (!token) throw new TokenError("missing bearer token");
      principal = await verifyToken(env.JWT_SECRET, token);
    } catch (err) {
      return new Response(err instanceof TokenError ? err.message : "unauthorized", { status: 401 });
    }
    // Tokens are minted for one agent session; a token for session A cannot drive session B.
    if (principal.actor !== `agent:${sessionId}`) {
      return new Response("token was not issued for this agent session", { status: 403 });
    }

    const headers = new Headers(request.headers);
    headers.set("X-Session-Id", sessionId);
    headers.set("X-Delegation-Token", token);
    const stub = env.AGENT_SESSION.get(env.AGENT_SESSION.idFromName(sessionId));
    return stub.fetch(new Request(request, { headers }));
  },
} satisfies ExportedHandler<Env>;

/** Stand-in for a real identity provider / backend that would mint delegation tokens after user login. */
async function devToken(request: Request, env: Env): Promise<Response> {
  if (env.ALLOW_DEV_TOKENS !== "true") return new Response("not found", { status: 404 });
  const body = (await request.json().catch(() => ({}))) as { userId?: unknown; sessionId?: unknown; scopes?: unknown; ttlSeconds?: unknown };
  if (typeof body.userId !== "string" || typeof body.sessionId !== "string" || !Array.isArray(body.scopes)) {
    return new Response('expected {"userId", "sessionId", "scopes": string[], "ttlSeconds"?}', { status: 400 });
  }
  if (body.ttlSeconds !== undefined && (typeof body.ttlSeconds !== "number" || !(body.ttlSeconds >= 1))) {
    return new Response("ttlSeconds must be a number >= 1", { status: 400 });
  }
  const ttlSeconds = Math.min(Math.floor(body.ttlSeconds ?? 300), MAX_TTL_SECONDS);
  const token = await issueToken(env.JWT_SECRET, {
    userId: body.userId,
    actor: `agent:${body.sessionId}`,
    scopes: body.scopes.filter((s): s is string => typeof s === "string"),
    ttlSeconds,
  });
  return Response.json({ token, expiresIn: ttlSeconds });
}

# do-agent-platform

A small agent framework on **Cloudflare Workers + Durable Objects**, written in strict TypeScript.

- **One Durable Object per agent session.** Conversation state lives in DO SQLite and survives restarts.
- **Streaming over WebSockets**, using the DO **hibernation API**, so idle sessions cost nothing.
- **Tool calling** through a provider interface, with an **Anthropic Messages API** adapter and an **OpenAI-compatible** adapter.
- **Human-in-the-loop approval.** Tools marked `requiresApproval` pause the run and persist it, then resume after an approve or reject message. A pending approval times out on its own.
- **Scheduled runs** with DO alarms, e.g. a daily "check overdue invoices" prompt.
- **MCP.** The Worker exposes an MCP server over fake accounting data, and the agent consumes it as an MCP client (official TypeScript SDK).
- **Delegation.** The agent acts for a user with a short-lived, scoped JWT. Every tool call is checked against the token's scopes and audit-logged with who, what and on behalf of whom.
- **PII redaction middleware** runs before every model call. It covers emails, phone numbers, Danish CPR numbers and IBANs, and restores the real values in the output.
- **Eval harness**: 20 JSON cases, `npm run eval` prints a pass-rate table, and it runs in GitHub Actions.

```
src/
  index.ts            Worker: routing, token check, /mcp, /dev/token, demo UI
  env.ts              Bindings
  agent/
    session.ts        AgentSession Durable Object (WebSockets, alarms, SQLite)
    loop.ts           Provider-agnostic agent loop with approval pause/resume
    build.ts          Wires PII vault + provider + tools into a runner
    store.ts          AgentStore interface, SqlStore (DO SQLite), MemoryStore
    schedule.ts       daily@HH:MM / every@N schedule specs
  llm/                LLMProvider interface, Anthropic + OpenAI-compatible adapters, SSE parser, mock model
  pii/                Redaction vault, stream restorer, provider middleware
  auth/               HS256 delegation tokens (WebCrypto), audit sinks
  mcp/                MCP server (fake accounting data)
  tools/              Tool interface, local tools, MCP client adapter
evals/                cases.json + run.ts
test/unit/            Node tests (PII, tokens, providers, MCP, loop, schedules)
test/worker/          Durable Object integration tests in workerd (@cloudflare/vitest-plugin)
```

## Architecture

```mermaid
flowchart LR
  subgraph Client
    UI[Browser / app]
  end
  subgraph Auth[Your auth backend]
    IdP[Issues delegation JWT<br/>sub=user, act=agent:session, scope=...]
  end
  subgraph Worker[Cloudflare Worker]
    R[Router<br/>verify JWT, bind token to session]
    MCP["/mcp: MCP server<br/>list_customers, lookup_invoice,<br/>send_payment_reminder"]
  end
  subgraph DO["AgentSession Durable Object (one per session)"]
    WS[Hibernatable WebSockets]
    L[Agent loop]
    PII[PII middleware<br/>redact ↔ restore]
    T[Tool gate<br/>scope check + approval + audit]
    SQL[(SQLite<br/>messages, pending approval,<br/>PII vault, audit log, schedules)]
    AL[Alarm<br/>approval timeout + schedules]
  end
  LLM[(LLM API<br/>Anthropic / OpenAI-compatible)]

  IdP -- token --> UI
  UI -- "WS /agents/:id/ws" --> R --> WS
  WS <--> L
  L --> PII -- "redacted only" --> LLM
  L --> T -- "MCP client (Streamable HTTP, same JWT)" --> MCP
  L <--> SQL
  AL --> L
  WS -- "text_delta, tool_call, approval_request, done" --> UI
```

### One turn with an approval

```mermaid
sequenceDiagram
  participant U as User (WebSocket)
  participant DO as AgentSession DO
  participant M as Model (via PII middleware)
  participant S as MCP server
  U->>DO: {"type":"message","text":"Remind INV-1002"}
  DO->>M: history (redacted) + tools in scope
  M-->>DO: stream text, tool_use send_payment_reminder
  DO->>DO: scope check ✓, requiresApproval → persist pending, set alarm
  DO-->>U: approval_request {id, tool, input, expiresAt}
  Note over DO: may hibernate or be evicted; state is in SQLite
  U->>DO: {"type":"approve","id":...}
  DO->>DO: re-verify token + scope, audit "approved"
  DO->>S: tools/call (Bearer = user's delegation token)
  S-->>DO: result (server re-checks scope)
  DO->>M: tool result (redacted)
  M-->>DO: final answer (streamed, placeholders restored)
  DO-->>U: text_delta… done
```

## Run locally

Requirements: Node 20+.

```bash
npm install
cp .dev.vars.example .dev.vars      # set JWT_SECRET (>= 32 chars)
npm run dev                         # wrangler dev → http://localhost:8787
```

Open `http://localhost:8787`. The demo page gets a dev token from `POST /dev/token`, opens the WebSocket and shows streaming, tool calls and approve/reject buttons. Things to try:

- `List overdue customers`
- `Look up INV-1003` (the tool result has PII, but the model only ever sees placeholders)
- `Send a payment reminder for INV-1002` (needs approval)
- Untick `invoices:write` and reconnect, then try the reminder again (denied by scope)

The default `LLM_PROVIDER=mock` is a deterministic offline model, so no API key is needed. To use a real model, set it in `.dev.vars`:

```bash
LLM_PROVIDER=anthropic
ANTHROPIC_API_KEY=sk-ant-...
# or any OpenAI-compatible endpoint
LLM_PROVIDER=openai
OPENAI_API_KEY=...
OPENAI_BASE_URL=https://api.openai.com/v1
```

### API

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /agents/:id/ws` | `?token=` or `Authorization: Bearer` | WebSocket session |
| `GET /agents/:id/history` | Bearer | Messages + pending approval |
| `GET /agents/:id/audit` | Bearer | Audit log for the session |
| `GET/POST /agents/:id/schedules`, `DELETE /agents/:id/schedules/:sid` | Bearer (`schedules:write` to create) | Scheduled prompts |
| `POST /mcp` | Bearer | MCP server (Streamable HTTP, stateless, JSON responses) |
| `POST /dev/token` | none, only when `ALLOW_DEV_TOKENS=true` | Mint a dev token |

WebSocket protocol:

```jsonc
// client → server
{"type":"message","text":"..."}
{"type":"approve","id":"toolu_..."}  {"type":"reject","id":"toolu_..."}
{"type":"auth","token":"<fresh JWT>"}          // refresh before the old one expires
// server → client
{"type":"ready","sessionId":"...","history":[...],"pending":null}
{"type":"text_delta","text":"..."}
{"type":"tool_call","id":"...","name":"...","input":{}}
{"type":"tool_result","id":"...","name":"...","content":"...","isError":false}
{"type":"approval_request","id":"...","tool":"...","input":{},"expiresAt":1766100000000}
{"type":"approval_resolved","id":"...","decision":"approved|rejected|timeout"}
{"type":"done","content":"..."}   {"type":"error","message":"..."}   {"type":"warning","message":"..."}
```

Schedule a daily run (09:00 UTC):

```bash
TOKEN=$(npm run -s token -- alice demo customers:read invoices:read schedules:write)
curl -X POST localhost:8787/agents/demo/schedules -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"prompt":"List overdue customers","spec":"daily@09:00"}'
```

## Tests and evals

```bash
npm run typecheck   # strict TS for src, tests, evals
npm test            # unit tests (node) + Durable Object integration tests (workerd)
npm run eval        # 20 cases, pass-rate table; exits 1 below EVAL_MIN_PASS_RATE (default 1.0)
EVAL_PROVIDER=anthropic ANTHROPIC_API_KEY=... EVAL_MIN_PASS_RATE=0.8 npm run eval   # against a real model
```

Each eval case checks expected tool calls, whether an approval was triggered, executed vs. denied calls, output content, and **PII never sent to the model**. The PII check runs on every case and has three parts: case-specific strings, every value the vault ever redacted, and a fresh detector pass over the exact payloads the model received. If you remove the PII middleware, 11 of the 20 cases fail.

The integration tests run the real Worker and Durable Object in workerd. They cover streaming over WebSocket, MCP over the self service binding, approval surviving `evictDurableObject`, approval timeout via the alarm, scope denial, scheduled runs, and session ownership.

CI (`.github/workflows/ci.yml`) runs typecheck, tests, evals (with a summary table on the run page) and a `wrangler deploy --dry-run` bundle.

## Design decisions

- **The DO is a thin shell around a pure loop.** `AgentRunner` knows nothing about Workers. It talks to an `AgentStore`, an `LLMProvider`, `Tool`s and an `AuditSink`. That is why the same code runs in the DO (SQLite), in unit tests and in the eval harness (memory), and why most tests are fast Node tests.
- **Persist after every step.** User message, assistant turn, each tool result and the pending approval are written before the next await. If the DO is evicted mid-run, the next turn closes dangling tool calls with an error result, so the history stays valid for the model.
- **Approval is a persisted state, not an awaited promise.** A pending approval stores the call, the rest of the batch and the principal, then the run ends. Approve/reject is a new event that resumes from storage. The DO can hibernate for the whole wait.
- **One alarm, multiplexed.** DOs have a single alarm, so it is set to `min(pending.expiresAt, schedules.nextRunAt)` after every change. Each due item runs independently, so one failing run (e.g. an LLM outage) does not block the others, and the alarm is always re-armed.
- **Turns are serialized.** Each DO has a promise chain, so messages, approvals and alarms never interleave, even though the DO accepts new events while a turn awaits the model or a tool.
- **Hibernation API.** `ctx.acceptWebSocket` plus `webSocketMessage`. The delegation token is stored in the socket attachment so it survives hibernation. Ping/pong is answered by the runtime without waking the DO.
- **Provider-neutral message format** (`user` / `assistant` with `toolCalls` / `tool`). Adapters map it to Anthropic content blocks (merging consecutive roles, `tool_result` in user turns) or OpenAI `tool_calls`. Both adapters stream over a small SSE parser.
- **MCP server is stateless Streamable HTTP**: a fresh `McpServer` per request with JSON responses, which suits Workers without sticky sessions. Policy is read from MCP tool metadata (`_meta` scope + approval). Any tool not annotated `readOnlyHint: true` requires approval by default.
- **The agent reaches MCP through a self service binding** (`SELF`). It is real HTTP semantics between Worker invocations with no public round trip. Set `MCP_URL` to use an external server instead.
- **The mock model is a feature.** It makes `wrangler dev`, the tests and CI deterministic. It does not filter by offered tools, so it also behaves like a prompt-injected model calling tools it should not, which exercises the server-side checks.
- **Small dependency surface.** JWT is about 100 lines of WebCrypto, and the PII and SSE code is hand-written. Runtime dependencies are only the MCP SDK, zod and `@cfworker/json-schema` (MCP's eval-free validator for Workers).

## Security model

**Identity and delegation**

- Users never give the agent their own credentials. Your backend mints a **delegation token**: an HS256 JWT with `sub` = user, `act.sub` = `agent:<sessionId>` (RFC 8693 actor claim), `scope` = space-separated scopes, and a lifetime of at most **15 minutes**. `alg` is pinned, so `none` and algorithm-confusion tokens are rejected.
- The Worker rejects a token whose `act.sub` is not the session in the URL, so a token for session A cannot drive session B. The DO binds each session to the first user who uses it and rejects other users.
- Long-lived sockets do not extend authority. Each message re-verifies the token stored on the socket. Sockets with an expired token stop receiving live output, and the client must send `{"type":"auth"}` with a fresh token.
- Token verification rejects tokens issued in the future (beyond 30 s of clock skew) and bounds the remaining lifetime against the clock, so a forged-forward `iat` cannot stretch it.

**Tool authorization**

- Tools outside the token's scopes are **not offered to the model**.
- They are also **denied if called anyway** (hallucination, prompt injection) and checked again at execution time. That matters because an approval can arrive after the token expired.
- The **MCP server re-checks scopes itself** with the same bearer token (defense in depth). The `/mcp` endpoint is never callable without a valid token. Tools from an external MCP server that declare no scope are default-denied: they need an explicit `mcp:<tool>` scope.
- Side-effecting tools require **human approval**. Only the user the agent acts for can resolve it. It **times out** (default 300 s); after a timeout the wrap-up turn gets **no tools** and a scope-less token, so the model can explain what happened but cannot act.
- Approved calls run **at most once**: the pending approval is cleared before the tool executes, so a crash mid-call is reported as interrupted instead of being replayed.
- **Scheduled runs** use a standing delegation that is limited at creation time. Creating or deleting one needs `schedules:write`. It can only hold a subset of the creator's scopes and never `schedules:write` itself. Each run mints a fresh 5-minute token with actor `agent:<id>/schedule:<sid>`, so the audit log tells scheduled actions apart from interactive ones.

**Audit**

- Every tool decision (`allowed`, `denied`, `pending`, `approved`, `rejected`, `timeout`, `error`) is written to the session's SQLite `audit_log` and to Workers logs as structured JSON. Each entry records actor, on-behalf-of user, token id (`jti`), tool, scope and **redacted** arguments.

**PII**

- `withPiiRedaction` wraps the provider. The system prompt, user text, tool results, earlier tool arguments (keys and values) and tool descriptions/schemas are redacted to stable placeholders (`[EMAIL_1]`, `[CPR_1]`…) **before any model call**.
- The vault is persisted per session, so the same value keeps the same placeholder across turns and restarts.
- Restoring happens only on the way back, and only for placeholders the vault issued. The model cannot invent `[EMAIL_9]` to extract data, and placeholders split across stream chunks are reassembled.
- Restored values go only to the session owner and to tools that run with the owner's delegated scopes. Anything that comes back from a tool is redacted again before the next model call.
- Detection is regex-based: IBANs need a valid mod-97 checksum, CPR numbers need a plausible date, and Danish local phone numbers must start with 2–9. This is a safety net, not a guarantee. Free-form names and addresses are not detected.

**Known limitations**

- `POST /dev/token` is for local development only. Set `ALLOW_DEV_TOKENS=false` in production and mint tokens in your auth backend.
- HS256 means the Worker and the issuer share a secret. Use asymmetric keys (ES256 + JWKS) if the issuer is a separate system.
- Tokens in the WebSocket query string can end up in access logs. They are short-lived; use the `Authorization` header where your client allows it.
- There is no rate limiting or cost control on model calls.
- Any valid token for the session owner can read its history and audit log, regardless of scopes.

## Deploy

```bash
npx wrangler secret put JWT_SECRET
npx wrangler secret put ANTHROPIC_API_KEY   # if LLM_PROVIDER=anthropic
# set LLM_PROVIDER and ALLOW_DEV_TOKENS=false in wrangler.jsonc vars
npm run deploy
```

## License

MIT

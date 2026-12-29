# do-agent-platform

A small agent framework in strict TypeScript on **Cloudflare Workers and Durable Objects**, for agents that act on a user's behalf without being trusted blindly. Each session is one Durable Object that streams over hibernatable WebSockets, calls tools through MCP, and pauses for human approval before the agent runs a tool with side effects, even if it is evicted while it waits. The agent holds only a short-lived, scoped delegation token, each of its tool decisions is audit-logged, and emails, phone numbers, Danish CPR numbers and IBANs are redacted before each model call. It works with Anthropic or any OpenAI-compatible API, supports scheduled runs, and ships with a deterministic mock model, so the demo, tests and 20-case eval suite run offline without an API key.

Built agent-first: specified and reviewed by me, implemented with coding agents.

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
  Note over DO: may hibernate or be evicted, state is in SQLite
  U->>DO: {"type":"approve","id":...}
  DO->>DO: re-verify token + scope, clear pending
  DO->>S: tools/call (Bearer = user's delegation token)
  S-->>DO: result (server re-checks scope)
  DO->>DO: audit "approved" (or "error")
  DO->>M: tool result (redacted)
  M-->>DO: final answer (streamed, placeholders restored)
  DO-->>U: text_delta… done
```

## Eval results

`npm run eval` runs 20 cases through the real agent loop, PII middleware and MCP server. These results use the default **mock model**, so they measure the framework's guarantees (routing, approval, scopes, redaction), not the quality of a language model.

| Category | What it checks | Passed |
| --- | --- | --- |
| `tools` | The right tools are called, unknown invoices are handled, small talk calls nothing | 7/7 |
| `approval` | Approve, reject, timeout, two approvals in a row, reminder for a paid invoice | 5/5 |
| `scope` | Calls outside the token's scopes are denied, even when the model makes them anyway | 3/3 |
| `pii` | PII in prompts and tool results never reaches the model and is restored for the user | 5/5 |
| **Total** | | **20/20** |

The check that no PII reached the model runs on **every** case, not only the `pii` ones. It looks for case-specific strings, every value the vault redacted, and anything a fresh detector pass finds in the messages the model received. With the PII middleware removed, 11 of the 20 cases fail.

## Design decisions

### Why Durable Objects

An agent session is a long-lived, stateful, single-writer thing: one conversation, at most one pending approval, a few open sockets and some timers. A Durable Object is exactly that. It gives each session one addressable instance, its own SQLite database, WebSockets and an alarm, with no separate database, queue, lock or scheduler to run.

- **Turns are serialized.** Each object has a promise chain, so messages, approvals and alarms never interleave, even though new events arrive while a turn waits for the model.
- **Idle sessions can hibernate.** Sockets use the hibernation API, and the runtime answers pings without waking the object.
- **One alarm, multiplexed.** An object has a single alarm, so it is always set to the earliest approval timeout or scheduled run. Each due item runs independently, so one failure does not block the others.
- **The object is a thin shell around a portable loop.** `AgentRunner` knows nothing about Workers. The same code runs on SQLite in the object and in memory in the unit tests and evals.

### How approval state survives hibernation

A pending approval is **a stored record, not an awaited promise**. Nothing in memory is waiting, so the object can hibernate or be evicted at any point.

1. When the model calls a tool that needs approval, the loop writes the call, the rest of that batch, the requesting principal and the expiry time to SQLite. It sets the alarm and ends the run.
2. The socket's delegation token is kept in the WebSocket attachment, which also survives hibernation. A client that reconnects gets the pending approval in the `ready` message.
3. Approve or reject is a new event. It wakes the object, which reloads the record, verifies the token and scope again, and continues from the stored call.
4. If nobody answers, the alarm wakes the object and resolves the approval as a timeout.

The record is cleared **before** the tool runs. A crash in the middle of a call is therefore reported as interrupted, never replayed: a missed reminder is better than one sent twice. An integration test evicts the object between the request and the approval to prove this path.

### Delegation and token scopes

The agent never gets the user's own credentials. It gets a token that says "agent X may do Y for user Z for the next few minutes". The token names both the user (`sub`) and the agent session (`act.sub`), so the audit log records who acted and for whom. Scopes are checked in the loop and again in the MCP server, because the model's choice of tool is untrusted input. Tool policy (scope and approval) travels as MCP metadata next to the tool, and missing metadata means the strict default: an explicit per-tool scope, and approval unless the tool is marked read-only.

### PII redaction

Redaction wraps the provider interface rather than living in prompts or tools, so there is one place that every model call must pass through. Values become stable placeholders such as `[EMAIL_1]`, which lets the model reason about "the same customer" across turns without seeing the address. Real values are restored on the way back, for the user and for tools. Detection is regex plus validation (IBAN checksum, CPR date) because it is fast, predictable and testable; the cost is that names and street addresses are not detected.

### Smaller choices

- **Provider-neutral messages.** Adapters translate to Anthropic content blocks or OpenAI `tool_calls`, and share one small SSE parser.
- **MCP over a self service binding.** The agent calls its own Worker's `/mcp` with real HTTP semantics but no public round trip. The server is stateless, with a new instance per request.
- **The mock model ignores which tools it was offered.** It therefore also plays a prompt-injected model, which exercises the server-side checks.
- **Few dependencies.** The runtime dependencies are the MCP SDK, zod and `@cfworker/json-schema`. Tokens use WebCrypto.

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
- **Scheduled runs** use a standing delegation that is limited at creation time. Creating or deleting one needs `schedules:write`. It can only hold a subset of the creator's scopes and never `schedules:write` itself. Each run mints a fresh 5-minute token with actor `agent:<id>/schedule:<sid>`, so the audit log tells scheduled actions apart from interactive ones. Once a user approves a call from a scheduled run, the rest of that run continues with the approving user's token and scopes.

**Audit**

- Every tool decision the agent makes (`allowed`, `denied`, `pending`, `approved`, `rejected`, `timeout`, `error`) is written to the session's SQLite `audit_log` and to Workers logs as structured JSON. Each entry records actor, on-behalf-of user, token id (`jti`), tool, scope and **redacted** arguments and error details.

**PII**

- `withPiiRedaction` wraps the provider. The system prompt, user text, tool results, earlier tool arguments (keys and values) and tool descriptions/schemas are redacted to stable placeholders (`[EMAIL_1]`, `[CPR_1]`…) **before any model call**.
- The vault is persisted per session, so the same value keeps the same placeholder across turns and restarts.
- Restoring happens only on the way back, and only for placeholders the vault issued. The model cannot invent `[EMAIL_9]` to extract data, and placeholders split across stream chunks are reassembled.
- Restored values go only to the session owner and to tools that run with the owner's delegated scopes. Anything that comes back from a tool is redacted again before the next model call.
- Detection is regex-based: IBANs need a valid mod-97 checksum, CPR numbers need a plausible date, and Danish local phone numbers must start with 2–9. This is a safety net, not a guarantee. Free-form names and addresses are not detected.

**Known limitations**

- `POST /dev/token` is for local development only. It is off by default and turned on in `.dev.vars`. Never set `ALLOW_DEV_TOKENS=true` on a deployed Worker: anyone could mint a token for any user. In production, mint tokens in your auth backend.
- HS256 means the Worker and the issuer share a secret. Use asymmetric keys (ES256 + JWKS) if the issuer is a separate system.
- Tokens in the WebSocket query string can end up in access logs. They are short-lived; use the `Authorization` header where your client allows it.
- Messages and the PII vault hold the original values in the session's SQLite database. Redaction protects the model boundary and the audit log, not storage.
- Approval and audit logging happen in the agent loop, not in the MCP server. Whoever holds a token with `invoices:write` can call `/mcp` directly, without an approval or an audit entry.
- The outcome of a tool call is logged after it runs. If the object dies mid-call, the audit log shows only `pending`, although the side effect may have happened.
- An external `MCP_URL` server receives the user's delegation token, so only point it at a server you trust.
- The model sees only the newest turns of a long session (about 200,000 characters). Older messages stay in the history but are not sent.
- There is no rate limiting or cost control on model calls.
- Any valid token for the session owner can read its history, audit log and schedules, and reject a pending approval, regardless of scopes.

## How to run locally

Requirements: Node 22.19+ (needed by wrangler).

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

### Tests and evals

```bash
npm run typecheck   # strict TypeScript for src, tests, evals and scripts
npm test            # unit tests (Node) + Durable Object integration tests (workerd)
npm run eval        # 20 cases; exits 1 below EVAL_MIN_PASS_RATE (default 1.0)
EVAL_PROVIDER=anthropic ANTHROPIC_API_KEY=... EVAL_MIN_PASS_RATE=0.8 npm run eval   # against a real model
```

CI (`.github/workflows/ci.yml`) runs the same steps plus a `wrangler deploy --dry-run` bundle, and writes the full eval table to the run summary.

## API

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /agents/:id/ws` | `?token=` or `Authorization: Bearer` | WebSocket session |
| `GET /agents/:id/history` | Bearer | Messages + pending approval |
| `GET /agents/:id/audit` | Bearer | Audit log for the session |
| `GET/POST /agents/:id/schedules`, `DELETE /agents/:id/schedules/:sid` | Bearer (`schedules:write` to create or delete) | Scheduled prompts |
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

## Project layout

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

## Deploy

```bash
npx wrangler secret put JWT_SECRET
npx wrangler secret put ANTHROPIC_API_KEY   # if LLM_PROVIDER=anthropic
# set LLM_PROVIDER in wrangler.jsonc vars; the demo page needs /dev/token, so it only works locally
npm run deploy
```

## License

[MIT](LICENSE)

import type { AuditDecision, AuditSink } from "../auth/audit";
import { hasScope, type Principal } from "../auth/token";
import type { ChatMessage, LLMProvider, ToolCall } from "../llm/types";
import { toSpec, type Tool, type ToolContext } from "../tools/types";
import type { AgentStore, PendingApproval } from "./store";

export type AgentEvent =
  | { type: "text_delta"; text: string }
  | { type: "tool_call"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; id: string; name: string; content: string; isError: boolean }
  | { type: "approval_request"; id: string; tool: string; input: Record<string, unknown>; expiresAt: number }
  | { type: "approval_resolved"; id: string; decision: ApprovalDecision }
  | { type: "done"; content: string }
  | { type: "error"; message: string };

export type ApprovalDecision = "approved" | "rejected" | "timeout";

export type RunOutcome =
  | { status: "done"; content: string }
  | { status: "awaiting_approval"; pending: PendingApproval }
  | { status: "max_steps" };

export interface AgentDeps {
  /** Should already be wrapped with `withPiiRedaction`; the loop itself is PII-agnostic. */
  provider: LLMProvider;
  tools: readonly Tool[];
  store: AgentStore;
  audit: AuditSink;
  emit: (event: AgentEvent) => void;
  system: string;
  approvalTimeoutMs: number;
  /** Applied to tool arguments before they are written to the audit log. */
  redact: (text: string) => string;
  now?: () => number;
}

/** Model calls per run before giving up, so a looping model cannot run forever. */
const MAX_STEPS = 8;

/** History sent per model call, in characters of JSON (very roughly 50k tokens). */
const MAX_HISTORY_CHARS = 200_000;

/**
 * The newest whole turns that fit the limit, so long sessions keep working. Cuts only at a user message, which keeps
 * every tool call together with its result.
 * shortcut: the current turn is always sent in full, summarize or trim tool results if one turn can exceed the model's limit.
 */
function recentTurns(messages: ChatMessage[]): ChatMessage[] {
  let start = 0;
  let size = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    size += JSON.stringify(messages[i]).length;
    if (size > MAX_HISTORY_CHARS && start > 0) break;
    if (messages[i]?.role === "user") start = i;
  }
  return messages.slice(start);
}

export class ApprovalError extends Error {
  override readonly name = "ApprovalError";
}

/**
 * The agent loop: model call -> tool calls -> model call ... until the model stops calling tools.
 * State is written to the store after every step, so a run can pause for approval (or the DO can be evicted)
 * and resume later from exactly where it stopped.
 */
export class AgentRunner {
  private readonly now: () => number;
  constructor(private readonly deps: AgentDeps) {
    this.now = deps.now ?? Date.now;
  }

  async sendUserMessage(text: string, ctx: ToolContext): Promise<RunOutcome> {
    if (this.deps.store.pending()) throw new ApprovalError("an approval is pending; approve or reject it first");
    this.repairDanglingToolCalls();
    this.deps.store.append({ role: "user", content: text });
    return this.loop(ctx);
  }

  async resolveApproval(id: string, decision: ApprovalDecision, ctx: ToolContext): Promise<RunOutcome> {
    const pending = this.deps.store.pending();
    if (!pending || pending.id !== id) throw new ApprovalError(`no pending approval with id ${id}`);
    if (decision !== "timeout" && ctx.principal.userId !== pending.principal.userId) {
      throw new ApprovalError("only the user the agent is acting for can resolve this approval");
    }
    // Cleared before executing, deliberately: if the DO dies mid-call the approval is not replayed, so an approved
    // side effect runs at most once. The interrupted call is closed out by repairDanglingToolCalls on the next turn.
    this.deps.store.setPending(null);
    this.deps.emit({ type: "approval_resolved", id, decision });

    const call = pending.toolCall;
    const tool = this.deps.tools.find((t) => t.name === call.name);
    if (decision === "approved") {
      if (tool) await this.execute(tool, call, ctx, "approved");
      else {
        this.auditCall(ctx.principal, call, null, "error", "approved, but the tool is currently unavailable");
        this.addResult(call, "Tool call approved but not executed: the tool is currently unavailable.", true);
      }
    } else if (decision === "rejected") {
      this.auditCall(ctx.principal, call, tool?.scope ?? null, "rejected", "rejected by the user");
      this.addResult(call, "Tool call not executed: rejected by the user.", true);
    } else {
      // Attribute the timeout to the principal that requested the call (e.g. a scheduled run), not the wrap-up token.
      this.auditCall(pending.principal, call, tool?.scope ?? null, "timeout", "approval timed out");
      this.addResult(call, "Tool call not executed: approval timed out.", true);
      // Nobody is present to approve further calls and the token may have expired: skip the rest of the batch,
      // and let the model explain what happened without any tools.
      for (const rest of pending.remaining) {
        this.auditCall(pending.principal, rest, null, "timeout", "skipped after an earlier approval timed out");
        this.addResult(rest, "Tool call skipped: an earlier approval timed out.", true);
      }
      return this.loop(ctx, []);
    }

    const paused = await this.processToolCalls(pending.remaining, ctx, this.deps.tools);
    if (paused) return paused;
    return this.loop(ctx);
  }

  private async loop(ctx: ToolContext, tools: readonly Tool[] = this.deps.tools): Promise<RunOutcome> {
    const { provider, store, emit } = this.deps;
    const visible = tools.filter((t) => hasScope(ctx.principal, t.scope));
    for (let step = 0; step < MAX_STEPS; step++) {
      const response = await provider.chat(
        { system: this.deps.system, messages: recentTurns(store.messages()), tools: visible.map(toSpec) },
        (text) => emit({ type: "text_delta", text }),
      );
      // Cut off by the token limit, a filter or a dropped connection: never act on it or present it as complete.
      if (response.stopReason === "max_tokens" || response.stopReason === "other") {
        throw new Error(`the model stopped before finishing its answer (${response.stopReason})`);
      }
      // Some APIs reject a history that contains an assistant message with neither text nor tool calls.
      if (response.content || response.toolCalls.length) {
        store.append({
          role: "assistant",
          content: response.content,
          ...(response.toolCalls.length && { toolCalls: response.toolCalls }),
        });
      }
      if (response.toolCalls.length === 0) {
        emit({ type: "done", content: response.content });
        return { status: "done", content: response.content };
      }
      const paused = await this.processToolCalls(response.toolCalls, ctx, tools);
      if (paused) return paused;
    }
    emit({ type: "error", message: "stopped: too many steps" });
    return { status: "max_steps" };
  }

  /** Runs calls in order; returns an outcome only if it had to pause for approval. */
  private async processToolCalls(calls: ToolCall[], ctx: ToolContext, tools: readonly Tool[]): Promise<RunOutcome | null> {
    for (const [i, call] of calls.entries()) {
      this.deps.emit({ type: "tool_call", id: call.id, name: call.name, input: call.input });
      const tool = tools.find((t) => t.name === call.name);
      if (!tool) {
        this.auditCall(ctx.principal, call, null, "denied", "unknown tool");
        this.addResult(call, `Unknown tool "${call.name}".`, true);
        continue;
      }
      const denial = this.authorize(tool, ctx.principal);
      if (denial) {
        this.auditCall(ctx.principal, call, tool.scope ?? null, "denied", denial);
        this.addResult(call, `Forbidden: ${denial}.`, true);
        continue;
      }
      if (tool.requiresApproval) {
        const pending: PendingApproval = {
          id: call.id,
          toolCall: call,
          remaining: calls.slice(i + 1),
          expiresAt: this.now() + this.deps.approvalTimeoutMs,
          principal: ctx.principal,
        };
        this.deps.store.setPending(pending);
        this.auditCall(ctx.principal, call, tool.scope ?? null, "pending", "awaiting human approval");
        this.deps.emit({ type: "approval_request", id: call.id, tool: call.name, input: call.input, expiresAt: pending.expiresAt });
        return { status: "awaiting_approval", pending };
      }
      await this.execute(tool, call, ctx, "allowed");
    }
    return null;
  }

  private authorize(tool: Tool, principal: Principal): string | null {
    if (principal.expiresAt <= this.now()) return "delegation token expired";
    if (!hasScope(principal, tool.scope)) return `token lacks scope "${tool.scope}"`;
    return null;
  }

  private async execute(tool: Tool, call: ToolCall, ctx: ToolContext, decision: AuditDecision): Promise<void> {
    // Re-check at execution time: an approval may arrive with a different (or expired) token than the request.
    const denial = this.authorize(tool, ctx.principal);
    if (denial) {
      this.auditCall(ctx.principal, call, tool.scope ?? null, "denied", denial);
      this.addResult(call, `Forbidden: ${denial}.`, true);
      return;
    }
    try {
      const result = await tool.execute(call.input, ctx);
      this.auditCall(ctx.principal, call, tool.scope ?? null, result.isError ? "error" : decision);
      this.addResult(call, result.content, result.isError ?? false);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.auditCall(ctx.principal, call, tool.scope ?? null, "error", message);
      this.addResult(call, `Tool failed: ${message}`, true);
    }
  }

  private addResult(call: ToolCall, content: string, isError: boolean): void {
    const msg: ChatMessage = { role: "tool", toolCallId: call.id, name: call.name, content, ...(isError && { isError }) };
    this.deps.store.append(msg);
    this.deps.emit({ type: "tool_result", id: call.id, name: call.name, content, isError });
  }

  private auditCall(p: Principal, call: ToolCall, scope: string | null, decision: AuditDecision, detail?: string): void {
    this.deps.audit.record({
      ts: this.now(),
      actor: p.actor,
      onBehalfOf: p.userId,
      tokenId: p.tokenId,
      tool: call.name,
      scope,
      decision,
      args: this.deps.redact(JSON.stringify(call.input)),
      ...(detail && { detail: this.deps.redact(detail) }),
    });
  }

  /** If the DO died mid-run, close out tool calls that never got a result so the history stays valid for the model. */
  private repairDanglingToolCalls(): void {
    const messages = this.deps.store.messages();
    const answered = new Set(messages.flatMap((m) => (m.role === "tool" ? [m.toolCallId] : [])));
    for (const m of messages) {
      if (m.role !== "assistant") continue;
      for (const c of m.toolCalls ?? []) {
        if (!answered.has(c.id)) this.addResult(c, "Tool call interrupted before completion.", true);
      }
    }
  }
}

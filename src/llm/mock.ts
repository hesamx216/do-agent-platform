import type { ChatRequest, ChatResponse, LLMProvider, ToolCall } from "./types";

/**
 * Deterministic, offline stand-in for an LLM, used by `wrangler dev` without an API key, by tests and by the
 * eval harness in CI. It routes on keywords in the latest user message and, like a real model, only ever sees
 * what the PII middleware lets through. It deliberately does NOT filter by the tools it was offered, so it also
 * plays the role of a model that hallucinates or is prompt-injected into calling a tool it should not.
 */
export class MockProvider implements LLMProvider {
  readonly name = "mock";

  async chat(request: ChatRequest, onText?: (delta: string) => void): Promise<ChatResponse> {
    const last = request.messages[request.messages.length - 1];
    let content: string;
    let toolCalls: ToolCall[] = [];

    if (last?.role === "tool") {
      const results = trailingToolResults(request);
      content = results
        .map((r) => (r.isError ? `I could not complete ${r.name}: ${r.content}` : `Result of ${r.name}: ${r.content}`))
        .join("\n");
    } else if (last?.role === "user") {
      toolCalls = this.route(last.content);
      const placeholders = [...new Set(last.content.match(/\[(?:EMAIL|PHONE|CPR|IBAN)_\d+\]/g) ?? [])];
      content =
        toolCalls.length > 0 ? `Let me take care of that.`
        : placeholders.length > 0 ? `Noted, I have recorded ${placeholders.join(", ")}.`
        : "I can look up customers and invoices, and send payment reminders.";
    } else {
      content = "Done.";
    }

    for (let i = 0; i < content.length; i += 5) onText?.(content.slice(i, i + 5));
    return { content, toolCalls, stopReason: toolCalls.length ? "tool_use" : "end_turn" };
  }

  private route(text: string): ToolCall[] {
    const t = text.toLowerCase();
    const calls: ToolCall[] = [];
    const call = (name: string, input: Record<string, unknown>): void => {
      calls.push({ id: `mock_${crypto.randomUUID().slice(0, 8)}`, name, input });
    };
    const invoiceIds = [...new Set((text.match(/\bINV-\d+\b/gi) ?? []).map((s) => s.toUpperCase()))];

    if (/\bremind/.test(t)) {
      for (const id of invoiceIds) call("send_payment_reminder", { invoice_id: id });
    } else {
      for (const id of invoiceIds) call("lookup_invoice", { invoice_id: id });
    }
    if (/\bcustomers?\b/.test(t) && /\b(list|all|show|who)\b/.test(t)) {
      const overdue = /\b(overdue|unpaid)\b/.test(t);
      call("list_customers", overdue ? { status: "overdue" } : {});
    }
    if (/\b(time|date|today)\b/.test(t) && calls.length === 0) call("get_current_time", {});
    return calls;
  }
}

function trailingToolResults(request: ChatRequest) {
  const out: { name: string; content: string; isError: boolean }[] = [];
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const m = request.messages[i];
    if (m?.role !== "tool") break;
    out.unshift({ name: m.name, content: m.content, isError: m.isError ?? false });
  }
  return out;
}

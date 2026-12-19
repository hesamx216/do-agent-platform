import type { ChatMessage, ChatRequest, LLMProvider } from "../llm/types";
import { createStreamRestorer, type PiiVault } from "./redact";

/**
 * Wraps a provider so that nothing containing PII crosses the model boundary.
 *
 * Inbound (to the model): system prompt, every message, tool results and prior tool-call arguments are redacted.
 * Outbound (from the model): placeholders issued by this vault are restored in text and tool-call arguments,
 * because both are consumed inside the trust boundary (the requesting user's own socket, or tools that run
 * with the user's delegated scopes). Tool results are re-redacted on the next call, so restored values never
 * reach the model.
 */
export function withPiiRedaction(inner: LLMProvider, vault: PiiVault): LLMProvider {
  return {
    name: `${inner.name}+pii`,
    async chat(request, onText) {
      const redacted: ChatRequest = {
        ...request,
        system: vault.redact(request.system),
        messages: request.messages.map((m) => redactMessage(m, vault)),
        tools: request.tools.map((t) => ({ ...t, description: vault.redact(t.description), inputSchema: vault.redactDeep(t.inputSchema) })),
      };
      const restorer = createStreamRestorer(vault);
      const response = await inner.chat(
        redacted,
        onText &&
          ((delta) => {
            const out = restorer.push(delta);
            if (out) onText(out);
          }),
      );
      const tail = restorer.flush();
      if (tail && onText) onText(tail);
      return {
        ...response,
        content: vault.restore(response.content),
        toolCalls: response.toolCalls.map((c) => ({ ...c, input: vault.restoreDeep(c.input) })),
      };
    },
  };
}

function redactMessage(m: ChatMessage, vault: PiiVault): ChatMessage {
  switch (m.role) {
    case "user":
      return { ...m, content: vault.redact(m.content) };
    case "tool":
      return { ...m, content: vault.redact(m.content) };
    case "assistant":
      return {
        ...m,
        content: vault.redact(m.content),
        ...(m.toolCalls && {
          toolCalls: m.toolCalls.map((c) => ({ ...c, input: vault.redactDeep(c.input) })),
        }),
      };
  }
}

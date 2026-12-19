import type { AuditSink } from "../auth/audit";
import type { LLMProvider } from "../llm/types";
import { withPiiRedaction } from "../pii/middleware";
import { PiiVault } from "../pii/redact";
import type { Tool } from "../tools/types";
import { type AgentEvent, AgentRunner } from "./loop";
import type { AgentStore } from "./store";

export const SYSTEM_PROMPT = `You are a bookkeeping assistant acting on behalf of a user.
Use the available tools to look up customers and invoices and to send payment reminders.
Personal data appears as placeholders like [EMAIL_1] or [PHONE_2]; refer to them verbatim and never guess the real value.
Be concise.`;

export interface BuildAgentOptions {
  provider: LLMProvider;
  store: AgentStore;
  tools: readonly Tool[];
  audit: AuditSink;
  emit: (event: AgentEvent) => void;
  approvalTimeoutMs: number;
  system?: string;
  now?: () => number;
}

/** Wires the PII vault (persisted through the store) between the loop and the model. Shared by the DO and the evals. */
export function buildAgent(opts: BuildAgentOptions): AgentRunner {
  const vault = new PiiVault(opts.store.vaultEntries(), (e) => opts.store.addVaultEntry(e));
  return new AgentRunner({
    provider: withPiiRedaction(opts.provider, vault),
    tools: opts.tools,
    store: opts.store,
    audit: opts.audit,
    emit: opts.emit,
    system: opts.system ?? SYSTEM_PROMPT,
    approvalTimeoutMs: opts.approvalTimeoutMs,
    redact: (s) => vault.redact(s),
    ...(opts.now && { now: opts.now }),
  });
}

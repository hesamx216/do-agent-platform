export type AuditDecision = "allowed" | "denied" | "approved" | "rejected" | "timeout" | "error" | "pending";

/** One line per tool call decision: who (actor) did what (tool) on behalf of whom (user), and the outcome. */
export interface AuditEvent {
  ts: number;
  actor: string;
  onBehalfOf: string;
  tokenId: string;
  tool: string;
  scope: string | null;
  decision: AuditDecision;
  /** Arguments and `detail` are redacted before logging so the audit trail does not become a PII store. */
  args: string;
  detail?: string;
}

export interface AuditSink {
  record(event: AuditEvent): void;
}

export class MemoryAuditSink implements AuditSink {
  readonly events: AuditEvent[] = [];
  record(event: AuditEvent): void {
    this.events.push(event);
  }
}

export const consoleAuditSink: AuditSink = {
  record(event) {
    console.log(JSON.stringify({ type: "audit", ...event }));
  },
};

export function fanOut(...sinks: AuditSink[]): AuditSink {
  return { record: (e) => sinks.forEach((s) => s.record(e)) };
}

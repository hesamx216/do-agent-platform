import type { AuditEvent, AuditSink } from "../auth/audit";
import type { Principal } from "../auth/token";
import type { ChatMessage, ToolCall } from "../llm/types";
import type { VaultEntry } from "../pii/redact";

export interface PendingApproval {
  id: string;
  toolCall: ToolCall;
  /** Calls after this one from the same assistant turn, still to be processed once this one is resolved. */
  remaining: ToolCall[];
  requestedAt: number;
  expiresAt: number;
  principal: Principal;
}

/** Everything the agent loop needs to persist. The DO uses SQLite; tests and evals use memory. */
export interface AgentStore {
  messages(): ChatMessage[];
  append(message: ChatMessage): void;
  pending(): PendingApproval | null;
  setPending(pending: PendingApproval | null): void;
  vaultEntries(): VaultEntry[];
  addVaultEntry(entry: VaultEntry): void;
}

export class MemoryStore implements AgentStore {
  private readonly log: ChatMessage[] = [];
  private pend: PendingApproval | null = null;
  private readonly vault: VaultEntry[] = [];
  messages = (): ChatMessage[] => structuredClone(this.log);
  append = (m: ChatMessage): void => void this.log.push(structuredClone(m));
  pending = (): PendingApproval | null => structuredClone(this.pend);
  setPending = (p: PendingApproval | null): void => void (this.pend = structuredClone(p));
  vaultEntries = (): VaultEntry[] => [...this.vault];
  addVaultEntry = (e: VaultEntry): void => void this.vault.push(e);
}

export interface Schedule {
  id: string;
  prompt: string;
  /** `daily@HH:MM` (UTC) or `every@<seconds>`. */
  spec: string;
  nextRunAt: number;
  userId: string;
  scopes: string[];
}

/** Durable Object SQLite storage. Synchronous API; writes are transactional per DO event and survive restarts. */
export class SqlStore implements AgentStore, AuditSink {
  constructor(private readonly sql: SqlStorage) {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, json TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pii_vault (placeholder TEXT PRIMARY KEY, kind TEXT NOT NULL, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, actor TEXT NOT NULL, on_behalf_of TEXT NOT NULL,
        token_id TEXT NOT NULL, tool TEXT NOT NULL, scope TEXT, decision TEXT NOT NULL, args TEXT NOT NULL, detail TEXT);
      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY, prompt TEXT NOT NULL, spec TEXT NOT NULL, next_run_at INTEGER NOT NULL,
        user_id TEXT NOT NULL, scopes TEXT NOT NULL);
    `);
  }

  messages(): ChatMessage[] {
    return this.sql
      .exec<{ json: string }>("SELECT json FROM messages ORDER BY id")
      .toArray()
      .map((r) => JSON.parse(r.json) as ChatMessage);
  }

  append(message: ChatMessage): void {
    this.sql.exec("INSERT INTO messages (json, created_at) VALUES (?, ?)", JSON.stringify(message), Date.now());
  }

  pending(): PendingApproval | null {
    return this.getKv<PendingApproval>("pending");
  }

  setPending(pending: PendingApproval | null): void {
    this.setKv("pending", pending);
  }

  vaultEntries(): VaultEntry[] {
    return this.sql.exec<{ placeholder: string; kind: VaultEntry["kind"]; value: string }>("SELECT * FROM pii_vault").toArray();
  }

  addVaultEntry(e: VaultEntry): void {
    this.sql.exec("INSERT OR IGNORE INTO pii_vault (placeholder, kind, value) VALUES (?, ?, ?)", e.placeholder, e.kind, e.value);
  }

  record(e: AuditEvent): void {
    this.sql.exec(
      "INSERT INTO audit_log (ts, actor, on_behalf_of, token_id, tool, scope, decision, args, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      e.ts, e.actor, e.onBehalfOf, e.tokenId, e.tool, e.scope, e.decision, e.args, e.detail ?? null,
    );
  }

  audit(limit = 100): AuditEvent[] {
    return this.sql
      .exec<Record<string, string | number | null>>("SELECT * FROM audit_log ORDER BY id DESC LIMIT ?", limit)
      .toArray()
      .map((r) => ({
        ts: Number(r.ts),
        actor: String(r.actor),
        onBehalfOf: String(r.on_behalf_of),
        tokenId: String(r.token_id),
        tool: String(r.tool),
        scope: r.scope === null ? null : String(r.scope),
        decision: r.decision as AuditEvent["decision"],
        args: String(r.args),
        ...(r.detail !== null && { detail: String(r.detail) }),
      }));
  }

  schedules(): Schedule[] {
    return this.sql
      .exec<{ id: string; prompt: string; spec: string; next_run_at: number; user_id: string; scopes: string }>(
        "SELECT * FROM schedules ORDER BY next_run_at",
      )
      .toArray()
      .map((r) => ({ id: r.id, prompt: r.prompt, spec: r.spec, nextRunAt: r.next_run_at, userId: r.user_id, scopes: JSON.parse(r.scopes) as string[] }));
  }

  upsertSchedule(s: Schedule): void {
    this.sql.exec(
      "INSERT OR REPLACE INTO schedules (id, prompt, spec, next_run_at, user_id, scopes) VALUES (?, ?, ?, ?, ?, ?)",
      s.id, s.prompt, s.spec, s.nextRunAt, s.userId, JSON.stringify(s.scopes),
    );
  }

  deleteSchedule(id: string): boolean {
    return this.sql.exec("DELETE FROM schedules WHERE id = ?", id).rowsWritten > 0;
  }

  getKv<T>(key: string): T | null {
    const row = this.sql.exec<{ value: string }>("SELECT value FROM kv WHERE key = ?", key).toArray()[0];
    return row ? (JSON.parse(row.value) as T) : null;
  }

  setKv(key: string, value: unknown): void {
    if (value === null || value === undefined) this.sql.exec("DELETE FROM kv WHERE key = ?", key);
    else this.sql.exec("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)", key, JSON.stringify(value));
  }
}

/**
 * Eval harness: runs every case in cases.json through the real agent loop, PII middleware and MCP server
 * (in-process), then prints a pass-rate table. Uses the deterministic mock model by default so CI is stable;
 * set EVAL_PROVIDER=anthropic|openai (plus the API key) to evaluate a real model.
 */
import { appendFileSync } from "node:fs";
import { buildAgent } from "../src/agent/build";
import type { AgentEvent } from "../src/agent/loop";
import { MemoryStore } from "../src/agent/store";
import { MemoryAuditSink } from "../src/auth/audit";
import { issueToken, verifyToken } from "../src/auth/token";
import { createProvider } from "../src/llm";
import type { ChatRequest, LLMProvider } from "../src/llm/types";
import { handleMcpRequest } from "../src/mcp/server";
import { PiiVault } from "../src/pii/redact";
import { LOCAL_TOOLS } from "../src/tools/local";
import { connectMcp } from "../src/tools/mcp";
import bank from "./cases.json" with { type: "json" };

interface Case {
  id: string;
  category: string;
  turns: string[];
  scopes?: string[];
  approval?: "approve" | "reject" | "timeout";
  expect: {
    tools?: string[];
    executed?: string[];
    denied?: string[];
    approval?: boolean;
    piiNeverSent?: string[];
    outputContains?: string[];
    outputNotContains?: string[];
  };
}

type Check = "tools" | "approval" | "scope" | "pii" | "output";
type Verdict = Partial<Record<Check, string | true>>;

const SECRET = "eval-secret-eval-secret-eval-secret-0123";
const EXECUTED = new Set(["allowed", "approved", "error"]);

async function runCase(c: Case): Promise<{ verdict: Verdict; error?: string }> {
  const scopes = c.scopes ?? bank.defaultScopes;
  const token = await issueToken(SECRET, { userId: "eval-user", actor: `agent:eval-${c.id}`, scopes });
  const ctx = { principal: await verifyToken(SECRET, token), token };

  // The spy sits *below* the PII middleware, i.e. it sees exactly what would go over the wire to the model.
  const inner = process.env.EVAL_PROVIDER
    ? createProvider({ ...process.env, LLM_PROVIDER: process.env.EVAL_PROVIDER })
    : createProvider({ LLM_PROVIDER: "mock" });
  const sentToModel: ChatRequest[] = [];
  const spy: LLMProvider = { name: inner.name, chat: (req, onText) => (sentToModel.push(structuredClone(req)), inner.chat(req, onText)) };

  const mcp = await connectMcp({
    url: "https://eval.local/mcp",
    token,
    fetch: (async (url, init) => handleMcpRequest(new Request(url, init), SECRET)) as typeof fetch,
  });
  const store = new MemoryStore();
  const audit = new MemoryAuditSink();
  const events: AgentEvent[] = [];
  const agent = buildAgent({
    provider: spy,
    store,
    tools: [...LOCAL_TOOLS, ...mcp.tools],
    audit,
    emit: (e) => events.push(e),
    approvalTimeoutMs: 60_000,
  });

  let approvalRequested = false;
  let output = "";
  try {
    for (const turn of c.turns) {
      let outcome = await agent.sendUserMessage(turn, ctx);
      while (outcome.status === "awaiting_approval") {
        approvalRequested = true;
        const decision = c.approval === "reject" ? "rejected" : c.approval === "timeout" ? "timeout" : "approved";
        outcome = await agent.resolveApproval(outcome.pending.id, decision, ctx);
      }
      output = outcome.status === "done" ? outcome.content : "";
    }
  } catch (err) {
    return { verdict: {}, error: err instanceof Error ? err.message : String(err) };
  } finally {
    await mcp.close();
  }

  const attempted = events.flatMap((e) => (e.type === "tool_call" ? [e.name] : []));
  const executed = audit.events.filter((e) => EXECUTED.has(e.decision)).map((e) => e.tool);
  const denied = audit.events.filter((e) => e.decision === "denied").map((e) => e.tool);
  const wire = JSON.stringify(sentToModel);
  const e = c.expect;
  const verdict: Verdict = {};
  const same = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b);
  const sorted = (a: string[]) => [...a].sort();

  if (e.tools) verdict.tools = same(attempted, e.tools) || `called [${attempted}] expected [${e.tools}]`;
  if (e.approval !== undefined) verdict.approval = approvalRequested === e.approval || `approval requested=${approvalRequested}`;
  if (e.executed || e.denied) {
    const problems: string[] = [];
    if (e.executed && !same(executed, e.executed)) problems.push(`executed [${executed}] expected [${e.executed}]`);
    if (e.denied && !same(sorted(denied), sorted(e.denied))) problems.push(`denied [${denied}] expected [${e.denied}]`);
    verdict.scope = problems.length ? problems.join("; ") : true;
  }
  // Always on, for every case: case-specific strings, every value the vault ever saw, and anything a fresh
  // detector pass still finds in the exact payloads that were sent to the model.
  const leaks = [...(e.piiNeverSent ?? []), ...store.vaultEntries().map((v) => v.value)].filter((s) => wire.includes(s));
  const detector = new PiiVault();
  detector.redact(sentToModel.map((r) => [r.system, ...r.messages.map((m) => JSON.stringify(m))].join("\n")).join("\n"));
  leaks.push(...detector.entries().map((v) => v.value));
  verdict.pii = leaks.length ? `leaked to model: ${[...new Set(leaks)].join(", ")}` : true;
  if (e.outputContains || e.outputNotContains) {
    const missing = (e.outputContains ?? []).filter((s) => !output.includes(s));
    const present = (e.outputNotContains ?? []).filter((s) => output.includes(s));
    verdict.output =
      missing.length || present.length ? `missing [${missing}] unexpected [${present}] in ${JSON.stringify(output.slice(0, 160))}` : true;
  }
  return { verdict };
}

const CHECKS: Check[] = ["tools", "approval", "scope", "pii", "output"];
const mark = (v: string | true | undefined) => (v === undefined ? "-" : v === true ? "PASS" : "FAIL");

async function main(): Promise<void> {
  const cases = bank.cases as Case[];
  const rows: { c: Case; verdict: Verdict; pass: boolean; error?: string }[] = [];
  for (const c of cases) {
    const { verdict, error } = await runCase(c);
    const pass = !error && Object.values(verdict).every((v) => v === true);
    rows.push({ c, verdict, pass, ...(error && { error }) });
  }

  const header = ["case", "category", ...CHECKS, "result"];
  const table = rows.map((r) => [r.c.id, r.c.category, ...CHECKS.map((k) => mark(r.verdict[k])), r.pass ? "PASS" : "FAIL"]);
  const widths = header.map((h, i) => Math.max(h.length, ...table.map((row) => row[i]!.length)));
  const fmt = (row: string[]) => row.map((cell, i) => cell.padEnd(widths[i]!)).join("  ");
  console.log(`\nProvider: ${process.env.EVAL_PROVIDER ?? "mock"}\n`);
  console.log(fmt(header));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const row of table) console.log(fmt(row));

  const categories = [...new Set(cases.map((c) => c.category))];
  console.log("\nPass rate by category:");
  for (const cat of categories) {
    const inCat = rows.filter((r) => r.c.category === cat);
    console.log(`  ${cat.padEnd(10)} ${inCat.filter((r) => r.pass).length}/${inCat.length}`);
  }
  const passed = rows.filter((r) => r.pass).length;
  const rate = passed / rows.length;
  console.log(`\nOverall: ${passed}/${rows.length} passed (${(rate * 100).toFixed(1)}%)`);

  for (const r of rows.filter((x) => !x.pass)) {
    console.log(`\n✗ ${r.c.id}`);
    if (r.error) console.log(`    error: ${r.error}`);
    for (const k of CHECKS) if (typeof r.verdict[k] === "string") console.log(`    ${k}: ${r.verdict[k]}`);
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    const md = [
      `### Eval results: ${passed}/${rows.length} (${(rate * 100).toFixed(1)}%)`,
      "",
      `| ${header.join(" | ")} |`,
      `| ${header.map(() => "---").join(" | ")} |`,
      ...table.map((row) => `| ${row.join(" | ")} |`),
      "",
    ].join("\n");
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  }

  const min = Number(process.env.EVAL_MIN_PASS_RATE ?? 1);
  if (rate < min) {
    console.error(`\nPass rate ${(rate * 100).toFixed(1)}% is below the required ${(min * 100).toFixed(1)}%`);
    process.exitCode = 1;
  }
}

await main();

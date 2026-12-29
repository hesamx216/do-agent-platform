import { describe, expect, it } from "vitest";
import { withPiiRedaction } from "../../src/pii/middleware";
import { createStreamRestorer, isValidIban, PiiVault, type VaultEntry } from "../../src/pii/redact";
import type { ChatRequest, LLMProvider } from "../../src/llm/types";

describe("PiiVault.redact", () => {
  it.each([
    ["Mail me at Jane.Doe+work@example.co.uk please", "Mail me at [EMAIL_1] please"],
    ["Call +45 12 34 56 78 now", "Call [PHONE_1] now"],
    ["Call 0045 12345678 now", "Call [PHONE_1] now"],
    ["Ring 22 34 56 78.", "Ring [PHONE_1]."],
    ["Ring 2234 5678", "Ring [PHONE_1]"],
    ["Ring 22345678", "Ring [PHONE_1]"],
    ["US office: +1 415 555 2671", "US office: [PHONE_1]"],
    ["CPR 010190-1234 on file", "CPR [CPR_1] on file"],
    ["CPR 0101901234 on file", "CPR [CPR_1] on file"],
    ["Pay to DK50 0040 0440 1162 43 today", "Pay to [IBAN_1] today"],
    ["Pay to DK5000400440116243", "Pay to [IBAN_1]"],
    ["GB82 WEST 1234 5698 7654 32 is the account", "[IBAN_1] is the account"],
    ["lowercase dk50 0040 0440 1162 43 too", "lowercase [IBAN_1] too"],
    ["ref CPR-010190-1234", "ref CPR-[CPR_1]"],
    ["call +45 22 33 44 55-ext", "call [PHONE_1]-ext"],
    ["Skriv til søren@firma.dk", "Skriv til [EMAIL_1]"],
    ["Skriv til kontakt@blåbær.dk", "Skriv til [EMAIL_1]"],
    ["Skriv til kontakt@bla\u030Abær.dk", "Skriv til [EMAIL_1]"], // å as a + combining ring
    [`${"a".repeat(65)}@acme.dk`, "a[EMAIL_1]"], // capped local part keeps long texts fast
    ["Ring 22-33-44-55", "Ring [PHONE_1]"],
    ["Ring 22.33.44.55.", "Ring [PHONE_1]."],
    ["CPR 010190–1234 on file", "CPR [CPR_1] on file"], // en dash
    ["CPR 010190 - 1234 on file", "CPR [CPR_1] on file"],
  ])("redacts %j", (input, expected) => {
    expect(new PiiVault().redact(input)).toBe(expected);
  });

  it.each([
    "Invoice INV-1001 totals 12,500.00 DKK",
    "Order 2024-11-05 shipped",
    "Version 1.2.3 and port 8787",
    "Not a CPR: 991390-1234 (month 13)",
    "Not an IBAN: DK00 0000 0000 0000 00",
    "Year 2026, quantity 1234",
    "Reference 10203040",
  ])("leaves non-PII alone: %j", (input) => {
    expect(new PiiVault().redact(input)).toBe(input);
  });

  it("gives the same value the same placeholder, regardless of formatting", () => {
    const v = new PiiVault();
    expect(v.redact("a@x.dk, A@X.DK, +45 12 34 56 78, +4512345678")).toBe(
      "[EMAIL_1], [EMAIL_1], [PHONE_1], [PHONE_1]",
    );
    expect(v.redact("b@x.dk")).toBe("[EMAIL_2]");
  });

  it("handles several kinds in one string", () => {
    const v = new PiiVault();
    const out = v.redact("jane@acme.dk / 010190-1234 / DK50 0040 0440 1162 43 / 22 33 44 55");
    expect(out).toBe("[EMAIL_1] / [CPR_1] / [IBAN_1] / [PHONE_1]");
  });

  it("validates IBAN checksums", () => {
    expect(isValidIban("DK5000400440116243")).toBe(true);
    expect(isValidIban("DK5100400440116243")).toBe(false);
  });
});

describe("PiiVault.restore", () => {
  it("round-trips redacted text", () => {
    const v = new PiiVault();
    const text = "Contact jane@acme.dk or +45 12 34 56 78";
    expect(v.restore(v.redact(text))).toBe(text);
  });

  it("only restores placeholders it issued", () => {
    const v = new PiiVault();
    v.redact("jane@acme.dk");
    expect(v.restore("[EMAIL_1] and [EMAIL_7] and [FOO_1]")).toBe("jane@acme.dk and [EMAIL_7] and [FOO_1]");
  });

  it("is rebuilt from persisted entries and continues numbering", () => {
    const persisted: VaultEntry[] = [];
    const a = new PiiVault([], (e) => persisted.push(e));
    a.redact("x@y.dk and z@y.dk");
    const b = new PiiVault(persisted);
    expect(b.redact("z@y.dk, new@y.dk")).toBe("[EMAIL_2], [EMAIL_3]");
    expect(b.restore("[EMAIL_1]")).toBe("x@y.dk");
  });

  it("redacts and restores nested objects", () => {
    const v = new PiiVault();
    const r = v.redactDeep({ to: ["jane@acme.dk"], n: 3, meta: { phone: "22345678" } });
    expect(r).toEqual({ to: ["[EMAIL_1]"], n: 3, meta: { phone: "[PHONE_1]" } });
    expect(v.restoreDeep(r)).toEqual({ to: ["jane@acme.dk"], n: 3, meta: { phone: "22345678" } });
  });

  it("redacts object keys too", () => {
    const v = new PiiVault();
    expect(v.redactDeep({ "jane@acme.dk": { ok: true } })).toEqual({ "[EMAIL_1]": { ok: true } });
  });
});

describe("createStreamRestorer", () => {
  it("restores placeholders split across deltas", () => {
    const v = new PiiVault();
    v.redact("jane@acme.dk");
    const r = createStreamRestorer(v);
    const out = ["Hi [EM", "AIL", "_1", "] and [", "x] done"].map((d) => r.push(d)).join("") + r.flush();
    expect(out).toBe("Hi jane@acme.dk and [x] done");
  });

  it("flushes an unterminated bracket", () => {
    const r = createStreamRestorer(new PiiVault());
    expect(r.push("price [EMAIL")).toBe("price ");
    expect(r.flush()).toBe("[EMAIL");
  });
});

describe("withPiiRedaction middleware", () => {
  it("never sends PII to the model and restores it in the output", async () => {
    const seen: ChatRequest[] = [];
    const inner: LLMProvider = {
      name: "spy",
      async chat(req, onText) {
        seen.push(req);
        onText?.("Sure, I will email [EM");
        onText?.("AIL_1].");
        return {
          content: "Sure, I will email [EMAIL_1].",
          toolCalls: [{ id: "t1", name: "send", input: { to: "[EMAIL_1]" } }],
          stopReason: "tool_use",
        };
      },
    };
    const vault = new PiiVault();
    const deltas: string[] = [];
    const res = await withPiiRedaction(inner, vault).chat(
      {
        system: "Operator phone +45 99 88 77 66",
        tools: [{ name: "send", description: "Escalate to boss@acme.dk", inputSchema: { examples: ["ceo@acme.dk"] } }],
        messages: [
          { role: "user", content: "Email jane@acme.dk, CPR 010190-1234" },
          { role: "assistant", content: "", toolCalls: [{ id: "t0", name: "x", input: { iban: "DK5000400440116243" } }] },
          { role: "tool", toolCallId: "t0", name: "x", content: '{"email":"jane@acme.dk"}' },
        ],
      },
      (d) => deltas.push(d),
    );

    const wire = JSON.stringify(seen);
    for (const pii of ["jane@acme.dk", "010190-1234", "DK5000400440116243", "99 88 77 66", "boss@acme.dk", "ceo@acme.dk"]) {
      expect(wire).not.toContain(pii);
    }
    expect(wire).toContain("[EMAIL_1]");
    expect(deltas.join("")).toBe("Sure, I will email jane@acme.dk.");
    expect(res.content).toBe("Sure, I will email jane@acme.dk.");
    expect(res.toolCalls[0]?.input).toEqual({ to: "jane@acme.dk" });
  });
});

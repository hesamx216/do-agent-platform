export type PiiKind = "EMAIL" | "IBAN" | "CPR" | "PHONE";

export interface VaultEntry {
  placeholder: string;
  kind: PiiKind;
  value: string;
}

interface Detector {
  kind: PiiKind;
  pattern: RegExp;
  /** Returns the matched span to redact (may be shorter than the regex match), or null to skip. */
  accept?: (match: string) => string | null;
  normalize: (value: string) => string;
}

const digitsOnly = (s: string): string => s.replace(/\D/g, "");

/** ISO 13616 mod-97 check on a compact IBAN. */
export function isValidIban(compact: string): boolean {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(compact)) return false;
  const rearranged = compact.slice(4) + compact.slice(0, 4);
  let remainder = 0;
  for (const ch of rearranged) {
    const code = ch >= "A" && ch <= "Z" ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of code) remainder = (remainder * 10 + Number(d)) % 97;
  }
  return remainder === 1;
}

/** The IBAN regex is greedy across spaces, so find the longest prefix of the match that passes mod-97. */
function longestValidIbanPrefix(match: string): string | null {
  let compact = "";
  const ends: number[] = [];
  for (let i = 0; i < match.length; i++) {
    const ch = match.charAt(i).toUpperCase();
    if (ch === " ") continue;
    compact += ch;
    ends.push(i + 1);
  }
  for (let len = compact.length; len >= 15; len--) {
    if (isValidIban(compact.slice(0, len))) return match.slice(0, ends[len - 1]);
  }
  return null;
}

function isPlausibleCpr(match: string): boolean {
  const d = digitsOnly(match);
  const day = Number(d.slice(0, 2));
  const month = Number(d.slice(2, 4));
  return day >= 1 && day <= 31 && month >= 1 && month <= 12;
}

// Order matters: earlier detectors win, and their placeholders contain too few digits to re-match later ones.
const DETECTORS: Detector[] = [
  {
    // Any alphabet (søren@blåbær.dk); \p{M} covers letters stored as base + accent. The local part is capped at the
    // RFC limit of 64: unbounded, a long text without "@" takes quadratic time.
    kind: "EMAIL",
    pattern: /[\p{L}\p{M}\p{N}._%+-]{1,64}@[\p{L}\p{M}\p{N}-]+(?:\.[\p{L}\p{M}\p{N}-]+)*\.[\p{L}\p{M}]{2,}/gu,
    normalize: (v) => v.toLowerCase(),
  },
  {
    kind: "IBAN",
    pattern: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}\b/gi,
    accept: longestValidIbanPrefix,
    normalize: (v) => v.replace(/\s/g, "").toUpperCase(),
  },
  {
    // Danish CPR: DDMMYY-SSSS (hyphen or en dash, optional, may be spaced). Modulus-11 is not required since 2007, so only the date is validated.
    kind: "CPR",
    pattern: /(?<!\d)(?<!\d-)\d{6}(?: ?[-–] ?| )?\d{4}(?!\d)(?!-\d)/g,
    accept: (m) => (isPlausibleCpr(m) ? m : null),
    normalize: digitsOnly,
  },
  {
    // International (+45 / 0045 ...) or Danish 8-digit local numbers ("22 34 56 78", "22345678", "2234 5678", "22-34-56-78").
    // Danish subscriber numbers never start with 0 or 1; the digit-group lookarounds avoid matching inside longer runs.
    kind: "PHONE",
    pattern:
      /(?<![\w+]|\d |\d-)(?:(?:\+|00)[1-9]\d{0,2}(?:[ .-]?\d){6,12}|[2-9]\d ?\d{2} ?\d{2} ?\d{2}|[2-9]\d{3} \d{4}|[2-9]\d([.-])\d{2}\1\d{2}\1\d{2})(?!\w| \d|-\d)/g,
    normalize: digitsOnly,
  },
];

const PLACEHOLDER = /\[(EMAIL|IBAN|CPR|PHONE)_(\d+)\]/g;

/**
 * Bidirectional placeholder map. The same value always maps to the same placeholder within a vault,
 * so the model sees a stable, consistent conversation across turns (and across DO restarts when persisted).
 */
export class PiiVault {
  private readonly byPlaceholder = new Map<string, VaultEntry>();
  private readonly byKey = new Map<string, VaultEntry>();
  private readonly counters: Record<PiiKind, number> = { EMAIL: 0, IBAN: 0, CPR: 0, PHONE: 0 };

  constructor(
    entries: readonly VaultEntry[] = [],
    private readonly onNewEntry?: (entry: VaultEntry) => void,
  ) {
    for (const e of entries) this.add(e);
  }

  private add(entry: VaultEntry): void {
    const detector = DETECTORS.find((d) => d.kind === entry.kind);
    const key = `${entry.kind}:${detector ? detector.normalize(entry.value) : entry.value}`;
    this.byPlaceholder.set(entry.placeholder, entry);
    this.byKey.set(key, entry);
    const n = Number(/_(\d+)\]$/.exec(entry.placeholder)?.[1] ?? 0);
    this.counters[entry.kind] = Math.max(this.counters[entry.kind], n);
  }

  private placeholderFor(kind: PiiKind, value: string, normalized: string): string {
    const existing = this.byKey.get(`${kind}:${normalized}`);
    if (existing) return existing.placeholder;
    const entry: VaultEntry = { placeholder: `[${kind}_${this.counters[kind] + 1}]`, kind, value };
    this.add(entry);
    this.onNewEntry?.(entry);
    return entry.placeholder;
  }

  redact(text: string): string {
    let out = text;
    for (const d of DETECTORS) {
      out = out.replace(d.pattern, (match) => {
        const span = d.accept ? d.accept(match) : match;
        if (!span) return match;
        return this.placeholderFor(d.kind, span, d.normalize(span)) + match.slice(span.length);
      });
    }
    return out;
  }

  /** Replaces only placeholders this vault issued; anything else (e.g. a hallucinated `[EMAIL_9]`) is left untouched. */
  restore(text: string): string {
    return text.replace(PLACEHOLDER, (ph) => this.byPlaceholder.get(ph)?.value ?? ph);
  }

  redactDeep<T>(value: T): T {
    return mapStrings(value, (s) => this.redact(s));
  }

  restoreDeep<T>(value: T): T {
    return mapStrings(value, (s) => this.restore(s));
  }

  entries(): VaultEntry[] {
    return [...this.byPlaceholder.values()];
  }
}

function mapStrings<T>(value: T, fn: (s: string) => string): T {
  if (typeof value === "string") return fn(value) as T;
  if (Array.isArray(value)) return value.map((v: unknown) => mapStrings(v, fn)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [fn(k), mapStrings(v, fn)]),
    ) as T;
  }
  return value;
}

const MAX_PLACEHOLDER_LEN = 24;
const PARTIAL_PLACEHOLDER = /^\[[A-Z]*(?:_\d*)?$/;

/**
 * Restores placeholders in a token stream. A placeholder can be split across deltas
 * ("[EMA" + "IL_1]"), so a possible partial placeholder at the end of the buffer is held back.
 */
export function createStreamRestorer(vault: PiiVault): { push(delta: string): string; flush(): string } {
  let buffer = "";
  return {
    push(delta) {
      buffer += delta;
      const open = buffer.lastIndexOf("[");
      if (open !== -1) {
        const tail = buffer.slice(open);
        if (tail.length < MAX_PLACEHOLDER_LEN && PARTIAL_PLACEHOLDER.test(tail)) {
          const head = buffer.slice(0, open);
          buffer = tail;
          return vault.restore(head);
        }
      }
      const out = vault.restore(buffer);
      buffer = "";
      return out;
    },
    flush() {
      const out = vault.restore(buffer);
      buffer = "";
      return out;
    },
  };
}

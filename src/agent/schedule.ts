const DAILY = /^daily@([01]\d|2[0-3]):([0-5]\d)$/;
const EVERY = /^every@(\d+)$/;
export const MIN_INTERVAL_SECONDS = 60;

/** Validates a schedule spec: `daily@HH:MM` (UTC) or `every@<seconds>` (>= 60). Returns an error message or null. */
export function validateSpec(spec: string): string | null {
  if (DAILY.test(spec)) return null;
  const every = EVERY.exec(spec);
  if (every && Number(every[1]) >= MIN_INTERVAL_SECONDS) return null;
  return `invalid schedule "${spec}": use "daily@HH:MM" (UTC) or "every@<seconds>" with at least ${MIN_INTERVAL_SECONDS}s`;
}

/** Next run strictly after `after` (epoch ms). */
export function nextRun(spec: string, after: number): number {
  const daily = DAILY.exec(spec);
  if (daily) {
    const d = new Date(after);
    const at = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), Number(daily[1]), Number(daily[2]));
    return at > after ? at : at + 86_400_000;
  }
  const every = EVERY.exec(spec);
  if (every) return after + Number(every[1]) * 1000;
  throw new Error(validateSpec(spec) ?? "invalid schedule");
}

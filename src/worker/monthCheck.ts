// Last month's day totals, compared once with Deye's own month list (one call) early each month.
// The live poll and the settle-yesterday read can still leave a day wrong for good: before the
// settle path existed, 30 Jun and 31 Jul 2026 were stored as all zeros (Deye published the month's
// last day late) and the last days of Jun-Aug drifted 0.2-0.7 kWh. Deye's month list is the
// certified record, so any day it reports with real figures that D1 lacks or holds differently is
// rewritten. A Deye item with every figure 0 is a placeholder (pre-install / not yet published),
// never a reason to overwrite. State in meta 'month_check' = {ym, at, done}.
type DB = { prepare(sql: string): any };
export type DayTotals = { day: string; gen: number; use: number; buy: number; sell: number; charge: number; discharge: number };
export type MonthCheckState = { ym: string; at: number; done: boolean };
export const MONTH_CHECK_FROM_DAY = 2, MONTH_CHECK_HOUR = 9, MONTH_CHECK_RETRY_S = 3600;
const FIELDS = ["gen", "use", "buy", "sell", "charge", "discharge"] as const;
const TOL = 0.05; // Deye reports 0.1 kWh steps; anything under half a step is the same figure

const bkk = (s: number) => new Date(s * 1000 + 7 * 3600000);
export function prevMonth(now: number): string {
  const d = bkk(now);
  const y = d.getUTCFullYear(), m = d.getUTCMonth(); // m = this month's 0-based index = last month's 1-based
  return m === 0 ? `${y - 1}-12` : `${y}-${String(m).padStart(2, "0")}`;
}

// Rows to write: Deye items for days before `today` with any non-zero figure whose D1 row is
// missing or differs on any field by more than TOL.
export function monthDiff(deye: DayTotals[], d1: DayTotals[], today: string): DayTotals[] {
  const have = new Map(d1.map((r) => [r.day, r]));
  return deye.filter((x) => {
    if (!(x.day < today)) return false;
    if (!FIELDS.some((f) => Number(x[f]) > 0)) return false;
    const r = have.get(x.day);
    return !r || FIELDS.some((f) => Math.abs((Number(r[f]) || 0) - (Number(x[f]) || 0)) > TOL);
  });
}

// fix(ym) reads Deye's month, writes the differing days and returns how many it wrote; it throws
// when Deye can't be read (then retried hourly). Runs once per month, from day 2 after 09:00 BKK
// (after the 08:00 settle of the month's last day).
export async function checkLastMonth(db: DB, now: number, fix: (ym: string) => Promise<number>) {
  const d = bkk(now);
  if (d.getUTCDate() < MONTH_CHECK_FROM_DAY || d.getUTCHours() < MONTH_CHECK_HOUR) return "early";
  const ym = prevMonth(now);
  const r = (await db.prepare("SELECT v FROM meta WHERE k='month_check'").first()) as { v: string } | null;
  let s: MonthCheckState | null = null;
  if (r) { try { s = JSON.parse(r.v); } catch {} }
  if (s && s.ym === ym && (s.done || now - s.at < MONTH_CHECK_RETRY_S)) return s.done ? "done" : "wait";
  let done: boolean, wrote = 0;
  try { wrote = await fix(ym); done = true; } catch { done = false; }
  await db.prepare("INSERT INTO meta (k,v) VALUES ('month_check',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
    .bind(JSON.stringify({ ym, at: now, done } satisfies MonthCheckState)).run();
  return done ? (wrote ? `fixed ${wrote}` : "ok") : "failed";
}

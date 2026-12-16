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
export const MONTH_CHECK_FROM_DAY = 2, MONTH_CHECK_UNTIL_DAY = 8, MONTH_CHECK_HOUR = 9, MONTH_CHECK_RETRY_S = 3600;
const FIELDS = ["gen", "use", "buy", "sell", "charge", "discharge"] as const;
const TOL = 0.05; // Deye reports 0.1 kWh steps; anything under half a step is the same figure

const bkk = (s: number) => new Date(s * 1000 + 7 * 3600000);
export function prevMonth(now: number): string {
  const d = bkk(now);
  const y = d.getUTCFullYear(), m = d.getUTCMonth(); // m = this month's 0-based index = last month's 1-based
  return m === 0 ? `${y - 1}-12` : `${y}-${String(m).padStart(2, "0")}`;
}

// Deye's month answer, read strictly: an explicit success with an items array, every item a real
// calendar date inside `ym` carrying all six figures as finite numbers. An item missing a figure is
// left out (never written as 0 over a stored value); two items for one day, a date outside the
// month or an unreadable envelope make the whole answer unusable (throws).
export function parseMonth(res: any, ym: string): DayTotals[] {
  if (!res || res.success !== true || !Array.isArray(res.stationDataItems)) throw new Error("deye month answer not understood");
  const p2 = (n: number) => String(n).padStart(2, "0");
  const keys = { gen: "generationValue", use: "consumptionValue", buy: "purchaseValue", sell: "gridValue", charge: "chargeValue", discharge: "dischargeValue" } as const;
  const out: DayTotals[] = [], seen = new Set<string>();
  for (const x of res.stationDataItems) {
    const { year, month, day } = x || {};
    if (![year, month, day].every((v) => Number.isInteger(v) && v > 0)) throw new Error("deye item without a full date");
    const d = `${String(year).padStart(4, "0")}-${p2(month)}-${p2(day)}`;
    const real = new Date(Date.UTC(year, month - 1, day));
    if (real.getUTCMonth() !== month - 1 || real.getUTCDate() !== day || !d.startsWith(ym + "-")) throw new Error(`deye item ${d} is not a day of ${ym}`);
    if (seen.has(d)) throw new Error(`deye returned ${d} twice`);
    seen.add(d);
    const v = FIELDS.map((f) => x[keys[f]]);
    if (!v.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)) continue; // incomplete item: leave the stored row alone
    const [gen, use, buy, sell, charge, discharge] = v as number[];
    out.push({ day: d, gen, use, buy, sell, charge, discharge });
  }
  return out;
}

const nonZero = (r: DayTotals) => FIELDS.some((f) => Number(r[f]) > 0);

// Rows to write: Deye items for days before `today` with any non-zero figure whose D1 row is
// missing or differs on any field by more than TOL.
export function monthDiff(deye: DayTotals[], d1: DayTotals[], today: string): DayTotals[] {
  const have = new Map(d1.map((r) => [r.day, r]));
  return deye.filter((x) => {
    if (!(x.day < today)) return false;
    if (!nonZero(x)) return false;
    const r = have.get(x.day);
    return !r || FIELDS.some((f) => Math.abs((Number(r[f]) || 0) - (Number(x[f]) || 0)) > TOL);
  });
}

// Days still unresolved after the check: every day of the station's active span in this month
// (from the first day either D1 or Deye knows, through the month's last day or yesterday) that has
// no usable Deye item with real figures — absent, partial or all-zero — whatever D1 holds for it,
// since a stored figure without Deye's word may be a stale live reading. An empty Deye month while
// D1 has days for it is a gap for each of those days.
export function monthGaps(deye: DayTotals[], d1: DayTotals[], today: string, ym: string): string[] {
  const real = new Set(deye.filter(nonZero).map((x) => x.day));
  const known = [...deye.map((x) => x.day), ...d1.map((r) => r.day)].filter((d) => d.startsWith(ym + "-") && d < today).sort();
  if (!known.length) return [];
  const [y, m] = ym.split("-").map(Number);
  const gaps: string[] = [];
  for (let t = Date.parse(known[0] + "T00:00:00Z"), end = Date.UTC(y, m, 0); t <= end; t += 86400000) {
    const d = new Date(t).toISOString().slice(0, 10);
    if (d >= today) break;
    if (!real.has(d)) gaps.push(d);
  }
  return gaps;
}

// fix(ym) reads Deye's month, writes the differing days and returns how many it wrote plus the
// days still unresolved; it throws when Deye can't be read. Runs from day 2 after 09:00 BKK (after
// the 08:00 settle of the month's last day); a failed or incomplete check is retried hourly until
// MONTH_CHECK_UNTIL_DAY (Deye can publish a month-end day late; a genuine zero day must not retry
// all month), then the month is closed.
export async function checkLastMonth(db: DB, now: number, fix: (ym: string) => Promise<{ wrote: number; gaps: number }>) {
  const d = bkk(now);
  if (d.getUTCDate() < MONTH_CHECK_FROM_DAY || d.getUTCHours() < MONTH_CHECK_HOUR) return "early";
  const ym = prevMonth(now);
  const r = (await db.prepare("SELECT v FROM meta WHERE k='month_check'").first()) as { v: string } | null;
  let s: MonthCheckState | null = null;
  if (r) { try { s = JSON.parse(r.v); } catch {} }
  if (s && s.ym === ym && (s.done || now - s.at < MONTH_CHECK_RETRY_S)) return s.done ? "done" : "wait";
  let res: { wrote: number; gaps: number } | null;
  try { res = await fix(ym); } catch { res = null; }
  const last = d.getUTCDate() >= MONTH_CHECK_UNTIL_DAY;
  const done = last || res?.gaps === 0;
  await db.prepare("INSERT INTO meta (k,v) VALUES ('month_check',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
    .bind(JSON.stringify({ ym, at: now, done } satisfies MonthCheckState)).run();
  if (!res) return last ? "failed (closed)" : "failed";
  const tag = res.wrote ? `fixed ${res.wrote}` : "ok";
  return res.gaps ? `${tag}, ${res.gaps} gap(s)${done ? " (closed)" : ""}` : tag;
}

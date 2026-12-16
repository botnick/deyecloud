import { describe, it, expect } from "vitest";
// @ts-expect-error — node:sqlite (Node ≥22) has no type declarations in this project
import { DatabaseSync } from "node:sqlite";
import { checkLastMonth, monthDiff, monthGaps, parseMonth, prevMonth, MONTH_CHECK_RETRY_S, type DayTotals } from "../../worker/monthCheck";

function mk() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT)");
  const DB = {
    prepare(sql: string) {
      const bind = (...a: any[]): any => ({ bind, async first() { return db.prepare(sql).get(...a) ?? null; }, async run() { return db.prepare(sql).run(...a); } });
      return bind();
    },
  };
  return { DB };
}
const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const row = (day: string, gen: number, use = 40, buy = 10, sell = 0, charge = 12, discharge = 11): DayTotals => ({ day, gen, use, buy, sell, charge, discharge });

describe("prevMonth (Bangkok time)", () => {
  it("rolls over the year and uses Bangkok midnight", () => {
    expect(prevMonth(at("2027-01-02T09:00:00+07:00"))).toBe("2026-12");
    expect(prevMonth(at("2026-08-02T09:00:00+07:00"))).toBe("2026-07");
    expect(prevMonth(at("2026-08-01T00:30:00+07:00"))).toBe("2026-07"); // still 31 Jul in UTC
    expect(prevMonth(at("2026-07-31T23:30:00+07:00"))).toBe("2026-06");
  });
});

describe("monthDiff", () => {
  it("rewrites the all-zero month-end row and small drifts (30 Jun 2026 case)", () => {
    const deye = [row("2026-06-29", 49.4, 73.1, 23.8), row("2026-06-30", 30.4, 45.5, 16.4, 0.1, 13.8, 12.6)];
    const d1 = [row("2026-06-29", 49.4, 72.7, 23.4), row("2026-06-30", 0, 0, 0, 0, 0, 0)];
    expect(monthDiff(deye, d1, "2026-12-16").map((r) => r.day)).toEqual(["2026-06-29", "2026-06-30"]);
  });
  it("adds a day D1 lacks, leaves equal days (within 0.05) alone", () => {
    const deye = [row("2026-07-01", 40), row("2026-07-02", 41.2)];
    const d1 = [row("2026-07-02", 41.2000001)];
    expect(monthDiff(deye, d1, "2026-12-16").map((r) => r.day)).toEqual(["2026-07-01"]);
  });
  it("never writes a Deye all-zero placeholder over a stored day", () => {
    expect(monthDiff([row("2026-06-02", 0, 0, 0, 0, 0, 0)], [row("2026-06-02", 1.1)], "2026-12-16")).toEqual([]);
  });
  it("skips today and later (the live poll owns today)", () => {
    expect(monthDiff([row("2026-12-16", 5), row("2026-12-15", 29.3)], [], "2026-12-16").map((r) => r.day)).toEqual(["2026-12-15"]);
  });
});

describe("checkLastMonth", () => {
  it("waits for day 2 after 09:00, runs once, then is done for the month", async () => {
    const { DB } = mk();
    const asked: string[] = [];
    const fix = async (ym: string) => { asked.push(ym); return { wrote: 2, gaps: 0 }; };
    expect(await checkLastMonth(DB, at("2026-08-01T12:00:00+07:00"), fix)).toBe("early");
    expect(await checkLastMonth(DB, at("2026-08-02T08:30:00+07:00"), fix)).toBe("early");
    expect(await checkLastMonth(DB, at("2026-08-02T09:05:00+07:00"), fix)).toBe("fixed 2");
    expect(await checkLastMonth(DB, at("2026-08-02T15:00:00+07:00"), fix)).toBe("done");
    expect(await checkLastMonth(DB, at("2026-08-20T15:00:00+07:00"), fix)).toBe("done");
    expect(await checkLastMonth(DB, at("2026-09-02T10:00:00+07:00"), async () => ({ wrote: 0, gaps: 0 }))).toBe("ok");
    expect(asked).toEqual(["2026-07"]);
  });
  it("retries hourly while Deye fails", async () => {
    const { DB } = mk();
    let fail = true, calls = 0;
    const fix = async () => { calls++; if (fail) throw new Error("deye down"); return { wrote: 0, gaps: 0 }; };
    const t = at("2026-12-02T09:10:00+07:00");
    expect(await checkLastMonth(DB, t, fix)).toBe("failed");
    expect(await checkLastMonth(DB, t + 600, fix)).toBe("wait");
    fail = false;
    expect(await checkLastMonth(DB, t + MONTH_CHECK_RETRY_S, fix)).toBe("ok");
    expect(calls).toBe(2);
  });
});

const item = (day: number, gen: any = 30.4, extra: any = {}) => ({ year: 2026, month: 6, day, generationValue: gen, consumptionValue: 45.5, purchaseValue: 16.4, gridValue: 0.1, chargeValue: 13.8, dischargeValue: 12.6, ...extra });
const ok = (...items: any[]) => ({ success: true, stationDataItems: items });

describe("parseMonth (codex P1: partial or odd answers never overwrite good rows)", () => {
  it("reads a complete item", () => {
    expect(parseMonth(ok(item(30)), "2026-06")).toEqual([{ day: "2026-06-30", gen: 30.4, use: 45.5, buy: 16.4, sell: 0.1, charge: 13.8, discharge: 12.6 }]);
  });
  it("leaves out items missing any figure (null generation, generation only)", () => {
    expect(parseMonth(ok(item(30, null)), "2026-06")).toEqual([]);
    expect(parseMonth(ok({ year: 2026, month: 6, day: 30, generationValue: 30.4 }), "2026-06")).toEqual([]);
    expect(parseMonth(ok(item(30, "30.4")), "2026-06")).toEqual([]);
  });
  it("rejects the whole answer on a missing date, an impossible date, another month or a duplicate day", () => {
    expect(() => parseMonth(ok(item(30, 30.4, { day: undefined })), "2026-06")).toThrow();
    expect(() => parseMonth(ok(item(31)), "2026-06")).toThrow();
    expect(() => parseMonth(ok(item(1, 30.4, { month: 7 })), "2026-06")).toThrow();
    expect(() => parseMonth(ok(item(30, 31), item(30, 32)), "2026-06")).toThrow(/twice/);
  });
  it("rejects an answer without explicit success and an items array", () => {
    expect(() => parseMonth({ stationDataItems: [item(30)] }, "2026-06")).toThrow();
    expect(() => parseMonth({ success: true }, "2026-06")).toThrow();
    expect(() => parseMonth({ success: false }, "2026-06")).toThrow();
    expect(parseMonth(ok(), "2026-06")).toEqual([]);
  });
});

describe("monthGaps (codex P2: any active day without Deye's real figures keeps the check open)", () => {
  const zero = row("2026-06-30", 0, 0, 0, 0, 0, 0);
  const june = (n: number) => Array.from({ length: n }, (_, i) => row(`2026-06-${String(i + 1).padStart(2, "0")}`, 40));
  it("a stored all-zero day Deye has no real figures for is a gap; one Deye fills is not", () => {
    expect(monthGaps([...june(29)], [...june(29), zero], "2026-12-16", "2026-06")).toEqual(["2026-06-30"]);
    expect(monthGaps([...june(29), { ...zero }], [zero], "2026-12-16", "2026-06")).toEqual(["2026-06-30"]);
    expect(monthGaps(june(30), [zero], "2026-12-16", "2026-06")).toEqual([]);
  });
  it("the month's last day absent from Deye is a gap whether D1 lacks it or holds a stale 30.1", () => {
    expect(monthGaps(june(29), june(29), "2026-12-16", "2026-06")).toEqual(["2026-06-30"]);
    expect(monthGaps(june(29), [row("2026-06-30", 30.1)], "2026-12-16", "2026-06")).toEqual(["2026-06-30"]);
  });
  it("the span starts at the first known day (install 3 Jun), so earlier days are not gaps", () => {
    const fromJun3 = june(30).slice(2);
    expect(monthGaps(fromJun3, fromJun3, "2026-12-16", "2026-06")).toEqual([]);
  });
  it("stops before today for the current month", () => {
    expect(monthGaps([row("2026-12-01", 40)], [], "2026-12-03", "2026-12")).toEqual(["2026-12-02"]);
  });
  it("an empty Deye month while D1 has days: every day of the span is a gap", () => {
    expect(monthGaps([], [row("2026-06-29", 49)], "2026-12-16", "2026-06")).toEqual(["2026-06-29", "2026-06-30"]);
    expect(monthGaps([], [], "2026-12-16", "2026-06")).toEqual([]);
  });
});

describe("checkLastMonth with gaps", () => {
  it("retries hourly while a gap remains, closes once Deye fills it", async () => {
    const { DB } = mk();
    let gaps = 1, calls = 0;
    const fix = async () => { calls++; return { wrote: gaps ? 0 : 1, gaps }; };
    const t = at("2026-07-02T09:10:00+07:00");
    expect(await checkLastMonth(DB, t, fix)).toBe("ok, 1 gap(s)");
    expect(await checkLastMonth(DB, t + 600, fix)).toBe("wait");
    gaps = 0;
    expect(await checkLastMonth(DB, t + MONTH_CHECK_RETRY_S, fix)).toBe("fixed 1");
    expect(await checkLastMonth(DB, t + 2 * MONTH_CHECK_RETRY_S, fix)).toBe("done");
    expect(calls).toBe(2);
  });
  it("a genuine zero day stops retrying on day 8", async () => {
    const { DB } = mk();
    const fix = async () => ({ wrote: 0, gaps: 1 });
    expect(await checkLastMonth(DB, at("2026-07-07T23:00:00+07:00"), fix)).toBe("ok, 1 gap(s)");
    expect(await checkLastMonth(DB, at("2026-07-08T09:30:00+07:00"), fix)).toBe("ok, 1 gap(s) (closed)");
    expect(await checkLastMonth(DB, at("2026-07-20T09:30:00+07:00"), fix)).toBe("done");
  });
  it("a Deye failure on day 8 closes the month too (no retry on 8 Jul 10:10 or 9 Jul)", async () => {
    const { DB } = mk();
    let calls = 0;
    const fix = async () => { calls++; throw new Error("deye down"); };
    expect(await checkLastMonth(DB, at("2026-07-08T09:10:00+07:00"), fix)).toBe("failed (closed)");
    expect(await checkLastMonth(DB, at("2026-07-08T10:10:00+07:00"), fix)).toBe("done");
    expect(await checkLastMonth(DB, at("2026-07-09T09:10:00+07:00"), fix)).toBe("done");
    expect(calls).toBe(1);
  });
});

import { describe, it, expect } from "vitest";
// @ts-expect-error — node:sqlite (Node ≥22) has no type declarations in this project
import { DatabaseSync } from "node:sqlite";
import { checkLastMonth, monthDiff, prevMonth, MONTH_CHECK_RETRY_S, type DayTotals } from "../../worker/monthCheck";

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
    const fix = async (ym: string) => { asked.push(ym); return 2; };
    expect(await checkLastMonth(DB, at("2026-08-01T12:00:00+07:00"), fix)).toBe("early");
    expect(await checkLastMonth(DB, at("2026-08-02T08:30:00+07:00"), fix)).toBe("early");
    expect(await checkLastMonth(DB, at("2026-08-02T09:05:00+07:00"), fix)).toBe("fixed 2");
    expect(await checkLastMonth(DB, at("2026-08-02T15:00:00+07:00"), fix)).toBe("done");
    expect(await checkLastMonth(DB, at("2026-08-20T15:00:00+07:00"), fix)).toBe("done");
    expect(await checkLastMonth(DB, at("2026-09-02T10:00:00+07:00"), async () => 0)).toBe("ok");
    expect(asked).toEqual(["2026-07"]);
  });
  it("retries hourly while Deye fails", async () => {
    const { DB } = mk();
    let fail = true, calls = 0;
    const fix = async () => { calls++; if (fail) throw new Error("deye down"); return 0; };
    const t = at("2026-12-02T09:10:00+07:00");
    expect(await checkLastMonth(DB, t, fix)).toBe("failed");
    expect(await checkLastMonth(DB, t + 600, fix)).toBe("wait");
    fail = false;
    expect(await checkLastMonth(DB, t + MONTH_CHECK_RETRY_S, fix)).toBe("ok");
    expect(calls).toBe(2);
  });
});

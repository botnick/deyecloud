import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { analyzeHistory, wholeUnits } from "../analysis";

const at = (iso: string) => vi.setSystemTime(new Date(iso));
const day = (d: string, gen: number, use = 50, buy = 10) => ({ day: d, gen, use, buy, sell: 0 });
const mon = (month: string, gen: number, days?: number) => ({ month, gen, use: 1500, buy: 500, sell: 0, days });
const find = (r: ReturnType<typeof analyzeHistory>, t: string) => r.find((i) => i.title.includes(t));
const text = (r: ReturnType<typeof analyzeHistory>) => JSON.stringify(r);

describe("month/year insights count whole days and months only", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const dec = [day("2026-12-01", 40), day("2026-12-02", 30), day("2026-12-03", 50), day("2026-12-04", 3, 8, 0)];

  it("month in progress: today is out of the average, worst day, no-buy count and projection", () => {
    at("2026-12-04T02:00:00Z"); // 09:00 BKK
    const r = analyzeHistory("month", dec, 9);
    expect(find(r, "เฉลี่ยวันละ")!.title).toContain("ผลิต 40.0 · ใช้ 50.0");
    expect(find(r, "เฉลี่ยวันละ")!.detail).toBe("จาก 3 วันที่มีข้อมูล ไม่รวมวันนี้");
    expect(find(r, "วันแดดจัดที่สุด")!.sub![0]).toContain("วันที่ 2 (30.0 หน่วย)");
    expect(find(r, "แทบไม่ต้องซื้อไฟ")).toBeUndefined();
    expect(find(r, "คาดผลิตทั้งเดือน")!.title).toContain("1,240"); // 120 so far + 40 × 28 (4th–31st)
    expect(find(r, "สรุปภาพรวม")!.detail).toContain("ผลิต 123 หน่วย"); // the sum still includes today
  });

  it("no projection before three whole days, nor on the last day of the month", () => {
    at("2026-12-03T02:00:00Z");
    expect(find(analyzeHistory("month", dec.slice(0, 3), 9), "คาดผลิต")).toBeUndefined();
    at("2026-12-31T02:00:00Z");
    expect(find(analyzeHistory("month", [...dec.slice(0, 3), day("2026-12-31", 5)], 9), "คาดผลิต")).toBeUndefined();
  });

  it("a sunny penultimate day: the projection is never below what is already made", () => {
    at("2026-12-30T16:30:00Z"); // 23:30 BKK
    const rows = Array.from({ length: 29 }, (_, i) => day(`2026-12-${String(i + 1).padStart(2, "0")}`, 15));
    const r = analyzeHistory("month", [...rows, day("2026-12-30", 50)], 9);
    expect(find(r, "คาดผลิตทั้งเดือน")!.title).toContain("~500 "); // 435 + 50 today + 15 for the 31st
  });

  it("a verified zero month is the lowest; an uncounted or partial zero is not", () => {
    at("2026-12-04T02:00:00Z");
    const low = (aug: ReturnType<typeof mon>) => find(analyzeHistory("year", [mon("2026-07", 1027.8, 31), aug, mon("2026-09", 1100, 30)], 9), "เดือนที่ผลิตดีที่สุด")!.sub![0];
    expect(low(mon("2026-08", 0, 31))).toContain("(0.0 หน่วย)");
    expect(low(mon("2026-08", 0))).toContain("1027.8");
    expect(low(mon("2026-08", 0, 0))).toContain("1027.8");
  });

  it("wholeUnits (shared with the chart captions) drops today and the running month", () => {
    expect(wholeUnits("month", dec, "2026-12-04").map((p) => p.gen)).toEqual([40, 30, 50]);
    expect(wholeUnits("year", [mon("2026-11", 1, 30), mon("2026-10", 1, 29), mon("2026-12", 1, 4)], "2026-12-04").map((p) => p.month)).toEqual(["2026-11"]);
  });

  it("day 1 of a month: only the running figures, nothing averaged over zero days", () => {
    at("2026-12-01T02:00:00Z");
    const r = analyzeHistory("month", [day("2026-12-01", 3)], 9);
    expect(find(r, "เฉลี่ย")).toBeUndefined();
    expect(find(r, "ที่สุด")).toBeUndefined();
    expect(text(r)).not.toMatch(/NaN|Infinity|undefined/);
  });

  it("Bangkok midnight: 00:30 on the 4th already treats the 3rd as whole", () => {
    at("2026-12-03T17:30:00Z");
    expect(find(analyzeHistory("month", dec, 9), "เฉลี่ยวันละ")!.detail).toContain("จาก 3 วัน");
  });

  it("a finished month uses every day", () => {
    at("2027-01-05T02:00:00Z");
    const r = analyzeHistory("month", dec, 9);
    expect(find(r, "เฉลี่ยวันละ")!.detail).toBe("จาก 4 วันที่มีข้อมูล");
    expect(find(r, "คาดผลิต")).toBeUndefined();
  });

  // the site's real 2026: installed 3 June, gaps in Sep and Oct, December running
  const y26 = [mon("2026-06", 877, 28), mon("2026-07", 1027.8, 31), mon("2026-08", 1317.2, 31), mon("2026-09", 1064, 27),
    mon("2026-10", 1105.4, 29), mon("2026-11", 1275.3, 30), mon("2026-12", 900.2, 23)];

  it("year: no average × 12 projection, and only complete months are averaged and ranked", () => {
    at("2026-12-23T04:00:00Z");
    const r = analyzeHistory("year", y26, 9);
    expect(find(r, "คาดผลิต")).toBeUndefined();
    expect(find(r, "เฉลี่ยเดือนละ")!.title).toContain("ผลิต 1206.8");
    expect(find(r, "เฉลี่ยเดือนละ")!.detail).toBe("จาก 3 เดือนที่ข้อมูลครบ ไม่รวมเดือนนี้");
    expect(find(r, "เดือนที่ผลิตดีที่สุด")!.sub![0]).toContain("1027.8");
    expect(find(r, "สรุปภาพรวม")!.detail).toContain("7,567");
  });

  it("January: the year view has no whole month yet and still reads cleanly", () => {
    at("2027-01-10T04:00:00Z");
    const r = analyzeHistory("year", [mon("2027-01", 400, 10)], 9);
    expect(find(r, "เฉลี่ย")).toBeUndefined();
    expect(find(r, "สรุปภาพรวม")!.detail).toContain("ปีนี้ผลิต 400");
    expect(text(r)).not.toMatch(/NaN|Infinity|undefined/);
  });

  it("rows without a day count are taken as whole past months", () => {
    at("2027-03-10T04:00:00Z");
    expect(find(analyzeHistory("year", [mon("2027-01", 1200), mon("2027-02", 1100), mon("2027-03", 300)], 9), "เฉลี่ยเดือนละ")!.detail).toContain("จาก 2 เดือน");
  });
});

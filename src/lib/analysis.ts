import type { Latest } from "./api";
import { DEFAULT_SETTINGS, type Settings } from "./settings";
import { savingsOf } from "./economics";
import { bkkHour, bkkClock, bkkToday } from "./format";

export interface Insight { tone: "ok" | "info" | "warn" | "tip"; title: string; detail: string; sub?: string[]; }

// The tariff is the USER's, not a constant. The money cards (Home/History/Lifetime)
// already run through economics.savingsOf with the saved settings, so the insight
// text has to use the same numbers or the same screen shows two different figures.
// Settings are optional so callers that genuinely have none still work — they fall
// back to the same defaults the settings hook starts from.
const rateOf = (s?: Settings) => (s || DEFAULT_SETTINGS);
const rateNote = (s: Settings) =>
  `คิดที่ค่าไฟ ${s.rate} บาท/หน่วย${s.sellRate > 0 ? ` · ขายไฟ ${s.sellRate} บาท/หน่วย` : ""} (ปรับได้ในตั้งค่า)`;

const b = (n: number) => Math.round(n).toLocaleString("th-TH");
const u = (n: number) => (Number(n) || 0).toFixed(1);

// วิเคราะห์ทั้งหมดคำนวณจากเลขจริง ยึดสมการสมดุลพลังงาน:
//   ผลิต = ใช้เอง + ชาร์จแบต + ไหลย้อน
//   ใช้   = แสงแดดตรง + แบตจ่าย + ซื้อไฟ
export function analyze(l: Latest, capacityKw?: number, settings?: Settings): Insight[] {
  const out: Insight[] = [];
  const st = rateOf(settings);
  const bs = (l.battStatus || "").toUpperCase();
  const hour = bkkHour(l.updatedAt || Date.now() / 1000); // site (Bangkok) clock, not the viewer's
  const daytime = hour >= 6 && hour < 18;
  const kw = (w: number) => (Math.abs(w) / 1000).toFixed(2);
  // ชนิดระบบ: ตรวจว่ามีแบตไหม → on-grid (ไม่มีแบต) จะไม่แสดงการ์ดแบต/บรรทัดแบตที่ทำให้เข้าใจผิด
  const hasBatt = (l.soc || 0) > 0.5 || l.chargeToday > 0.05 || l.dischargeToday > 0.05 || Math.abs(l.battPower) > 15 || /CHARGE|DIS/.test(bs);

  // ----- 0) คำแนะนำ (ดูจากการไหลของไฟจริงตอนนี้ ไม่อิงแค่นาฬิกา) -----
  const producing = l.genPower > 100; // แผงกำลังผลิตจริง = มีแดด ไม่ว่านาฬิกาจะกี่โมง
  const buying = l.gridPower > 20;
  const surplus = l.genPower - l.usePower; // ผลิตมากกว่าที่ใช้ = มีไฟเหลือ
  const discharging = bs.includes("DIS");
  const socR = Math.round(l.soc);
  let rec: string;
  if (producing && surplus > 200) {
    rec = `แดดกำลังดี ผลิตได้มากกว่าที่ใช้อยู่ ~${kw(surplus)} kW — ช่วงนี้เหมาะเปิดเครื่องใช้ไฟฟ้ากำลังสูง (แอร์ เครื่องซักผ้า ปั๊มน้ำ) ได้ใช้ไฟจากแสงอาทิตย์เต็มที่ ไม่เสียค่าไฟ`;
  } else if (producing && buying) {
    rec = `แผงโซลาร์ผลิตไฟอยู่แต่ยังไม่พอกับที่ใช้ กำลังซื้อไฟเสริม ${kw(l.gridPower)} kW — ถ้าเลื่อนเวลาได้ ควรเปิดเครื่องใช้ไฟฟ้ากำลังสูงช่วงแดดจัด (ราว 9:00–15:00 น.) จะคุ้มกว่า`;
  } else if (producing) {
    rec = `ระบบสมดุล — แสงอาทิตย์ที่ผลิตกำลังพอดีกับที่ใช้ไฟอยู่ ไม่ต้องซื้อไฟ`;
  } else if (discharging) {
    rec = `ตอนนี้แผงโซลาร์ไม่ผลิตไฟ กำลังใช้ไฟจากแบตเตอรี่ที่เก็บไว้ (แบตเตอรี่เหลือ ${socR}%) — ${l.soc <= 25 ? "แบตเตอรี่ใกล้หมด แนะนำให้ลดเครื่องใช้ไฟฟ้าขนาดใหญ่ แล้วรอแดดมาชาร์จ" : "ระบบทำงานปกติ ไม่ต้องปรับอะไร"}`;
  } else if (buying) {
    rec = `ตอนนี้แผงโซลาร์ไม่ผลิตไฟ${daytime ? " (แดดน้อย/มีเมฆ)" : " (ช่วงกลางคืน)"} กำลังใช้ไฟจากการไฟฟ้า ${kw(l.gridPower)} kW — เครื่องใช้ไฟฟ้ากำลังสูงควรเปิดช่วงกลางวันที่มีแดด จะประหยัดค่าไฟกว่า`;
  } else {
    rec = `ตอนนี้ใช้ไฟไม่มาก ระบบทำงานปกติ`;
  }
  out.push({ tone: "tip", title: "คำแนะนำ", detail: rec });

  // ----- 1) ตอนนี้ (สมดุลกำลังไฟแบบเรียลไทม์) -----
  const now: string[] = [];
  if (l.genPower > 5) now.push(`แผงโซลาร์ผลิต ${kw(l.genPower)} kW`);
  else now.push(daytime ? "แผงโซลาร์ยังไม่ผลิตไฟ (แดดน้อย/มีเมฆ)" : "ช่วงกลางคืน แผงโซลาร์ไม่ผลิตไฟ");
  if (l.gridPower > 5) now.push(`ดึงจากการไฟฟ้า ${kw(l.gridPower)} kW`);
  else if (l.gridPower < -5) now.push(`ไฟย้อน ${kw(l.gridPower)} kW`);
  if (bs.includes("CHARGE")) now.push(`ชาร์จเข้าแบตเตอรี่ ${kw(l.battPower)} kW`);
  else if (bs.includes("DIS")) now.push(`แบตเตอรี่จ่ายไฟ ${kw(l.battPower)} kW`);
  out.push({
    tone: "info",
    title: `ตอนนี้ ${bkkClock(l.updatedAt || Date.now() / 1000)} น. — ใช้ไฟ ${kw(l.usePower)} kW`,
    detail: now.join(" · "),
  });

  // ----- 2) ผลิตวันนี้ + แยกปลายทาง -----
  const pvDirect = Math.max(0, l.genToday - l.chargeToday - l.sellToday); // แสงอาทิตย์ที่ใช้กับโหลดโดยตรง
  const selfCons = l.genToday > 0.1 ? ((l.genToday - l.sellToday) / l.genToday) * 100 : 0;
  if (l.genToday > 0.1) {
    const sub = [`ใช้ในบ้านโดยตรง ${u(pvDirect)} หน่วย`];
    if (hasBatt) sub.push(`ชาร์จเข้าแบตเตอรี่ ${u(l.chargeToday)} หน่วย`);
    if (l.sellToday > 0.05) sub.push(`ไฟย้อน ${u(l.sellToday)} หน่วย`);
    const psh = capacityKw && capacityKw > 0 ? ` · เทียบแดดเต็มกำลัง ${(l.genToday / capacityKw).toFixed(1)} ชม.` : "";
    out.push({
      tone: "ok",
      title: `ผลิตไฟวันนี้ ${u(l.genToday)} หน่วย`,
      detail: `ใช้พลังงานแสงอาทิตย์ได้คุ้ม ${Math.round(selfCons)}%${psh}`,
      sub,
    });
  }

  // ----- 3) ใช้ไฟวันนี้ + แยกที่มา -----
  if (l.useToday > 0.1) {
    const selfSuff = Math.max(0, Math.min(100, ((l.useToday - l.buyToday) / l.useToday) * 100));
    out.push({
      tone: selfSuff >= 60 ? "ok" : "info",
      title: `ใช้ไฟวันนี้ ${u(l.useToday)} หน่วย`,
      detail: `พึ่งพาตัวเอง ${Math.round(selfSuff)}% (ไฟที่ใช้โดยไม่ต้องซื้อ)`,
      sub: [
        `จากแสงอาทิตย์ตรง ${u(pvDirect)} หน่วย`,
        ...(hasBatt ? [`จากแบตเตอรี่ ${u(l.dischargeToday)} หน่วย`] : []),
        `ซื้อจากการไฟฟ้า ${u(l.buyToday)} หน่วย`,
      ],
    });
  }

  // ----- 4) เงินที่ประหยัด (ค่าไฟที่ผู้ใช้ตั้งไว้ ผ่านสูตรเดียวกับการ์ดเงิน) -----
  if (l.useToday > 0.1) {
    const woSolar = l.useToday * st.rate; // ถ้าไม่มีโซลาร์ ต้องซื้อทั้งหมด
    const cost = l.buyToday * st.rate; // จ่ายจริง
    const saved = savingsOf({ use: l.useToday, buy: l.buyToday, sell: l.sellToday }, st);
    out.push({
      tone: saved < 0 ? "info" : "ok",
      title: saved < 0 ? `วันนี้ค่าไฟเพิ่มสุทธิ ~${b(-saved)} บาท (ซื้อไฟมากกว่าที่ใช้ เช่น ชาร์จแบตจากการไฟฟ้า)` : `วันนี้ประหยัด ~${b(saved)} บาท`,
      detail: `ถ้าไม่มีโซลาร์ต้องจ่าย ~${b(woSolar)} บาท · จ่ายจริงแค่ ~${b(cost)} บาท`,
      sub: [rateNote(st)],
    });
  }

  // ----- 5) แบตเตอรี่ (เฉพาะระบบที่มีแบต — on-grid ไม่มีแบตจะข้ามการ์ดนี้) -----
  if (hasBatt) {
    const battNet = l.chargeToday - l.dischargeToday;
    if (l.soc <= 20) {
      out.push({
        tone: "warn",
        title: `แบตเตอรี่ต่ำ เหลือ ${Math.round(l.soc)}%`,
        detail: bs.includes("CHARGE") ? "กำลังชาร์จอยู่ ระดับจะค่อย ๆ เพิ่มขึ้น" : "ควรลดการใช้ไฟ แล้วรอแดดมาชาร์จ",
      });
    } else {
      out.push({
        tone: "ok",
        title: `แบตเตอรี่ ${Math.round(l.soc)}%`,
        detail: `วันนี้ชาร์จ ${u(l.chargeToday)} หน่วย · จ่ายไฟ ${u(l.dischargeToday)} หน่วย (สุทธิ ${battNet >= 0 ? "+" : ""}${u(battNet)})`,
      });
    }
  }

  return out;
}

const TH_MONTH = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."];
const monthTh = (ym: string) => { const m = Number(String(ym).slice(5, 7)); return TH_MONTH[m - 1] || ym; };

const clockOf = (ts: number) => bkkClock(ts); // site clock — see format.ts
const clamp100 = (x: number) => Math.round(Math.max(0, Math.min(100, x)));

// วิเคราะห์ข้อมูลย้อนหลังของช่วงที่เลือก (วัน = เส้นกำลังไฟ / เดือน·ปี = พลังงานรวมจาก Deye).
// ทุกค่าคำนวณจากตัวเลขจริง — รายวัน integrate เส้นกำลังไฟ (W) เป็นพลังงาน (หน่วย),
// รายเดือน/ปีรวมจากยอด Deye โดยตรง · ค่าไฟใช้ค่าที่ผู้ใช้ตั้งไว้ (ไม่ fix ไว้ในโค้ด).
export interface DayTotals { gen: number; use: number; buy: number; sell: number; charge: number; discharge: number; }
export function analyzeHistory(range: "day" | "month" | "year", points: any[], capacityKw?: number, totals?: DayTotals | null, settings?: Settings): Insight[] {
  if (!points || !points.length) return [];
  const cap = capacityKw && capacityKw > 0 ? capacityKw : 0;
  const st = rateOf(settings);
  return range === "day" ? analyzeDay(points, cap, st, totals) : analyzeSpan(range, points, cap, st);
}

// ---------- รายวัน: ยอดพลังงานจริงจาก Deye (ถ้ามี) + integrate เส้นกำลังไฟทำ peak/เวลา/SOC ----------
function analyzeDay(points: any[], cap: number, st: Settings, totals?: DayTotals | null): Insight[] {
  const out: Insight[] = [];
  const kw = (w: number) => (w / 1000).toFixed(2);
  const fr = points.filter((p) => p.ts != null).sort((a, b) => a.ts - b.ts);

  // peak ใช้ได้แม้ frame เดียว
  let pkGen = 0, pkGenTs = 0, pkUse = 0, pkUseTs = 0;
  for (const p of fr) {
    const g = p.gen_power || 0, us = p.use_power || 0;
    if (g > pkGen) { pkGen = g; pkGenTs = p.ts; }
    if (us > pkUse) { pkUse = us; pkUseTs = p.ts; }
  }

  // integrate กำลัง (W) → พลังงาน (kWh) แบบ trapezoid, ตัด gap > 30 นาที กันข้อมูลขาดทำให้เกินจริง
  const integ = (val: (p: any) => number) => {
    let wh = 0;
    for (let i = 1; i < fr.length; i++) {
      const dt = Math.min(fr[i].ts - fr[i - 1].ts, 1800);
      if (dt <= 0) continue;
      wh += ((val(fr[i - 1]) + val(fr[i])) / 2) * (dt / 3600);
    }
    return wh / 1000;
  };
  // ยอดพลังงานจริงจาก Deye (granularity=day) แม่นกว่า integrate — ใช้เป็นตัวเลขหลัก
  // ส่วนเส้น frame (กำลังไฟ) เอาไว้หา peak / เวลา / ช่วงแดด / SOC. ไม่มี totals → fallback integrate.
  const exact = !!(totals && ((totals.gen || 0) > 0 || (totals.use || 0) > 0));
  const genKwh = exact ? totals!.gen : integ((p) => Math.max(0, p.gen_power || 0));
  const useKwh = exact ? totals!.use : integ((p) => Math.max(0, p.use_power || 0));
  const expKwh = exact ? totals!.sell : integ((p) => Math.max(0, -(p.grid_power || 0)));  // grid<0 = ไหลย้อน/ขาย
  const impKwh = exact ? totals!.buy : integ((p) => Math.max(0, p.grid_power || 0));        // grid>0 = ซื้อ
  const chgKwh = exact ? totals!.charge : integ((p) => Math.max(0, -(p.batt_power || 0)));  // batt<0 = ชาร์จ
  const disKwh = exact ? totals!.discharge : integ((p) => Math.max(0, p.batt_power || 0));  // batt>0 = จ่าย
  const toLoad = Math.max(0, genKwh - chgKwh - expKwh);            // แดดที่ใช้กับบ้านโดยตรง

  // SOC ต่ำสุด/สูงสุด + เวลาที่ต่ำสุด
  let socMin: number | null = null, socMinTs = 0, socMax: number | null = null;
  for (const p of fr) {
    if (p.soc == null) continue;
    if (socMin == null || p.soc < socMin) { socMin = p.soc; socMinTs = p.ts; }
    if (socMax == null || p.soc > socMax) socMax = p.soc;
  }

  // ตรวจชนิดระบบจากข้อมูลจริง → on-grid (ไม่มีแบต) / hybrid / off-grid (ไม่ใช้กริด)
  const hasBatt = socMax != null || chgKwh > 0.05 || disKwh > 0.05 || fr.some((p) => Math.abs(p.batt_power || 0) > 15);
  const usedGrid = impKwh > 0.05 || expKwh > 0.05 || fr.some((p) => Math.abs(p.grid_power || 0) > 8);

  // ไม่มียอดจริงจาก Deye + เฟรมน้อยเกินไป → สรุปพีคพอ ไม่ integrate ให้เพี้ยน
  if (!exact && fr.length < 3) {
    out.push({
      tone: "tip", title: "สรุปทั้งวัน",
      detail: pkGen > 50 ? `แผงโซลาร์ผลิตไฟสูงสุด ${kw(pkGen)} kW เมื่อเวลา ${clockOf(pkGenTs)} น.` : "ยังไม่มีการผลิตที่ชัดเจนในวันนี้ (กลางคืน/แดดน้อย)",
    });
    if (pkUse > 50) out.push({ tone: "info", title: `ใช้ไฟสูงสุด ${kw(pkUse)} kW`, detail: `ตอน ${clockOf(pkUseTs)} น.` });
    return out;
  }

  // ช่วงเวลาที่แผงผลิตจริง (gen > 100W) + รูปทรงเส้นกลางวัน (เมฆบัง?)
  const prod = fr.filter((p) => (p.gen_power || 0) > 100);
  const sunStart = prod.length ? prod[0].ts : 0;
  const sunEnd = prod.length ? prod[prod.length - 1].ts : 0;
  const sunHrs = sunStart && sunEnd ? (sunEnd - sunStart) / 3600 : 0;
  const psh = cap ? genKwh / cap : 0; // ชั่วโมงแดดเต็มกำลังเทียบเท่า
  const clouds = middayClouds(fr);
  // ฐานโหลด: กำลังใช้ต่ำสุดช่วงไม่มีแดด (อุปกรณ์ที่เปิดทิ้งไว้ตลอด)
  let baseLoad = Infinity;
  for (const p of fr) if ((p.gen_power || 0) < 50 && (p.use_power || 0) > 0) baseLoad = Math.min(baseLoad, p.use_power);
  if (!Number.isFinite(baseLoad)) baseLoad = 0;

  const selfCons = genKwh > 0.05 ? clamp100(((genKwh - expKwh) / genKwh) * 100) : 0; // ใช้แดดเอง
  const selfSuff = useKwh > 0.05 ? clamp100(((useKwh - impKwh) / useKwh) * 100) : 0;  // พึ่งพาตัวเอง

  // 1) ผลิต
  if (genKwh > 0.05) {
    const capPct = cap ? ` (พีคแตะ ${Math.round((pkGen / 1000 / cap) * 100)}% ของระบบ ${cap} kW)` : "";
    out.push({
      tone: "tip", title: `ผลิตไฟวันนี้ ~${u(genKwh)} หน่วย`,
      detail: `กำลังผลิตสูงสุด ${kw(pkGen)} kW เมื่อเวลา ${clockOf(pkGenTs)} น.${capPct}`,
      sub: [
        sunHrs > 0 ? `แผงโซลาร์ทำงานช่วง ${clockOf(sunStart)}–${clockOf(sunEnd)} น. (~${sunHrs.toFixed(1)} ชม.)` : "",
        cap ? `เทียบแดดเต็มกำลัง ~${psh.toFixed(1)} ชม./วัน` : "",
      ].filter(Boolean),
    });
  } else {
    out.push({ tone: "info", title: "วันนี้แทบไม่มีการผลิต", detail: "กลางคืน หรือแดดน้อย/ฝนเกือบทั้งวัน" });
  }

  // 2) ใช้
  if (useKwh > 0.05) {
    out.push({
      tone: "info", title: `ใช้ไฟวันนี้ ~${u(useKwh)} หน่วย`,
      detail: `ใช้ไฟสูงสุด ${kw(pkUse)} kW เมื่อเวลา ${clockOf(pkUseTs)} น.`,
      sub: baseLoad > 60 ? [`ใช้ไฟพื้นฐานช่วงไม่มีแดด ~${kw(baseLoad)} kW (อุปกรณ์ที่เปิดค้างไว้ตลอด)`] : undefined,
    });
  }

  // 3) แสงอาทิตย์ไปไหนบ้าง
  if (genKwh > 0.1) {
    const sub = [`ใช้ในบ้านโดยตรง ~${u(toLoad)} หน่วย`];
    if (hasBatt) sub.push(`ชาร์จเข้าแบตเตอรี่ ~${u(chgKwh)} หน่วย`);
    if (expKwh > 0.05) sub.push(`ไฟย้อน ~${u(expKwh)} หน่วย`);
    out.push({
      tone: "ok", title: `ใช้แสงอาทิตย์ที่ผลิตเองได้ ${selfCons}%`,
      detail: expKwh > genKwh * 0.15 ? "มีไฟย้อนพอสมควร — ถ้าใช้ไฟช่วงกลางวันมากขึ้นจะคุ้มกว่า" : "แทบไม่มีไฟย้อน ใช้พลังงานแสงอาทิตย์ได้คุ้ม",
      sub,
    });
  }

  // 4) แบตเตอรี่
  if (chgKwh > 0.05 || disKwh > 0.05 || socMin != null) {
    const low = socMin != null && socMin <= 15;
    out.push({
      tone: low ? "warn" : "ok",
      title: `แบตเตอรี่ — ชาร์จ ~${u(chgKwh)} / จ่าย ~${u(disKwh)} หน่วย`,
      detail: low ? `แบตเตอรี่ลดลงต่ำสุด ${Math.round(socMin!)}% เมื่อเวลา ${clockOf(socMinTs)} น. — ระวังช่วงที่ไม่มีแดด` : "การหมุนเวียนพลังงานในแบตเตอรี่ปกติดี",
      sub: socMin != null ? [`SOC ต่ำสุด ${Math.round(socMin)}%${socMax != null ? ` · สูงสุด ${Math.round(socMax)}%` : ""}`] : undefined,
    });
  }

  // 5) พึ่งพาตัวเอง vs การไฟฟ้า
  if (impKwh > 0.05) {
    out.push({
      tone: selfSuff >= 70 ? "ok" : "info",
      title: `พึ่งพาตัวเองได้ ${selfSuff}% ของไฟที่ใช้`,
      detail: `ซื้อจากการไฟฟ้า ~${u(impKwh)} หน่วย${expKwh > 0.05 ? ` · ไฟย้อน ~${u(expKwh)} หน่วย` : ""}`,
    });
  } else if (useKwh > 0.1) {
    const offGrid = hasBatt && !usedGrid;
    out.push({
      tone: "ok",
      title: offGrid ? "วันนี้ไม่พึ่งการไฟฟ้าเลย" : "พึ่งพาตัวเองเกือบ 100%",
      detail: offGrid ? "ทั้งวันใช้แสงอาทิตย์ + แบตเตอรี่ ไม่ได้ซื้อไฟเลย" : "วันนี้แทบไม่ต้องซื้อไฟจากการไฟฟ้าเลย",
    });
  }

  // 6) เงินที่ประหยัด
  if (useKwh > 0.1) {
    const woSolar = useKwh * st.rate, cost = impKwh * st.rate;
    const sv = savingsOf({ use: useKwh, buy: impKwh, sell: expKwh }, st);
    out.push({
      tone: sv < 0 ? "info" : "ok", title: sv < 0 ? `วันนี้ค่าไฟเพิ่มสุทธิ ~${b(-sv)} บาท` : `วันนี้ประหยัด ~${b(sv)} บาท`,
      detail: `ถ้าไม่มีโซลาร์ต้องจ่าย ~${b(woSolar)} · จ่ายจริง ~${b(cost)} บาท`,
      sub: [rateNote(st)],
    });
  }

  // 7) บทวิเคราะห์ (สังเคราะห์ภาพรวมแบบคนอ่าน ปรับตามชนิดระบบ)
  out.push({ tone: "tip", title: "บทวิเคราะห์", detail: dayVerdict({ genKwh, useKwh, selfSuff, impKwh, expKwh, cap, psh, socMin, socMinTs, baseLoad, hasBatt, usedGrid, clouds }) });
  return out;
}

// อ่านรูปทรงเส้นผลิตช่วงกลางวัน (10:00–14:00 น. เวลาไทย) → แดดต่อเนื่อง / มีเมฆบังเป็นช่วงๆ / ครึ้มทั้งวัน
function middayClouds(fr: any[]): "clear" | "intermittent" | "overcast" | null {
  const core = fr.filter((p) => { const h = bkkHour(p.ts); return h >= 10 && h < 14; });
  if (core.length < 4) return null;
  let peak = 0;
  for (const p of core) peak = Math.max(peak, p.gen_power || 0);
  if (peak < 500) return "overcast"; // กลางวันแทบไม่ผลิต = เมฆครึ้มทั้งวัน
  let below = 0;
  for (const p of core) if ((p.gen_power || 0) < peak * 0.5) below++;
  const ratio = below / core.length;
  return ratio > 0.3 ? "intermittent" : ratio < 0.1 ? "clear" : null;
}

// สรุปวันแบบประโยคต่อเนื่อง — ประเมินคุณภาพแดด เมฆ ความสมดุล การพึ่งพาตัวเอง และคำแนะนำที่ทำได้จริง
// ปรับตรรกะตามชนิดระบบ: on-grid (ไม่มีแบต) เน้นใช้ไฟกลางวัน, off-grid เน้นสำรองแบต
function dayVerdict(m: {
  genKwh: number; useKwh: number; selfSuff: number; impKwh: number; expKwh: number; cap: number; psh: number;
  socMin: number | null; socMinTs: number; baseLoad: number; hasBatt: boolean; usedGrid: boolean;
  clouds: "clear" | "intermittent" | "overcast" | null;
}): string {
  const parts: string[] = [];
  // คุณภาพแดด
  if (m.cap && m.genKwh > 0.1) {
    if (m.psh >= 4.5) parts.push("วันนี้แดดดีมาก ผลิตได้เต็มประสิทธิภาพ");
    else if (m.psh >= 3) parts.push("แดดอยู่ในเกณฑ์ดี ผลิตได้ตามปกติ");
    else if (m.psh >= 1.2) parts.push("แดดน้อยกว่าปกติ (มีเมฆ/ฝนบ้าง) ผลิตได้ไม่เต็มที่");
    else parts.push("แดดน้อยมากเกือบทั้งวัน ผลิตได้ต่ำ");
  } else if (m.genKwh <= 0.1) {
    parts.push(m.hasBatt ? "ทั้งวันแทบไม่มีแดด ใช้ไฟจากแบตและการไฟฟ้าเป็นหลัก" : "ทั้งวันแทบไม่มีแดด ใช้ไฟจากการไฟฟ้าเป็นหลัก");
  }
  // เมฆบังกลางวัน (อ่านจากเส้นกราฟจริง)
  if (m.clouds === "intermittent") parts.push("ช่วงกลางวันมีเมฆบังเป็นช่วงๆ เส้นผลิตตกลงบ้าง");
  else if (m.clouds === "clear" && m.cap && m.genKwh > m.cap) parts.push("แดดต่อเนื่องเกือบทั้งวัน เส้นผลิตเรียบสม่ำเสมอ");

  // ความสมดุลผลิต vs ใช้
  if (m.genKwh > m.useKwh * 1.05) parts.push(`ผลิตได้มากกว่าที่ใช้ (เหลือ ~${u(m.genKwh - m.useKwh)} หน่วย${m.hasBatt ? "ชาร์จเข้าแบตเตอรี่หรือเป็นไฟย้อน" : "เป็นไฟย้อน"})`);
  else if (m.genKwh > 0.1) parts.push(`ผลิตยังไม่พอกับที่ใช้ทั้งวัน ต้องเสริมจาก${m.hasBatt ? "แบตเตอรี่และ" : ""}การไฟฟ้า`);

  // การพึ่งพาตัวเอง
  if (m.hasBatt && !m.usedGrid && m.useKwh > 0.1) parts.push("พึ่งพาตัวเองเต็มตัว — ทั้งวันไม่ได้ใช้ไฟจากการไฟฟ้า");
  else if (m.selfSuff >= 80) parts.push(`พึ่งพาตัวเองได้สูงถึง ${m.selfSuff}% ระบบทำงานคุ้มค่า`);
  else if (m.selfSuff >= 50) parts.push(`พึ่งพาตัวเองได้ปานกลาง (${m.selfSuff}%)`);
  else if (m.impKwh > 0.1) parts.push(`ยังพึ่งการไฟฟ้าค่อนข้างมาก (${m.selfSuff}%)`);

  // คำแนะนำที่ทำได้จริง 1 ข้อ — ตามชนิดระบบ + จุดที่ปรับปรุงได้มากสุด
  const lowSoc = m.socMin != null && m.socMin <= 15;
  const lowAtNight = lowSoc && (() => { const h = bkkHour(m.socMinTs); return h < 6 || h >= 18; })();
  if (m.hasBatt && !m.usedGrid && m.socMin != null && m.socMin <= 12) parts.push("แบตลงต่ำมากและไม่มีไฟจากการไฟฟ้าสำรอง — เสี่ยงไฟดับ ควรลดการใช้ไฟและรอแดดมาชาร์จ");
  else if (!m.hasBatt && m.genKwh > 0.1 && m.expKwh > m.genKwh * 0.2) parts.push("ระบบไม่มีแบต ไฟที่ผลิตเกินจะเป็นไฟย้อน — ใช้ไฟช่วงกลางวันให้มากที่สุดจะคุ้มที่สุด");
  else if (m.genKwh > 0.1 && m.expKwh > m.genKwh * 0.2) parts.push("มีไฟย้อนค่อนข้างมาก — ลองเลื่อนเครื่องใช้ไฟฟ้าขนาดใหญ่มาใช้ช่วงกลางวันจะคุ้มกว่า");
  else if (lowAtNight) parts.push("แบตเตอรี่ลดต่ำช่วงกลางคืน — ถ้าเป็นบ่อยควรลดการใช้ไฟกลางคืนหรือเพิ่มความจุแบต");
  else if (lowSoc) parts.push("แบตเตอรี่ลดต่ำช่วงแดดน้อย — ระวังใช้ไฟเกินกำลังที่ผลิตได้");
  else if (m.baseLoad > 300) parts.push(`ใช้ไฟพื้นฐานช่วงไม่มีแดดค่อนข้างสูง (~${(m.baseLoad / 1000).toFixed(2)} kW) — มีอุปกรณ์กินไฟตลอดเวลา ลองหาดูจะช่วยลดค่าไฟ`);

  return parts.join(" · ") || "ข้อมูลวันนี้ยังไม่พอสำหรับวิเคราะห์เชิงลึก";
}

// Averages, best/worst, day counts and projections look at WHOLE units only: today (and the
// running month) is still filling up, and a month with missing days is not a month's worth.
// Counting them made today "the cloudiest day" every morning. Period sums keep every row.
export function wholeUnits(range: "month" | "year", points: any[], today = bkkToday()): any[] {
  return points.filter((p) => {
    if (range === "month") return String(p.day || "") < today;
    const ym = String(p.month || "");
    if (ym >= today.slice(0, 7)) return false;
    return p.days == null || Number(p.days) >= new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).getUTCDate();
  });
}

// ---------- รายเดือน/ปี: รวมยอดพลังงานจริงจาก Deye + คาดการณ์ + CO₂ ----------
function analyzeSpan(range: "month" | "year", points: any[], cap: number, st: Settings): Insight[] {
  const out: Insight[] = [];
  const s = points.reduce(
    (a, p) => ({ gen: a.gen + (p.gen || 0), use: a.use + (p.use || 0), buy: a.buy + (p.buy || 0), sell: a.sell + (p.sell || 0) }),
    { gen: 0, use: 0, buy: 0, sell: 0 }
  );
  const unit = range === "month" ? "วัน" : "เดือน";
  const selfSuff = s.use > 0 ? clamp100(((s.use - s.buy) / s.use) * 100) : 0;
  const selfCons = s.gen > 0 ? clamp100(((s.gen - s.sell) / s.gen) * 100) : 0;
  const saved = savingsOf(s, st);
  const co2 = Math.max(0, (s.use - s.buy)) * st.co2Factor; // ไฟที่ไม่ต้องดึงจากระบบ = CO₂ ที่ลดได้

  const lbl = (p: any) => range === "month" ? `วันที่ ${Number(String(p.day || "").slice(8)) || "-"}` : monthTh(p.month || "");

  // ช่วงนี้คือช่วงปัจจุบันที่ยังไม่จบหรือไม่ (ไว้คาดการณ์ทั้งช่วง)
  // Bangkok "today" — plain toISOString (UTC) would call the wrong month/year
  // current between 00:00 and 07:00 Thai time on boundary days.
  const todayBkk = bkkToday();
  const last = points[points.length - 1] || {};
  const isCurrent = range === "month"
    ? String(last.day || "").slice(0, 7) === todayBkk.slice(0, 7)
    : String(last.month || "").slice(0, 4) === todayBkk.slice(0, 4);
  const whole = wholeUnits(range, points, todayBkk);
  const n = whole.length;
  const wholeGen = whole.reduce((a, p) => a + (p.gen || 0), 0), wholeUse = whole.reduce((a, p) => a + (p.use || 0), 0);
  // A zero month with every day on record is a verified zero and ranks (same rule as season.ts);
  // a zero without a day count, or a zero day, may just be missing data and does not.
  const ranked = whole.filter((p) => (p.gen || 0) > 0 || (range === "year" && p.days != null));
  const posDays = whole.filter((p) => (p.gen || 0) >= (p.use || 0)).length;
  const noBuyDays = whole.filter((p) => (p.buy || 0) < 0.5).length;
  // "เดือนนี้" only while it is this month — a past month reads "ทั้งเดือน".
  const span = range === "month" ? (isCurrent ? "เดือนนี้" : "ทั้งเดือน") : (isCurrent ? "ปีนี้" : "ทั้งปี");
  // big kWh sums read better without a decimal (1,077 not 1076.6)
  const kwh = (n: number) => (n >= 100 ? b(n) : u(n));

  out.push({
    tone: "tip", title: "สรุปภาพรวม",
    detail: `${span}ผลิต ${kwh(s.gen)} หน่วย · ใช้ ${kwh(s.use)} หน่วย · ไม่ต้องซื้อ ${selfSuff}% ของที่ใช้`,
  });

  // Month in progress: whole days so far + today (its own figure once that passes the average, so
  // the projection never falls below what is already made) + the average for the days after. The money
  // projection sits on the savings card above, so this one is about energy only (same 3-day
  // minimum). The YEAR projection lives in YearInsights (season.projectYear), which knows the
  // season and when the system started; average × 12 here contradicted it on the same page.
  if (range === "month" && isCurrent && n >= 3) {
    const total = new Date(Date.UTC(Number(todayBkk.slice(0, 4)), Number(todayBkk.slice(5, 7)), 0)).getUTCDate();
    const td = Number(todayBkk.slice(8, 10));
    if (td < total) {
      const avg = wholeGen / n;
      const todayGen = Number(points.find((p) => String(p.day || "") === todayBkk)?.gen) || 0;
      out.push({
        tone: "info", title: `คาดผลิตทั้งเดือน ~${kwh(wholeGen + Math.max(avg, todayGen) + avg * (total - td))} หน่วย`,
        detail: `คิดจาก ${n} วันที่ผ่านมา ไม่รวมวันนี้ · ขึ้นกับอากาศจริง`,
      });
    }
  }

  out.push({
    tone: saved < 0 ? "info" : "ok",
    title: `ถ้าไม่มีโซลาร์ ต้องจ่าย ~${b(s.use * st.rate)} บาท`,
    detail: `จ่ายจริง ~${b(s.buy * st.rate)} บาท · ${saved < 0 ? `ค่าไฟเพิ่มสุทธิ ~${b(-saved)} บาท (ซื้อมากกว่าที่ใช้)` : `ประหยัด ~${b(saved)} บาท`}`,
    sub: [`${rateNote(st)} · ลดการปล่อย CO₂ ~${b(co2)} กก.`],
  });
  if (n) out.push({
    tone: "info", title: `เฉลี่ย${unit}ละ ผลิต ${u(wholeGen / n)} · ใช้ ${u(wholeUse / n)} หน่วย`,
    detail: `จาก ${n} ${range === "month" ? "วันที่มีข้อมูล" : "เดือนที่ข้อมูลครบ"}${isCurrent ? ` ไม่รวม${range === "month" ? "วันนี้" : "เดือนนี้"}` : ""}`,
    sub: cap ? [`ผลิตต่อขนาดระบบ ~${(wholeGen / n / cap).toFixed(2)} หน่วยต่อกิโลวัตต์ ในแต่ละ${unit}`] : undefined,
  });
  // One unit alone would be both the best and the worst.
  if (ranked.length >= 2) {
    const g = (p: any) => Number(p.gen) || 0;
    const best = ranked.reduce((a, p) => (g(p) > g(a) ? p : a)), worst = ranked.reduce((a, p) => (g(p) < g(a) ? p : a));
    out.push({
      tone: "ok", title: range === "month" ? `วันแดดจัดที่สุด: ${lbl(best)}` : `เดือนที่ผลิตดีที่สุด: ${lbl(best)}`,
      detail: `ผลิตได้ ${u(best.gen || 0)} หน่วย`,
      sub: [`${range === "month" ? "วันเมฆหนาที่สุด" : "เดือนที่ผลิตน้อยสุด"}: ${lbl(worst)} (${u(worst.gen || 0)} หน่วย)`, `ผลิตได้มากกว่าที่ใช้ ${posDays} จาก ${n} ${unit}`],
    });
  }
  if (s.sell > 0.5) {
    out.push({ tone: "info", title: `ไฟย้อน ${u(s.sell)} หน่วย`, detail: `ใช้ไฟแดดที่ผลิตเองทันที ${selfCons}% · ที่เหลือเป็นไฟย้อน` });
  } else {
    out.push({ tone: "ok", title: `ใช้ไฟแดดที่ผลิตเองได้ ${selfCons}%`, detail: "แทบไม่มีไฟย้อน — ใช้แดดที่ผลิตได้คุ้มค่า" });
  }
  if (noBuyDays > 0) out.push({ tone: "ok", title: `แทบไม่ต้องซื้อไฟ ${noBuyDays} ${unit}`, detail: `${unit}ที่ใช้แสงอาทิตย์และแบตเตอรี่ได้เกือบทั้งหมด` });
  return out;
}

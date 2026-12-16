// Cloudflare Worker (Hono) — API for the Deye Open API behind a PIN, history in
// D1, realtime polling on a cron schedule. The SPA is served via the ASSETS
// binding (configured by @cloudflare/vite-plugin).
import { rememberGap, retryGap } from "./gaps";
import { settleYesterday } from "./settle";
import { checkLastMonth, monthDiff, type DayTotals } from "./monthCheck";
import { Hono } from "hono";
import { getLatest, getHistory, listStations, getStationMeta, dayRange, listDevices, deviceLatest, deviceMeasurePoints, loginStatus, getStationId, dayItem, isAuthHold, isAuthEnvelope, stationAlerts, type DeyeAlert, bkkDay, DeyeNonJsonError, type Env } from "./deye";
import { sunInfo } from "./sun";
import { analyzeDevice } from "../lib/diagnostics";
import { evaluateAlerts, notify, alertsConfigured, delivered } from "./alerts";
import { pickPeak } from "../lib/peak";
import { calibKwFrom } from "../lib/calib";
import { observedChannelActivity, activeChannels } from "./battChannels";
import { learnSky, learnRadPr, accuracySummary } from "../lib/skylearn";
import { batteryHealth, sohIdentity } from "../lib/battery";
import { isFrozenReading } from "../lib/freeze";
import { forecastDayKwh, DEFAULT_SKY, RAD_PR_PRIOR } from "../lib/forecast";

// --- External endpoints + defaults — centralized, not scattered as inline literals.
//     Per-account/site values (email, coords) come from env; stable public API
//     bases are named constants here so there's a single place to change them.
const NOMINATIM_REVERSE_URL = "https://nominatim.openstreetmap.org/reverse";
const OPEN_METEO_URL = "https://api.open-meteo.com/v1/forecast";
const TMD_DEFAULT_BASE = "https://data.tmd.go.th/nwpapi/v1/forecast/location";
const DEFAULT_LAT = 13.7, DEFAULT_LON = 100.5; // last-resort coords; env WEATHER_LAT/LON override
const AUTH_COOKIE_MAX_AGE = 31536000; // 1 year, seconds

// --- Auto-migrate: tables build themselves on first use (no setup step) --
// ts/day are INTEGER/TEXT PRIMARY KEYs (covering range scans) → no secondary
// index needed; daily is kept forever, samples and device_samples are pruned
// (SAMPLES_RETENTION_DAYS / DEVICE_RETENTION_DAYS).
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`,
  `CREATE TABLE IF NOT EXISTS samples (ts INTEGER PRIMARY KEY, gen_power REAL, use_power REAL, grid_power REAL, batt_power REAL, soc REAL, gen_today REAL, use_today REAL, buy_today REAL, sell_today REAL, charge_today REAL, discharge_today REAL, gen_total REAL)`,
  `CREATE TABLE IF NOT EXISTS daily (day TEXT PRIMARY KEY, gen REAL, use REAL, buy REAL, sell REAL, charge REAL, discharge REAL, peak_power REAL, peak_ts INTEGER)`,
  `CREATE TABLE IF NOT EXISTS device_samples (sn TEXT, ts INTEGER, data TEXT, PRIMARY KEY (sn, ts))`,
  `DROP INDEX IF EXISTS idx_samples_ts`,
  // day-ahead forecast log: the 'พรุ่งนี้คาดผลิต' figure as last shown on day-1,
  // evaluated against daily.gen once the day completes (accuracy + sky learning)
  `CREATE TABLE IF NOT EXISTS forecast_log (day TEXT PRIMARY KEY, predicted REAL, cond INTEGER, psh REAL, cap_kw REAL, made_at INTEGER, rad REAL)`,
];
// Widen tables created before the long-term redesign (idempotent — a duplicate
// column just throws and is ignored, so first-run-with-new-SCHEMA is a no-op too).
const MIGRATE = [
  `ALTER TABLE samples ADD COLUMN buy_today REAL`,
  `ALTER TABLE samples ADD COLUMN sell_today REAL`,
  `ALTER TABLE samples ADD COLUMN charge_today REAL`,
  `ALTER TABLE samples ADD COLUMN discharge_today REAL`,
  `ALTER TABLE samples ADD COLUMN gen_total REAL`,
  `ALTER TABLE daily ADD COLUMN peak_power REAL`,
  `ALTER TABLE daily ADD COLUMN peak_ts INTEGER`,
  `ALTER TABLE forecast_log ADD COLUMN rad REAL`, // forecast radiation sum (MJ/m²) behind the logged figure
];
const SCHEMA_V = 4;
let schemaReady = false;
async function ensureSchema(env: Env) {
  if (schemaReady) return;
  // meta must exist to hold the version flag; everything else runs only until the
  // DB is migrated, so a warm-DB cold start costs just two cheap queries (not the
  // full CREATE/ALTER set + 7 failing ALTERs every isolate spawn).
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`).run();
  const v = await env.DB.prepare("SELECT v FROM meta WHERE k='schema_v'").first();
  if (!v || Number((v as any).v) < SCHEMA_V) {
    for (const stmt of SCHEMA) await env.DB.prepare(stmt).run();
    // Swallow only "duplicate column" (already migrated); rethrow anything else so
    // a transient D1 error can't mark the migration done with columns missing.
    for (const stmt of MIGRATE) {
      try { await env.DB.prepare(stmt).run(); }
      catch (e) { if (!/duplicate column/i.test(String((e as any)?.message || e))) throw e; }
    }
    await env.DB.prepare("INSERT INTO meta (k,v) VALUES ('schema_v',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(String(SCHEMA_V)).run();
  }
  schemaReady = true;
}

// --- Auth (PIN -> signed cookie) ---------------------------------------
// Cookie = `<issuedAt>.<epoch>.<hex HMAC-SHA256(APP_PIN, "deye-monitor-v3:" + issuedAt + "." + epoch)>`.
// Binding the issue time into the MAC means (a) a token expires on its own even
// if the cookie lingers, and (b) it is not one constant string per PIN. Changing
// APP_PIN revokes everything at once; so does bumping the session epoch (meta
// 'auth_epoch', POST /api/_logout_all) without touching the PIN. Compared in constant time.
const AUTH_SCHEME = "deye-monitor-v4:";
async function hmacHex(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function timingSafeEq(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
// Cookie signing key. Never the PIN itself: a short PIN as the HMAC key lets anyone holding one
// cookie brute-force the PIN offline. The key comes from a long server-side secret
// (SESSION_SECRET if set, else the Deye app secret), mixed with the PIN so changing the PIN
// still signs everyone out.
let signKeyMemo: { src: string; key: string } | null = null;
async function signKey(env: Env): Promise<string> {
  const base = env.SESSION_SECRET || env.DEYE_APP_SECRET || "deye-monitor-no-secret"; // Deye cannot work without its secret; this only keeps tests and half-configured installs from crashing
  const src = base + "\u0000" + (env.APP_PIN || "");
  if (signKeyMemo?.src !== src) signKeyMemo = { src, key: await hmacHex(base, "deye-session-key|" + (env.APP_PIN || "")) };
  return signKeyMemo.key;
}
async function authToken(env: Env, epoch: number, iat = Math.floor(Date.now() / 1000)): Promise<string> {
  return `${iat}.${epoch}.${await hmacHex(await signKey(env), AUTH_SCHEME + iat + "." + epoch)}`;
}
function getCookie(req: Request, name: string): string | null {
  const m = (req.headers.get("Cookie") || "").match(new RegExp("(?:^|; )" + name + "=([^;]+)"));
  return m ? m[1] : null;
}
// Current session epoch. The gate caches it per isolate for a minute (no D1 read
// per request), so other isolates notice a "log everyone out" within that minute.
// Past that minute a failed read fails closed — another isolate may have bumped
// the epoch meanwhile, so an outage must not quietly undo a revocation.
const EPOCH_TTL_MS = 60_000;
let epochCache: { v: number; at: number } | null = null;
async function readEpoch(env: Env): Promise<number> {
  const row = (await env.DB.prepare("SELECT v FROM meta WHERE k='auth_epoch'").first()) as { v: string } | null;
  const v = Number(row?.v ?? 0);
  if (!Number.isInteger(v) || v < 0) throw new Error("bad auth_epoch");
  epochCache = { v, at: Date.now() };
  return v;
}
async function authEpoch(env: Env): Promise<number | null> {
  if (epochCache && Date.now() - epochCache.at < EPOCH_TTL_MS) return epochCache.v;
  try { return await readEpoch(env); }
  catch { return null; }
}
async function isAuthed(req: Request, env: Env): Promise<boolean> {
  if (!env.APP_PIN) return true; // no PIN configured = public read-only dashboard (owner's choice)
  const parts = (getCookie(req, "deye_auth") || "").split(".");
  if (parts.length !== 3) return false; // older cookie formats are void
  const iat = Number(parts[0]), ep = Number(parts[1]);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isInteger(iat) || !Number.isInteger(ep) || iat > now + 60 || now - iat > AUTH_COOKIE_MAX_AGE) return false;
  if (!timingSafeEq(parts.join("."), await authToken(env, ep, iat))) return false;
  let cur = await authEpoch(env);
  // epochs only grow: a genuine cookie from a newer epoch means our cached copy is behind
  // (logout_all ran on another isolate) — re-read now instead of bouncing a fresh login
  if (cur != null && ep > cur) cur = await readEpoch(env).catch(() => null);
  return cur != null && ep === cur;
}
// Operator routes (/api/_poll, _backfill, _debug, _dev, _hist) write or dump raw
// upstream payloads. They need a real credential — "no PIN" opens the dashboard,
// it must not open these.
async function isOperator(req: Request, env: Env): Promise<boolean> {
  return !!env.APP_PIN && (await isAuthed(req, env));
}

// PIN brute-force guard. One meta row 'pin_guard' = "fails|nextAllowed". A
// request first CLAIMS an attempt: allowed only when now >= nextAllowed, and the
// claim is a compare-and-swap (UPDATE … WHERE v = <what we read>) so concurrent
// requests cannot all observe the same state — exactly one wins a slot, the rest
// are denied WITHOUT touching the row. A denied request never advances anything,
// so a flood cannot push the owner's wait past PIN_HOLD_MAX_S. Holds: the first
// PIN_FREE_FAILS misses are free (typos), then doubling to the ceiling. Success
// deletes the row. Global, not per-IP: single-household app, and per-IP buckets
// are what a botnet defeats.
const PIN_FREE_FAILS = 3;
const PIN_HOLD_BASE_S = 5;
const PIN_HOLD_MAX_S = 15 * 60;
const pinHoldFor = (fails: number) => (fails < PIN_FREE_FAILS ? 0 : Math.min(PIN_HOLD_MAX_S, PIN_HOLD_BASE_S * 2 ** (fails - PIN_FREE_FAILS)));
async function pinClaim(env: Env): Promise<{ ok: boolean; fails: number; retryAfter: number; claimed?: string }> {
  const now = Math.floor(Date.now() / 1000);
  for (let attempt = 0; attempt < 3; attempt++) { // CAS retry — loses only to another live claim
    const row = (await env.DB.prepare("SELECT v FROM meta WHERE k='pin_guard'").first()) as { v: string } | null;
    const [fRaw, naRaw] = row ? String(row.v).split("|") : ["0", "0"];
    const fails = Number(fRaw) || 0, nextAllowed = Number(naRaw) || 0;
    if (now < nextAllowed) return { ok: false, fails, retryAfter: nextAllowed - now };
    // Claim slot fails+1, and pre-book the hold that a miss would earn. (Success
    // deletes the row, so a correct PIN never waits on its own hold.)
    const nv = `${fails + 1}|${now + pinHoldFor(fails + 1)}`;
    const r = row
      ? await env.DB.prepare("UPDATE meta SET v=? WHERE k='pin_guard' AND v=?").bind(nv, row.v).run()
      : await env.DB.prepare("INSERT INTO meta (k,v) VALUES ('pin_guard',?) ON CONFLICT(k) DO NOTHING").bind(nv).run();
    if (r.meta.changes > 0) return { ok: true, fails: fails + 1, retryAfter: 0, claimed: nv };
  }
  return { ok: false, fails: -1, retryAfter: PIN_HOLD_BASE_S }; // contended: deny without changing state
}

// Retention windows, declared once so the prune and the backfill's lower bound
// can never drift apart (refilling below the prune horizon just gets deleted).
const SAMPLES_RETENTION_DAYS = 90;
const DEVICE_RETENTION_DAYS = 180;
// The cron fires every CRON_INTERVAL_S (wrangler.jsonc: */5). Data is "stale" once
// two consecutive ticks are missing plus slack — one place, used by /api/_health,
// the self-heal in pollAndStore, and echoed to the client for its banner.
const CRON_INTERVAL_S = 5 * 60;
const STALE_AFTER_S = CRON_INTERVAL_S * 2 + 120;
// Thailand day key for an arbitrary ms timestamp (bkkDay() only does now±n).
const bkkDayOf = (ms: number) => new Date(ms + 7 * 3600 * 1000).toISOString().slice(0, 10);

// --- Cron poll ---------------------------------------------------------
async function pollAndStore(env: Env) {
  // Newest sample BEFORE this write: if it is older than the healthy window the
  // cron was down and today's curve has a hole Deye can still fill (see below).
  const prev = (await env.DB.prepare("SELECT MAX(ts) m FROM samples").first()) as { m: number | null } | null;
  const l = await getLatest(env);
  const ts = Math.floor(Date.now() / 60000) * 60;
  const day = bkkDay();
  // Frozen reading (logger offline, Deye re-serving its last value): record that
  // the poll itself succeeded, but write NO sample/daily — see lib/freeze.ts.
  const fz = isFrozenReading(l.observedAt, Math.floor(Date.now() / 1000), STALE_AFTER_S);
  if (fz.frozen) {
    console.warn("poll: stale/frozen reading — not stored:", fz.reason);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO meta (k,v) VALUES ('last_poll_ok',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(String(ts)),
      env.DB.prepare("INSERT INTO meta (k,v) VALUES ('frozen_since',?) ON CONFLICT(k) DO UPDATE SET v=v").bind(String(l.observedAt ?? ts)), // keep the FIRST frozen timestamp
      env.DB.prepare("DELETE FROM meta WHERE k='last_poll_error'"),
    ]);
    // Alerts still run so the offline rule can fire from the device snapshot.
    if (alertsConfigured(env)) {
      const dev = await buildDeviceData(env).catch(() => null);
      const sm = await getStationMeta(env).catch(() => null);
      await evaluateAlerts(env, { latest: null, dev, sun: null, capacityW: null, stationName: sm?.name }).catch((e) => console.error("alerts failed", e));
    }
    return l;
  }
  // Day totals unavailable (Deye history call failed): keep the live sample, but
  // do NOT write today's `daily` row (it would be zeros) and carry the last known
  // today-energies forward in the served cache instead of showing 0.
  if (!l.totalsOk) {
    const cc = (await env.DB.prepare("SELECT v FROM meta WHERE k='latest_cache'").first()) as { v: string } | null;
    try {
      const prevL = cc ? JSON.parse(cc.v) : null;
      if (prevL && prevL.data && bkkDayOf(prevL._at) === day) {
        for (const k of ["genToday", "useToday", "buyToday", "sellToday", "chargeToday", "dischargeToday", "genTotal"] as const) (l as any)[k] = prevL.data[k];
        l.selfSufficiency = prevL.data.selfSufficiency;
      }
    } catch {}
    console.warn("poll: day totals unavailable — sample stored, daily upsert skipped");
  }
  // One transactional D1 batch = one round trip (sample + daily, + prune once/day).
  const stmts = [
    env.DB.prepare(
      `INSERT INTO samples (ts, gen_power, use_power, grid_power, batt_power, soc, gen_today, use_today, buy_today, sell_today, charge_today, discharge_today, gen_total)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(ts) DO UPDATE SET gen_power=excluded.gen_power, use_power=excluded.use_power, grid_power=excluded.grid_power,
         batt_power=excluded.batt_power, soc=excluded.soc, gen_today=excluded.gen_today, use_today=excluded.use_today,
         buy_today=excluded.buy_today, sell_today=excluded.sell_today, charge_today=excluded.charge_today,
         discharge_today=excluded.discharge_today, gen_total=excluded.gen_total`
    ).bind(ts, l.genPower, l.usePower, l.gridPower, l.battPower, l.socKnown ? l.soc : null, // unknown SOC → NULL, never a fake 0
           ...(l.totalsOk ? [l.genToday, l.useToday, l.buyToday, l.sellToday, l.chargeToday, l.dischargeToday] : [null, null, null, null, null, null]), l.genTotal),
    // The poll succeeded, so any recorded cron failure is history (one statement
    // in the same batch — no extra round trip).
    env.DB.prepare("DELETE FROM meta WHERE k='last_poll_error'"),
    env.DB.prepare("DELETE FROM meta WHERE k='frozen_since'"),
    env.DB.prepare("INSERT INTO meta (k,v) VALUES ('last_poll_ok',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(String(ts)),
  ];
  if (l.totalsOk) stmts.push(
    env.DB.prepare(
      // peak_power/peak_ts track the day's highest PV power (COALESCE handles the
      // pre-migration NULL on a row's first update of the day).
      `INSERT INTO daily (day, gen, use, buy, sell, charge, discharge, peak_power, peak_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(day) DO UPDATE SET gen=excluded.gen, use=excluded.use, buy=excluded.buy, sell=excluded.sell, charge=excluded.charge, discharge=excluded.discharge,
         peak_power=CASE WHEN excluded.peak_power > COALESCE(daily.peak_power, -1) THEN excluded.peak_power ELSE daily.peak_power END,
         peak_ts=CASE WHEN excluded.peak_power > COALESCE(daily.peak_power, -1) THEN excluded.peak_ts ELSE daily.peak_ts END`
    ).bind(day, l.genToday, l.useToday, l.buyToday, l.sellToday, l.chargeToday, l.dischargeToday, l.genPower, ts),
  );
  // Auto-prune so D1 never bloats (runs once/day). Retention:
  //   • samples (5-min snapshots) → 90 days  (intraday detail; month/year use daily)
  //   • device_samples (heavy 88-point JSON) → 180 days
  //   • daily (roll-ups) → kept forever (tiny + power the month/year charts)
  const lp = await env.DB.prepare("SELECT v FROM meta WHERE k='last_prune'").first();
  if (!lp || (lp as any).v !== day) {
    stmts.push(env.DB.prepare("DELETE FROM samples WHERE ts < ?").bind(ts - SAMPLES_RETENTION_DAYS * 86400));
    stmts.push(env.DB.prepare("DELETE FROM device_samples WHERE ts < ?").bind(ts - DEVICE_RETENTION_DAYS * 86400));
    stmts.push(env.DB.prepare("INSERT INTO meta (k,v) VALUES ('last_prune',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(day));
  }
  await env.DB.batch(stmts);

  // Self-heal after an outage: the gap between the previous newest sample and
  // now is refilled from Deye's own history (frames + certified day totals) for
  // every day the gap touches inside the retention window — nobody has to notice
  // and run /api/_backfill by hand. Best-effort, never blocks the core poll.
  const gapFrom = prev && prev.m ? Number(prev.m) : null;
  if (gapFrom != null && ts - gapFrom > STALE_AFTER_S) {
    // Newest days first (today's chart is what people look at); anything older
    // than the self-heal window is logged for a manual /api/_backfill.
    const gapDay = bkkDayOf(gapFrom * 1000);
    const earliest = bkkDayOf(Date.now() - (SELF_HEAL_MAX_DAYS - 1) * 86400000);
    const from = gapDay > earliest ? gapDay : earliest;
    if (gapDay < earliest) console.warn(`self-heal: gap starts ${gapDay}, refilling only ${from}..${day}; run /api/_backfill?from=${gapDay} for the rest`);
    const r = await backfillRange(env, from, day, SELF_HEAL_MAX_DAYS).catch((e) => { console.error("self-heal backfill failed", e); return null; });
    if (r) console.log(`self-heal: refilled ${r.samplesWritten} samples over ${r.daysProcessed} day(s) after a ${Math.round((ts - gapFrom) / 60)}-min gap`);
    // The logger often uploads its buffer minutes or hours after it reconnects, so the refill
    // above can find nothing yet. Remember the gap and retry it hourly for 24 h (below).
    await rememberGap(env.DB, Math.max(gapFrom, Math.floor(Date.now() / 1000) - SELF_HEAL_MAX_DAYS * 86400), ts).catch(() => {});
  } else {
    const healFrom = Math.floor(Date.parse(bkkDayOf(Date.now() - (SELF_HEAL_MAX_DAYS - 1) * 86400000) + "T00:00:00+07:00") / 1000);
    await retryGap(env.DB, ts, (from, to) => backfillRange(env, from, to, SELF_HEAL_MAX_DAYS), healFrom).catch((e) => console.error("gap retry failed", e));
    // Yesterday's final totals (and its last samples) from Deye, hourly until they settle.
    await settleYesterday(env.DB, ts, async (d) => !!(await backfillRange(env, d, d, SELF_HEAL_MAX_DAYS)).detail?.[0]?.totals)
      .catch((e) => console.error("settle yesterday failed", e));
    // Once a month: last month's stored day totals against Deye's month list.
    await checkLastMonth(env.DB, ts, async (ym) => (await refreshMonthTotals(env, ym, true)).changes.length)
      .catch((e) => console.error("month check failed", e));
  }

  // Full inverter telemetry — heavy JSON, captured ~every 15 min. Gate on elapsed
  // time since the last successful capture (not the wall-clock minute) so a cron
  // that consistently fires at :05/:20/:35/:50 still captures, and a failed attempt
  // retries next poll. Best-effort: a device/Deye hiccup never breaks the core poll.
  const lt = await env.DB.prepare("SELECT v FROM meta WHERE k='last_telemetry'").first();
  if (!lt || ts - Number((lt as any).v || 0) >= 14 * 60) {
    await captureTelemetry(env, ts).catch((e) => console.error("telemetry capture failed", e));
  }

  // Warm the request-path caches so the app loads instantly from D1 (no live Deye
  // round-trip on open). The handlers read these same keys (default station).
  try {
    const dev = await buildDeviceData(env).catch(() => null);
    applyWarnings(l, dev);
    const { raw: _raw, ...latestSlim } = l as any;
    const warm = [
      env.DB.prepare("INSERT INTO meta (k,v) VALUES ('latest_cache',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(JSON.stringify({ _at: Date.now(), data: latestSlim })),
    ];
    if (dev) warm.push(env.DB.prepare("INSERT INTO meta (k,v) VALUES ('device_cache',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(JSON.stringify({ _at: Date.now(), data: dev })));
    await env.DB.batch(warm);
    // Keep the weather cache warm too (getWeather refetches only when its own 30-min
    // TTL lapses) so the อากาศ tab never waits on TMD/Open-Meteo.
    const wx = await getWeather(env).catch(() => null);
    // Day-ahead forecast log: overwrite tomorrow's row every tick so that at
    // midnight it holds the LAST figure the owner could have seen today. Uses the
    // same model (calibrated kWp + learned sky) the app shows. 1 statement.
    try {
      const fm = await forecastModel(env);
      const tmr = wx && wx.daily && wx.daily[1];
      const sm = await getStationMeta(env).catch(() => null);
      if (fm.capKw > 0 && tmr && sm && sm.lat != null && sm.lng != null) {
        const tday = bkkDay(1);
        const psh = sunInfo(Number(sm.lat), Number(sm.lng), 420, Date.parse(tday + "T05:00:00Z")).psh;
        const predicted = forecastDayKwh(tmr, psh, fm.capKw, fm.sky, fm.pr);
        const rad = Number(tmr.rad) > 0 ? Number(tmr.rad) : null;
        await env.DB.prepare("INSERT INTO forecast_log (day, predicted, cond, psh, cap_kw, made_at, rad) VALUES (?,?,?,?,?,?,?) ON CONFLICT(day) DO UPDATE SET predicted=excluded.predicted, cond=excluded.cond, psh=excluded.psh, cap_kw=excluded.cap_kw, made_at=excluded.made_at, rad=excluded.rad")
          .bind(tday, Math.round(predicted * 100) / 100, Number(tmr.cond) || 0, psh, fm.capKw, ts, rad).run();
      }
    } catch (e) { console.warn("forecast log skipped", (e as Error).message); }
    // Outbound alerts — evaluated on what this tick already has (no extra Deye call).
    if (alertsConfigured(env)) {
      const cap = await capacityW(env).catch(() => null);
      const sm = await getStationMeta(env).catch(() => null);
      await evaluateAlerts(env, { latest: l, dev, sun: wx && wx.sun ? wx.sun : null, weatherCond: wx && wx.cond != null ? Number(wx.cond) : null, capacityW: cap, stationName: sm?.name }).catch((e) => console.error("alerts failed", e));
    }
  } catch (e) { console.error("cache warm failed", e); }
  return l;
}

// Array size in W for the "no production" rule: installed kWp from the station,
// else the best PV power ever recorded. Memoised per isolate for 30 min.
let memCap: { at: number; w: number | null } | null = null;
async function capacityW(env: Env): Promise<number | null> {
  if (memCap && Date.now() - memCap.at < 30 * 60 * 1000) return memCap.w;
  const sm = await getStationMeta(env).catch(() => null);
  let w: number | null = sm && sm.capacity && Number(sm.capacity) > 0 ? Number(sm.capacity) * 1000 : null;
  if (!w) {
    const p = await robustPeakW(env).catch(() => 0);
    w = p > 0 ? p : null;
  }
  memCap = { at: Date.now(), w };
  return w;
}

// Build the inverter "device" payload (used by /api/device and the cron cache-warm).
async function buildDeviceData(env: Env, sid?: string) {
  const devs = await listDevices(env, sid);
  const inv =
    devs.find((x: any) => /INVERTER|HYBRID|STORAGE/i.test(x.deviceType || "")) ||
    devs.find((x: any) => x.deviceType !== "COLLECTOR") || devs[0];
  if (!inv) return null;
  const sn = inv.deviceSn || inv.sn;
  const res = await deviceLatest(env, [String(sn)]);
  const dd = (res.deviceDataList && res.deviceDataList[0]) || {};
  const collector = devs.find((x: any) => x.deviceType === "COLLECTOR");
  // Site nominals for the client-side health checks. Only pass through values that
  // parse to a sane number — a typo'd var must disable the alarm, not invent a band.
  const num = (s?: string, lo = 0, hi = Infinity) => {
    const v = Number(s);
    return s != null && s !== "" && Number.isFinite(v) && v > lo && v < hi ? v : undefined;
  };
  const gridNominal = { v: num(env.GRID_NOMINAL_V, 50, 1000), hz: num(env.GRID_NOMINAL_HZ, 40, 70) };
  const dataList = dd.dataList || [];
  // Two separate facts, never merged into one "alarm":
  //  • availability — is the inverter reporting? (Deye deviceState 1=online
  //    2=alarm 3=offline, connectStatus, and the age of its last sample). Unknown
  //    stays unknown; the client's stale/offline banner owns this.
  //  • attention — heuristic findings from the measure points (same analyzeDevice
  //    the Inverter tab shows). Only warn-tone findings count, and they are labelled
  //    as our analysis, NOT as a Deye alarm — the Open API has no alarm endpoint.
  const collTs = Number(dd.collectionTime || inv.collectionTime) || 0;
  const ageS = collTs ? Math.floor(Date.now() / 1000) - (collTs > 1e12 ? Math.floor(collTs / 1000) : collTs) : null;
  const st = Number(dd.deviceState);
  const availability =
    st === 3 || inv.connectStatus === 0 ? { status: "offline", reason: "Deye รายงานว่าอินเวอร์เตอร์ออฟไลน์" }
    : ageS != null && ageS > STALE_AFTER_S ? { status: "offline", reason: `ข้อมูลล่าสุดจากเครื่องเมื่อ ${Math.round(ageS / 60)} นาทีที่แล้ว` }
    : st === 1 || st === 2 || inv.connectStatus === 1 ? { status: "online", reason: st === 2 ? "Deye รายงานสถานะแจ้งเตือนที่ตัวเครื่อง" : "" }
    : { status: "unknown", reason: "" };
  // Battery channels ever observed carrying current (learned by captureTelemetry,
  // never aged out — see battChannels.ts). undefined until history exists →
  // channel check silent.
  let battChannelsActive: number[] | undefined;
  try {
    const row = (await env.DB.prepare("SELECT v FROM meta WHERE k=?").bind(`batt_chan_seen_${sn}`).first()) as { v: string } | null;
    if (row) battChannelsActive = activeChannels(JSON.parse(row.v));
  } catch {}
  const attention = analyzeDevice(dataList, gridNominal, { activeBatteryChannels: battChannelsActive }).filter((i) => i.tone === "warn").map((i) => i.title);
  // Deye's OWN alarm log (real faults/warnings the inverter raised). Ongoing =
  // no end time. One memoised call; failure just leaves alarms undefined (unknown).
  let alarms: { active: DeyeAlert[]; recent: DeyeAlert[] } | undefined;
  try {
    const nowS = Math.floor(Date.now() / 1000);
    const list = await stationAlerts(env, sid || (await getStationId(env)), nowS - ALARM_LOOKBACK_S, nowS);
    const mine = list.filter((a) => !sn || !a.deviceSn || a.deviceSn === String(sn));
    // active = still ongoing anywhere in the 180-day window; recent = last 7 days for the UI log
    alarms = { active: mine.filter((a) => a.end == null), recent: mine.filter((a) => a.start >= nowS - 7 * 86400).slice(0, 20) };
  } catch (e) { console.warn("alertList unavailable", (e as Error).message); }
  if (st === 2 && !(alarms && alarms.active.length)) attention.unshift("Deye รายงานสถานะแจ้งเตือนที่ตัวเครื่อง (ดูรายละเอียดในแอป Deye)");
  return {
    sn, type: inv.deviceType, state: dd.deviceState,
    online: availability.status === "online",
    availability, attention, alarms, battChannelsActive,
    collectionTime: dd.collectionTime || inv.collectionTime,
    collectorSn: collector && collector.deviceSn,
    gridNominal,
    dataList,
  };
}

// Fold the device snapshot's findings into Latest (no extra Deye call: the snapshot
// is the one buildDeviceData already fetched / the 30-s memo already holds).
// ALARM = Deye itself has an ongoing fault/warning; ATTENTION = only our heuristics.
function applyWarnings(l: any, dev: any) {
  const active: DeyeAlert[] = dev && dev.alarms ? dev.alarms.active : [];
  const heur: string[] = dev && Array.isArray(dev.attention) ? dev.attention : [];
  const reasons = [...active.map((a) => `${a.level >= 2 ? "Fault" : "Warning"} ${a.name}`), ...heur];
  l.warningStatus = active.length ? "ALARM" : heur.length ? "ATTENTION" : "NORMAL";
  l.warningReasons = reasons;
  if (dev && dev.availability) l.availability = dev.availability;
}
const ALARM_LOOKBACK_S = 180 * 86400; // the API's max window — an alarm ongoing since months ago must still be seen

// Pull EVERY inverter's full measure-point list (one /device/latest call) and store
// each as its own JSON row — works for single- or multi-inverter sites, any model.
async function captureTelemetry(env: Env, ts: number) {
  const devs = await listDevices(env);
  const invs = devs.filter((x: any) => /INVERTER|HYBRID|STORAGE/i.test(x.deviceType || ""));
  const sns = (invs.length ? invs : devs.filter((x: any) => x.deviceType !== "COLLECTOR"))
    .map((x: any) => String(x.deviceSn || x.sn || "")).filter(Boolean);
  if (!sns.length) return;
  const res = await deviceLatest(env, sns);
  const list = res.deviceDataList || [];
  const st = env.DB.prepare("INSERT INTO device_samples (sn, ts, data) VALUES (?, ?, ?) ON CONFLICT(sn, ts) DO UPDATE SET data=excluded.data");
  const rows = [];
  for (let i = 0; i < list.length; i++) {
    const d = list[i];
    if (!d || !d.dataList || !d.dataList.length) continue;
    const sn = String(d.deviceSn || d.sn || sns[i] || sns[0]);
    rows.push(st.bind(sn, ts, JSON.stringify(d.dataList)));
    // Learn which battery DC channels really carry current — see battChannels.ts:
    // keyed by the device's own collectionTime, and only from a fresh sample of an
    // online device (a stale replay or offline device teaches nothing). One read +
    // one upsert only on ticks where some channel is live.
    const live = observedChannelActivity(d.dataList, { collectionTime: d.collectionTime, deviceState: d.deviceState }, ts, STALE_AFTER_S);
    if (live && Object.keys(live).length) {
      const k = `batt_chan_seen_${sn}`;
      const prev = (await env.DB.prepare("SELECT v FROM meta WHERE k=?").bind(k).first()) as { v: string } | null;
      let seen: Record<string, number> = {};
      try { seen = prev ? JSON.parse(prev.v) : {}; } catch {}
      rows.push(env.DB.prepare("INSERT INTO meta (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(k, JSON.stringify({ ...seen, ...live })));
    }
  }
  if (!rows.length) return;
  rows.push(env.DB.prepare("INSERT INTO meta (k,v) VALUES ('last_telemetry',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(String(ts)));
  await env.DB.batch(rows);
}

// Reverse-geocode the station coords to a readable Thai place (e.g. "เมืองพัทยา · ชลบุรี").
// Cached in D1 — the station never moves. Free, no key (Nominatim/OpenStreetMap).
async function geoPlace(env: Env, lat: string, lng: string): Promise<string> {
  const k = `geoplace2_${Number(lat).toFixed(2)}_${Number(lng).toFixed(2)}`;
  const row = await env.DB.prepare("SELECT v FROM meta WHERE k=?").bind(k).first();
  if (row && (row as any).v) return (row as any).v;
  const strip = (s: any) => String(s || "").replace(/^(จังหวัด|อำเภอ|เขต|ตำบล)\s?/, "").trim();
  const join = (arr: any[]) => arr.map(strip).filter((v: string, i: number, a: string[]) => v && a.indexOf(v) === i).join(" · ");
  let place = "";
  // Nominatim / OpenStreetMap only (no other provider). Needs a real contact UA per
  // their policy — from env so no personal address is baked into the source.
  const contact = env.CONTACT_EMAIL || "https://github.com/botnick/deyecloud";
  try {
    const j: any = await fetch(
      `${NOMINATIM_REVERSE_URL}?lat=${lat}&lon=${lng}&format=jsonv2&addressdetails=1&accept-language=th&layer=address`,
      { headers: { "User-Agent": `deyecloud-solar-pwa/1.0 (${contact})`, "Accept-Language": "th" } }
    ).then((r) => (r.ok ? r.json() : null));
    const a = (j && j.address) || {};
    const locality = a.city || a.town || a.municipality || a.village || a.suburb || a.neighbourhood;
    const district = a.city_district || a.county || a.district;
    const province = a.state || a.province;
    place = join([locality, district, province]);
  } catch {}
  if (place) await env.DB.prepare("INSERT INTO meta (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(k, place).run();
  return place;
}

// --- Weather: TMD NWP (primary) + Open-Meteo (fallback), cached 30 min --
async function getWeather(env: Env): Promise<any> {
  const row = await env.DB.prepare("SELECT v FROM meta WHERE k='weather_cache3'").first();
  if (row) {
    try {
      const c = JSON.parse((row as any).v);
      // Full 30 min for the real TMD source; only 5 min when we fell back to
      // Open-Meteo (or errored) so it retries TMD soon after a token is added.
      const ttl = c.data && c.data.source === "tmd" ? 30 * 60 * 1000 : 5 * 60 * 1000;
      if (Date.now() - c._at < ttl && c.data && (c.data.error || (c.data.sun && c.data.sun.arc))) return c.data;
    } catch {}
  }
  // Coords come from the Deye station (cached); WEATHER_LAT/LON are an optional fallback.
  const meta = await getStationMeta(env).catch(() => null);
  const lat = String(meta && meta.lat != null ? meta.lat : (env.WEATHER_LAT || DEFAULT_LAT));
  const lng = String(meta && meta.lng != null ? meta.lng : (env.WEATHER_LON || DEFAULT_LON));
  // Readable Thai place name from the station coords; rough coords as last resort.
  const co = (v: string, p: string, n: string) => `${Math.abs(Number(v)).toFixed(1)}°${Number(v) >= 0 ? p : n}`;
  const place = env.WEATHER_PLACE || (await geoPlace(env, lat, lng).catch(() => "")) || `${co(lat, "N", "S")} ${co(lng, "E", "W")}`;
  let data = await fetchTMD(env, lat, lng, place).catch(() => null);
  if (!data || data.temp == null) {
    const fb = await fetchOpenMeteo(env, lat, lng, place).catch(() => null);
    if (fb && fb.temp != null) data = fb;
  }
  if (!data) data = { error: "weather unavailable" };
  if (data && data.temp != null && data.uv == null) data.uv = await fetchUV(lat, lng).catch(() => null);
  // The production forecast runs on Open-Meteo's daily radiation sum (lib/forecast.ts); TMD's
  // daily has no comparable field, so it is merged onto the days by date. Missing = the day
  // falls back to the cond model.
  if (data && Array.isArray(data.daily) && data.daily.some((d: any) => d.rad == null)) {
    const rad = await fetchRad(lat, lng).catch(() => null);
    if (rad) for (const d of data.daily) if (d.rad == null && rad[String(d.time).slice(0, 10)] != null) d.rad = rad[String(d.time).slice(0, 10)];
  }
  if (data && data.temp != null) data.sun = sunInfo(Number(lat), Number(lng));
  await env.DB.prepare("INSERT INTO meta (k,v) VALUES ('weather_cache3',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(JSON.stringify({ _at: Date.now(), data })).run();
  return data;
}
async function fetchTMD(env: Env, lat: string, lng: string, place: string): Promise<any> {
  if (!env.TMD_TOKEN) return null;
  const base = env.TMD_BASE || TMD_DEFAULT_BASE;
  const q = `lat=${lat}&lon=${lng}`;
  const opt = { headers: { accept: "application/json", authorization: "Bearer " + env.TMD_TOKEN }, signal: AbortSignal.timeout(15000) };
  const [h, d] = await Promise.all([
    fetch(`${base}/hourly/at?${q}&fields=tc,rh,cond,rain,ws10m&duration=12`, opt).then((r) => r.json() as Promise<any>),
    fetch(`${base}/daily/at?${q}&fields=tc_max,tc_min,rh,cond,rain,swdown&duration=7`, opt).then((r) => r.json() as Promise<any>),
  ]);
  const hf = (h.WeatherForecasts || [])[0]?.forecasts || [];
  const cur = hf[0]?.data || {};
  if (cur.tc == null) return null;
  return {
    source: "tmd", place: place || "พื้นที่ของคุณ",
    temp: cur.tc, humidity: cur.rh, cond: cur.cond, rain: cur.rain,
    wind: cur.ws10m != null ? Math.round(cur.ws10m * 3.6) : null,
    hourly: hf.map((f: any) => ({ time: f.time, tc: f.data.tc, cond: f.data.cond, rain: f.data.rain })),
    daily: ((d.WeatherForecasts || [])[0]?.forecasts || []).map((f: any) => ({ time: f.time, ...f.data })),
  };
}
const wmoToCond = (w: number): number =>
  w === 0 ? 1 : w <= 2 ? 2 : w === 3 ? 4 : w <= 48 ? 4 : w <= 57 ? 5 : w <= 65 ? 6 : w <= 67 ? 7 : w <= 77 ? 4 : w <= 81 ? 6 : w <= 82 ? 7 : w <= 86 ? 4 : 8;
async function fetchOpenMeteo(env: Env, lat: string, lng: string, place: string): Promise<any> {
  const url =
    `${OPEN_METEO_URL}?latitude=${lat}&longitude=${lng}` +
    `&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m,uv_index` +
    `&hourly=temperature_2m,weather_code,precipitation` +
    `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,shortwave_radiation_sum` +
    `&timezone=Asia%2FBangkok&forecast_days=7`;
  const j: any = await fetch(url, { signal: AbortSignal.timeout(15000) }).then((r) => r.json());
  const c = j.current || {};
  const now = Date.now() - 3600 * 1000;
  const H = j.hourly || {};
  // Open-Meteo returns naive local wall-clock strings ("2026-08-17T13:00") for the
  // requested timezone; the Worker runs in UTC, so parse them with the offset the
  // response itself declares — otherwise "now" lands ~7 h in the past.
  const offMs = (Number(j.utc_offset_seconds) || 0) * 1000;
  const localMs = (t: string) => Date.parse(`${t}Z`) - offMs;
  const hourly = (H.time || [])
    .map((t: string, i: number) => ({ time: t, tc: H.temperature_2m[i], cond: wmoToCond(H.weather_code[i]), rain: H.precipitation[i] }))
    .filter((x: any) => localMs(x.time) >= now).slice(0, 12);
  const D = j.daily || {};
  const daily = (D.time || []).map((t: string, i: number) => ({
    time: t, tc_max: D.temperature_2m_max[i], tc_min: D.temperature_2m_min[i],
    cond: wmoToCond(D.weather_code[i]), rain: D.precipitation_sum[i],
    swdown: D.shortwave_radiation_sum ? Math.round((D.shortwave_radiation_sum[i] || 0) * 11.57) : null,
    rad: D.shortwave_radiation_sum && Number(D.shortwave_radiation_sum[i]) > 0 ? Number(D.shortwave_radiation_sum[i]) : null,
  }));
  return {
    source: "open-meteo", place: place || "พื้นที่ของคุณ",
    temp: c.temperature_2m, humidity: c.relative_humidity_2m, cond: wmoToCond(c.weather_code), rain: 0,
    wind: c.wind_speed_10m != null ? Math.round(c.wind_speed_10m) : null,
    uv: c.uv_index != null ? Math.round(c.uv_index) : null, hourly, daily,
  };
}
async function fetchRad(lat: string, lng: string): Promise<Record<string, number> | null> {
  const url = `${OPEN_METEO_URL}?latitude=${lat}&longitude=${lng}&daily=shortwave_radiation_sum&timezone=Asia%2FBangkok&forecast_days=7`;
  const j: any = await fetch(url, { signal: AbortSignal.timeout(15000) }).then((r) => r.json());
  const D = j.daily || {};
  if (!Array.isArray(D.time) || !Array.isArray(D.shortwave_radiation_sum)) return null;
  const out: Record<string, number> = {};
  D.time.forEach((t: string, i: number) => { const v = Number(D.shortwave_radiation_sum[i]); if (v > 0) out[String(t).slice(0, 10)] = v; });
  return out;
}
// TMD has no UV field — pull the live UV index from Open-Meteo (free, no key).
async function fetchUV(lat: string, lng: string): Promise<number | null> {
  const url = `${OPEN_METEO_URL}?latitude=${lat}&longitude=${lng}&current=uv_index&timezone=Asia%2FBangkok&forecast_days=1`;
  const j: any = await fetch(url, { signal: AbortSignal.timeout(15000) }).then((r) => r.json());
  const uv = j.current && j.current.uv_index;
  return uv != null ? Math.round(uv) : null;
}

// ===================== Hono app =====================
const app = new Hono<{ Bindings: Env }>();

app.use("/api/*", async (c, next) => { await ensureSchema(c.env); await next(); });

app.post("/api/login", async (c) => {
  const env = c.env;
  const { pin } = await c.req.json().catch(() => ({ pin: undefined }));
  if (env.APP_PIN) {
    const g = await pinClaim(env); // claim BEFORE comparing — see pinClaim
    if (!g.ok) {
      c.header("Retry-After", String(g.retryAfter));
      return c.json({ ok: false, error: `ลองผิดหลายครั้ง — รออีก ${g.retryAfter} วินาที`, retryAfter: g.retryAfter }, 429);
    }
    if (typeof pin !== "string" || !timingSafeEq(pin, env.APP_PIN)) {
      const next = pinHoldFor(g.fails);
      return c.json({ ok: false, error: next ? `PIN ไม่ถูกต้อง — ลองใหม่ได้ในอีก ${next} วินาที` : "PIN ไม่ถูกต้อง", retryAfter: next }, 401);
    }
    // Reset only OUR claim: a wrong attempt that claimed after us must keep its hold.
    await env.DB.prepare("DELETE FROM meta WHERE k='pin_guard' AND v=?").bind(g.claimed).run();
  }
  if (!env.APP_PIN) return c.json({ ok: true }); // nothing to sign; the gate is open anyway
  let epoch: number;
  try { epoch = await readEpoch(env); } // fresh, never the cache: a new login must carry the current epoch
  catch { return c.json({ ok: false, error: "ระบบไม่พร้อม ลองใหม่อีกครั้ง" }, 503); }
  const tok = await authToken(env, epoch);
  const secure = new URL(c.req.url).protocol === "https:" ? "; Secure" : "";
  c.header("Set-Cookie", `deye_auth=${tok}; Path=/; HttpOnly${secure}; SameSite=Lax; Max-Age=${AUTH_COOKIE_MAX_AGE}`);
  return c.json({ ok: true });
});

app.get("/api/session", async (c) => c.json({ authed: await isAuthed(c.req.raw, c.env) }));

// Public cron/health probe — proves the 5-min cron is actually writing to D1.
// Registered BEFORE the auth gate so it can be opened in a browser without a PIN
// (returns only counts + timestamps, nothing sensitive). cronHealthy = the newest
// sample is ≤12 min old (one cron tick is 5 min, so 2 misses still reads healthy).
app.get("/api/_health", async (c) => {
  const env = c.env;
  await ensureSchema(env);
  const now = Math.floor(Date.now() / 1000);
  const first = async <T = any>(sql: string) => (await env.DB.prepare(sql).first()) as T | null;
  // MAX on the primary key reads one row. COUNT(*) reads the whole table (~45k rows for the
  // three tables), and this route is public and meant for 5-minute uptime monitors: counted
  // every call that alone passes D1's free 5M reads/day. Counts are refreshed at most every 6 h.
  const s0 = await first<{ m: number }>("SELECT MAX(ts) m FROM samples");
  const d0 = await first<{ m: string }>("SELECT MAX(day) m FROM daily");
  // device_samples' key is (sn, ts): MAX(ts) would scan the table. The cron records the last
  // telemetry capture in meta, which is the same timestamp.
  const ds0 = await first<{ m: number }>("SELECT CAST(v AS INTEGER) m FROM meta WHERE k='last_telemetry'");
  let counts: { at: number; s: number; d: number; ds: number } | null = null;
  try { const r = await first<{ v: string }>("SELECT v FROM meta WHERE k='row_counts'"); if (r) counts = JSON.parse(r.v); } catch {}
  if (!counts || now - counts.at > 6 * 3600) {
    const n = async (t: string) => (await first<{ c: number }>(`SELECT COUNT(*) c FROM ${t}`))?.c || 0;
    counts = { at: now, s: await n("samples"), d: await n("daily"), ds: await n("device_samples") };
    await env.DB.prepare("INSERT INTO meta (k,v) VALUES ('row_counts',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(JSON.stringify(counts)).run().catch(() => {});
  }
  const s = { c: counts.s, m: s0?.m || 0 }, d = { c: counts.d, m: d0?.m || null }, ds = { c: counts.ds, m: ds0?.m || 0 };
  const login = await loginStatus(env).catch(() => null);
  const pe = await first<{ v: string }>("SELECT v FROM meta WHERE k='last_poll_error'");
  let lastPollError: { at: number; msg: string } | null = null;
  if (pe && pe.v) { try { lastPollError = JSON.parse(pe.v); } catch {} }
  const lastTs = (s && s.m) || 0;
  const ageMin = lastTs ? Math.round((now - lastTs) / 60) : null;
  // The collector is healthy if it POLLED recently, even when it (correctly)
  // refused to store a frozen reading; that case is reported separately.
  const pok = await first<{ v: string }>("SELECT v FROM meta WHERE k='last_poll_ok'");
  const lastPollOk = pok ? Number(pok.v) : 0;
  const fzRow = await first<{ v: string }>("SELECT v FROM meta WHERE k='frozen_since'");
  const frozenSince = fzRow ? Number(fzRow.v) : null;
  const healthy = Math.max(lastTs, lastPollOk) > 0 && now - Math.max(lastTs, lastPollOk) <= STALE_AFTER_S;
  const loginBad = !!login && login.fails > 0;
  // The route is public (uptime monitors); upstream error text can carry account or endpoint
  // details, so only an operator (configured PIN + valid session; no PIN = nobody) gets it.
  const showErr = await isOperator(c.req.raw, env).catch(() => false);
  const errMsg = (m: string | null | undefined) => (m == null ? m : showErr ? m : "(เข้าสู่ระบบเพื่อดูรายละเอียด)");
  const payload = {
    // ok mirrors cronHealthy so uptime monitors can key on status code / `ok`.
    ok: healthy,
    serverTime: new Date(now * 1000).toISOString(),
    cronHealthy: healthy,
    staleAfterSeconds: STALE_AFTER_S,
    lastPollOk: lastPollOk ? new Date(lastPollOk * 1000).toISOString() : null,
    // logger offline: Deye keeps re-serving one reading; the cron polls but stores nothing
    inverterFrozenSince: frozenSince ? new Date(frozenSince * 1000).toISOString() : null,
    lastPollError: lastPollError && { ...lastPollError, msg: errMsg(lastPollError.msg), time: new Date(lastPollError.at * 1000).toISOString() },
    summary: lastTs
      ? `cron เขียนล่าสุด ${ageMin} นาทีที่แล้ว · ${(s?.c || 0).toLocaleString()} แถว · ${healthy ? "ปกติ ✅" : "หยุด ⚠️"}` +
        (frozenSince ? ` · อินเวอร์เตอร์ไม่ส่งข้อมูลใหม่ตั้งแต่ ${new Date(frozenSince * 1000).toISOString()} (ไม่บันทึกค่าซ้ำ) 📡` : "") +
        (lastPollError ? ` · error ล่าสุด: ${errMsg(lastPollError.msg)}` : "") +
        (loginBad ? ` · ล็อกอิน Deye ล้มเหลว ${login!.fails} ครั้ง (${errMsg(login!.msg)}) ⛔` : "")
      : "ยังไม่มีข้อมูล cron",
    // Deye login guard — a wrong secret is retried with an exponential hold, never
    // every tick, so it can't walk the account's lockout counter down.
    deyeLogin: login && {
      ok: !loginBad, fails: login.fails, lastError: errMsg(login.msg),
      holdUntil: login.holdUntil ? new Date(login.holdUntil * 1000).toISOString() : null,
    },
    samples: { count: s?.c || 0, lastTs, lastTime: lastTs ? new Date(lastTs * 1000).toISOString() : null, ageMinutes: ageMin },
    daily: { count: d?.c || 0, lastDay: (d && d.m) || null },
    deviceSamples: { count: ds?.c || 0, lastTs: (ds && ds.m) || 0 },
  };
  // Explicit UTF-8 + pretty-print so the Thai summary reads correctly when opened
  // raw in a browser (Safari otherwise decodes application/json as Latin-1).
  return c.body(JSON.stringify(payload, null, 2), healthy ? 200 : 503, { "content-type": "application/json; charset=utf-8" });
});

// auth gate — applies to every /api/* route registered below
app.use("/api/*", async (c, next) => {
  if (!(await isAuthed(c.req.raw, c.env))) return c.json({ error: "unauthorized" }, 401);
  await next();
});
// operator gate — /api/_* (poll, backfill, debug, dev, hist) additionally require a
// configured PIN; without one they answer 403 instead of being world-writable.
app.use("/api/*", async (c, next) => {
  const p = new URL(c.req.url).pathname;
  if (p.startsWith("/api/_") && !(await isOperator(c.req.raw, c.env))) {
    return c.json({ error: "operator routes need APP_PIN configured + login" }, 403);
  }
  await next();
});

app.get("/api/stations", async (c) => c.json(await listStations(c.env)));
app.get("/api/station", async (c) => c.json(await getStationMeta(c.env)));

app.get("/api/latest", async (c) => {
  const env = c.env;
  const sid = c.req.query("station");
  const ck = "latest_cache" + (sid ? "_" + sid : ""); // per-station cache key (cron warms the default/unsuffixed one)
  const cached = await env.DB.prepare("SELECT v FROM meta WHERE k=?").bind(ck).first();
  // 6-min window so the cron-warmed cache (every 5 min) serves the home screen
  // instantly from D1 — data stays ≤5 min old (≈ Deye's own update cadence).
  if (cached) { try { const cc = JSON.parse((cached as any).v); if (Date.now() - cc._at < 6 * 60 * 1000) return c.json(cc.data); } catch {} }
  let l;
  try { l = await getLatest(env, sid); }
  catch { return c.json({ error: "unreachable", offline: true }, 503); } // Deye down → let the UI show the offline banner
  delete (l as any).raw;
  applyWarnings(l, await buildDeviceData(env, sid).catch(() => null)); // memoised: shares the flow fetch above
  await env.DB.prepare("INSERT INTO meta (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(ck, JSON.stringify({ _at: Date.now(), data: l })).run();
  return c.json(l);
});

// CSV export of what D1 holds — day = 5-min samples, month = daily rows, year =
// monthly roll-up, all = every daily row. UTF-8 BOM so Excel opens Thai headers
// correctly. Same auth as the rest of /api.
app.get("/api/export", async (c) => {
  const env = c.env;
  const range = c.req.query("range") || "month";
  const dateStr = (c.req.query("date") || bkkDay()).slice(0, 10);
  if (!["day", "month", "year", "all"].includes(range)) return c.json({ error: "bad range" }, 400);
  if (!exactDay(dateStr)) return c.json({ error: "bad date" }, 400);
  const csvCell = (v: any) => { const t = v == null ? "" : String(v); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const rows: any[][] = [];
  let name = `deye-${range}-${dateStr}.csv`;
  if (range === "day") {
    const d = await histFromD1(env, "day", dateStr);
    rows.push(["time (Asia/Bangkok)", "unix_ts", "pv_w", "load_w", "grid_w (+import/−export)", "battery_w (+discharge/−charge)", "soc_%"]);
    for (const p of d.points as any[]) rows.push([new Date(p.ts * 1000 + 7 * 3600 * 1000).toISOString().slice(0, 19).replace("T", " "), p.ts, p.gen_power, p.use_power, p.grid_power, p.batt_power, p.soc]);
  } else if (range === "month" || range === "all") {
    let sql = "SELECT day, gen, use, buy, sell, charge, discharge, peak_power, peak_ts FROM daily";
    const bind: any[] = [];
    if (range === "month") { const ym = dateStr.slice(0, 7); const [y, m] = ym.split("-").map(Number); sql += " WHERE day >= ? AND day < ?"; bind.push(`${ym}-01`, new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10)); }
    sql += " ORDER BY day";
    const { results } = await env.DB.prepare(sql).bind(...bind).all();
    rows.push(["day", "pv_kwh", "load_kwh", "grid_import_kwh", "grid_export_kwh", "battery_charge_kwh", "battery_discharge_kwh", "peak_pv_w", "peak_time"]);
    for (const r of results as any[]) rows.push([r.day, r.gen, r.use, r.buy, r.sell, r.charge, r.discharge, r.peak_power, r.peak_ts ? new Date(r.peak_ts * 1000 + 7 * 3600 * 1000).toISOString().slice(11, 16) : ""]);
    if (range === "all") name = `deye-daily-all.csv`;
  } else {
    const d = await histFromD1(env, "year", dateStr);
    rows.push(["month", "pv_kwh", "load_kwh", "grid_import_kwh", "grid_export_kwh", "battery_charge_kwh", "battery_discharge_kwh"]);
    for (const p of d.points as any[]) rows.push([p.month, ...[p.gen, p.use, p.buy, p.sell, p.charge, p.discharge].map((v: any) => (v == null ? "" : Math.round(Number(v) * 100) / 100))]);
  }
  const body = "\ufeff" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
  return c.body(body, 200, { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store" });
});

// ---- forecast model: calibrated capacity + site-learned sky factors ----
// One place both the app (/api/totals) and the cron's day-ahead log read from, so
// what gets evaluated is exactly what was shown. Memoised per isolate 30 min.
let memModel: { at: number; m: { capKw: number; calibDays: number; sky: Record<number, number>; skyDays: number; pr: number; prDays: number } } | null = null;
// 06:00–17:59 = 144 five-minute samples; require 80 % of them
const DAYLIGHT_COVER_MIN = 115;
async function evaluatedForecastRows(env: Env, days: number) {
  const today = bkkDayOf(Date.now());
  const cutoff = bkkDayOf(Date.now() - days * 86400000);
  // A day only counts as "actual" when our own 5-min samples cover most of its daylight: a
  // logger outage leaves Deye's day total partial (e.g. 2.1 kWh for a ~30 kWh day), and judging
  // the forecast — or teaching the sky model — on that would be wrong. Such days come back with
  // actual = null and incomplete = true.
  const since = Math.floor(Date.parse(cutoff + "T00:00:00+07:00") / 1000);
  const retainedFrom = bkkDayOf(Date.now() - (SAMPLES_RETENTION_DAYS - 1) * 86400000);
  const { results } = await env.DB.prepare(
    `SELECT f.day, f.predicted, f.cond, f.psh, f.cap_kw, f.rad, d.gen AS actual, COALESCE(c.n, 0) AS cover
       FROM forecast_log f
       LEFT JOIN daily d ON d.day = f.day
       LEFT JOIN (SELECT date(ts + 25200, 'unixepoch') AS day, COUNT(*) AS n FROM samples
                   WHERE ts >= ? AND CAST(strftime('%H', ts + 25200, 'unixepoch') AS INTEGER) BETWEEN 6 AND 17
                   GROUP BY 1) c ON c.day = f.day
      WHERE f.day >= ? AND f.day < ? ORDER BY f.day`).bind(since, cutoff, today).all();
  return ((results || []) as any[]).map((r) => {
    // samples are pruned after SAMPLES_RETENTION_DAYS: older days can't be judged, so they keep
    // their recorded total (the pre-coverage behaviour) instead of silently dropping out of learning
    const judgeable = String(r.day) >= retainedFrom;
    const complete = !judgeable || Number(r.cover) >= DAYLIGHT_COVER_MIN;
    return { day: String(r.day), predicted: Number(r.predicted), cond: Number(r.cond), psh: Number(r.psh), cap_kw: Number(r.cap_kw), rad: r.rad == null ? null : Number(r.rad),
      actual: complete && r.actual != null ? Number(r.actual) : null, incomplete: !complete };
  });
}
async function forecastModel(env: Env) {
  if (memModel && Date.now() - memModel.at < 30 * 60 * 1000) return memModel.m;
  // Building the model scans every daylight sample of the last 120 days (~26k rows). The
  // per-isolate memo above is lost on every cold start, and the cron runs every 5 min, so the
  // model is also kept in meta for 6 h (it only changes once a day, when a new day is judged).
  const today = bkkDayOf(Date.now());
  try {
    const r = (await env.DB.prepare("SELECT v FROM meta WHERE k='forecast_model'").first()) as { v: string } | null;
    const p = r ? JSON.parse(r.v) : null;
    if (p && p.day === today && Date.now() - p.at < 6 * 3600 * 1000 && p.m && p.m.pr != null) {
      memModel = { at: Date.now(), m: p.m };
      return memModel.m;
    }
  } catch {}
  let capKw = 0, calibDays = 0;
  try {
    const sm = await getStationMeta(env);
    if (sm && sm.lat != null && sm.lng != null) {
      const cutoff = bkkDayOf(Date.now() - 60 * 86400000);
      const rows = ((await env.DB.prepare("SELECT day, gen FROM daily WHERE gen > 0 AND day >= ? AND day < ?").bind(cutoff, bkkDayOf(Date.now())).all()).results || []) as any[];
      const c = calibKwFrom(rows.map((r) => ({ gen: Number(r.gen) || 0, psh: sunInfo(Number(sm.lat), Number(sm.lng), 420, Date.parse(r.day + "T05:00:00Z")).psh })));
      capKw = c.kw; calibDays = c.days;
    }
  } catch (e) { console.warn("calibration skipped", (e as Error).message); }
  let sky: Record<number, number> = { ...DEFAULT_SKY }, skyDays = 0, pr = RAD_PR_PRIOR, prDays = 0;
  try {
    // ratio = actual / (capKw_at_the_time × psh): the sky's share of clear yield
    const rows = await evaluatedForecastRows(env, 120);
    const obs = rows.filter((r) => r.actual != null && r.actual > 0.5 && r.cap_kw > 0 && r.psh > 0)
      .map((r) => ({ cond: Number(r.cond), ratio: Number(r.actual) / (Number(r.cap_kw) * Number(r.psh)),
        ageDays: (Date.now() - Date.parse(r.day + "T12:00:00+07:00")) / 86400000 }));
    const l = learnSky(obs);
    sky = l.sky; skyDays = l.days;
    // radiation path: actual vs capKw_at_the_time × forecast sun-hours, on days logged with rad
    const ro = rows.filter((r) => r.actual != null && r.actual > 0.5 && r.cap_kw > 0 && r.rad != null && r.rad > 0)
      .map((r) => ({ actual: Number(r.actual), expected: Number(r.cap_kw) * Number(r.rad) / 3.6,
        ageDays: (Date.now() - Date.parse(r.day + "T12:00:00+07:00")) / 86400000 }));
    const lp = learnRadPr(ro, RAD_PR_PRIOR);
    pr = lp.pr; prDays = lp.days;
  } catch (e) { console.warn("sky learning skipped", (e as Error).message); }
  memModel = { at: Date.now(), m: { capKw, calibDays, sky, skyDays, pr, prDays } };
  await env.DB.prepare("INSERT INTO meta (k,v) VALUES ('forecast_model',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
    .bind(JSON.stringify({ at: memModel.at, day: today, m: memModel.m })).run().catch(() => {});
  return memModel.m;
}
// Clear-sky PSH for the 15th of each month at the station — the site's own
// seasonality from geometry (year-view projections scale by it). Pure CPU.
async function pshByMonth(env: Env): Promise<number[] | null> {
  const sm = await getStationMeta(env).catch(() => null);
  if (!sm || sm.lat == null || sm.lng == null) return null;
  const y = Number(bkkDayOf(Date.now()).slice(0, 4));
  return Array.from({ length: 12 }, (_, i) => sunInfo(Number(sm.lat), Number(sm.lng), 420, Date.UTC(y, i, 15, 5)).psh);
}

// Battery health from the 5-min samples (primary station): measured usable capacity
// from continuous discharge stretches, SOH vs the BMS rated Ah × nominal V, cycles,
// depth of discharge. Nominal V is measured too — the mean pack voltage while the
// BMS sits at mid-SOC (40–60 %) over the last 30 days — never a chemistry constant.
// Heavy read (≈17k rows for 60 d) → cached 6 h in meta.
app.get("/api/battery/health", async (c) => {
  const env = c.env;
  const days = Math.min(180, Math.max(7, Number(c.req.query("days")) || 60));
  const ck = `batt_health_${days}`;
  const cached = (await env.DB.prepare("SELECT v FROM meta WHERE k=?").bind(ck).first()) as { v: string } | null;
  if (cached) { try { const cc = JSON.parse(cached.v); if (Date.now() - cc._at < 6 * 3600 * 1000) return c.json(cc.data); } catch {} }
  const from = Math.floor(Date.now() / 1000) - days * 86400;
  const { results } = await env.DB.prepare("SELECT ts, batt_power p, soc FROM samples WHERE ts >= ? ORDER BY ts").bind(from).all();
  const pts = (results as any[]).map((r) => ({ ts: Number(r.ts), p: Number(r.p) || 0, soc: r.soc == null ? null : Number(r.soc) }));
  // rated Ah from the latest device snapshot; nominal V measured at mid-SOC
  // Rating and voltage must describe the SAME inverter (multi-inverter sites
  // capture every SN into device_samples): scope both to the snapshot's sn and
  // fail closed (no SOH) when that identity is missing.
  let ratedAh: number | null = null, nominalV: number | null = null, sn: string | null = null;
  try {
    const dc = (await env.DB.prepare("SELECT v FROM meta WHERE k='device_cache'").first()) as { v: string } | null;
    const snap = dc ? JSON.parse(dc.v).data : null;
    const list = snap?.dataList || [];
    sn = snap && snap.sn ? String(snap.sn) : null;
    const ah = Number((list.find((x: any) => x.key === "BatteryRatedCapacity") || {}).value);
    if (Number.isFinite(ah) && ah > 0) ratedAh = ah;
    if (sn) {
      const v = (await env.DB.prepare(
        `SELECT AVG(CAST(json_extract(b.value,'$.value') AS REAL)) v FROM device_samples, json_each(device_samples.data) AS b
         WHERE device_samples.sn = ? AND ts >= ? AND json_extract(b.value,'$.key') IN ('BatteryVoltage','BMSVoltage')
           AND EXISTS (SELECT 1 FROM json_each(device_samples.data) s WHERE json_extract(s.value,'$.key') IN ('BMSSOC','SOC')
                       AND CAST(json_extract(s.value,'$.value') AS REAL) BETWEEN 40 AND 60)`
      ).bind(sn, Math.floor(Date.now() / 1000) - 30 * 86400).first()) as { v: number | null } | null;
      if (v && v.v && v.v > 10) nominalV = Math.round(v.v * 10) / 10;
    }
  } catch (e) { console.warn("battery rating lookup skipped", (e as Error).message); }
  const ratedKwh = ratedAh && nominalV ? Math.round((ratedAh * nominalV) / 100) / 10 : null;
  // samples.soc/batt_power come from the FIRST inverter's live points when present
  // and from the station aggregate otherwise (and from backfill). On a multi-
  // inverter site those describe different things (one pack vs. the sum), so a
  // per-pack SOH would be fiction: measure capacity, but refuse the SOH claim.
  // Identity comes from PERSISTED topology (every SN that ever carried battery
  // current, learned by captureTelemetry), never from the requested window: a
  // per-pack SOH needs exactly one known SN and it must be the one we rated.
  const known = (((await env.DB.prepare("SELECT k FROM meta WHERE k LIKE 'batt_chan_seen_%'").all()).results || []) as { k: string }[])
    .map((r) => r.k.slice("batt_chan_seen_".length));
  const id = sohIdentity(sn, known);
  const h = batteryHealth(pts, id.ok ? ratedKwh : null, days);
  const data = h ? { ...h, soh: id.ok ? h.soh : null, ambiguous: !id.ok, identity: id.ok ? "ok" : id.reason, inverters: known.length, ratedAh, nominalV, sn, lastEstimateDay: h.trend.length ? h.trend[h.trend.length - 1].day : null } : null;
  await env.DB.prepare("INSERT INTO meta (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(ck, JSON.stringify({ _at: Date.now(), data })).run();
  return c.json(data);
});

// Day-ahead forecast accuracy over the last N completed days (+ the rows, for the card).
app.get("/api/forecast/accuracy", async (c) => {
  const days = Math.min(365, Math.max(7, Number(c.req.query("days")) || 30));
  const rows = await evaluatedForecastRows(c.env, days);
  const s = accuracySummary(rows.filter((r) => r.actual != null).map((r) => ({ day: r.day, predicted: Number(r.predicted), actual: Number(r.actual) })));
  return c.json({ days, ...s, rows: rows.map((r) => ({ day: r.day, predicted: Number(r.predicted), actual: r.actual == null ? null : Number(r.actual), cond: Number(r.cond), incomplete: r.incomplete })) });
});

app.get("/api/weather", async (c) => c.json(await getWeather(c.env)));

// Trend of selected measure points from device_samples (the 15-min telemetry the
// cron has been storing for DEVICE_RETENTION_DAYS). Bucketed server-side to ≤~240
// points per key so a 180-day range is still one small response; rows are
// subsampled before json_each when the range is long so the query stays cheap.
const DEVICE_HISTORY_TARGET_POINTS = 240;
const devHistMemo = new Map<string, { at: number; p: Promise<any> }>();
app.get("/api/device/history", async (c) => {
  const env = c.env;
  const days = Math.min(DEVICE_RETENTION_DAYS, Math.max(1, Math.round(Number(c.req.query("days")) || 7)));
  const keys = String(c.req.query("keys") || "").split(",").map((k) => k.trim()).filter(Boolean).slice(0, 12);
  const sn = String(c.req.query("sn") || "").trim();
  if (!keys.length || !sn) return c.json({ error: "sn and keys required" }, 400);
  const mk = `${sn}|${days}|${keys.join(",")}`;
  const hit = devHistMemo.get(mk);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return c.json(await hit.p);
  const p = (async () => {
    const now = Math.floor(Date.now() / 1000);
    const from = now - days * 86400;
    const bucket = Math.max(900, Math.ceil((days * 86400) / DEVICE_HISTORY_TARGET_POINTS / 900) * 900);
    // keep every k-th 15-min row so json_each never walks more than ~30 days' worth
    const stride = Math.max(1, Math.ceil(days / 30));
    const ph = keys.map(() => "?").join(",");
    const { results } = await env.DB.prepare(
      `SELECT (ts / ?) * ? AS b, json_extract(j.value, '$.key') AS k,
              AVG(CAST(json_extract(j.value, '$.value') AS REAL)) AS avg,
              MIN(CAST(json_extract(j.value, '$.value') AS REAL)) AS min,
              MAX(CAST(json_extract(j.value, '$.value') AS REAL)) AS max,
              MAX(json_extract(j.value, '$.unit')) AS unit
       FROM device_samples, json_each(device_samples.data) AS j
       WHERE device_samples.sn = ? AND ts >= ? AND ((ts / 900) % ?) = 0 AND json_extract(j.value, '$.key') IN (${ph})
       GROUP BY b, k ORDER BY b`
    ).bind(bucket, bucket, sn, from, stride, ...keys).all();
    const series: Record<string, { unit: string | null; points: { t: number; avg: number; min: number; max: number }[] }> = {};
    for (const k of keys) series[k] = { unit: null, points: [] };
    for (const r of results as any[]) {
      const sr = series[r.k]; if (!sr) continue;
      if (r.unit && !sr.unit) sr.unit = r.unit;
      sr.points.push({ t: r.b, avg: Math.round(r.avg * 100) / 100, min: r.min, max: r.max });
    }
    return { sn, days, bucketSeconds: bucket, from, to: now, series };
  })();
  devHistMemo.set(mk, { at: Date.now(), p });
  p.catch(() => devHistMemo.delete(mk));
  return c.json(await p);
});

app.get("/api/device", async (c) => {
  const env = c.env;
  const sid = c.req.query("station");
  const ck = "device_cache" + (sid ? "_" + sid : "");
  const cached = await env.DB.prepare("SELECT v FROM meta WHERE k=?").bind(ck).first();
  // 6-min window so the cron-warmed cache (every 5 min) serves instantly — the app
  // reads device data from D1, never waits on Deye on open.
  if (cached) { try { const cc = JSON.parse((cached as any).v); if (Date.now() - cc._at < 6 * 60 * 1000) return c.json(cc.data); } catch {} }
  const data = await buildDeviceData(env, sid);
  if (!data) return c.json({ error: "no device" }, 404);
  await env.DB.prepare("INSERT INTO meta (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(ck, JSON.stringify({ _at: Date.now(), data })).run();
  return c.json(data);
});

// History pulled LIVE from the Deye station/history API (frame curve for the day,
// daily totals for the month, monthly totals for the year) so charts have real
// data immediately — no waiting for the cron to accumulate. D1 is the fallback.
async function histFromD1(env: Env, range: string, dateStr: string) {
  // half-open range queries (day TEXT 'YYYY-MM-DD' เรียงตามตัวอักษร = ตามเวลา) ใช้ PK index ได้ ต่างจาก LIKE
  const ref = new Date(dateStr + "T00:00:00Z");
  const y = ref.getUTCFullYear(), mo = ref.getUTCMonth() + 1;
  if (range === "day") {
    // bounds = the requested day in Thailand time (UTC+7) → unix seconds
    const start = Math.floor(new Date(dateStr + "T00:00:00+07:00").getTime() / 1000);
    const { results } = await env.DB.prepare("SELECT ts, gen_power, use_power, grid_power, batt_power, soc FROM samples WHERE ts>=? AND ts<? ORDER BY ts").bind(start, start + 86400).all();
    // certified day totals come from the daily roll-up (cron writes Deye's exact figures)
    const dr = (await env.DB.prepare("SELECT gen,use,buy,sell,charge,discharge FROM daily WHERE day=?").bind(dateStr).first()) as any;
    const totals = dr ? { gen: dr.gen || 0, use: dr.use || 0, buy: dr.buy || 0, sell: dr.sell || 0, charge: dr.charge || 0, discharge: dr.discharge || 0 } : null;
    return { range, date: dateStr, points: results, totals, source: "d1" };
  }
  if (range === "month") {
    const ym = `${y}-${String(mo).padStart(2, "0")}`;
    const nextM = new Date(Date.UTC(y, mo, 1)).toISOString().slice(0, 7);
    const { results } = await env.DB.prepare("SELECT day, gen, use, buy, sell, charge, discharge FROM daily WHERE day >= ? AND day < ? ORDER BY day").bind(ym + "-01", nextM + "-01").all();
    return { range, date: dateStr, points: results, source: "d1" };
  }
  // `days` = coverage (how many daily rows the month really has) so the year
  // insights can tell a complete month from a mid-month install or a hole, and a
  // verified zero from an absent month. `todayGen` lets the running month be
  // rated over completed days only.
  const { results } = await env.DB.prepare(
    `SELECT substr(day,1,7) AS month, SUM(gen) gen, SUM(use) use, SUM(buy) buy, SUM(sell) sell, SUM(charge) charge, SUM(discharge) discharge, COUNT(*) days FROM daily WHERE day >= ? AND day < ? GROUP BY month ORDER BY month`
  ).bind(`${y}-01-01`, `${y + 1}-01-01`).all();
  const todayRow = (await env.DB.prepare("SELECT gen FROM daily WHERE day = ?").bind(bkkDay()).first()) as { gen: number } | null;
  return { range, date: dateStr, points: results, source: "d1", todayGen: todayRow ? Number(todayRow.gen) || 0 : null };
}

// Live Deye fetch for a history period (+ persist daily roll-ups & the meta cache).
// Used as the cold-start path and as the background revalidator.
async function fetchHistFromDeye(env: Env, range: string, dateStr: string, sid?: string) {
  const p2 = (n: number) => String(n).padStart(2, "0");
  const ref = new Date(dateStr + "T00:00:00Z");
  const y = ref.getUTCFullYear(), mo = ref.getUTCMonth() + 1;
  const todayStr = bkkDay();
  let data: any;
  if (range === "day") {
    // frames (granularity 1) = the curve; day energy (granularity 2) = certified totals
    const [res, tres] = await Promise.all([
      getHistory(env, 1, dateStr, dateStr, sid),
      getHistory(env, 2, ...dayRange(dateStr), sid).catch(() => null),
    ]);
    const points = (res.stationDataItems || []).filter((x: any) => x.timeStamp).map((x: any) => ({
      ts: x.timeStamp, gen_power: x.generationPower ?? 0, use_power: x.consumptionPower ?? 0,
      grid_power: x.wirePower ?? x.gridPower ?? 0, batt_power: x.batteryPower ?? 0, soc: x.batterySOC ?? null,
    }));
    const tot = dayItem(tres, dateStr);
    const totals = tot ? { gen: tot.generationValue ?? 0, use: tot.consumptionValue ?? 0, buy: tot.purchaseValue ?? 0, sell: tot.gridValue ?? 0, charge: tot.chargeValue ?? 0, discharge: tot.dischargeValue ?? 0 } : null;
    data = { range, date: dateStr, points, totals, source: "deye" };
  } else if (range === "month") {
    const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    const res = await getHistory(env, 2, `${y}-${p2(mo)}-01`, `${y}-${p2(mo)}-${p2(last)}`, sid);
    const points = (res.stationDataItems || []).map((x: any) => ({
      day: `${x.year}-${p2(x.month)}-${p2(x.day)}`, gen: x.generationValue ?? 0, use: x.consumptionValue ?? 0,
      buy: x.purchaseValue ?? 0, sell: x.gridValue ?? 0, charge: x.chargeValue ?? 0, discharge: x.dischargeValue ?? 0,
    }));
    data = { range, date: dateStr, points, source: "deye" };
    // persist past days into daily (today is owned by cron, which is fresher)
    if (!sid && points.length) {
      const st = env.DB.prepare("INSERT INTO daily (day,gen,use,buy,sell,charge,discharge) VALUES (?,?,?,?,?,?,?) ON CONFLICT(day) DO UPDATE SET gen=excluded.gen, use=excluded.use, buy=excluded.buy, sell=excluded.sell, charge=excluded.charge, discharge=excluded.discharge");
      const rows = points.filter((p: any) => p.day !== todayStr && (p.gen || p.use || p.buy || p.sell));
      if (rows.length) await env.DB.batch(rows.map((p: any) => st.bind(p.day, p.gen, p.use, p.buy, p.sell, p.charge, p.discharge)));
    }
  } else {
    const res = await getHistory(env, 3, `${y}-01`, `${y}-12`, sid);
    const points = (res.stationDataItems || []).map((x: any) => {
      const gen = x.generationValue ?? 0, use = x.consumptionValue ?? 0;
      // Deye's monthly meter is complete by construction — but a 0/0 month is a
      // pre-install placeholder, not a verified zero: coverage 0 (unknown).
      const days = gen > 0 || use > 0 ? new Date(Date.UTC(Number(x.year), Number(x.month), 0)).getUTCDate() : 0;
      return { month: `${x.year}-${p2(x.month)}`, gen, use, buy: x.purchaseValue ?? 0, sell: x.gridValue ?? 0, charge: x.chargeValue ?? 0, discharge: x.dischargeValue ?? 0, days };
    });
    data = { range, date: dateStr, points, source: "deye", todayGen: null };
  }
  const ck = `hist_v3_${range}_${dateStr}${sid ? "_" + sid : ""}`;
  await env.DB.prepare("INSERT INTO meta (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(ck, JSON.stringify({ _at: Date.now(), data })).run();
  return data;
}

// Throttled background backfill: pull a period from Deye to fill `daily` gaps
// (e.g. days before the app was installed) without hammering Deye when many
// requests land at once. Skips if the period was refreshed in the last 30 min.
async function revalidateHist(env: Env, range: string, dateStr: string) {
  const ck = `hist_v3_${range}_${dateStr}`;
  const row = await env.DB.prepare("SELECT v FROM meta WHERE k=?").bind(ck).first();
  if (row) { try { const cc = JSON.parse((row as any).v); if (Date.now() - cc._at < 30 * 60 * 1000) return; } catch {} }
  await fetchHistFromDeye(env, range, dateStr).catch(() => {});
}

app.get("/api/history", async (c) => {
  const env = c.env;
  const range = c.req.query("range") || "day";
  if (!["day", "month", "year"].includes(range)) return c.json({ error: "bad range" }, 400);
  const dateStr = (c.req.query("date") || bkkDay()).slice(0, 10);
  const sid = c.req.query("station");
  const ref = new Date(dateStr + "T00:00:00Z");
  const y = ref.getUTCFullYear(), mo = ref.getUTCMonth() + 1;
  const todayStr = bkkDay();
  const isCurrent = range === "day" ? dateStr === todayStr
    : range === "month" ? (y === Number(todayStr.slice(0, 4)) && mo === Number(todayStr.slice(5, 7)))
      : y === Number(todayStr.slice(0, 4));

  // ─ Default station: serve from D1 instantly (cron keeps samples/daily fresh from
  //   Deye in the background). For the current period also fire a background Deye
  //   revalidate — the user never waits, never knows; the system self-heals if cron
  //   hiccupped and keeps certified totals exact. Past periods are immutable.
  if (!sid) {
    const d1 = await histFromD1(env, range, dateStr);
    if (d1.points && d1.points.length) {
      // The current day is fully owned by cron (samples + certified daily), so it
      // needs no extra revalidate. month/year get a throttled background backfill.
      if (isCurrent && range !== "day") c.executionCtx.waitUntil(revalidateHist(env, range, dateStr));
      return c.json({ ...d1, cached: true });
    }
  }

  // ─ Cold path (D1 has nothing yet, an old day past the 90-day sample window, or a
  //   non-default station): use the meta cache, else fetch Deye live this once.
  const ck = `hist_v3_${range}_${dateStr}${sid ? "_" + sid : ""}`;
  const ttl = range === "day" ? 5 * 60 * 1000 : range === "month" ? 20 * 60 * 1000 : 30 * 60 * 1000;
  const row = await env.DB.prepare("SELECT v FROM meta WHERE k=?").bind(ck).first();
  if (row) { try { const cc = JSON.parse((row as any).v); if (cc.data?.points?.length && (!isCurrent || Date.now() - cc._at < ttl)) return c.json({ ...cc.data, cached: true }); } catch {} }
  try {
    const data = await fetchHistFromDeye(env, range, dateStr, sid);
    if ((!data.points || !data.points.length) && !sid) { const fb = await histFromD1(env, range, dateStr); if (fb.points && fb.points.length) return c.json({ ...fb, cached: false }); }
    return c.json({ ...data, cached: false });
  } catch {
    const fb = sid ? { range, date: dateStr, points: [], source: "deye" } : await histFromD1(env, range, dateStr);
    return c.json({ ...fb, cached: false });
  }
});

// Effective array size in W from observed production. A lifetime MAX is fragile —
// one spurious spike (clipping glitch, meter hiccup) inflates every forecast
// forever. Instead: the 95th percentile of daily peaks over the last 60 days with
// data (recent + robust, tracks panel degradation/added strings), widening to all
// time when the window is thin, and only then falling back to the raw MAX.
const PEAK_WINDOW_DAYS = 60;
const PEAK_MIN_SAMPLES = 7;
async function robustPeakW(env: Env): Promise<number> {
  const pick = pickPeak; // shared, unit-tested picker — see src/lib/peak.ts
  const cutoff = bkkDayOf(Date.now() - (PEAK_WINDOW_DAYS - 1) * 86400000); // inclusive bound → exactly ≤60 dates
  const recent = ((await env.DB.prepare(
    "SELECT peak_power p FROM daily WHERE peak_power > 0 AND day >= ? ORDER BY p DESC").bind(cutoff).all()).results || []) as any[];
  if (recent.length >= PEAK_MIN_SAMPLES) return pick(recent);
  const all = ((await env.DB.prepare(
    "SELECT peak_power p FROM daily WHERE peak_power > 0 ORDER BY p DESC").all()).results || []) as any[];
  return pick(all); // <2 samples degrades to the raw value inside pick()
}

// Lifetime aggregate across every stored daily roll-up — powers the "ตลอด" tab
// (total production, savings, CO₂, payback). One cheap SUM over the tiny daily
// table, lightly cached. peakPower (best PV watts ever) lets the production
// forecast self-calibrate even when the station never reported its installed kWp.
// (daily holds the cron's primary station only, so lifetime = primary station.)
app.get("/api/totals", async (c) => {
  const env = c.env;
  const cached = await env.DB.prepare("SELECT v FROM meta WHERE k='totals_cache'").first();
  if (cached) { try { const cc = JSON.parse((cached as any).v); if (Date.now() - cc._at < 30 * 60 * 1000) return c.json(cc.data); } catch {} }
  const agg = (await env.DB.prepare(
    `SELECT COUNT(*) days, MIN(day) firstDay, MAX(day) lastDay,
            SUM(gen) gen, SUM(use) use, SUM(buy) buy, SUM(sell) sell,
            SUM(charge) charge, SUM(discharge) discharge FROM daily`
  ).first()) as any;
  const peakW = await robustPeakW(env);
  // Self-calibrated effective capacity from the site's own recent production —
  // see src/lib/calib.ts. psh per past day is recomputed astronomically for the
  // station's coordinates (pure CPU, no requests). 0 = not enough history yet.
  const fm = await forecastModel(env); // calibrated kWp + learned sky (shared with the cron's day-ahead log)
  // genTotal = the inverter's own lifetime kWh meter (more accurate than summing
  // daily, which only goes back to install) — prefer it, fall back to the sum.
  // Skip NULLs: only the cron writes gen_total, so backfilled rows (history frames
// carry power, not the lifetime meter) leave holes — and a backfill of today lands
  // rows NEWER than the last cron sample, which would otherwise read back as 0.
  const last = (await env.DB.prepare("SELECT gen_total FROM samples WHERE gen_total IS NOT NULL ORDER BY ts DESC LIMIT 1").first()) as any;
  // per-year breakdown for the lifetime bar chart
  const yrs = (await env.DB.prepare(
    `SELECT substr(day,1,4) year, SUM(gen) gen, SUM(use) use, SUM(buy) buy, SUM(sell) sell FROM daily GROUP BY year ORDER BY year`
  ).all()).results || [];
  const data = {
    days: agg?.days || 0, firstDay: agg?.firstDay || null, lastDay: agg?.lastDay || null,
    gen: agg?.gen || 0, use: agg?.use || 0, buy: agg?.buy || 0, sell: agg?.sell || 0,
    charge: agg?.charge || 0, discharge: agg?.discharge || 0,
    genTotal: (last && last.gen_total) || 0,
    peakPower: peakW, // W — robust recent peak (95th pct, 60 d) ≈ real array size; see robustPeakW
    calibKw: fm.capKw, calibDays: fm.calibDays, // measured clear-sky-equivalent kWp (0 = insufficient history)
    sky: fm.sky, skyDays: fm.skyDays,           // site-learned sky factors (+ evaluated days behind them)
    pr: fm.pr, prDays: fm.prDays,               // radiation-path yield factor (lib/forecast.ts) + days behind it
    pshByMonth: await pshByMonth(env),          // astronomical seasonality at the station (Jan..Dec)
    years: yrs,
  };
  await env.DB.prepare("INSERT INTO meta (k,v) VALUES ('totals_cache',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(JSON.stringify({ _at: Date.now(), data })).run();
  return c.json(data);
});

// User-tunable economics (฿/หน่วย ค่าไฟ, ค่าขายคืน, ทุนติดตั้ง) stored server-side
// in D1 so every device sharing the PIN sees the same figures. The frontend merges
// these over its built-in defaults; an empty object = use defaults everywhere.
app.get("/api/settings", async (c) => {
  const row = await c.env.DB.prepare("SELECT v FROM meta WHERE k='settings'").first();
  let s: any = {};
  if (row) { try { s = JSON.parse((row as any).v); } catch {} }
  return c.json(s);
});
app.post("/api/settings", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const clean: any = {};
  // whitelist + coerce: a finite number ≥0 is stored; an explicit null clears the
  // field (back to default); anything else is ignored so junk never lands in D1.
  for (const k of ["rate", "sellRate", "systemCost", "co2Factor"]) {
    const raw = (body as any)[k];
    if (raw === null) { clean[k] = null; continue; }
    if (raw === "" || raw === undefined) continue;
    const n = Number(raw);
    if (isFinite(n) && n >= 0) clean[k] = n;
  }
  await c.env.DB.prepare("INSERT INTO meta (k,v) VALUES ('settings',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(JSON.stringify(clean)).run();
  return c.json({ ok: true, settings: clean });
});

app.get("/api/_debug", async (c) => c.json(await getLatest(c.env)));
app.get("/api/_hist", async (c) => {
  const env = c.env;
  const today = bkkDay();
  return c.json({ day: await getHistory(env, 2, ...dayRange(today)), frame: await getHistory(env, 1, today, today) });
});
app.get("/api/_poll", async (c) => c.json(await pollAndStore(c.env)));

// Refill `samples` + `daily` from Deye's own history for a past date range.
// The cron only writes while it is actually running, so an outage (expired
// credentials, Worker down, Deye 5xx) leaves a hole in D1 — but Deye keeps the
// data server-side, so the gap is recoverable after the fact.
//
//   POST /api/_backfill?from=YYYY-MM-DD[&to=YYYY-MM-DD]   (to defaults to today)
//
// POST because it writes. Existing rows are never clobbered: samples uses DO
// NOTHING so cron-written rows keep their energy columns (history frames only
// carry power), and `daily` upserts Deye's own day totals, which are the
// authoritative figure — but peak_power/peak_ts only move UP, matching the cron.
//
// Two hard platform limits shape this, both per Worker invocation on the free
// plan: a subrequest ceiling, and a query cap that a 288-row-per-day statement
// batch would blow. Frames go in as ONE statement via json_each() instead; the
// response carries `nextFrom` so a longer outage is walked in successive calls
// rather than silently truncated.
//
// The day cap is DERIVED, not guessed, so it stays honest if the cost per day
// changes. D1 queries and outbound fetches are SEPARATE per-invocation ceilings
// (each statement inside a batch counts as one query). Per day: 2 getHistory
// fetches + a write batch of ≤2 statements. Fixed per call, worst case (cold
// isolate, token rejected once and refreshed): ensureSchema 2, token read 3
// (×2 — the first day's two calls both read before login single-flight) 6, two
// logins × (3 hold reads + 4 writes) 14, station id 1, final invalidation 2,
// mark-refresh-useless 4 → 29 D1; 2 login fetches. Both stay under 50 at the cap.
const D1_BUDGET = 50, D1_FIXED = 29, D1_PER_DAY = 2;
const FETCH_BUDGET = 50, FETCH_FIXED = 2, FETCH_PER_DAY = 2;
const BACKFILL_MAX_DAYS = Math.max(1, Math.min(
  Math.floor((D1_BUDGET - D1_FIXED) / D1_PER_DAY),
  Math.floor((FETCH_BUDGET - FETCH_FIXED) / FETCH_PER_DAY),
));
// When the cron self-heals a gap it shares the tick's own budget: poll ≈ gap read 1,
// write batch ≤6, prune check 1, telemetry check 1 + ≤3, cache warm 2, weather 2,
// = 16 D1 and ~6 fetches on top of the fixed costs above.
const CRON_TICK_D1 = 16, CRON_TICK_FETCH = 6;
const SELF_HEAL_MAX_DAYS = Math.max(1, Math.min(
  Math.floor((D1_BUDGET - D1_FIXED - CRON_TICK_D1) / D1_PER_DAY),
  Math.floor((FETCH_BUDGET - FETCH_FIXED - CRON_TICK_FETCH) / FETCH_PER_DAY),
));

// Date.parse happily normalises 2026-02-31 into March 3rd. Round-trip the parsed
// value back to a string and require it to match, so a nonexistent date is a 400
// instead of silently backfilling a different day than the caller asked for.
function exactDay(s: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const ms = Date.parse(s + "T00:00:00Z");
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10) === s ? ms : null;
}

// Deye answers with HTTP 200 even when the call failed, so both shapes have to be
// checked explicitly or a failure reads back as an empty-but-successful day.
function deyeFailed(res: any): string | null {
  if (!res) return "no response";
  if (res.success === false) return `${res.code || ""} ${res.msg || ""}`.trim() || "success:false";
  if (typeof res.status === "number" && res.status >= 400) return `http ${res.status}`;
  return null;
}

// Refill [from..to] (YYYY-MM-DD, inclusive, both validated by the caller) from
// Deye's history: frames → samples, day totals → daily. Never clobbers cron rows.
// Processes at most `maxDays` days from `from` and reports the resume point.
async function backfillRange(env: Env, from: string, to: string, maxDays = BACKFILL_MAX_DAYS) {
  const startMs = exactDay(from)!, endMs = exactDay(to)!;
  const requested = Math.round((endMs - startMs) / 86400000) + 1;
  const days = Math.min(requested, maxDays);
  const lastMs = startMs + (days - 1) * 86400000;

  const report: any[] = [];
  let samplesWritten = 0, daysWritten = 0, failed = 0;
  let firstFailedMs: number | null = null;
  const touched: string[] = []; // days whose D1 rows changed → invalidate once at the end
  let lastErr: string | null = null, stoppedAt: number | null = null;
  const sid = await getStationId(env); // resolved once, not once per getHistory

  for (let ms = startMs; ms <= lastMs; ms += 86400000) {
    const day = new Date(ms).toISOString().slice(0, 10);
    try {
      const [fres, tres] = await Promise.all([
        getHistory(env, 1, day, day, sid),
        getHistory(env, 2, ...dayRange(day), sid).catch((e: any) => ({ __rejected: e })), // keep the rejection, don't flatten it
      ]);
      // A Deye error envelope still returns HTTP 200 with no stationDataItems —
      // without this it would look like "0 frames, success" and hide the failure.
      const fErr = deyeFailed(fres);
      if (fErr) { const e: any = new Error(`frames: ${fErr}`); e.auth = isAuthEnvelope(fres); throw e; }
      // The day-totals call is allowed to fail on its own (frames are still worth
      // keeping) but it must be REPORTED — silently dropping it is how a partial
      // backfill gets mistaken for a complete one — and an auth failure there is
      // just as fatal for the remaining days as one on the frames call.
      if (tres && tres.__rejected && isAuthHold(tres.__rejected)) throw tres.__rejected;
      if (isAuthEnvelope(tres)) { const e: any = new Error(`totals: ${deyeFailed(tres)}`); e.auth = true; throw e; }
      const tErr = tres && tres.__rejected ? `request failed: ${String(tres.__rejected.message || tres.__rejected)}` : deyeFailed(tres);

      // Canonicalise to the cron's minute grid. Deye stamps frames at :08-ish
      // seconds; the cron writes Math.floor(now/60000)*60, so raw seconds would
      // miss the PK and store a second row for the same reading. Dedupe after
      // flooring, since two frames can land in one minute.
      //
      // This does not dedupe against a cron row in an ADJACENT minute (cron fires
      // on its own clock, so 04:36:00 and a 04:35:08 frame stay separate rows).
      // Left as-is deliberately: that only happens at the edges of a gap — inside
      // a real outage there are no cron rows to collide with — and a couple of
      // extra points are harmless to the charts, whereas snapping to a coarser
      // bucket would desync every row the cron has already written.
      const seen = new Set<number>();
      const rows: any[] = [];
      let peak = 0, peakTs: number | null = null;
      for (const x of fres.stationDataItems || []) {
        if (!x.timeStamp) continue;
        const ts = Math.floor(Number(x.timeStamp) / 60) * 60;
        if (!Number.isFinite(ts) || seen.has(ts)) continue;
        seen.add(ts);
        const g = x.generationPower ?? 0;
        if (g > peak) { peak = g; peakTs = ts; }
        rows.push({ t: ts, g, u: x.consumptionPower ?? 0, w: x.wirePower ?? x.gridPower ?? 0, b: x.batteryPower ?? 0, s: x.batterySOC ?? null });
      }

      const stmts: any[] = [];
      let sampleStmtAt = -1; // which batch result carries the sample insert, if any
      if (rows.length) {
        sampleStmtAt = stmts.length;
        // One statement for the whole day. `WHERE true` is required so SQLite
        // attaches ON CONFLICT to the INSERT rather than the SELECT.
        stmts.push(
          env.DB.prepare(
            `INSERT INTO samples (ts, gen_power, use_power, grid_power, batt_power, soc)
             SELECT json_extract(value,'$.t'), json_extract(value,'$.g'), json_extract(value,'$.u'),
                    json_extract(value,'$.w'), json_extract(value,'$.b'), json_extract(value,'$.s')
             FROM json_each(?) WHERE true
             ON CONFLICT(ts) DO NOTHING`
          ).bind(JSON.stringify(rows))
        );
      }
      const t = (!tErr && dayItem(tres, day)) || null;
      if (t) {
        stmts.push(
          env.DB.prepare(
            `INSERT INTO daily (day, gen, use, buy, sell, charge, discharge, peak_power, peak_ts)
             VALUES (?,?,?,?,?,?,?,?,?)
             ON CONFLICT(day) DO UPDATE SET gen=excluded.gen, use=excluded.use, buy=excluded.buy,
               sell=excluded.sell, charge=excluded.charge, discharge=excluded.discharge,
               peak_power=CASE WHEN excluded.peak_power > COALESCE(daily.peak_power,-1) THEN excluded.peak_power ELSE daily.peak_power END,
               peak_ts=CASE WHEN excluded.peak_power > COALESCE(daily.peak_power,-1) THEN excluded.peak_ts ELSE daily.peak_ts END`
          ).bind(day, t.generationValue ?? 0, t.consumptionValue ?? 0, t.purchaseValue ?? 0,
                 t.gridValue ?? 0, t.chargeValue ?? 0, t.dischargeValue ?? 0,
                 peakTs != null ? peak : null, peakTs)
        );
      }

      let wrote = 0;
      if (stmts.length) {
        const res = await env.DB.batch(stmts);
        // Report rows actually inserted, not rows fetched — with DO NOTHING most
        // of a partially-covered day is already present and writes nothing. Read
        // the sample statement's own result: when a day has totals but no frames
        // res[0] is the daily upsert, and counting it would invent a sample.
        if (sampleStmtAt >= 0) {
          const r: any = res[sampleStmtAt];
          wrote = (r && r.meta && r.meta.changes) || 0;
        }
      }
      samplesWritten += wrote;
      if (t) daysWritten++;
      if (tErr) { failed++; if (firstFailedMs == null) firstFailedMs = ms; }
      report.push({ day, framesSeen: rows.length, samplesInserted: wrote, totals: !!t, ...(tErr ? { totalsError: tErr } : {}) });
      if (stmts.length) touched.push(day);
      lastErr = null; // a good day breaks any "consecutive identical failure" streak
    } catch (e: any) {
      failed++;
      if (firstFailedMs == null) firstFailedMs = ms;
      const msg = String((e && e.message) || e);
      report.push({ day, error: msg });
      // Stop walking when the failure is not per-day: an auth hold / auth
      // envelope will fail every remaining day identically (and each try still
      // pays the login guard's D1 reads), and two consecutive identical errors
      // mean Deye itself is down. The response's retryFrom covers the rest.
      const sameAsLast = lastErr === msg;
      lastErr = msg;
      if (isAuthHold(e) || e.auth || sameAsLast) { stoppedAt = ms; break; }
    }
  }

  // Deye's day totals are now the source of truth for these days; drop the cached
  // history responses so the app re-reads instead of serving the gap, and the
  // 30-min lifetime aggregate that `daily` feeds. ONE batch for the whole call
  // (two statements) rather than two per day — statements are budget, see above.
  if (touched.length) {
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM meta WHERE k LIKE 'hist_v3_%' AND (${touched.map(() => "k LIKE ?").join(" OR ")})`)
        .bind(...touched.map((d) => `%${d}%`)),
      env.DB.prepare("DELETE FROM meta WHERE k='totals_cache'"),
    ]).catch((e: unknown) => console.error("backfill cache invalidation failed", e));
  }

  const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const processed = stoppedAt != null ? Math.round((stoppedAt - startMs) / 86400000) + 1 : days;
  return {
    ok: failed === 0,
    from, to, daysRequested: requested, daysProcessed: processed,
    samplesWritten, daysWritten, failed,
    maxDaysPerCall: maxDays,
    ...(stoppedAt != null ? { stopped: `stopped early at ${iso(stoppedAt)}: ${lastErr}` } : {}),
    // Resume point for the rest of the range; null when the range is finished.
    nextFrom: requested > processed ? iso(startMs + processed * 86400000) : null,
    // Days that errored are NOT covered by nextFrom (which only moves forward) —
    // re-run from here to retry them, otherwise a failed day is silently skipped.
    retryFrom: firstFailedMs != null ? iso(firstFailedMs) : null,
    detail: report,
  };
}

// Re-read one month's day totals from Deye (one call) and, with write, store every day whose
// D1 row is missing or differs (see monthCheck.ts). Peak power is kept. Throws when Deye fails.
async function refreshMonthTotals(env: Env, ym: string, write: boolean) {
  const [y, m] = ym.split("-").map(Number);
  const p2 = (n: number) => String(n).padStart(2, "0");
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const res = await getHistory(env, 2, `${ym}-01`, `${ym}-${p2(last)}`);
  const err = deyeFailed(res);
  if (err) throw new Error(`deye: ${err}`);
  const deye: DayTotals[] = (res.stationDataItems || []).filter((x: any) => x && x.year != null).map((x: any) => ({
    day: `${x.year}-${p2(x.month)}-${p2(x.day)}`, gen: x.generationValue ?? 0, use: x.consumptionValue ?? 0,
    buy: x.purchaseValue ?? 0, sell: x.gridValue ?? 0, charge: x.chargeValue ?? 0, discharge: x.dischargeValue ?? 0,
  })).filter((x: DayTotals) => x.day.startsWith(ym));
  const { results } = await env.DB.prepare("SELECT day,gen,use,buy,sell,charge,discharge FROM daily WHERE day >= ? AND day <= ?")
    .bind(`${ym}-01`, `${ym}-${p2(last)}`).all();
  const d1 = results as unknown as DayTotals[];
  const rows = monthDiff(deye, d1, bkkDay());
  const before = new Map(d1.map((r) => [r.day, r]));
  const changes = rows.map((r) => ({ day: r.day, before: before.get(r.day) || null, after: r }));
  if (write && rows.length) {
    const st = env.DB.prepare(
      `INSERT INTO daily (day,gen,use,buy,sell,charge,discharge) VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(day) DO UPDATE SET gen=excluded.gen, use=excluded.use, buy=excluded.buy, sell=excluded.sell,
         charge=excluded.charge, discharge=excluded.discharge`);
    await env.DB.batch([
      ...rows.map((r) => st.bind(r.day, r.gen, r.use, r.buy, r.sell, r.charge, r.discharge)),
      env.DB.prepare("DELETE FROM meta WHERE k LIKE 'hist_v3_%' AND (k LIKE ? OR k LIKE ?)").bind(`%${ym}%`, `hist_v3_year_${ym.slice(0, 4)}%`),
      env.DB.prepare("DELETE FROM meta WHERE k='totals_cache'"),
    ]);
  }
  return { ym, deyeDays: deye.length, changes };
}

// Operator: compare a month's stored day totals with Deye and fix the differing days.
//   POST /api/_refresh_month?month=YYYY-MM[&confirm=1]   (dry run without confirm)
app.post("/api/_refresh_month", async (c) => {
  const ym = c.req.query("month") || "";
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(ym)) return c.json({ ok: false, error: "month must be YYYY-MM" }, 400);
  if (ym > bkkDay().slice(0, 7)) return c.json({ ok: false, error: "month is in the future" }, 400);
  const write = c.req.query("confirm") === "1";
  try {
    return c.json({ ok: true, dryRun: !write, ...(await refreshMonthTotals(c.env, ym, write)) });
  } catch (e: any) {
    return c.json({ ok: false, error: String(e?.message || e) }, 502);
  }
});

app.post("/api/_backfill", async (c) => {
  const env = c.env;
  const ymd = /^\d{4}-\d{2}-\d{2}$/;
  const from = c.req.query("from") || "";
  const to = c.req.query("to") || bkkDay();
  if (!ymd.test(from) || !ymd.test(to)) return c.json({ ok: false, error: "from/to must be YYYY-MM-DD" }, 400);

  const startMs = exactDay(from), endMs = exactDay(to);
  if (startMs == null || endMs == null) return c.json({ ok: false, error: "from/to must be a real YYYY-MM-DD date" }, 400);
  if (startMs > endMs) return c.json({ ok: false, error: "from must be <= to" }, 400);
  // Bound the window on both sides: samples are pruned at the retention horizon
  // (older writes would just be deleted again), and a future date returns empty.
  const todayMs = exactDay(bkkDay())!;
  if (endMs > todayMs) return c.json({ ok: false, error: "to is in the future" }, 400);
  if (startMs < todayMs - SAMPLES_RETENTION_DAYS * 86400000)
    return c.json({ ok: false, error: `from is older than the ${SAMPLES_RETENTION_DAYS}-day samples retention` }, 400);

  const r = await backfillRange(env, from, to);
  return c.json(r, r.failed ? 207 : 200);
});
// Operator: prove the alert channels work (sends a test message, returns statuses).
// Operator: remove samples/device_samples in a time window — for readings that
// were stored while the logger was offline (Deye re-serving one frozen value).
// Dry-run by default; ?confirm=1 deletes. Window capped at 31 days. `daily` is
// never touched (Deye's day totals are authoritative; missing days stay missing).
app.post("/api/_purge", async (c) => {
  const env = c.env;
  const from = Number(c.req.query("from")), to = Number(c.req.query("to"));
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return c.json({ ok: false, error: "from/to must be unix seconds, from < to" }, 400);
  if (to - from > 31 * 86400) return c.json({ ok: false, error: "window > 31 days" }, 400);
  const confirm = c.req.query("confirm") === "1";
  const cnt = async (t: string) => Number(((await env.DB.prepare(`SELECT COUNT(*) c FROM ${t} WHERE ts >= ? AND ts <= ?`).bind(from, to).first()) as any)?.c || 0);
  const before = { samples: await cnt("samples"), device_samples: await cnt("device_samples") };
  if (!confirm) return c.json({ ok: true, dryRun: true, from, to, wouldDelete: before });
  await env.DB.batch([
    env.DB.prepare("DELETE FROM samples WHERE ts >= ? AND ts <= ?").bind(from, to),
    env.DB.prepare("DELETE FROM device_samples WHERE ts >= ? AND ts <= ?").bind(from, to),
    env.DB.prepare("DELETE FROM meta WHERE k LIKE 'hist_v3_day_%' OR k LIKE 'batt_health_%'"),
  ]);
  return c.json({ ok: true, dryRun: false, from, to, deleted: before });
});

// Drop a `daily` row that Deye itself has no record for — left behind by the old
// backfill, which took the next day's totals when the asked-for day was empty.
//   POST /api/_purge_day?day=YYYY-MM-DD[&confirm=1]   (dry run without confirm)
// Refuses unless the day is at least PURGE_MIN_AGE_DAYS old and Deye answers successfully
// with the exact neighbouring day but no item for this one; a day Deye vouches for is never
// removed, and a recent one is left for the retry since Deye can publish late.
const PURGE_MIN_AGE_DAYS = 14;
app.post("/api/_purge_day", async (c) => {
  const env = c.env;
  const day = c.req.query("day") || "";
  const ms = exactDay(day);
  if (ms == null) return c.json({ ok: false, error: "day must be YYYY-MM-DD" }, 400);
  if (day >= bkkDay()) return c.json({ ok: false, error: "only past days" }, 400);
  // Deye can publish a day's totals late (2026-10-31 still had none the next morning), so a
  // recent day is never judged absent: it waits for the gap retry / a later backfill.
  if (day > bkkDay(-PURGE_MIN_AGE_DAYS)) return c.json({ ok: false, error: `only days at least ${PURGE_MIN_AGE_DAYS} days old (deye may still publish it)` }, 400);
  const res = await getHistory(env, 2, ...dayRange(day));
  const err = deyeFailed(res);
  if (err) return c.json({ ok: false, error: `deye: ${err}` }, 502);
  // Absence has to be PROVEN: an explicit success with a real items array whose
  // every entry carries a full date. Anything else (no flag, a non-array, an
  // undated item) is an answer we can't read, never a "no record".
  const items = res && res.success === true && Array.isArray(res.stationDataItems) ? res.stationDataItems : null;
  const p2 = (n: number) => String(n).padStart(2, "0");
  const dated = (x: any) => x && [x.year, x.month, x.day].every((v) => Number.isInteger(v) && v > 0)
    && exactDay(`${String(x.year).padStart(4, "0")}-${p2(x.month)}-${p2(x.day)}`) != null; // a real calendar date, not 2026-13-03 / 02-31 / day 0
  if (!items || !items.every(dated)) return c.json({ ok: false, error: "deye answer not understood; nothing deleted" }, 502);
  const item = dayItem(res, day);
  if (item) return c.json({ ok: false, error: "deye has totals for this day; use /api/_backfill instead", deye: item }, 409);
  // An empty list is not proof either: Deye answered success + [] for 2026-10-31 while that
  // day's totals were simply not published yet. Absence counts only when Deye returns the
  // exact neighbouring day of the asked range and leaves this one out.
  const [a, b] = dayRange(day);
  const neighbour = a === day ? b : a;
  if (!dayItem(res, neighbour)) return c.json({ ok: false, error: `deye did not return the neighbouring day ${neighbour}; nothing deleted` }, 409);
  const row = await env.DB.prepare("SELECT * FROM daily WHERE day=?").bind(day).first();
  if (!row) return c.json({ ok: true, day, deleted: null, note: "no row" });
  if (c.req.query("confirm") !== "1") return c.json({ ok: true, dryRun: true, day, wouldDelete: row });
  await env.DB.batch([
    env.DB.prepare("DELETE FROM daily WHERE day=?").bind(day),
    env.DB.prepare("DELETE FROM meta WHERE k LIKE 'hist_v3_%' AND k LIKE ?").bind(`%${day.slice(0, 7)}%`),
    env.DB.prepare("DELETE FROM meta WHERE k LIKE 'hist_v3_year_%' AND k LIKE ?").bind(`%${day.slice(0, 4)}%`),
    env.DB.prepare("DELETE FROM meta WHERE k='totals_cache'"),
  ]);
  return c.json({ ok: true, dryRun: false, day, deleted: row });
});

// Revoke every session (the caller's too): each device has to enter the PIN again.
app.post("/api/_logout_all", async (c) => {
  const row = (await c.env.DB.prepare(
    "INSERT INTO meta (k,v) VALUES ('auth_epoch','1') ON CONFLICT(k) DO UPDATE SET v = CAST(CAST(meta.v AS INTEGER) + 1 AS TEXT) RETURNING v",
  ).first()) as { v: string };
  epochCache = { v: Number(row.v), at: Date.now() };
  c.header("Set-Cookie", "deye_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
  return c.json({ ok: true, epoch: Number(row.v), note: "other isolates pick this up within a minute" });
});

app.post("/api/_alert_test", async (c) => {
  if (!alertsConfigured(c.env)) return c.json({ ok: false, error: "no alert channel configured (ALERT_WEBHOOK_URL / TELEGRAM_BOT_TOKEN+TELEGRAM_CHAT_ID)" }, 400);
  const r = await notify(c.env, "🔔 ทดสอบการแจ้งเตือนจาก Solar Monitor — ถ้าเห็นข้อความนี้แปลว่าช่องทางใช้ได้");
  return c.json({ ok: delivered(r), delivered: r }, delivered(r) ? 200 : 502);
});
app.get("/api/_dev", async (c) => {
  const env = c.env;
  const devs = await listDevices(env);
  const inv = devs.find((x: any) => /INVERTER|HYBRID|STORAGE/i.test(x.deviceType || "")) || devs.find((x: any) => x.deviceType !== "COLLECTOR") || devs[0];
  const sn = inv && (inv.deviceSn || inv.sn);
  const mp = sn ? await deviceMeasurePoints(env, String(sn)).catch(() => null) : null;
  return c.json({ inverter: inv, measurePointsSample: mp });
});

// Error body: full message only for a logged-in operator (it can carry upstream
// detail); everyone else gets a generic 500. Always logged.
app.onError(async (err, c) => {
  const msg = String(err && (err as any).message ? (err as any).message : err);
  const detail = err instanceof DeyeNonJsonError ? err.detail : undefined;
  console.error("unhandled", msg, detail ?? "");
  const op = await isOperator(c.req.raw, c.env).catch(() => false);
  return c.json(op ? { error: msg, ...(detail ? { detail } : {}) } : { error: "internal error" }, 500);
});

// SPA fallback (most non-API requests are served by the assets layer first).
// Tag everything noindex so a private friend-install never shows up in search.
app.all("*", async (c) => {
  const r = await c.env.ASSETS.fetch(c.req.raw);
  const res = new Response(r.body, r);
  res.headers.set("X-Robots-Tag", "noindex, nofollow");
  return res;
});

export default {
  fetch: app.fetch,
  async scheduled(_event: any, env: Env, ctx: { waitUntil(p: Promise<any>): void }) {
    ctx.waitUntil(
      ensureSchema(env).then(() => pollAndStore(env)).catch(async (e) => {
        console.error("poll failed", e);
        // Persist WHY the cron is failing so /api/_health can say more than "stale".
        const msg = String((e && e.message) || e).slice(0, 300);
        const rec = JSON.stringify({ at: Math.floor(Date.now() / 1000), msg });
        await env.DB.prepare("INSERT INTO meta (k,v) VALUES ('last_poll_error',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(rec).run().catch(() => {});
        // Count the failure toward the poll_failed alert (fires after N consecutive ticks).
        if (alertsConfigured(env)) await evaluateAlerts(env, { latest: null, dev: null, sun: null, capacityW: null, pollError: msg }).catch(() => {});
      })
    );
  },
};

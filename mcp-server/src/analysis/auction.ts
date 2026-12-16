// "Strategia F-lite": an approximation of Fabio Valentini's Auction Market
// Theory model, built only from OHLC + tick volume (MT5 CFDs have no
// aggressor side, footprint, CVD or big trades).
//
// Step 1, market state: prior NY session value area (VAH/VAL/POC) from 15m
//   bars, today's session VWAP and its slope, 15-bar block lows/highs on 1m.
// Step 2, location: a volume profile of the last impulse (trend model) or of
//   the reclaim leg after a failed auction (mean reversion), and its LVNs.
// Step 3, trigger: the "aggression" proxy is a 1m bar in the trade direction
//   with a large body, closing near its extreme, on tick volume well above the
//   recent median, plus a positive signed-tick-volume "delta" over 5 bars.
//
// Every parameter lives in AUCTION_DEFAULTS so the journal can version them.

import type { Candle } from "./types";

export const AUCTION_DEFAULTS = {
  version: "F-lite v1.2",
  timeZone: "America/New_York",
  rthStartMin: 9 * 60 + 30,
  rthEndMin: 16 * 60,
  entryFromMin: 9 * 60 + 45, // the first 15 minutes are for reading direction
  entryToMin: 12 * 60 + 30, // the first ~3 hours
  flatByMin: 15 * 60 + 55, // nothing overnight
  prevProfileBins: 40,
  legProfileBins: 24,
  lvnRatio: 0.5, // bin volume below 50% of the leg's mean bin volume
  minPullback: 0.3, // trend: price must have retraced 30% of the impulse
  aggressionBody: 0.6, // body / range of the trigger bar
  aggressionCloseZone: 0.25, // close within the last 25% of the range
  aggressionVolume: 1.5, // tick volume vs median of the last 30 bars
  deltaBars: 5,
  minRewardRatio: 2,
  scratchBars: 3, // exit flat if the trade has not worked within 3 bars
  scratchMinR: 0.25,
  maxRiskAtr15: 1.5, // skip if the stop is wider than 1.5 × ATR(14) on 15m
  // v1.2 (Florin 16.12, all strategies): break-even at +0.5R, from +0.6R the
  // stop trails 0.3R behind the best price in 0.1R steps; TP stays.
  // (v1.1 of 14.12 was BE at +1R, then 1R behind in 0.5R steps: see OLD_TRAIL_1R.)
  trailing: true,
  beAtR: 0.5,
  trailFromR: 0.6,
  trailDistR: 0.3,
  trailStepR: 0.1,
} as const;

/** The v1.1 trailing (until 16.12), replayed next to the current one for comparison. */
export const OLD_TRAIL_1R = { beAtR: 1, trailFromR: 1.5, trailDistR: 1, trailStepR: 0.5 } as const;

export type AuctionParams = Omit<typeof AUCTION_DEFAULTS, "trailing" | "beAtR" | "trailFromR" | "trailDistR" | "trailStepR"> & {
  trailing: boolean;
  beAtR: number;
  trailFromR: number;
  trailDistR: number;
  trailStepR: number;
};

/** Stop level in R (relative to entry) given the best excursion so far; null = original stop. */
export function trailLockR(mfeR: number, p: AuctionParams = AUCTION_DEFAULTS): number | null {
  if (!p.trailing || mfeR < p.beAtR) return null;
  if (mfeR < p.trailFromR) return 0;
  return Math.max(0, Math.round((Math.floor(mfeR / p.trailStepR + 1e-9) * p.trailStepR - p.trailDistR) * 1e6) / 1e6);
}

interface NyClock {
  day: string; // YYYY-MM-DD in New York
  min: number; // minutes after midnight in New York
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
export function nyClock(unixSec: number, timeZone: string = AUCTION_DEFAULTS.timeZone): NyClock {
  let f = fmtCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    fmtCache.set(timeZone, f);
  }
  const parts = Object.fromEntries(f.formatToParts(new Date(unixSec * 1000)).map((p) => [p.type, p.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, min: Number(parts.hour) * 60 + Number(parts.minute) };
}

export interface Profile {
  poc: number;
  vah: number;
  val: number;
  lvns: number[];
  bins: { low: number; high: number; volume: number }[];
}

/** Volume profile with a fixed number of bins; volume is spread over each bar's range. */
export function profile(candles: Candle[], binCount: number, lvnRatio: number = AUCTION_DEFAULTS.lvnRatio): Profile | null {
  if (!candles.length) return null;
  const lo = Math.min(...candles.map((c) => c.low));
  const hi = Math.max(...candles.map((c) => c.high));
  if (!(hi > lo)) return null;
  const step = (hi - lo) / binCount;
  const bins = Array.from({ length: binCount }, (_, i) => ({ low: lo + i * step, high: lo + (i + 1) * step, volume: 0 }));
  for (const c of candles) {
    const v = c.volume || 1;
    const range = c.high - c.low;
    if (range <= 0) {
      const i = Math.min(binCount - 1, Math.max(0, Math.floor((c.close - lo) / step)));
      bins[i].volume += v;
      continue;
    }
    const first = Math.max(0, Math.floor((c.low - lo) / step));
    const last = Math.min(binCount - 1, Math.floor((c.high - lo) / step));
    for (let i = first; i <= last; i++) {
      const overlap = Math.min(c.high, bins[i].high) - Math.max(c.low, bins[i].low);
      if (overlap > 0) bins[i].volume += (v * overlap) / range;
    }
  }
  const total = bins.reduce((s, b) => s + b.volume, 0);
  let pocIdx = 0;
  bins.forEach((b, i) => {
    if (b.volume > bins[pocIdx].volume) pocIdx = i;
  });
  let lowIdx = pocIdx;
  let highIdx = pocIdx;
  let acc = bins[pocIdx].volume;
  while (acc < total * 0.7 && (lowIdx > 0 || highIdx < binCount - 1)) {
    const below = lowIdx > 0 ? bins[lowIdx - 1].volume : -1;
    const above = highIdx < binCount - 1 ? bins[highIdx + 1].volume : -1;
    if (above >= below) acc += bins[++highIdx].volume;
    else acc += bins[--lowIdx].volume;
  }
  const mean = total / binCount;
  const mid = (i: number) => (bins[i].low + bins[i].high) / 2;
  // LVNs: thin bins away from the leg's two ends (the ends are always thin).
  const lvns: number[] = [];
  for (let i = 2; i < binCount - 2; i++) {
    if (bins[i].volume < mean * lvnRatio && bins[i].volume <= bins[i - 1].volume && bins[i].volume <= bins[i + 1].volume) lvns.push(mid(i));
  }
  return { poc: mid(pocIdx), vah: bins[highIdx].high, val: bins[lowIdx].low, lvns, bins };
}

function atr(candles: Candle[], period = 14): number {
  const n = candles.length;
  if (n < 2) return candles[0] ? candles[0].high - candles[0].low : 0;
  const trs: number[] = [];
  for (let i = Math.max(1, n - period); i < n; i++) {
    const c = candles[i];
    const pc = candles[i - 1].close;
    trs.push(Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc)));
  }
  return trs.reduce((s, x) => s + x, 0) / trs.length;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};

export type Side = "buy" | "sell";

export interface Aggression {
  ok: boolean;
  body: number;
  closeZone: number;
  volumeRatio: number;
  delta: number;
}

/** Tick-volume aggression proxy on the bar at index i (a closed bar). */
export function aggression(m1: Candle[], i: number, side: Side, p: AuctionParams = AUCTION_DEFAULTS): Aggression {
  const c = m1[i];
  const range = c.high - c.low || 1e-9;
  const body = Math.abs(c.close - c.open) / range;
  const dirOk = side === "buy" ? c.close > c.open : c.close < c.open;
  const closeZone = side === "buy" ? (c.high - c.close) / range : (c.close - c.low) / range;
  const med = median(m1.slice(Math.max(0, i - 30), i).map((x) => x.volume)) || 1;
  const volumeRatio = c.volume / med;
  let delta = 0;
  for (let j = Math.max(0, i - p.deltaBars + 1); j <= i; j++) {
    const x = m1[j];
    delta += (x.close > x.open ? 1 : x.close < x.open ? -1 : 0) * x.volume;
  }
  if (side === "sell") delta = -delta;
  const ok = dirOk && body >= p.aggressionBody && closeZone <= p.aggressionCloseZone && volumeRatio >= p.aggressionVolume && delta > 0;
  return { ok, body: round(body, 2), closeZone: round(closeZone, 2), volumeRatio: round(volumeRatio, 2), delta: Math.round(delta) };
}

const round = (x: number, d: number) => Math.round(x * 10 ** d) / 10 ** d;

export interface AuctionSignal {
  model: "trend" | "mean_reversion";
  side: Side;
  grade: "A" | "B";
  entry: number;
  stopLoss: number;
  takeProfit: number;
  riskPoints: number;
  rewardRatio: number;
  lvn: number;
  triggerBarUTC: string;
  reasons: string[];
}

export interface AuctionResult {
  version: string;
  nowNY: string;
  phase: "pre_open" | "reading_open" | "entry_window" | "manage_only" | "closed";
  prevSession: { day: string; poc: number; vah: number; val: number; high: number; low: number } | null;
  today: {
    open: number;
    high: number;
    low: number;
    last: number;
    vwap: number;
    vwapSlope: number;
    band1: [number, number];
    band2: [number, number];
    overnightHigh: number | null;
    overnightLow: number | null;
  } | null;
  state: "imbalance_up" | "imbalance_down" | "balance" | "unknown";
  stateReasons: string[];
  location: { model: string; legFrom: number; legTo: number; poc: number; lvns: number[] } | null;
  trigger: (Aggression & { side: Side; barUTC: string }) | null;
  signal: AuctionSignal | null;
  noTradeReason: string | null;
}

/**
 * Structure on 1m: compares the extreme of the last `block` bars with the
 * extreme of the `block` bars before them (higher lows / lower highs).
 */
function blockExtremes(m: Candle[], block = 15): { lows: [number, number]; highs: [number, number] } | null {
  if (m.length < block + 5) return null;
  const recent = m.slice(-block);
  const prior = m.slice(Math.max(0, m.length - 2 * block), m.length - block);
  return {
    lows: [Math.min(...prior.map((c) => c.low)), Math.min(...recent.map((c) => c.low))],
    highs: [Math.max(...prior.map((c) => c.high)), Math.max(...recent.map((c) => c.high))],
  };
}

/**
 * Evaluates the F-lite model at the last closed 1m bar.
 * m1: at least today's session (more is fine). m15: enough to hold the previous NY session.
 */
export function evaluateAuction(m1: Candle[], m15: Candle[], nowSec: number, p: AuctionParams = AUCTION_DEFAULTS): AuctionResult {
  const now = nyClock(nowSec, p.timeZone);
  const phase: AuctionResult["phase"] =
    now.min < p.rthStartMin ? "pre_open" : now.min < p.entryFromMin ? "reading_open" : now.min < p.entryToMin ? "entry_window" : now.min < p.rthEndMin ? "manage_only" : "closed";
  const base: AuctionResult = {
    version: p.version,
    nowNY: `${now.day} ${String(Math.floor(now.min / 60)).padStart(2, "0")}:${String(now.min % 60).padStart(2, "0")}`,
    phase,
    prevSession: null,
    today: null,
    state: "unknown",
    stateReasons: [],
    location: null,
    trigger: null,
    signal: null,
    noTradeReason: null,
  };

  // Drop a still-forming last bar.
  const closed = m1.filter((c) => c.time + 60 <= nowSec);
  const tagged15 = m15.filter((c) => c.time + 900 <= nowSec).map((c) => ({ c, t: nyClock(c.time, p.timeZone) }));
  const rth15 = tagged15.filter(({ t }) => t.min >= p.rthStartMin && t.min < p.rthEndMin);
  const prevDay = [...new Set(rth15.map(({ t }) => t.day))].filter((d) => d < now.day).pop();
  const prevBars = rth15.filter(({ t }) => t.day === prevDay).map(({ c }) => c);
  const prev = prevBars.length >= 8 ? profile(prevBars, p.prevProfileBins) : null;
  if (prev && prevDay)
    base.prevSession = {
      day: prevDay,
      poc: prev.poc,
      vah: prev.vah,
      val: prev.val,
      high: Math.max(...prevBars.map((c) => c.high)),
      low: Math.min(...prevBars.map((c) => c.low)),
    };

  const tagged1 = closed.map((c) => ({ c, t: nyClock(c.time, p.timeZone) }));
  const today = tagged1.filter(({ t }) => t.day === now.day && t.min >= p.rthStartMin && t.min < p.rthEndMin).map(({ c }) => c);
  const overnight = tagged1.filter(({ t }) => t.day === now.day && t.min < p.rthStartMin).map(({ c }) => c);

  if (!base.prevSession || !prev) return { ...base, noTradeReason: "Nu am sesiunea NY anterioară în date (15m)." };
  if (today.length < 15) return { ...base, noTradeReason: "Prea devreme: mai puțin de 15 minute din sesiunea NY de azi." };

  // VWAP of today's session with 1σ and 2σ bands.
  let pv = 0;
  let pv2 = 0;
  let vol = 0;
  const vw: number[] = [];
  let sd = 0;
  for (const c of today) {
    const tp = (c.high + c.low + c.close) / 3;
    const v = c.volume || 1;
    pv += tp * v;
    pv2 += tp * tp * v;
    vol += v;
    const m = pv / vol;
    vw.push(m);
    sd = Math.sqrt(Math.max(pv2 / vol - m * m, 0));
  }
  const vwap = vw[vw.length - 1];
  const vwapSlope = vwap - vw[Math.max(0, vw.length - 16)];
  const last = today[today.length - 1];
  base.today = {
    open: today[0].open,
    high: Math.max(...today.map((c) => c.high)),
    low: Math.min(...today.map((c) => c.low)),
    last: last.close,
    vwap,
    vwapSlope,
    band1: [vwap - sd, vwap + sd],
    band2: [vwap - 2 * sd, vwap + 2 * sd],
    overnightHigh: overnight.length ? Math.max(...overnight.map((c) => c.high)) : null,
    overnightLow: overnight.length ? Math.min(...overnight.map((c) => c.low)) : null,
  };

  // Step 1: state.
  const blocks = blockExtremes(today);
  const higherLows = !!blocks && blocks.lows[1] > blocks.lows[0];
  const lowerHighs = !!blocks && blocks.highs[1] < blocks.highs[0];
  const reasons: string[] = [];
  if (last.close > prev.vah && vwapSlope > 0 && higherLows) {
    base.state = "imbalance_up";
    reasons.push("peste VAH-ul zilei anterioare", "VWAP în creștere", "minime tot mai sus");
  } else if (last.close < prev.val && vwapSlope < 0 && lowerHighs) {
    base.state = "imbalance_down";
    reasons.push("sub VAL-ul zilei anterioare", "VWAP în scădere", "maxime tot mai jos");
  } else {
    base.state = "balance";
    reasons.push(
      last.close > prev.vah ? "peste VAH, dar fără VWAP în creștere + minime mai sus" : last.close < prev.val ? "sub VAL, dar fără VWAP în scădere + maxime mai jos" : "în value area-ul zilei anterioare",
    );
  }
  base.stateReasons = reasons;

  const atr15 = atr(m15.filter((c) => c.time + 900 <= nowSec));
  const atr1 = atr(today);
  const buffer = Math.max(atr1 * 0.1, 0);
  const iLast = today.length - 1;

  const finish = (model: AuctionSignal["model"], side: Side, legBars: Candle[], targets: number[], extraReasons: string[]): AuctionResult => {
    const legFrom = side === "buy" ? Math.min(...legBars.map((c) => c.low)) : Math.max(...legBars.map((c) => c.high));
    const legTo = side === "buy" ? Math.max(...legBars.map((c) => c.high)) : Math.min(...legBars.map((c) => c.low));
    const leg = profile(legBars, p.legProfileBins, p.lvnRatio);
    if (!leg) return { ...base, noTradeReason: "Piciorul e prea mic pentru un profil." };
    base.location = { model, legFrom, legTo, poc: leg.poc, lvns: leg.lvns };
    // Price must be in an LVN: the trigger bar traded through it.
    const bar = today[iLast];
    const tol = atr1 * 0.25;
    const lvn = leg.lvns.find((l) => bar.low - tol <= l && l <= bar.high + tol);
    const agg = aggression(today, iLast, side, p);
    base.trigger = { ...agg, side, barUTC: new Date(bar.time * 1000).toISOString().slice(0, 16) };
    if (lvn === undefined) return { ...base, noTradeReason: `Prețul nu e într-un LVN al piciorului (LVN-uri: ${leg.lvns.map((x) => x.toFixed(2)).join(", ") || "niciunul"}).` };
    if (!agg.ok) return { ...base, noTradeReason: "Prețul e în LVN, dar fără agresivitate (lumânare + volum pe tick) în direcția trade-ului." };
    if (phase !== "entry_window") return { ...base, noTradeReason: "Setup valid, dar în afara ferestrei de intrare (09:45–12:30 NY)." };
    const entry = bar.close;
    const stopLoss = side === "buy" ? bar.low - buffer : bar.high + buffer;
    const risk = Math.abs(entry - stopLoss);
    if (risk <= 0) return { ...base, noTradeReason: "Stop invalid." };
    if (atr15 > 0 && risk > p.maxRiskAtr15 * atr15) return { ...base, noTradeReason: `Stop prea larg (${risk.toFixed(2)} > ${p.maxRiskAtr15}×ATR15).` };
    const ahead = targets.filter((t) => (side === "buy" ? t > entry : t < entry)).sort((a, b) => (side === "buy" ? a - b : b - a));
    const tp = ahead.find((t) => Math.abs(t - entry) >= p.minRewardRatio * risk);
    if (tp === undefined) return { ...base, noTradeReason: `Nicio țintă (${model === "trend" ? "maxim/minim impuls, ziua anterioară, overnight" : "POC"}) la minim ${p.minRewardRatio}R.` };
    const inVwapZone = Math.abs(entry - vwap) <= sd || Math.abs(entry - (side === "buy" ? vwap - sd : vwap + sd)) <= atr1;
    const grade: "A" | "B" = inVwapZone && agg.volumeRatio >= p.aggressionVolume * 1.33 ? "A" : "B";
    return {
      ...base,
      signal: {
        model,
        side,
        grade,
        entry,
        stopLoss,
        takeProfit: tp,
        riskPoints: round(risk, 2),
        rewardRatio: round(Math.abs(tp - entry) / risk, 2),
        lvn,
        triggerBarUTC: base.trigger.barUTC,
        reasons: [...reasons, ...extraReasons, `LVN ${lvn.toFixed(2)}`, `volum ${agg.volumeRatio}× mediana, delta proxy ${agg.delta}`, grade === "A" ? "lângă VWAP/banda 1σ" : "fără confluență VWAP"],
      },
    };
  };

  // Step 2 + 3, trend model: impulse from the session extreme, pullback into its LVN.
  if (base.state === "imbalance_up" || base.state === "imbalance_down") {
    const up = base.state === "imbalance_up";
    const startIdx = today.reduce((best, c, i) => (up ? (c.low < today[best].low ? i : best) : c.high > today[best].high ? i : best), 0);
    const after = today.slice(startIdx);
    const endRel = after.reduce((best, c, i) => (up ? (c.high > after[best].high ? i : best) : c.low < after[best].low ? i : best), 0);
    const legBars = after.slice(0, endRel + 1);
    if (legBars.length < 5) return { ...base, noTradeReason: "Impulsul e prea scurt." };
    const legFrom = up ? today[startIdx].low : today[startIdx].high;
    const legTo = up ? after[endRel].high : after[endRel].low;
    const pulled = up ? (legTo - last.close) / (legTo - legFrom) : (last.close - legTo) / (legFrom - legTo);
    if (startIdx + endRel >= iLast) return { ...base, noTradeReason: "Prețul e încă în impuls, fără retragere." };
    if (pulled < p.minPullback) return { ...base, noTradeReason: `Retragere prea mică (${Math.round(pulled * 100)}% din impuls).` };
    const t = base.today;
    const targets = up ? [legTo, base.prevSession.high, t.overnightHigh ?? NaN] : [legTo, base.prevSession.low, t.overnightLow ?? NaN];
    return finish("trend", up ? "buy" : "sell", legBars, targets.filter(Number.isFinite), [`impuls ${legFrom.toFixed(2)} → ${legTo.toFixed(2)}, retragere ${Math.round(pulled * 100)}%`]);
  }

  // Mean reversion: failed auction outside yesterday's value, reclaim, pullback into the reclaim leg's LVN.
  const width = prev.vah - prev.val;
  const hiIdx = today.reduce((b, c, i) => (c.high > today[b].high ? i : b), 0);
  const loIdx = today.reduce((b, c, i) => (c.low < today[b].low ? i : b), 0);
  // A failure is confirmed by the "deep" reclaim check below; the pullback itself may poke back over the edge.
  const failedUp = today[hiIdx].high > prev.vah && last.close < today[hiIdx].high;
  const failedDown = today[loIdx].low < prev.val && last.close > today[loIdx].low;
  // Pick the more recent failure if both happened.
  const useUp = failedUp && (!failedDown || hiIdx > loIdx);
  if (!failedUp && !failedDown) return { ...base, noTradeReason: "Balanță fără licitație eșuată în afara value area." };
  const start = useUp ? hiIdx : loIdx;
  const after = today.slice(start);
  const endRel = after.reduce((b, c, i) => (useUp ? (c.low < after[b].low ? i : b) : c.high > after[b].high ? i : b), 0);
  const legBars = after.slice(0, endRel + 1);
  const deep = useUp ? after[endRel].low <= prev.vah - 0.25 * width : after[endRel].high >= prev.val + 0.25 * width;
  if (!deep) return { ...base, noTradeReason: "Licitație eșuată, dar recâștigarea în value area nu e clară încă." };
  if (start + endRel >= iLast || legBars.length < 5) return { ...base, noTradeReason: "Recâștigare în curs, fără retragere încă." };
  return finish("mean_reversion", useUp ? "sell" : "buy", legBars, [prev.poc], [useUp ? "licitație eșuată peste VAH" : "licitație eșuată sub VAL", "țintă POC ziua anterioară"]);
}

export interface VirtualTrade {
  id: string;
  side: Side;
  entry: number;
  stopLoss: number;
  takeProfit: number;
  openedAtUTC: string; // ISO; the trade starts after this bar closes
}

export interface VirtualOutcome {
  id: string;
  status: "open" | "tp" | "sl" | "be" | "trail" | "scratch" | "session_close";
  exitPrice: number | null;
  exitAtUTC: string | null;
  resultR: number | null;
  /** The same trade without trailing (v1 exits), for comparison. */
  originalR: number | null;
  originalStatus: string;
  /** The same trade with the old 1R trailing (v1.1), for comparison. */
  old1R: number | null;
  old1RStatus: string;
  stopNow: number | null;
  maxFavorableR: number;
  maxAdverseR: number;
  note?: string;
}

/**
 * Replays a virtual trade on 1m bars: SL/TP (SL first if both inside one bar),
 * trailing (stop moves only from the next bar), scratch if it has not gone
 * scratchMinR in favour after scratchBars bars, flat at flatByMin New York.
 */
export function replayVirtual(m1: Candle[], t: VirtualTrade, nowSec: number, p: AuctionParams = AUCTION_DEFAULTS): VirtualOutcome {
  const main = replayOnce(m1, t, nowSec, p);
  const orig = p.trailing ? replayOnce(m1, t, nowSec, { ...p, trailing: false }) : main;
  const old = replayOnce(m1, t, nowSec, { ...p, ...OLD_TRAIL_1R, trailing: true });
  return { ...main, originalR: orig.resultR, originalStatus: orig.status, old1R: old.resultR, old1RStatus: old.status };
}

function replayOnce(m1: Candle[], t: VirtualTrade, nowSec: number, p: AuctionParams): Omit<VirtualOutcome, "originalR" | "originalStatus" | "old1R" | "old1RStatus"> {
  const open = Math.floor(new Date(t.openedAtUTC.length <= 16 ? `${t.openedAtUTC}Z` : t.openedAtUTC).getTime() / 1000);
  const risk = Math.abs(t.entry - t.stopLoss);
  const dir = t.side === "buy" ? 1 : -1;
  const bars = m1.filter((c) => c.time > open && c.time + 60 <= nowSec);
  let mfe = 0;
  let mae = 0;
  const iso = (s: number) => new Date(s * 1000).toISOString().slice(0, 16);
  const stopAt = () => {
    const lock = trailLockR(mfe, p);
    return lock === null ? t.stopLoss : t.entry + dir * lock * risk;
  };
  const done = (status: VirtualOutcome["status"], price: number, at: number, note?: string) => ({
    id: t.id,
    status,
    exitPrice: price,
    exitAtUTC: iso(at),
    resultR: round(((price - t.entry) * dir) / risk, 2),
    stopNow: null,
    maxFavorableR: round(mfe, 2),
    maxAdverseR: round(mae, 2),
    note,
  });
  for (let i = 0; i < bars.length; i++) {
    const c = bars[i];
    const ny = nyClock(c.time, p.timeZone);
    const stop = stopAt(); // set by the bars before this one
    const moved = stop !== t.stopLoss;
    const slHit = dir > 0 ? c.low <= stop : c.high >= stop;
    const tpHit = dir > 0 ? c.high >= t.takeProfit : c.low <= t.takeProfit;
    const fav = ((dir > 0 ? c.high : c.low) - t.entry) * dir;
    const adv = ((dir > 0 ? c.low : c.high) - t.entry) * dir;
    mae = Math.min(mae, adv / risk);
    if (slHit) {
      const kind = !moved ? "sl" : Math.abs(stop - t.entry) < 1e-9 ? "be" : "trail";
      return done(kind, stop, c.time + 60, tpHit ? "stop și TP în aceeași lumânare: socotit stop" : undefined);
    }
    mfe = Math.max(mfe, fav / risk);
    if (tpHit) return done("tp", t.takeProfit, c.time + 60);
    if (i + 1 === p.scratchBars && mfe < p.scratchMinR) return done("scratch", c.close, c.time + 60, `fără progres ${p.scratchMinR}R în ${p.scratchBars} bare`);
    if (ny.min >= p.flatByMin) return done("session_close", c.close, c.time + 60);
  }
  return { id: t.id, status: "open", exitPrice: null, exitAtUTC: null, resultR: null, stopNow: stopAt(), maxFavorableR: round(mfe, 2), maxAdverseR: round(mae, 2) };
}

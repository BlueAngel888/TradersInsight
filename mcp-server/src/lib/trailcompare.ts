// Replays a closed (or open) trade on candles to see what it would have made
// under a different trailing plan. Pure, so it can be unit-tested; the MCP tool
// compare_trailing feeds it the history and the candles.

import type { Candle } from "../analysis/types";
import { trailLockR, type Side, type TrailParams } from "./trade";

export interface ReplayTrade {
  side: Side;
  entry: number;
  /** Initial stop: 1R = |entry - stopLoss|. */
  stopLoss: number;
  takeProfit?: number;
  /** Unix seconds of the fill. */
  openSec: number;
}

export interface ReplayOutcome {
  /** sl = initial stop, be = break-even, trail = trailed stop, tp, open = not out yet on the data we have. */
  exit: "sl" | "be" | "trail" | "tp" | "open";
  resultR: number;
  exitSec?: number;
  /** Best R reached before the exit. */
  mfeR: number;
}

const r2 = (x: number) => Math.round(x * 100) / 100;

/**
 * Bar by bar from the fill: the stop is checked before the target in the same bar
 * (worst case), and the trailing stop only moves after a bar has closed, from the
 * best price of the bars so far. Candles are bid prices, without spread.
 * `trail` null = no trailing (initial stop and target only).
 */
export function replayTrail(candles: Candle[], t: ReplayTrade, trail: TrailParams | null, barSec = 60): ReplayOutcome {
  const risk = Math.abs(t.entry - t.stopLoss);
  const dir = t.side === "buy" ? 1 : -1;
  if (!(risk > 0)) return { exit: "open", resultR: 0, mfeR: 0 };
  const toR = (px: number) => ((px - t.entry) * dir) / risk;
  let lockR: number | null = null; // null = initial stop
  let mfe = 0;
  let last = t.entry;
  const tpR = t.takeProfit ? toR(t.takeProfit) : Infinity;
  for (const c of candles) {
    if (c.time + barSec <= t.openSec) continue; // bar ended before the fill
    const stopR = lockR ?? -1;
    const worstR = toR(dir > 0 ? c.low : c.high);
    const bestR = toR(dir > 0 ? c.high : c.low);
    if (worstR <= stopR + 1e-9) {
      const exit = lockR === null ? "sl" : lockR === 0 ? "be" : "trail";
      return { exit, resultR: r2(stopR), exitSec: c.time, mfeR: r2(Math.max(mfe, Math.min(bestR, stopR))) };
    }
    if (bestR >= tpR - 1e-9) return { exit: "tp", resultR: r2(tpR), exitSec: c.time, mfeR: r2(tpR) };
    mfe = Math.max(mfe, bestR);
    last = c.close;
    if (trail) {
      const l = trailLockR(mfe, trail);
      if (l !== null && (lockR === null || l > lockR)) lockR = l;
    }
  }
  return { exit: "open", resultR: r2(toR(last)), mfeR: r2(mfe) };
}

/** Smallest timeframe whose last 1000 candles still reach back to `sinceSec`. */
export function timeframeFor(sinceSec: number, nowSec: number): { tf: "1m" | "5m" | "15m" | "1h"; barSec: number } | null {
  const span = nowSec - sinceSec + 3600;
  for (const [tf, barSec] of [["1m", 60], ["5m", 300], ["15m", 900], ["1h", 3600]] as const) if (span <= 990 * barSec) return { tf, barSec };
  return null;
}

// Strategy letters written at the start of the order comment by the scheduled scans.
const CODES = ["TEST", "FL", "LB", "A", "B", "F", "N", "O", "P", "R", "S", "T", "U", "V", "W"];

/** Strategy code from the order comment (B12, FLXAU, LB-EURUSD, P1EURUSD, SXAUUSD); MAN = no comment. */
export function strategyCode(comment?: string): string {
  // Orders sent through MetaApi come back as "TE_<id>:<comment>".
  const c = (comment ?? "").trim().toUpperCase().replace(/^TE_[^:]*:/, "");
  if (!c) return "MAN";
  return CODES.find((k) => c.startsWith(k)) ?? c.slice(0, 4);
}

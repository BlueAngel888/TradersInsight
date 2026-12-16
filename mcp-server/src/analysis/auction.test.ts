import { describe, expect, it } from "vitest";
import { aggression, evaluateAuction, nyClock, profile, replayVirtual } from "./auction";
import type { Candle } from "./types";

// 2026-12-15 is a Tuesday; New York is UTC-5 in December, so 09:30 NY = 14:30 UTC.
const T = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const OPEN_TODAY = T("2026-12-15T14:30:00Z");
const OPEN_PREV = T("2026-12-14T14:30:00Z");

const bar = (time: number, open: number, high: number, low: number, close: number, volume = 100): Candle => ({ time, open, high, low, close, volume });

/** Previous session: 26 bars of 15m rotating around 100 (value roughly 99.5–100.5). */
function prevSession(): Candle[] {
  return Array.from({ length: 26 }, (_, i) => {
    const c = 100 + 0.5 * Math.sin(i);
    return bar(OPEN_PREV + i * 900, c - 0.1, c + 0.4, c - 0.4, c + 0.1, 200);
  });
}

/** Today: opening balance with rising lows, a thin fast leg 102 → 105, a top, a pullback, then an aggressive buy bar. */
function trendDay(triggerVolume = 400): Candle[] {
  const out: Candle[] = [];
  let t = OPEN_TODAY;
  const push = (o: number, h: number, l: number, c: number, v: number) => {
    out.push(bar(t, o, h, l, c, v));
    t += 60;
  };
  // Opening balance 101–102 with two dips, the second higher.
  const ob = [101.5, 101.2, 100.9, 101.2, 101.6, 101.8, 101.6, 101.3, 101.2, 101.4, 101.7, 101.9, 102.0, 101.8, 101.9];
  ob.forEach((c, i) => push(i ? ob[i - 1] : 101.5, Math.max(c, i ? ob[i - 1] : 101.5) + 0.1, Math.min(c, i ? ob[i - 1] : 101.5) - 0.1, c, 100));
  // Fast, thin leg.
  push(101.9, 103.0, 101.85, 102.95, 15);
  push(102.95, 104.0, 102.9, 103.95, 15);
  push(103.95, 105.0, 103.9, 104.95, 15);
  // Top: balance 105–106.
  const top = [105.3, 105.6, 105.9, 106.0, 105.8, 105.7, 105.9, 105.6, 105.5, 105.7];
  top.forEach((c, i) => push(i ? top[i - 1] : 104.95, Math.max(c, i ? top[i - 1] : 104.95) + 0.1, Math.min(c, i ? top[i - 1] : 104.95) - 0.1, c, 100));
  // Pullback into the thin area.
  let p = 105.6;
  for (let i = 0; i < 10; i++) {
    const c = p - 0.17;
    push(p, p + 0.05, c - 0.05, c, 60);
    p = c;
  }
  // Aggressive buy bar in the LVN.
  push(p, p + 0.62, p - 0.05, p + 0.6, triggerVolume);
  return out;
}

describe("nyClock", () => {
  it("converts UTC to New York time", () => {
    expect(nyClock(OPEN_TODAY)).toEqual({ day: "2026-12-15", min: 570 });
  });
});

describe("profile", () => {
  it("finds the POC and a low-volume node in a thin area", () => {
    const pr = profile(trendDay().slice(0, 28), 24)!;
    expect(pr.poc < 102.5 || pr.poc > 104.5).toBe(true);
    expect(pr.lvns.some((l) => l > 102.5 && l < 104.5)).toBe(true);
  });
});

describe("evaluateAuction", () => {
  it("gives a trend long on an aggressive bar in the impulse LVN", () => {
    const m1 = trendDay();
    const now = m1[m1.length - 1].time + 60;
    const r = evaluateAuction(m1, prevSession(), now);
    expect(r.prevSession?.day).toBe("2026-12-14");
    expect(r.state).toBe("imbalance_up");
    expect(r.noTradeReason).toBeNull();
    expect(r.signal?.model).toBe("trend");
    expect(r.signal?.side).toBe("buy");
    expect(r.signal!.stopLoss).toBeLessThan(r.signal!.entry);
    expect(r.signal!.rewardRatio).toBeGreaterThanOrEqual(2);
  });

  it("does not trade without aggression", () => {
    const m1 = trendDay(50);
    const r = evaluateAuction(m1, prevSession(), m1[m1.length - 1].time + 60);
    expect(r.signal).toBeNull();
    expect(r.noTradeReason).toMatch(/agresivitate/);
  });

  it("does not trade before 09:45 New York", () => {
    const m1 = trendDay().slice(0, 12);
    const r = evaluateAuction(m1, prevSession(), m1[m1.length - 1].time + 60);
    expect(r.signal).toBeNull();
    expect(r.phase).toBe("reading_open");
  });

  it("ignores the still-forming bar", () => {
    const m1 = trendDay();
    const r = evaluateAuction(m1, prevSession(), m1[m1.length - 1].time + 30);
    expect(r.signal).toBeNull();
  });
});

/** Today: auction above yesterday's VAH fails, price reclaims value, pulls back into the reclaim leg and sells off. */
function failedAuctionDay(): Candle[] {
  const out: Candle[] = [];
  let t = OPEN_TODAY;
  const push = (o: number, h: number, l: number, c: number, v: number) => {
    out.push(bar(t, o, h, l, c, v));
    t += 60;
  };
  // Grind above value to 101.5.
  let p = 100.3;
  for (let i = 0; i < 16; i++) {
    const c = p + (i % 3 === 2 ? -0.05 : 0.1);
    push(p, Math.max(p, c) + 0.05, Math.min(p, c) - 0.05, c, 100);
    p = c;
  }
  // Fast thin drop back into value.
  for (const c of [100.9, 100.4, 99.9]) {
    push(p, p + 0.02, c - 0.02, c, 15);
    p = c;
  }
  // Base 99.65–100.05, still inside value.
  const base = [99.9, 99.75, 99.7, 99.8, 99.75, 99.9, 99.8, 99.95, 99.9, 100.0];
  for (const c of base) {
    push(p, Math.max(p, c) + 0.05, Math.min(p, c) - 0.05, c, 100);
    p = c;
  }
  // Pullback up into the thin area.
  for (let i = 0; i < 6; i++) {
    const c = p + 0.15;
    push(p, c + 0.03, p - 0.02, c, 50);
    p = c;
  }
  // Aggressive sell bar.
  push(p, p + 0.02, p - 0.2, p - 0.18, 400);
  return out;
}

describe("evaluateAuction, mean reversion", () => {
  it("sells the pullback after a failed auction above VAH, target yesterday's POC", () => {
    const m1 = failedAuctionDay();
    const r = evaluateAuction(m1, prevSession(), m1[m1.length - 1].time + 60);
    expect(r.state).toBe("balance");
    expect(r.noTradeReason).toBeNull();
    expect(r.signal?.model).toBe("mean_reversion");
    expect(r.signal?.side).toBe("sell");
    expect(r.signal!.takeProfit).toBeCloseTo(r.prevSession!.poc, 6);
  });
});

describe("aggression", () => {
  it("needs direction, body, close zone, volume and delta", () => {
    const m1 = trendDay();
    expect(aggression(m1, m1.length - 1, "buy").ok).toBe(true);
    expect(aggression(m1, m1.length - 1, "sell").ok).toBe(false);
  });
});

describe("replayVirtual", () => {
  const base = { id: "F1", side: "buy" as const, entry: 100, stopLoss: 99, takeProfit: 102, openedAtUTC: "2026-12-15T15:00" };
  const t0 = T("2026-12-15T15:00:00Z");
  it("hits TP", () => {
    const m1 = [bar(t0 + 60, 100, 100.6, 99.9, 100.5), bar(t0 + 120, 100.5, 102.1, 100.4, 102)];
    expect(replayVirtual(m1, base, t0 + 600)).toMatchObject({ status: "tp", resultR: 2 });
  });
  it("counts SL first when both are in one bar", () => {
    const m1 = [bar(t0 + 60, 100, 102.5, 98.5, 101)];
    expect(replayVirtual(m1, base, t0 + 600)).toMatchObject({ status: "sl", resultR: -1 });
  });
  it("scratches a trade that does not move", () => {
    const m1 = [1, 2, 3].map((i) => bar(t0 + i * 60, 100, 100.1, 99.9, 100.05));
    expect(replayVirtual(m1, base, t0 + 600)).toMatchObject({ status: "scratch" });
  });
  it("moves the stop to break-even at +0.5R and exits there", () => {
    const m1 = [bar(t0 + 60, 100, 100.55, 99.9, 100.5), bar(t0 + 120, 100.5, 100.55, 98.9, 99.0)];
    expect(replayVirtual(m1, base, t0 + 600)).toMatchObject({ status: "be", resultR: 0, originalStatus: "sl", originalR: -1, old1RStatus: "sl", old1R: -1 });
  });
  it("trails 0.3R behind and compares with the old 1R trailing", () => {
    const m1 = [bar(t0 + 60, 100, 100.6, 99.9, 100.5), bar(t0 + 120, 100.5, 101.2, 100.4, 101.1), bar(t0 + 180, 101.1, 101.2, 98.9, 99.0)];
    // new: +0.6R → stop +0.3R, +1.2R → stop +0.9R; old: +1.2R → break-even
    expect(replayVirtual(m1, base, t0 + 600)).toMatchObject({ status: "trail", resultR: 0.9, old1RStatus: "be", old1R: 0, originalR: -1 });
  });
  it("trails 0.3R behind in 0.1R steps (old plan: 1R behind in 0.5R steps)", () => {
    const tp = { ...base, takeProfit: 105 };
    const m1 = [bar(t0 + 60, 100, 100.6, 99.9, 100.5), bar(t0 + 120, 100.5, 102.6, 100.4, 102.5), bar(t0 + 180, 102.5, 102.6, 101.0, 101.2)];
    // best +2.6R → new lock 2.6 - 0.3 = 2.3R; old lock floor(2.6/0.5)*0.5 - 1 = 1.5R
    expect(replayVirtual(m1, tp, t0 + 600)).toMatchObject({ status: "trail", resultR: 2.3, old1RStatus: "trail", old1R: 1.5 });
  });
  it("stays open while bars are missing", () => {
    expect(replayVirtual([], base, t0 + 600).status).toBe("open");
  });
});

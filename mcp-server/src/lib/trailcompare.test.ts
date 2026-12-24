import { describe, expect, it } from "vitest";
import { replayTrail, strategyCode, timeframeFor } from "./trailcompare";
import { TRAIL_DEFAULT, TRAIL_OLD_1R } from "./trade";

const bar = (i: number, low: number, high: number, close = (low + high) / 2) => ({ time: 1000 + i * 60, open: close, high, low, close, volume: 1 });
// Buy 100, SL 90 (1R = 10), TP 130. Price runs to +0.8R, then falls back below entry.
const trade = { side: "buy" as const, entry: 100, stopLoss: 90, takeProfit: 130, openSec: 1000 };
const path = [bar(0, 99, 101), bar(1, 101, 105), bar(2, 104, 108), bar(3, 103, 106), bar(4, 95, 104), bar(5, 85, 96)];

describe("replayTrail", () => {
  it("new 0.3R plan locks +0.5R after a 0.8R run", () => {
    expect(replayTrail(path, trade, TRAIL_DEFAULT)).toMatchObject({ exit: "trail", resultR: 0.5 });
  });
  it("old 1R plan never reaches break-even and loses 1R", () => {
    expect(replayTrail(path, trade, TRAIL_OLD_1R)).toMatchObject({ exit: "sl", resultR: -1 });
  });
  it("no trailing: initial stop", () => {
    expect(replayTrail(path, trade, null)).toMatchObject({ exit: "sl", resultR: -1 });
  });
  it("hits the target", () => {
    expect(replayTrail([bar(0, 99, 101), bar(1, 100, 131)], trade, TRAIL_DEFAULT)).toMatchObject({ exit: "tp", resultR: 3 });
  });
  it("sell side and still open", () => {
    const s = { side: "sell" as const, entry: 100, stopLoss: 110, takeProfit: 70, openSec: 1000 };
    expect(replayTrail([bar(0, 94, 100, 95)], s, TRAIL_DEFAULT)).toMatchObject({ exit: "open", resultR: 0.5, mfeR: 0.6 });
    expect(replayTrail([bar(0, 94, 100, 95), bar(1, 95, 98)], s, TRAIL_DEFAULT)).toMatchObject({ exit: "trail", resultR: 0.3 });
  });
});

describe("helpers", () => {
  it("strategy code from the comment", () => {
    expect(strategyCode("LB-EURUSD")).toBe("LB");
    expect(strategyCode("FLXAUUSD")).toBe("FL");
    expect(strategyCode("P1EURUSD")).toBe("P");
    expect(strategyCode("B12")).toBe("B");
    expect(strategyCode("TE_T_0e98010f:WXAUUSD")).toBe("W");
    expect(strategyCode("")).toBe("MAN");
  });
  it("timeframe that still covers the trade", () => {
    expect(timeframeFor(0, 3600 * 5)?.tf).toBe("1m");
    expect(timeframeFor(0, 86400 * 2)?.tf).toBe("5m");
    expect(timeframeFor(0, 86400 * 100)).toBeNull();
  });
});

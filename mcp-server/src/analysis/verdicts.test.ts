import { describe, expect, it } from "vitest";
import { analyzeFundamentals, analyzeMacro, analyzeTechnical, isStock } from "./verdicts";
import type { Candle } from "./types";

const candles = (n: number, step: number): Candle[] =>
  Array.from({ length: n }, (_, i) => ({ time: i * 86400, open: 100 + i * step, high: 101 + i * step, low: 99 + i * step, close: 100 + i * step + (i % 3) * 0.2, volume: 1 }));

describe("analyzeTechnical", () => {
  it("is positive in a steady uptrend", () => {
    const t = analyzeTechnical(candles(260, 0.5));
    expect(t.signals.find((s) => s.id === "trend")?.verdict).toBe("positive");
    expect(t.signals.length).toBeGreaterThanOrEqual(4);
  });
});

describe("analyzeMacro", () => {
  it("reads a rising dollar as bearish for gold and bullish for USDJPY", () => {
    const q = [{ id: "dxy" as const, value: 105, change1w: 0.005, change1m: 0.02 }];
    expect(analyzeMacro("XAUUSD", q).signals[0].verdict).toBe("negative");
    expect(analyzeMacro("USDJPY", q).signals[0].verdict).toBe("positive");
  });
  it("uses absolute changes for yields and ignores small moves", () => {
    expect(analyzeMacro("XAUUSD", [{ id: "us10y", value: 5, change1w: 0, change1m: 0.05 }]).signals[0].verdict).toBe("neutral");
    expect(analyzeMacro("NVDA", [{ id: "us10y", value: 5, change1w: 0, change1m: 0.3 }]).signals[0].verdict).toBe("negative");
  });
  it("skips drivers that don't matter for the symbol", () => {
    expect(analyzeMacro("EURUSD", [{ id: "brent", value: 90, change1w: 0, change1m: 0.2 }]).signals).toHaveLength(0);
  });
});

describe("analyzeFundamentals", () => {
  it("scores company figures and the analyst target", () => {
    const f = analyzeFundamentals({ trailingPE: 50, revenueGrowth: 0.5, targetPrice: 240, recommendation: "buy" }, 180);
    expect(f.signals.find((s) => s.id === "pe")?.verdict).toBe("negative");
    expect(f.signals.find((s) => s.id === "revenueGrowth")?.verdict).toBe("positive");
    expect(f.signals.find((s) => s.id === "target")?.verdict).toBe("positive");
  });
  it("tells stocks from forex and metals", () => {
    expect(isStock("NVDA")).toBe(true);
    expect(isStock("EURUSD")).toBe(false);
    expect(isStock("XAUUSD")).toBe(false);
  });
});

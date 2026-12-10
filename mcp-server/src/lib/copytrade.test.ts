import { describe, expect, it } from "vitest";
import { closedTrades, openTrades, pendingOrders, rMultiple, statsByStrategy, strategyOf } from "./copytrade";
import type { Deal, HistoryOrder } from "./metaapi";

describe("strategyOf", () => {
  it("reads the strategy from the comment prefix", () => {
    expect(strategyOf("B2R").code).toBe("B");
    expect(strategyOf("B4Rtrail").code).toBe("B");
    expect(strategyOf("ALonXAU").code).toBe("A");
    expect(strategyOf("FL5mXAU").code).toBe("FL");
    expect(strategyOf("TESTexec").code).toBe("TEST");
    expect(strategyOf("").code).toBe("?");
    expect(strategyOf(undefined).code).toBe("?");
    expect(strategyOf("manual").code).toBe("?");
  });
});

describe("rMultiple", () => {
  it("measures the move against the initial risk", () => {
    expect(rMultiple("buy", 100, 106, 98)).toBe(3);
    expect(rMultiple("sell", 100, 102, 102)).toBe(-1);
    expect(rMultiple("buy", 100, 101, undefined)).toBeNull();
    expect(rMultiple("buy", 100, 101, 100)).toBeNull();
  });
});

const deal = (x: Partial<Deal>): Deal => ({ id: Math.random().toString(), type: "DEAL_TYPE_BUY", time: "2026-12-09T10:00:00Z", ...x });

describe("closedTrades", () => {
  const deals: Deal[] = [
    deal({ type: "DEAL_TYPE_BALANCE", profit: 100000 }),
    deal({ positionId: "1", type: "DEAL_TYPE_BUY", entryType: "DEAL_ENTRY_IN", symbol: "XAUUSD", volume: 0.1, price: 3790, comment: "B2R", time: "2026-12-09T08:00:00Z", commission: -0.5 }),
    deal({ positionId: "1", type: "DEAL_TYPE_SELL", entryType: "DEAL_ENTRY_OUT", symbol: "XAUUSD", volume: 0.1, price: 3810, profit: 200, comment: "[tp 3810.00]", time: "2026-12-09T12:00:00Z" }),
    deal({ positionId: "2", type: "DEAL_TYPE_SELL", entryType: "DEAL_ENTRY_IN", symbol: "EURUSD", volume: 1, price: 1.1, comment: "ALonXAU", time: "2026-12-09T09:00:00Z" }),
    deal({ positionId: "2", type: "DEAL_TYPE_BUY", entryType: "DEAL_ENTRY_OUT", symbol: "EURUSD", volume: 1, price: 1.101, profit: -100, comment: "[sl 1.10100]", time: "2026-12-09T13:00:00Z" }),
    deal({ positionId: "3", type: "DEAL_TYPE_BUY", entryType: "DEAL_ENTRY_IN", symbol: "NVDA", volume: 10, price: 180, comment: "B2R" }),
  ];
  const orders: HistoryOrder[] = [
    { id: "o1", positionId: "1", symbol: "XAUUSD", type: "ORDER_TYPE_BUY", stopLoss: 3780, takeProfit: 3810, comment: "B2R", doneTime: "2026-12-09T08:00:00Z" },
    { id: "o2", positionId: "2", symbol: "EURUSD", type: "ORDER_TYPE_SELL_LIMIT", stopLoss: 1.101, comment: "ALonXAU", doneTime: "2026-12-09T09:00:00Z" },
  ];
  const trades = closedTrades(deals, orders);

  it("pairs entry and exit deals per position, newest first, skipping open ones", () => {
    expect(trades.map((t) => t.positionId)).toEqual(["2", "1"]);
    const gold = trades[1];
    expect(gold).toMatchObject({ symbol: "XAUUSD", side: "buy", entry: 3790, exit: 3810, stopLoss: 3780, net: 199.5, r: 2, exitReason: "TP" });
    expect(gold.strategy.code).toBe("B");
    expect(trades[0]).toMatchObject({ side: "sell", r: -1, exitReason: "SL", net: -100 });
    expect(trades[0].strategy.code).toBe("A");
  });

  it("summarises per strategy", () => {
    const s = statsByStrategy(trades);
    expect(s.find((x) => x.code === "B")).toMatchObject({ trades: 1, wins: 1, winRate: 100, avgR: 2 });
    expect(s.find((x) => x.code === "A")).toMatchObject({ trades: 1, wins: 0, winRate: 0, avgR: -1 });
  });
});

describe("open positions and orders", () => {
  it("uses the original stop for R when trailing moved it", () => {
    const [t] = openTrades(
      [{ id: "9", symbol: "XAUUSD", type: "POSITION_TYPE_BUY", volume: 0.1, openPrice: 100, currentPrice: 104, stopLoss: 100, profit: 40, swap: -1, comment: "B4Rtrail" }],
      new Map([["9", 98]]),
    );
    expect(t).toMatchObject({ side: "buy", r: 2, profit: 39 });
    expect(t.strategy.code).toBe("B");
  });

  it("labels limit orders", () => {
    const [o] = pendingOrders([{ id: "5", symbol: "GBPUSD", type: "ORDER_TYPE_SELL_LIMIT", openPrice: 1.3, stopLoss: 1.31, comment: "FL15mXAU" }]);
    expect(o).toMatchObject({ side: "sell", kind: "limit", entry: 1.3 });
    expect(o.strategy.code).toBe("FL");
  });
});

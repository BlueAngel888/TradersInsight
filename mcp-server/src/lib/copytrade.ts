// Turns raw MetaApi positions, orders and deals into the rows of the
// copytrade page: one row per trade, labelled with the strategy that took it.
// Pure functions, no network: see dashboard.ts for the data loading.

import type { Deal, HistoryOrder, Order, Position } from "./metaapi";

export interface StrategyLabel {
  code: string; // A, B, FL, TEST, MAN
  name: string;
}

// The strategy is written at the start of the order comment by the scheduled
// scans (max 12 alphanumeric chars): B... = trend 4H + pullback 1H, A... =
// sweep London/NY, FL... = Florin's doji + fib 0.768, TEST... = test orders.
const STRATEGIES: [RegExp, StrategyLabel][] = [
  [/^test/i, { code: "TEST", name: "Test" }],
  [/^fl/i, { code: "FL", name: "Florin: doji + fib 0.768" }],
  [/^b/i, { code: "B", name: "B: trend 4H + pullback 1H" }],
  [/^a/i, { code: "A", name: "A: sweep London/NY" }],
];

export function strategyOf(comment?: string): StrategyLabel {
  const c = (comment ?? "").trim();
  for (const [re, label] of STRATEGIES) if (re.test(c)) return label;
  return { code: "?", name: c ? `Fără etichetă (${c})` : "Fără etichetă" };
}

export type Side = "buy" | "sell";

const sideOf = (type?: string): Side => (/SELL/.test(type ?? "") ? "sell" : "buy");

/** Profit in R: price move in the trade's favour divided by the initial risk. */
export function rMultiple(side: Side, entry: number, exit: number, stopLoss?: number): number | null {
  if (!stopLoss || !Number.isFinite(stopLoss)) return null;
  const risk = Math.abs(entry - stopLoss);
  if (risk <= 0) return null;
  const move = side === "buy" ? exit - entry : entry - exit;
  return Math.round((move / risk) * 100) / 100;
}

export interface OpenTrade {
  id: string;
  symbol: string;
  side: Side;
  volume: number;
  entry: number;
  current?: number;
  stopLoss?: number;
  takeProfit?: number;
  profit: number;
  openedAt?: string;
  strategy: StrategyLabel;
  r: number | null;
}

export interface PendingOrder {
  id: string;
  symbol: string;
  side: Side;
  kind: string; // limit, stop
  volume?: number;
  entry?: number;
  stopLoss?: number;
  takeProfit?: number;
  placedAt?: string;
  strategy: StrategyLabel;
}

export interface ClosedTrade {
  positionId: string;
  symbol: string;
  side: Side;
  volume: number;
  entry?: number;
  exit: number;
  stopLoss?: number;
  takeProfit?: number;
  openedAt?: string;
  closedAt: string;
  net: number;
  r: number | null;
  exitReason: string;
  strategy: StrategyLabel;
  /** Comment of the opening order (strategy letters + symbol). */
  comment?: string;
}

export function openTrades(positions: Position[], initialStops: Map<string, number> = new Map()): OpenTrade[] {
  return positions.map((p) => {
    const side = sideOf(p.type);
    const net = (p.profit ?? 0) + (p.swap ?? 0) + (p.commission ?? 0);
    // Trailing moves the live SL; R is measured against the original one when we know it.
    const sl0 = initialStops.get(p.id) ?? p.stopLoss;
    return {
      id: p.id,
      symbol: p.symbol,
      side,
      volume: p.volume,
      entry: p.openPrice,
      current: p.currentPrice,
      stopLoss: p.stopLoss,
      takeProfit: p.takeProfit,
      profit: Math.round(net * 100) / 100,
      openedAt: p.time,
      strategy: strategyOf(p.comment),
      r: p.currentPrice !== undefined ? rMultiple(side, p.openPrice, p.currentPrice, sl0) : null,
    };
  });
}

export function pendingOrders(orders: Order[]): PendingOrder[] {
  return orders.map((o) => ({
    id: o.id,
    symbol: o.symbol,
    side: sideOf(o.type),
    kind: /LIMIT/.test(o.type) ? "limit" : /STOP/.test(o.type) ? "stop" : o.type.replace("ORDER_TYPE_", "").toLowerCase(),
    volume: o.currentVolume ?? o.volume,
    entry: o.openPrice,
    stopLoss: o.stopLoss,
    takeProfit: o.takeProfit,
    placedAt: o.time,
    strategy: strategyOf(o.comment),
  }));
}

const isOut = (d: Deal) => d.entryType === "DEAL_ENTRY_OUT" || d.entryType === "DEAL_ENTRY_INOUT" || d.entryType === "DEAL_ENTRY_OUT_BY";
const dealNet = (d: Deal) => (d.profit ?? 0) + (d.swap ?? 0) + (d.commission ?? 0);

/** Original SL/TP and comment per position, from the order that opened it. */
export function openingOrders(orders: HistoryOrder[]): Map<string, HistoryOrder> {
  const byPos = new Map<string, HistoryOrder>();
  const sorted = [...orders].sort((a, b) => (a.doneTime ?? a.time ?? "").localeCompare(b.doneTime ?? b.time ?? ""));
  for (const o of sorted) if (o.positionId && !byPos.has(o.positionId) && o.state !== "ORDER_STATE_CANCELED") byPos.set(o.positionId, o);
  return byPos;
}

export function closedTrades(deals: Deal[], orders: HistoryOrder[]): ClosedTrade[] {
  const opening = openingOrders(orders);
  const groups = new Map<string, Deal[]>();
  for (const d of deals) {
    if (!d.positionId || (d.type !== "DEAL_TYPE_BUY" && d.type !== "DEAL_TYPE_SELL")) continue;
    groups.set(d.positionId, [...(groups.get(d.positionId) ?? []), d]);
  }
  const out: ClosedTrade[] = [];
  for (const [positionId, list] of groups) {
    const outs = list.filter(isOut);
    if (!outs.length) continue; // still open
    const ins = list.filter((d) => !isOut(d));
    const first = ins[0];
    const o = opening.get(positionId);
    const side: Side = first ? sideOf(first.type) : sideOf(outs[0].type) === "buy" ? "sell" : "buy";
    const outVol = outs.reduce((s, d) => s + (d.volume ?? 0), 0);
    const exit = outVol > 0 ? outs.reduce((s, d) => s + (d.price ?? 0) * (d.volume ?? 0), 0) / outVol : (outs[outs.length - 1].price ?? 0);
    const entry = first?.price ?? o?.openPrice;
    const net = list.reduce((s, d) => s + dealNet(d), 0);
    const last = outs[outs.length - 1];
    const comment = first?.comment || o?.comment || "";
    const reason = /\[tp/i.test(last.comment ?? "") ? "TP" : /\[sl/i.test(last.comment ?? "") ? "SL" : /so:/i.test(last.comment ?? "") ? "Stop out" : "Închis";
    out.push({
      positionId,
      symbol: (first ?? last).symbol ?? "?",
      side,
      volume: Math.round(outVol * 100) / 100,
      entry,
      exit,
      stopLoss: o?.stopLoss,
      takeProfit: o?.takeProfit,
      openedAt: first?.time,
      closedAt: last.time,
      net: Math.round(net * 100) / 100,
      r: entry !== undefined ? rMultiple(side, entry, exit, o?.stopLoss) : null,
      exitReason: reason,
      strategy: strategyOf(comment),
      comment: comment || undefined,
    });
  }
  return out.sort((a, b) => b.closedAt.localeCompare(a.closedAt));
}

export interface StrategyStats {
  code: string;
  name: string;
  trades: number;
  wins: number;
  winRate: number | null;
  net: number;
  avgR: number | null;
}

export function statsByStrategy(trades: ClosedTrade[]): StrategyStats[] {
  const m = new Map<string, ClosedTrade[]>();
  for (const t of trades) m.set(t.strategy.code, [...(m.get(t.strategy.code) ?? []), t]);
  return [...m.entries()]
    .map(([code, list]) => {
      const wins = list.filter((t) => t.net > 0).length;
      const rs = list.map((t) => t.r).filter((r): r is number => r !== null);
      return {
        code,
        name: list[0].strategy.name,
        trades: list.length,
        wins,
        winRate: list.length ? Math.round((wins / list.length) * 1000) / 10 : null,
        net: Math.round(list.reduce((s, t) => s + t.net, 0) * 100) / 100,
        avgR: rs.length ? Math.round((rs.reduce((s, r) => s + r, 0) / rs.length) * 100) / 100 : null,
      };
    })
    .sort((a, b) => b.trades - a.trades);
}

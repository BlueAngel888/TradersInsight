// Data for the web pages: the copytrade account (demo where the strategies
// trade automatically) and the analysis watchlist. Read-only: nothing here
// sends orders.

import { smartMoney } from "../analysis/advanced";
import { ema, rsi, last } from "../analysis/indicators";
import { htfTrend } from "../analysis/setup";
import { summarizeFrame } from "../analysis/summary";
import type { Candle } from "../analysis/types";
import { classifyAccount } from "./config";
import { closedTrades, openTrades, openingOrders, pendingOrders, statsByStrategy } from "./copytrade";
import {
  getAccountInformation,
  getCandles,
  getDeals,
  getHistoryOrders,
  getOrders,
  getPositions,
  getPrice,
  getSpecification,
  listAccounts,
  resolveAccount,
  type AccountRef,
  type Timeframe,
} from "./metaapi";
import { STRATEGY, scanSymbol, type Loader } from "./tools";

// The symbols strategy B trades on the demo; override with WATCHLIST="A,B,C".
export const DEFAULT_WATCHLIST = ["XAUUSD", "XAGUSD", "EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCAD", "USDCHF", "NVDA", "TSLA", "AMD", "PLTR", "COIN", "META"];

export function watchlist(): string[] {
  const custom = (process.env.WATCHLIST ?? "").split(/[,;\s]+/).map((s) => s.trim().toUpperCase()).filter(Boolean);
  return custom.length ? custom : DEFAULT_WATCHLIST;
}

export const SYMBOL_GROUP = (s: string) => (/^X(AU|AG)/.test(s) ? "Metale" : /^[A-Z]{6}$/.test(s) ? "Forex" : "Acțiuni");

/** COPYTRADE_ACCOUNT (login or name) if set, otherwise the first deployed demo account. */
export async function copytradeAccount(): Promise<AccountRef> {
  const q = process.env.COPYTRADE_ACCOUNT?.trim();
  if (q) return resolveAccount(q);
  const all = await listAccounts();
  const demo = all.find((a) => a.state === "DEPLOYED" && classifyAccount({ name: a.name, server: a.server }) === "demo");
  if (!demo) throw new Error("Nu găsesc un cont demo pornit în MetaApi. Setează COPYTRADE_ACCOUNT în Vercel.");
  return demo;
}

// Small in-memory cache: a warm serverless instance reuses results for a minute.
const memo = new Map<string, { at: number; value: Promise<unknown> }>();
function cached<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value as Promise<T>;
  const value = fn().catch((e) => {
    memo.delete(key);
    throw e;
  });
  memo.set(key, { at: Date.now(), value });
  return value;
}

export async function loadCopytrade(days = 30) {
  const ref = await copytradeAccount();
  const to = new Date();
  const from = new Date(to.getTime() - days * 86_400_000);
  // Opening orders of positions still open may be older than the window.
  const ordersFrom = new Date(to.getTime() - (days + 30) * 86_400_000);
  const [info, positions, orders, deals, history] = await Promise.all([
    getAccountInformation(ref),
    getPositions(ref),
    getOrders(ref),
    getDeals(ref, from, to),
    getHistoryOrders(ref, ordersFrom, to).catch(() => []),
  ]);
  const opening = openingOrders(history);
  const initialStops = new Map([...opening].filter(([, o]) => o.stopLoss).map(([id, o]) => [id, o.stopLoss as number]));
  // Positions carry their comment; fall back to the opening order's.
  const withComments = positions.map((p) => ({ ...p, comment: p.comment || opening.get(p.id)?.comment }));
  const closed = closedTrades(deals, history);
  const deposits = deals.filter((d) => d.type === "DEAL_TYPE_BALANCE").reduce((s, d) => s + (d.profit ?? 0), 0);
  return {
    account: { name: ref.name, login: ref.login, server: info.server, currency: info.currency, balance: info.balance, equity: info.equity, margin: info.margin, freeMargin: info.freeMargin },
    open: openTrades(withComments, initialStops),
    pending: pendingOrders(orders),
    closed,
    stats: statsByStrategy(closed.filter((t) => t.strategy.code !== "TEST")),
    totals: {
      days,
      trades: closed.length,
      net: Math.round(closed.reduce((s, t) => s + t.net, 0) * 100) / 100,
      deposits: Math.round(deposits * 100) / 100,
    },
    updatedAt: to.toISOString(),
  };
}

export type CopytradeData = Awaited<ReturnType<typeof loadCopytrade>>;

// ---------- Analysis ----------

export interface OverviewRow {
  symbol: string;
  group: string;
  price: number | null;
  change24h: number | null; // %
  trend4h: string;
  trend1h: string;
  aligned: string | null;
  rsi1h: number | null;
  error?: string;
}

const changeOver = (c: Candle[], bars: number) => {
  if (c.length <= bars) return null;
  const then = c[c.length - 1 - bars].close;
  return then ? Math.round(((c[c.length - 1].close - then) / then) * 10000) / 100 : null;
};

async function overviewRow(ref: AccountRef, symbol: string): Promise<OverviewRow> {
  try {
    const [h4, h1, price] = await Promise.all([
      getCandles(ref, symbol, "4h", 200),
      getCandles(ref, symbol, "1h", 200),
      getPrice(ref, symbol).catch(() => null),
    ]);
    const t = htfTrend(undefined, h4, h1);
    return {
      symbol,
      group: SYMBOL_GROUP(symbol),
      price: price?.bid ?? h1[h1.length - 1]?.close ?? null,
      change24h: changeOver(h1, 24),
      trend4h: t.h4,
      trend1h: t.h1,
      aligned: t.aligned,
      rsi1h: last(rsi(h1.map((c) => c.close), 14)),
    };
  } catch (e) {
    return { symbol, group: SYMBOL_GROUP(symbol), price: null, change24h: null, trend4h: "neutral", trend1h: "neutral", aligned: null, rsi1h: null, error: e instanceof Error ? e.message : String(e) };
  }
}

export function loadOverview(): Promise<OverviewRow[]> {
  return cached("overview", 60_000, async () => {
    const ref = await copytradeAccount();
    return Promise.all(watchlist().map((s) => overviewRow(ref, s)));
  });
}

export const CHART_TIMEFRAMES: Timeframe[] = ["5m", "15m", "1h", "4h", "1d"];

export async function loadSymbol(symbol: string, timeframe: Timeframe) {
  const ref = await copytradeAccount();
  const cache: Partial<Record<Timeframe, Promise<Candle[]>>> = {};
  const load: Loader = (tf) => (cache[tf] ??= getCandles(ref, symbol, tf, 300));
  const [spec, price, candles, positions, orders] = await Promise.all([
    getSpecification(ref, symbol).catch(() => null),
    getPrice(ref, symbol).catch(() => null),
    load(timeframe),
    getPositions(ref).catch(() => []),
    getOrders(ref).catch(() => []),
  ]);
  const digits = spec?.digits ?? 5;
  const summary = summarizeFrame(candles, digits);
  const [h4, h1] = await Promise.all([load("4h"), load("1h")]);
  const trend = htfTrend(undefined, h4, h1);
  const setup = await scanSymbol(load, STRATEGY.ltfs, STRATEGY.fibLevel, false).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
  const close = candles.map((c) => c.close);
  const smc = smartMoney(candles);
  const series = (s: (number | null)[]) => candles.map((c, i) => ({ time: c.time, value: s[i] })).filter((p): p is { time: number; value: number } => p.value !== null);
  return {
    symbol,
    timeframe,
    digits,
    description: spec?.description ?? "",
    price: price ? { bid: price.bid, ask: price.ask } : null,
    change24h: changeOver(h1, 24),
    candles,
    ema20: series(ema(close, 20)),
    ema50: series(ema(close, 50)),
    structure: smc.events.slice(-8).map((e) => ({ time: candles[e.index].time, kind: e.kind, direction: e.direction, level: e.level })),
    trend,
    summary,
    setup,
    open: openTrades(positions.filter((p) => p.symbol === symbol)),
    pending: pendingOrders(orders.filter((o) => o.symbol === symbol)),
  };
}

export type SymbolData = Awaited<ReturnType<typeof loadSymbol>>;

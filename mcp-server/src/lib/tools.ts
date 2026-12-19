// MCP tools. Read tools are safe to call freely. Trading is a two-step flow:
// preview_trade checks the trade and returns a signed confirmation code;
// execute_trade sends it only with that code, after the user said yes.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { detectSetup } from "../analysis/setup";
import { summarizeFrame } from "../analysis/summary";
import { AUCTION_DEFAULTS, evaluateAuction, replayVirtual } from "../analysis/auction";
import { readFEvents } from "./fevents";
import { signingKey } from "./config";
import {
  accountContext,
  deployAccount,
  getCandles,
  getDeals,
  getHistoryOrders,
  getOrders,
  getPositions,
  getPrice,
  getSpecification,
  listAccounts,
  resolveAccount,
  sendTrade,
  TIMEFRAMES,
  type AccountContext,
  type SymbolPrice,
  type SymbolSpec,
  type Position,
  type Timeframe,
} from "./metaapi";
import { classifyAccount, tradingPolicy } from "./config";
import { randomBytes } from "node:crypto";
import { sign, verify } from "./tokens";
import { copytradeAccount } from "./dashboard";
import { sendTelegram, signalMessage, telegramConfigured } from "./telegram";
import { strategyChecks, strategyConfig, sessionLabel, inSession, upcomingNews, DEFAULT_RISK_PERCENT, MIN_REWARD_RATIO, type CalendarEvent } from "./strategy";
import { appliesTo, dayStart, propConfig, propStatus, propTradeErrors, PROP_TIMEZONE, type PropStatus } from "./prop";
import {
  checkClose,
  checkModifyPosition,
  checkOpen,
  describeIntent,
  moneyAtDistance,
  lotsForRisk,
  tradeBody,
  type Check,
  type MarketContext,
  type PositionSnapshot,
  type TradeIntent,
  type TrailingStep,
  rTrailing,
  describeTrail,
  TRAIL_DEFAULT,
  TRAIL_OLD_1R,
  maxVolumeFor,
} from "./trade";
import { replayTrail, strategyCode, timeframeFor } from "./trailcompare";
import { closedTrades, openingOrders } from "./copytrade";

const CONFIRM_TTL_MS = 10 * 60_000;

type Content = { content: { type: "text"; text: string }[]; isError?: boolean };

const ok = (data: unknown): Content => ({ content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 1) }] });
const fail = (e: unknown): Content => ({ content: [{ type: "text", text: `Eroare: ${e instanceof Error ? e.message : String(e)}` }], isError: true });

async function safely(fn: () => Promise<unknown>): Promise<Content> {
  try {
    return ok(await fn());
  } catch (e) {
    return fail(e);
  }
}

const accountArg = z.string().describe("Contul: login MT5, id MetaApi sau o parte din nume (vezi list_accounts).");
const symbolArg = z.string().describe("Simbolul exact de la broker, ex. EURUSD, XAUUSD, US30.cash.");
const tfArg = z.enum(TIMEFRAMES);

/**
 * Account-currency value of one tick for 1 lot. Brokers don't always send it;
 * when the symbol is quoted in the account currency it is contract size × tick size.
 */
export function tickValue(spec: SymbolSpec, price: SymbolPrice, accountCurrency: string): number | undefined {
  if (price.lossTickValue) return price.lossTickValue;
  if (spec.contractSize && spec.profitCurrency && spec.profitCurrency === accountCurrency) return spec.contractSize * spec.tickSize;
  return undefined;
}

async function marketContext(ctx: AccountContext, symbol: string, simulatedBalance?: number): Promise<MarketContext> {
  const [spec, price] = await Promise.all([getSpecification(ctx.ref, symbol), getPrice(ctx.ref, symbol)]);
  return {
    // With prop rules on, risk % is measured against the simulated account size.
    balance: simulatedBalance ?? ctx.info.balance,
    currency: ctx.info.currency,
    bid: price.bid,
    ask: price.ask,
    tickSize: spec.tickSize,
    lossTickValue: tickValue(spec, price, ctx.info.currency),
    minVolume: spec.minVolume,
    maxVolume: spec.maxVolume,
    volumeStep: spec.volumeStep,
    digits: spec.digits,
    contractSize: spec.contractSize,
  };
}

const snapshot = (p: Position): PositionSnapshot => ({
  id: p.id,
  symbol: p.symbol,
  side: p.type === "POSITION_TYPE_SELL" ? "sell" : "buy",
  volume: p.volume,
  openPrice: p.openPrice,
  stopLoss: p.stopLoss || undefined,
  takeProfit: p.takeProfit || undefined,
});

// ---------- Prop-firm rules (simulated FundedNext challenge) ----------

interface PropContext {
  status: PropStatus;
  /** Loss if every open position/order (except `exclude`) hits its stop. */
  openRisk: (excludePositionId?: string) => number;
  positions: Position[];
}

async function propContext(ctx: AccountContext): Promise<PropContext | null> {
  const cfg = propConfig();
  if (!cfg || !appliesTo(cfg, ctx.ref.login || ctx.info.login)) return null;
  const now = new Date();
  const today = dayStart(now);
  const since = cfg.startDate ? new Date(`${cfg.startDate}T00:00:00Z`) : new Date(now.getTime() - 90 * 86_400_000);
  const [positions, orders, deals] = await Promise.all([getPositions(ctx.ref), getOrders(ctx.ref), getDeals(ctx.ref, since < today ? since : today, now)]);
  const net = (d: (typeof deals)[number]) => (d.profit ?? 0) + (d.swap ?? 0) + (d.commission ?? 0);
  const todays = deals.filter((d) => new Date(d.time) >= today);
  const day = (t: string) => new Intl.DateTimeFormat("en-CA", { timeZone: PROP_TIMEZONE }).format(new Date(t));
  const tradingDays = new Set(
    deals.filter((d) => new Date(d.time) >= since && d.entryType?.startsWith("DEAL_ENTRY_OUT") && net(d) !== 0).map((d) => day(d.time)),
  ).size;

  // Money at risk per open position/order, priced per symbol.
  const symbols = [...new Set([...positions.map((p) => p.symbol), ...orders.map((o) => o.symbol)])];
  const prices = Object.fromEntries(
    await Promise.all(symbols.map(async (sym) => [sym, await Promise.all([getSpecification(ctx.ref, sym), getPrice(ctx.ref, sym)])] as const)),
  );
  const riskOf = (sym: string, from: number | undefined, sl: number | undefined, volume: number, buy: boolean) => {
    if (!sl) return Infinity;
    const [spec, price] = prices[sym];
    const start = from ?? (buy ? price.bid : price.ask);
    if (buy ? sl >= start : sl <= start) return 0; // stop already locks in profit
    return moneyAtDistance(start, sl, volume, { tickSize: spec.tickSize, lossTickValue: tickValue(spec, price, ctx.info.currency) }) ?? Infinity;
  };
  const posRisk = positions.map((p) => ({ id: p.id, risk: riskOf(p.symbol, undefined, p.stopLoss, p.volume, p.type !== "POSITION_TYPE_SELL") }));
  const ordRisk = orders.reduce((s, o) => s + riskOf(o.symbol, o.openPrice, o.stopLoss, o.currentVolume ?? o.volume ?? 0, o.type.includes("BUY")), 0);
  const openRisk = (exclude?: string) => posRisk.filter((x) => x.id !== exclude).reduce((s, x) => s + x.risk, 0) + ordRisk;

  const status = propStatus(cfg, {
    balance: ctx.info.balance,
    equity: ctx.info.equity,
    balanceChangeToday: todays.filter((d) => d.type === "DEAL_TYPE_BALANCE" || d.entryType?.startsWith("DEAL_ENTRY_OUT")).reduce((s, d) => s + net(d), 0),
    tradesToday: todays.filter((d) => d.entryType === "DEAL_ENTRY_IN").length,
    openRisk: openRisk(),
    tradingDays,
  });
  return { status, openRisk, positions };
}

// ---------- Economic calendar (high-impact news filter) ----------

const CALENDAR_URL = "https://nfs.faireconomy.media/ff_calendar_thisweek.json";

/** This week's calendar, cached for an hour. null when the feed is unreachable. */
export async function loadCalendar(): Promise<CalendarEvent[] | null> {
  try {
    const res = await fetch(CALENDAR_URL, { next: { revalidate: 3600 }, signal: AbortSignal.timeout(5000) } as RequestInit);
    if (!res.ok) return null;
    const data = (await res.json()) as CalendarEvent[];
    return Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

interface Prepared {
  ctx: AccountContext;
  check: Check;
  positionVolume?: number;
  symbol?: string;
}

async function prepare(accountQuery: string, intent: TradeIntent): Promise<Prepared> {
  const ctx = await accountContext(accountQuery);
  if (!ctx.policy.tradingAllowed) return { ctx, check: { errors: [ctx.policy.reason], warnings: [] } };

  const prop = await propContext(ctx);
  switch (intent.action) {
    case "open": {
      const m = await marketContext(ctx, intent.symbol, prop?.status.balance);
      const check = checkOpen(intent, m, ctx.policy);
      if (prop) check.errors.push(...propTradeErrors(prop.status, prop.openRisk(), check.riskMoney ?? (intent.stopLoss ? undefined : Infinity), true));
      const rules = strategyChecks(strategyConfig(), {
        symbol: intent.symbol,
        entry: check.entry,
        stopLoss: intent.stopLoss,
        takeProfit: intent.takeProfit,
        now: new Date(),
        calendar: await loadCalendar(),
        day: prop
          ? { startOfDayBalance: prop.status.daily.startOfDayBalance, equity: prop.status.equity, accountSize: prop.status.accountSize, openRisk: prop.openRisk(), newRisk: check.riskMoney }
          : undefined,
      });
      check.errors.push(...rules.errors);
      check.warnings.push(...rules.warnings);
      return { ctx, symbol: intent.symbol, check };
    }
    case "modify_position":
    case "close_position": {
      const pos = (prop?.positions ?? (await getPositions(ctx.ref))).find((p) => p.id === intent.positionId);
      if (!pos) return { ctx, check: { errors: [`Nu există poziția ${intent.positionId} pe acest cont.`], warnings: [] } };
      const m = await marketContext(ctx, pos.symbol, prop?.status.balance);
      const check = intent.action === "modify_position" ? checkModifyPosition(intent, snapshot(pos), m, ctx.policy) : checkClose(intent, snapshot(pos), m);
      if (prop && intent.action === "modify_position" && intent.stopLoss !== undefined) {
        const buy = pos.type !== "POSITION_TYPE_SELL";
        const current = buy ? m.bid : m.ask;
        const loss = (buy ? intent.stopLoss < current : intent.stopLoss > current) ? (moneyAtDistance(current, intent.stopLoss, pos.volume, m) ?? Infinity) : 0;
        check.errors.push(...propTradeErrors(prop.status, prop.openRisk(pos.id), loss, false).filter((e) => !e.startsWith("Limita") && !e.startsWith("Pierderea")));
      }
      return { ctx, check, symbol: pos.symbol, positionVolume: pos.volume };
    }
    case "modify_order":
    case "cancel_order": {
      const ord = (await getOrders(ctx.ref)).find((o) => o.id === intent.orderId);
      if (!ord) return { ctx, check: { errors: [`Nu există ordinul în așteptare ${intent.orderId}.`], warnings: [] } };
      const check: Check = { errors: [], warnings: [] };
      if (intent.action === "modify_order" && intent.stopLoss === undefined && !ord.stopLoss && ctx.policy.requireStopLoss)
        check.errors.push("Stop loss obligatoriu (REQUIRE_STOP_LOSS).");
      return { ctx, check, symbol: ord.symbol };
    }
  }
}


// Florin's strategy: 4H + 1H trend agree → doji that swept liquidity on 5/10/15m →
// strong move away from it → limit entry at the Fibonacci retracement.
// Risk, session, news and daily-stop rules (from Andrew NFX) live in ./strategy.
export const STRATEGY = { ltfs: ["5m", "10m", "15m"] as Timeframe[], fibLevel: 0.768 };

export type Loader = (tf: Timeframe) => Promise<Awaited<ReturnType<typeof getCandles>>>;

export async function scanSymbol(load: Loader, ltfs: Timeframe[], fibLevel: number, requireDaily: boolean) {
  const [h4, h1, d1] = await Promise.all([load("4h"), load("1h"), requireDaily ? load("1d") : Promise.resolve(undefined)]);
  const out: Record<string, unknown> = {};
  for (const ltf of ltfs) {
    const res = detectSetup({ d1, h4, h1, ltf: await load(ltf) }, { fibLevel });
    out.trend = res.trend;
    if (!res.trend.aligned) {
      out.reason = res.reason;
      break;
    }
    const s = res.setup;
    out[ltf] = s
      ? {
          status: s.status,
          reason: res.reason,
          direction: s.direction,
          dojiTime: new Date(s.dojiTime * 1000).toISOString(),
          liquiditySwept: s.swept,
          fib: { from: s.fibFrom, to: s.fibTo, level: fibLevel },
          suggestedOrder:
            s.status === "waiting"
              ? { side: s.direction === "bullish" ? "buy" : "sell", orderType: "limit", entryPrice: s.entry, stopLoss: s.stopLoss, takeProfits: s.targets }
              : null,
          confluence: s.confluence,
        }
      : { reason: res.reason };
  }
  return out;
}

const accountLabel = (ctx: AccountContext) => `${ctx.ref.name || "cont"} · login ${ctx.ref.login} · ${ctx.kind}`;

const INSTRUCTIONS = `Server MT5 (MetaApi) pentru conturile lui Florin: demo, cash (real) și funded.
Reguli:
- Răspunde în română.
- Pentru orice tranzacție: întâi preview_trade, arată-i utilizatorului rezumatul (cont, simbol, direcție, volum, SL, TP, risc în bani și %), apoi cere-i confirmarea explicită. Doar după ce scrie „da”/„confirm” apelezi execute_trade cu codul primit. Nu executa niciodată din proprie inițiativă și nu reutiliza un cod vechi.
- Pe conturile cu reguli FundedNext (get_prop_status) verifică limitele înainte de orice propunere și nu propune risc care le-ar încălca.\n- Conturile cash și funded sunt doar-citire dacă nu sunt permise explicit pe server. Nu încerca să ocolești asta.
- Strategia (Florin + reguli de risc Andrew NFX), aplicată la orice propunere:
  1. Trend 4H și 1H în aceeași direcție.
  2. Doji care a luat lichiditatea pe 5m/10m/15m, urmat de o mișcare mare (scan_setups).
  3. Ordin limit la Fibonacci 0.768, SL dincolo de doji.
  4. Un singur ordin cu TP la 1:3 și trailing stop (implicit în preview_trade): ${describeTrail()}. Minim 1:${MIN_REWARD_RATIO}.
  5. Risc pe setup ${DEFAULT_RISK_PERCENT}% din cont. Stop pe zi la -1%.
  6. Tranzacții noi doar în sesiunea New York (implicit 08:30–11:30 ora New York) și nu cu 15 min înainte/după știri importante pe monedele simbolului.
  Serverul blochează în preview_trade ce încalcă 5–6; nu încerca să le ocolești.
- Analiza e informativă, nu sfat financiar. Menționează riscul.`;

/** Posts a new trade of the signal account to Telegram (best-effort, never blocks a trade). */
async function announce(ctx: AccountContext, intent: TradeIntent): Promise<boolean> {
  if (intent.action !== "open" || !telegramConfigured()) return false;
  const logins = (process.env.SIGNAL_LOGINS ?? "").split(/[,;\s]+/).filter(Boolean);
  const isSignal = logins.length ? logins.includes(ctx.ref.login) : (await copytradeAccount()).id === ctx.ref.id;
  if (!isSignal) return false;
  let entry = intent.entryPrice;
  let digits = 5;
  try {
    const [spec, price] = await Promise.all([getSpecification(ctx.ref, intent.symbol), getPrice(ctx.ref, intent.symbol)]);
    digits = spec.digits;
    if (entry === undefined) entry = intent.side === "buy" ? price.ask : price.bid;
  } catch {}
  const host = process.env.PUBLIC_URL?.replace(/\/$/, "") ?? (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : "");
  const url = process.env.PUBLIC_SIGNALS === "on" && host ? `${host}/semnale` : undefined;
  const text = signalMessage(intent, entry, digits, url);
  return text ? sendTelegram(text) : false;
}

export function buildServer(): McpServer {
  const server = new McpServer({ name: "traders-insight-mt5", version: "0.1.0" }, { instructions: INSTRUCTIONS });

  // ---------- Accounts ----------

  server.registerTool(
    "list_accounts",
    {
      title: "Listează conturile MT5",
      description:
        "Toate conturile MT5 (din MetaApi și cele legate direct prin robotul din MT5), cu tipul (demo, cash, funded), starea conexiunii și dacă tranzacționarea e permisă pe fiecare.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      safely(async () => {
        const accounts = await listAccounts(true);
        return Promise.all(
          accounts.map(async (a) => {
            let info: Awaited<ReturnType<typeof accountContext>> | undefined;
            let note: string | undefined;
            if (a.state === "DEPLOYED") {
              try {
                info = await accountContext(a.id);
              } catch (e) {
                note = e instanceof Error ? e.message : String(e);
              }
            } else
              note =
                a.region === "bridge"
                  ? "Robotul din MT5 nu răspunde: Mac-ul e în sleep, MT5 e închis sau robotul nu e pe grafic."
                  : "Neporit în MetaApi: folosește deploy_account.";
            const kind = info?.kind ?? classifyAccount({ name: a.name, server: a.server });
            const policy = info?.policy ?? tradingPolicy(a.login, kind);
            return {
              name: a.name,
              login: a.login,
              server: a.server,
              metaApiId: a.id,
              connectedVia: a.region === "bridge" ? "robot în MT5 (direct)" : "MetaApi",
              state: a.state,
              connection: a.connectionStatus,
              kind,
              balance: info?.info.balance,
              equity: info?.info.equity,
              currency: info?.info.currency,
              tradingAllowed: policy.tradingAllowed,
              tradingNote: policy.reason,
              limits: { maxLot: policy.maxLot, maxShares: policy.maxShares, maxRiskPercent: policy.maxRiskPercent, requireStopLoss: policy.requireStopLoss },
              note,
            };
          }),
        );
      }),
  );

  server.registerTool(
    "deploy_account",
    {
      title: "Pornește contul în MetaApi",
      description: "Pornește (deploy) un cont MetaApi oprit, ca să poată fi citit. Durează 1–2 minute până se conectează. Nu tranzacționează nimic.",
      inputSchema: { account: accountArg },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    ({ account }) =>
      safely(async () => {
        const ref = await resolveAccount(account);
        if (ref.state === "DEPLOYED") return `Contul ${ref.name || ref.login} e deja pornit.`;
        await deployAccount(ref);
        return `Am pornit contul ${ref.name || ref.login}. Încearcă din nou peste 1–2 minute.`;
      }),
  );

  server.registerTool(
    "get_account",
    {
      title: "Situația contului",
      description: "Sold, equity, marjă, poziții deschise (cu profit, SL, TP) și ordine în așteptare pentru un cont.",
      inputSchema: { account: accountArg },
      annotations: { readOnlyHint: true },
    },
    ({ account }) =>
      safely(async () => {
        const ctx = await accountContext(account);
        const [positions, orders] = await Promise.all([getPositions(ctx.ref), getOrders(ctx.ref)]);
        const floating = positions.reduce((s, p) => s + (p.profit ?? 0), 0);
        return {
          account: accountLabel(ctx),
          broker: ctx.info.broker,
          server: ctx.info.server,
          currency: ctx.info.currency,
          balance: ctx.info.balance,
          equity: ctx.info.equity,
          margin: ctx.info.margin,
          freeMargin: ctx.info.freeMargin,
          marginLevel: ctx.info.marginLevel,
          leverage: ctx.info.leverage,
          floatingProfit: Math.round(floating * 100) / 100,
          trading: { allowed: ctx.policy.tradingAllowed, note: ctx.policy.reason },
          positions: positions.map((p) => ({
            positionId: p.id,
            symbol: p.symbol,
            side: p.type === "POSITION_TYPE_SELL" ? "SELL" : "BUY",
            volume: p.volume,
            openPrice: p.openPrice,
            currentPrice: p.currentPrice,
            stopLoss: p.stopLoss || null,
            takeProfit: p.takeProfit || null,
            profit: p.profit,
            opened: p.time,
          })),
          pendingOrders: orders.map((o) => ({
            orderId: o.id,
            symbol: o.symbol,
            type: o.type.replace("ORDER_TYPE_", ""),
            volume: o.currentVolume ?? o.volume,
            price: o.openPrice,
            stopLoss: o.stopLoss || null,
            takeProfit: o.takeProfit || null,
            placed: o.time,
          })),
        };
      }),
  );

  server.registerTool(
    "get_history",
    {
      title: "Istoric tranzacții",
      description: "Tranzacțiile închise din ultimele N zile, cu profit total, rată de câștig și profit pe simbol.",
      inputSchema: { account: accountArg, days: z.number().int().min(1).max(365).default(30) },
      annotations: { readOnlyHint: true },
    },
    ({ account, days }) =>
      safely(async () => {
        const ctx = await accountContext(account);
        const to = new Date();
        const from = new Date(to.getTime() - days * 86_400_000);
        const deals = await getDeals(ctx.ref, from, to);
        const closed = deals.filter((d) => d.entryType === "DEAL_ENTRY_OUT" || d.entryType === "DEAL_ENTRY_INOUT" || d.entryType === "DEAL_ENTRY_OUT_BY");
        const net = (d: (typeof deals)[number]) => (d.profit ?? 0) + (d.swap ?? 0) + (d.commission ?? 0);
        const wins = closed.filter((d) => net(d) > 0).length;
        const bySymbol: Record<string, number> = {};
        for (const d of closed) bySymbol[d.symbol ?? "?"] = Math.round(((bySymbol[d.symbol ?? "?"] ?? 0) + net(d)) * 100) / 100;
        const balanceOps = deals.filter((d) => d.type === "DEAL_TYPE_BALANCE").reduce((s, d) => s + (d.profit ?? 0), 0);
        return {
          account: accountLabel(ctx),
          period: `${from.toISOString().slice(0, 10)} → ${to.toISOString().slice(0, 10)}`,
          closedTrades: closed.length,
          netProfit: Math.round(closed.reduce((s, d) => s + net(d), 0) * 100) / 100,
          winRate: closed.length ? Math.round((wins / closed.length) * 1000) / 10 : null,
          bySymbol,
          depositsWithdrawals: Math.round(balanceOps * 100) / 100,
          trades: closed.slice(-100).map((d) => ({
            time: d.time,
            symbol: d.symbol,
            side: d.type === "DEAL_TYPE_SELL" ? "SELL (închide buy)" : "BUY (închide sell)",
            volume: d.volume,
            price: d.price,
            net: Math.round(net(d) * 100) / 100,
            positionId: d.positionId,
          })),
        };
      }),
  );

  // ---------- Market data & analysis ----------

  server.registerTool(
    "get_price",
    {
      title: "Preț curent",
      description: "Bid, ask, spread și specificațiile simbolului (volum minim/maxim, pas, digits) pe contul dat.",
      inputSchema: { account: accountArg, symbol: symbolArg },
      annotations: { readOnlyHint: true },
    },
    ({ account, symbol }) =>
      safely(async () => {
        const ref = await resolveAccount(account);
        const [spec, price] = await Promise.all([getSpecification(ref, symbol), getPrice(ref, symbol)]);
        const spreadPoints = Math.round((price.ask - price.bid) / spec.tickSize);
        return { symbol, bid: price.bid, ask: price.ask, spreadPoints, time: price.time, spec };
      }),
  );

  server.registerTool(
    "get_candles",
    {
      title: "Lumânări",
      description: "Lumânări OHLCV brute pentru un simbol și timeframe (max 500). Pentru analiză folosește mai întâi analyze_market, care e mai compact.",
      inputSchema: { account: accountArg, symbol: symbolArg, timeframe: tfArg, count: z.number().int().min(10).max(500).default(100) },
      annotations: { readOnlyHint: true },
    },
    ({ account, symbol, timeframe, count }) =>
      safely(async () => {
        const ref = await resolveAccount(account);
        const candles = await getCandles(ref, symbol, timeframe as Timeframe, count);
        return {
          symbol,
          timeframe,
          columns: ["timeUTC", "open", "high", "low", "close", "volume"],
          rows: candles.map((c) => [new Date(c.time * 1000).toISOString().slice(0, 16), c.open, c.high, c.low, c.close, c.volume]),
        };
      }),
  );

  server.registerTool(
    "analyze_market",
    {
      title: "Analiză tehnică multi-timeframe",
      description:
        "Analiză pe mai multe timeframe-uri: trend SMC (BOS/CHoCH), premium/discount, order blocks, FVG, EMA 20/50/200, RSI, ATR, volume profile (POC/VAH/VAL), suport și rezistență. Plus scanarea strategiei lui Florin (vezi scan_setups).",
      inputSchema: {
        account: accountArg,
        symbol: symbolArg,
        timeframes: z.array(tfArg).min(1).max(5).default(["1d", "4h", "1h", "15m"]),
      },
      annotations: { readOnlyHint: true },
    },
    ({ account, symbol, timeframes }) =>
      safely(async () => {
        const ref = await resolveAccount(account);
        const spec = await getSpecification(ref, symbol).catch(() => null);
        const digits = spec?.digits ?? 5;
        const frames: Record<string, unknown> = {};
        const cache: Partial<Record<Timeframe, Awaited<ReturnType<typeof getCandles>>>> = {};
        const load = async (tf: Timeframe) => (cache[tf] ??= await getCandles(ref, symbol, tf, 300));
        for (const tf of timeframes as Timeframe[]) frames[tf] = summarizeFrame(await load(tf), digits);
        const florinSetup = await scanSymbol(load, STRATEGY.ltfs, STRATEGY.fibLevel, false);
        return { symbol, frames, florinSetup, note: "Estimări algoritmice, nu sfat financiar." };
      }),
  );

  server.registerTool(
    "scan_setups",
    {
      title: "Caută setup-uri (strategia lui Florin)",
      description:
        "Scanează simbolurile după strategia lui Florin: trendul pe 4H și 1H trebuie să fie în aceeași direcție; pe 5m, 10m și 15m caută o lumânare doji care a luat lichiditatea, urmată de o mișcare mare în direcția trendului; intrarea e un ordin limit la retragerea Fibonacci (implicit 0.768) dintre doji și vârful mișcării, SL dincolo de doji, TP la 1:2 și 1:3. Status „waiting” = ordinul limit se poate pune acum. Nu trimite ordine; pentru asta folosește preview_trade.",
      inputSchema: {
        account: accountArg,
        symbols: z.array(z.string()).min(1).max(15).describe("Ex. [\"EURUSD\", \"XAUUSD\", \"GBPUSD\"]"),
        fibLevel: z.number().min(0.5).max(0.95).default(STRATEGY.fibLevel).describe("Nivelul de retragere pentru intrare."),
        timeframes: z.array(tfArg).min(1).max(5).default(STRATEGY.ltfs).describe("Timeframe-urile pe care se caută doji-ul."),
        requireDaily: z.boolean().default(false).describe("Cere și trendul de pe Daily aliniat."),
      },
      annotations: { readOnlyHint: true },
    },
    ({ account, symbols, fibLevel, timeframes, requireDaily }) =>
      safely(async () => {
        const ref = await resolveAccount(account);
        const results = await Promise.all(
          symbols.map(async (symbol) => {
            const cache: Partial<Record<Timeframe, Awaited<ReturnType<typeof getCandles>>>> = {};
            const load: Loader = async (tf) => (cache[tf] ??= await getCandles(ref, symbol, tf, 300));
            try {
              return { symbol, ...(await scanSymbol(load, timeframes as Timeframe[], fibLevel, requireDaily)) };
            } catch (e) {
              return { symbol, error: e instanceof Error ? e.message : String(e) };
            }
          }),
        );
        const sc = strategyConfig();
        const now = new Date();
        const calendar = await loadCalendar();
        return {
          strategy: `4H+1H${requireDaily ? "+D1" : ""} aliniat → doji pe ${timeframes.join("/")} → intrare la fib ${fibLevel}; TP 1:3 cu trailing de la +${TRAIL_DEFAULT.beAtR}R; risc ${DEFAULT_RISK_PERCENT}% pe setup`,
          session: { window: sessionLabel(sc), openNow: inSession(sc, now) },
          highImpactNews24h: calendar ? Object.fromEntries(symbols.map((s) => [s, upcomingNews(calendar, s, now).map((e) => `${e.date} ${e.country} ${e.title}`)])) : "calendar indisponibil",
          results,
          note: "Estimări algoritmice, nu sfat financiar.",
        };
      }),
  );

  server.registerTool(
    "get_prop_status",
    {
      title: "Situația față de regulile FundedNext",
      description:
        "Pentru conturile cu reguli de prop firm (PROP_RULES): cât mai ai până la limita zilnică și cea maximă, riscul deschis față de limita de 3%, progresul spre ținta de profit, zile de tranzacționare și tranzacții azi. Folosește-l înainte de orice propunere de tranzacție pe un astfel de cont.",
      inputSchema: { account: accountArg },
      annotations: { readOnlyHint: true },
    },
    ({ account }) =>
      safely(async () => {
        const ctx = await accountContext(account);
        const prop = await propContext(ctx);
        if (!prop) return "Pe acest cont nu sunt active reguli de prop firm (PROP_RULES nu e setat sau login-ul nu e în PROP_LOGINS).";
        const open = prop.openRisk();
        return {
          account: accountLabel(ctx),
          ...prop.status,
          openRisk: Number.isFinite(open) ? Math.round(open * 100) / 100 : "necunoscut: există poziții fără SL",
          note: "Limita zilnică se resetează la 00:00 ora serverului FundedNext (GMT+2, vara GMT+3).",
        };
      }),
  );

  server.registerTool(
    "calculate_position_size",
    {
      title: "Calculează lotul",
      description: "Câte loturi să folosești ca, dacă se atinge stop loss-ul, să pierzi riskPercent din sold. Ține cont de valoarea tick-ului de la broker.",
      inputSchema: {
        account: accountArg,
        symbol: symbolArg,
        entryPrice: z.number().positive().optional().describe("Lipsă = prețul curent."),
        stopLoss: z.number().positive(),
        riskPercent: z.number().positive().max(10),
        side: z.enum(["buy", "sell"]).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    ({ account, symbol, entryPrice, stopLoss, riskPercent, side }) =>
      safely(async () => {
        const ctx = await accountContext(account);
        const prop = await propContext(ctx);
        const m = await marketContext(ctx, symbol, prop?.status.balance);
        const entry = entryPrice ?? (side === "sell" || (!side && stopLoss > m.bid) ? m.bid : m.ask);
        const lots = lotsForRisk(riskPercent, entry, stopLoss, m);
        if (lots === undefined) throw new Error("Brokerul nu trimite valoarea tick-ului pentru acest simbol; nu pot calcula lotul.");
        const capped = Math.min(lots, maxVolumeFor(m, ctx.policy), m.maxVolume);
        return {
          account: accountLabel(ctx),
          symbol,
          entry,
          stopLoss,
          riskPercent,
          riskMoney: Math.round(((m.balance * riskPercent) / 100) * 100) / 100,
          currency: m.currency,
          lots: capped,
          note:
            capped < lots ? `Limitat la ${capped} (MAX_LOT/MAX_SHARES sau maximul simbolului); lotul calculat era ${lots}.` : lots < m.minVolume ? `Sub volumul minim (${m.minVolume}): stopul e prea larg pentru riscul ales.` : undefined,
          tradingAllowedOnAccount: ctx.policy.tradingAllowed,
        };
      }),
  );

  // ---------- Trading (two steps) ----------

  const tradeSchema = {
    account: accountArg,
    action: z.enum(["open", "modify_position", "modify_order", "close_position", "cancel_order"]),
    symbol: symbolArg.optional().describe("Pentru open."),
    side: z.enum(["buy", "sell"]).optional().describe("Pentru open."),
    orderType: z.enum(["market", "limit", "stop"]).default("market").describe("Pentru open."),
    volume: z.number().positive().optional().describe("Loturi. Pentru open (obligatoriu, sau dă riskPercent) sau închidere parțială."),
    riskPercent: z.number().positive().max(10).optional().describe("Pentru open: calculează volumul din risc, dacă volume lipsește."),
    entryPrice: z.number().positive().optional().describe("Pentru ordine limit/stop sau modify_order."),
    stopLoss: z.number().positive().optional(),
    takeProfit: z.number().positive().optional(),
    positionId: z.string().optional().describe("Pentru modify_position / close_position."),
    orderId: z.string().optional().describe("Pentru modify_order / cancel_order."),
    comment: z.string().max(12).optional(),
    trailing: z.boolean().default(true).describe(`Pentru open: trailing stop (robotul MT5 sau MetaApi): ${describeTrail()}, până la TP.`),
  };

  server.registerTool(
    "preview_trade",
    {
      title: "Previzualizează o tranzacție",
      description:
        "PASUL 1 din 2 pentru orice tranzacție (deschidere, modificare SL/TP, închidere, anulare). Verifică regulile contului și limitele de risc și NU trimite nimic la broker. Întoarce un rezumat și un confirmationCode valabil 10 minute. Arată rezumatul utilizatorului și cere-i confirmarea explicită înainte de execute_trade.",
      inputSchema: tradeSchema,
      annotations: { readOnlyHint: true },
    },
    (a) =>
      safely(async () => {
        let intent: TradeIntent;
        switch (a.action) {
          case "open": {
            if (!a.symbol || !a.side) throw new Error("Pentru open trebuie symbol și side.");
            let volume = a.volume;
            if (volume === undefined) {
              if (a.riskPercent === undefined || a.stopLoss === undefined) throw new Error("Dă volume, sau riskPercent împreună cu stopLoss.");
              const ctx = await accountContext(a.account);
              const prop = await propContext(ctx);
              const m = await marketContext(ctx, a.symbol, prop?.status.balance);
              const entry = a.orderType === "market" ? (a.side === "buy" ? m.ask : m.bid) : a.entryPrice;
              if (entry === undefined) throw new Error("Ordinele limit/stop au nevoie de entryPrice.");
              volume = lotsForRisk(a.riskPercent, entry, a.stopLoss, m);
              if (!volume) throw new Error("Nu pot calcula volumul din risc pentru acest simbol, sau iese sub volumul minim. Dă volume direct.");
            }
            let trailing: TrailingStep[] | undefined;
            if (a.trailing && a.stopLoss !== undefined) {
              const ctx = await accountContext(a.account);
              const m = await marketContext(ctx, a.symbol);
              const entry = a.orderType === "market" ? (a.side === "buy" ? m.ask : m.bid) : a.entryPrice;
              const target = entry !== undefined && a.takeProfit !== undefined ? Math.abs(a.takeProfit - entry) / Math.abs(entry - a.stopLoss) : 3;
              if (entry !== undefined) trailing = rTrailing(a.side, entry, a.stopLoss, target, m.digits);
            }
            intent = { action: "open", symbol: a.symbol, side: a.side, orderType: a.orderType, volume, entryPrice: a.entryPrice, stopLoss: a.stopLoss, takeProfit: a.takeProfit, comment: a.comment, trailing };
            break;
          }
          case "modify_position":
            if (!a.positionId) throw new Error("Lipsește positionId.");
            intent = { action: "modify_position", positionId: a.positionId, stopLoss: a.stopLoss, takeProfit: a.takeProfit };
            break;
          case "close_position":
            if (!a.positionId) throw new Error("Lipsește positionId.");
            intent = { action: "close_position", positionId: a.positionId, volume: a.volume };
            break;
          case "modify_order":
            if (!a.orderId) throw new Error("Lipsește orderId.");
            intent = { action: "modify_order", orderId: a.orderId, entryPrice: a.entryPrice, stopLoss: a.stopLoss, takeProfit: a.takeProfit };
            break;
          case "cancel_order":
            if (!a.orderId) throw new Error("Lipsește orderId.");
            intent = { action: "cancel_order", orderId: a.orderId };
            break;
        }
        const p = await prepare(a.account, intent);
        const summary = {
          account: accountLabel(p.ctx),
          trade: describeIntent(intent),
          estimatedEntry: p.check.entry,
          riskAtStop: p.check.riskMoney !== undefined ? `${p.check.riskMoney} ${p.ctx.info.currency} (${p.check.riskPercent}% din sold)` : undefined,
          rewardAtTarget: p.check.rewardMoney !== undefined ? `${p.check.rewardMoney} ${p.ctx.info.currency}` : undefined,
          warnings: p.check.warnings,
        };
        if (p.check.errors.length) return { status: "REFUZAT", errors: p.check.errors, ...summary };
        const confirmationCode = sign(
          { typ: "trade", exp: Date.now() + CONFIRM_TTL_MS, acc: p.ctx.ref.id, intent, cid: `TE_T_${randomBytes(4).toString("hex")}`, pv: p.positionVolume },
          signingKey(),
        );
        return {
          status: "GATA DE CONFIRMARE",
          ...summary,
          confirmationCode,
          next: "Arată rezumatul utilizatorului și întreabă dacă confirmă. Doar după un „da” explicit apelează execute_trade cu acest confirmationCode.",
        };
      }),
  );

  server.registerTool(
    "scan_auction",
    {
      title: "Strategia F-lite (Auction Market Theory, aproximare)",
      description:
        "Aproximarea modelului lui Fabio Valentini din lumânări + volum pe tick: (1) starea pieței față de value area-ul sesiunii NY anterioare (VAH/VAL/POC), VWAP-ul zilei și structura; (2) locația: LVN-urile impulsului (trend) sau ale piciorului de recâștigare după o licitație eșuată (mean reversion); (3) trigger: lumânare de 1m agresivă cu volum pe tick mare și delta proxy pozitivă. Întoarce semnalul (intrare, SL, TP la minim 2R) sau motivul pentru care nu e trade. Cu openTrades, rejoacă tranzacțiile virtuale pe 1m (TP, SL, scratch după 3 bare, închidere la 15:55 NY). Nu trimite ordine.",
      inputSchema: {
        account: accountArg,
        symbol: symbolArg,
        openTrades: z
          .array(
            z.object({
              id: z.string(),
              side: z.enum(["buy", "sell"]),
              entry: z.number(),
              stopLoss: z.number(),
              takeProfit: z.number(),
              openedAtUTC: z.string().describe("Bara de trigger, ISO UTC, ex. 2026-12-14T15:02"),
            }),
          )
          .max(20)
          .default([])
          .describe("Tranzacții virtuale încă deschise, de verificat."),
      },
      annotations: { readOnlyHint: true },
    },
    ({ account, symbol, openTrades }) =>
      safely(async () => {
        const ref = await resolveAccount(account);
        const [m1, m15, calendar] = await Promise.all([getCandles(ref, symbol, "1m", 1000), getCandles(ref, symbol, "15m", 600), loadCalendar()]);
        const nowSec = Math.floor(Date.now() / 1000);
        const result = evaluateAuction(m1, m15, nowSec);
        const t = nowSec * 1000;
        const news = calendar
          ? calendar
              .filter((e) => e.impact === "High" && e.country === "USD")
              .filter((e) => Math.abs(new Date(e.date).getTime() - t) <= 5 * 60_000)
              .map((e) => `${e.date} ${e.title}`)
          : null;
        if (result.signal && news?.length) {
          result.noTradeReason = `Știre importantă USD în ±5 minute: ${news.join("; ")}`;
          result.signal = null;
        }
        return {
          symbol,
          ...result,
          newsBlackout: news ?? "calendar indisponibil",
          virtualTrades: openTrades.map((v) => replayVirtual(m1, v, nowSec)),
          params: AUCTION_DEFAULTS,
          note: "Aproximare fără order flow real (fără bid/ask agresor, footprint, CVD, big trades). Nu e sfat financiar.",
        };
      }),
  );

  server.registerTool(
    "get_f_events",
    {
      title: "Evenimentele robotului F (TradersInsightF)",
      description:
        "Ce a făcut robotul TradersInsightF din MT5 (strategia F-lite rulată continuu pe Mac): stări la fiecare 15 minute, tranzacții deschise și închise (virtuale sau reale), erori. Cele mai noi primele. Cu since (ISO UTC) primești doar ce a venit după acel moment.",
      inputSchema: {
        since: z.string().optional().describe("Ex. 2026-12-14T15:00:00Z"),
        limit: z.number().int().min(1).max(500).default(100),
      },
      annotations: { readOnlyHint: true },
    },
    ({ since, limit }) =>
      safely(async () => {
        const events = await readFEvents(limit, since);
        const lastStatus = events.find((e) => e.type === "status");
        return {
          count: events.length,
          robotLastSeen: events[0]?.at ?? "niciun eveniment",
          lastStatus: lastStatus ?? null,
          events,
        };
      }),
  );

  server.registerTool(
    "compare_trailing",
    {
      title: "Comparație trailing: nou (0,3R) vs vechi (1R)",
      description:
        `Pentru tranzacțiile din ultimele N zile (închise și deschise), rezultatul real în R și ce ar fi ieșit cu trailing-ul vechi (BE la +1R, apoi 1R în urmă, pași 0,5R), cu cel nou (${describeTrail()}) și fără trailing. Reluare pe lumânări (1m dacă ajung, altfel 5m/15m/1h; stopul verificat înaintea TP-ului în aceeași bară, fără spread), deci e o estimare. Grupat pe strategie (literele de la începutul comentariului ordinului). Pentru jurnalul strategiilor.`,
      inputSchema: {
        account: accountArg,
        days: z.number().int().min(1).max(30).default(1),
        strategy: z.string().optional().describe("Doar o strategie, ex. N, B, LB, P."),
      },
      annotations: { readOnlyHint: true },
    },
    ({ account, days, strategy }) =>
      safely(async () => {
        const ctx = await accountContext(account);
        const to = new Date();
        const from = new Date(to.getTime() - days * 86_400_000);
        const [deals, history, positions] = await Promise.all([
          getDeals(ctx.ref, from, to),
          getHistoryOrders(ctx.ref, new Date(from.getTime() - 7 * 86_400_000), to).catch(() => []),
          getPositions(ctx.ref).catch(() => [] as Position[]),
        ]);
        const opening = openingOrders(history);
        type Row = { positionId: string; symbol: string; side: "buy" | "sell"; entry: number; sl0: number; tp?: number; openedAt: string; closedAt?: string; actualR: number | null; comment?: string };
        const rows: Row[] = [];
        for (const t of closedTrades(deals, history))
          if (t.entry !== undefined && t.stopLoss && t.openedAt)
            rows.push({ positionId: t.positionId, symbol: t.symbol, side: t.side, entry: t.entry, sl0: t.stopLoss, tp: t.takeProfit, openedAt: t.openedAt, closedAt: t.closedAt, actualR: t.r, comment: t.comment });
        for (const p of positions) {
          const o = opening.get(p.id);
          const sl0 = o?.stopLoss ?? p.stopLoss;
          if (!sl0 || !p.time) continue;
          const side = /SELL/.test(p.type) ? "sell" : "buy";
          const risk = Math.abs(p.openPrice - sl0);
          const cur = p.currentPrice;
          rows.push({ positionId: p.id, symbol: p.symbol, side, entry: p.openPrice, sl0, tp: p.takeProfit ?? o?.takeProfit, openedAt: p.time, actualR: cur !== undefined && risk > 0 ? Math.round((((cur - p.openPrice) * (side === "buy" ? 1 : -1)) / risk) * 100) / 100 : null, comment: p.comment || o?.comment });
        }
        const wanted = rows.filter((r) => !strategy || strategyCode(r.comment) === strategy.toUpperCase()).filter((r) => strategyCode(r.comment) !== "TEST");
        const nowSec = Math.floor(to.getTime() / 1000);
        const bySymbol = new Map<string, Row[]>();
        for (const r of wanted) bySymbol.set(r.symbol, [...(bySymbol.get(r.symbol) ?? []), r]);
        const trades: Record<string, unknown>[] = [];
        for (const [symbol, list] of bySymbol) {
          const oldest = Math.min(...list.map((r) => Date.parse(r.openedAt) / 1000));
          const tf = timeframeFor(oldest, nowSec);
          const candles = tf ? await getCandles(ctx.ref, symbol, tf.tf, 1000).catch(() => []) : [];
          for (const r of list) {
            const openSec = Math.floor(Date.parse(r.openedAt) / 1000);
            const t = { side: r.side, entry: r.entry, stopLoss: r.sl0, takeProfit: r.tp, openSec };
            const sim = (p: Parameters<typeof replayTrail>[2]) => {
              if (!candles.length || !tf) return null;
              const o = replayTrail(candles, t, p, tf.barSec);
              return { exit: o.exit, R: o.resultR, mfeR: o.mfeR };
            };
            trades.push({
              strategy: strategyCode(r.comment),
              comment: r.comment,
              positionId: r.positionId,
              symbol,
              side: r.side,
              openedAt: r.openedAt,
              closedAt: r.closedAt ?? "încă deschisă",
              actualR: r.actualR,
              old1R: sim(TRAIL_OLD_1R),
              new03R: sim(TRAIL_DEFAULT),
              noTrailing: sim(null),
              candles: tf ? tf.tf : "prea veche pentru lumânări",
            });
          }
        }
        const sum = (xs: (number | null | undefined)[]) => Math.round(xs.reduce<number>((s, x) => s + (x ?? 0), 0) * 100) / 100;
        const byStrategy: Record<string, unknown> = {};
        for (const code of [...new Set(trades.map((t) => t.strategy as string))]) {
          const ts = trades.filter((t) => t.strategy === code);
          const get = (k: string) => ts.map((t) => (t[k] as { R: number } | null)?.R);
          byStrategy[code] = { trades: ts.length, actualR: sum(ts.map((t) => t.actualR as number | null)), old1R: sum(get("old1R")), new03R: sum(get("new03R")), noTrailing: sum(get("noTrailing")) };
        }
        return {
          account: accountLabel(ctx),
          period: `${from.toISOString()} → ${to.toISOString()}`,
          rules: { new03R: describeTrail(), old1R: describeTrail(TRAIL_OLD_1R) },
          byStrategy,
          trades: trades.sort((a, b) => String(b.openedAt).localeCompare(String(a.openedAt))),
          note: "Estimare pe lumânări (bid, fără spread/slippage); actualR e rezultatul real din istoric (pozițiile deschise: R curent).",
        };
      }),
  );

  server.registerTool(
    "execute_trade",
    {
      title: "Execută tranzacția confirmată",
      description:
        "PASUL 2 din 2. Trimite la broker tranzacția din preview_trade. Folosește-l DOAR după ce utilizatorul a văzut rezumatul și a confirmat explicit în conversație. Verifică din nou regulile înainte de trimitere.",
      inputSchema: { confirmationCode: z.string().describe("Codul primit de la preview_trade.") },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    ({ confirmationCode }) =>
      safely(async () => {
        const t = verify<{ acc: string; intent: TradeIntent; cid: string; pv?: number }>(confirmationCode, signingKey(), "trade");
        if (!t) throw new Error("Cod de confirmare invalid sau expirat (10 minute). Fă din nou preview_trade.");
        const p = await prepare(t.acc, t.intent);
        if (p.check.errors.length) return { status: "REFUZAT la verificarea finală", errors: p.check.errors };
        if (t.pv !== undefined && p.positionVolume !== t.pv)
          throw new Error("Poziția s-a schimbat de la preview (volum diferit). Fă din nou preview_trade.");
        if (t.intent.action === "open") {
          const [positions, orders] = await Promise.all([getPositions(p.ctx.ref), getOrders(p.ctx.ref)]);
          if ([...positions, ...orders].some((x) => x.clientId === t.cid)) throw new Error("Tranzacția asta a fost deja executată.");
        }
        const body = tradeBody(t.intent, t.cid);
        // MetaApi validates clientId against a pattern it does not document; if it is
        // rejected, send the same trade once without it (nothing was placed on a 400).
        const res = await sendTrade(p.ctx.ref, body).catch((e: unknown) => {
          if (!(e instanceof Error) || !/\b400\b/.test(e.message) || !/clientId/.test(e.message) || !("clientId" in body)) throw e;
          const { clientId: _omit, ...rest } = body;
          return sendTrade(p.ctx.ref, rest);
        });
        const announced = await announce(p.ctx, t.intent).catch(() => false);
        return {
          status: "EXECUTAT",
          ...(announced ? { telegram: "anunțat în canal" } : {}),
          account: accountLabel(p.ctx),
          trade: describeIntent(t.intent),
          broker: `${res.stringCode} ${res.message ?? ""}`.trim(),
          orderId: res.orderId,
          positionId: res.positionId,
        };
      }),
  );

  return server;
}

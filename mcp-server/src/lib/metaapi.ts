// MetaApi REST client for every MT5 account on one MetaApi token.
// Docs: https://metaapi.cloud/docs/client/restApi/ and /docs/provisioning/
// Reads go straight through. Trades only go through `sendTrade`, which the
// MCP layer calls after a preview the user has confirmed.

import { classifyAccount, env, requireMetaApiToken, tradingPolicy, type AccountKind, type TradingPolicy } from "./config";
import type { Candle } from "../analysis/types";
import { BRIDGE_ID_PREFIX, BRIDGE_REGION, bridgeRpc, bridgeTerminals, bridgeTradeParams, claimTrade, isOnline } from "./bridge";

/**
 * MT5_BACKEND: "auto" (default) uses the robot in MT5 for every account it is
 * online on and MetaApi for the rest; "bridge" or "metaapi" uses only that one.
 */
export function backendMode(source: Record<string, string | undefined> = process.env): "auto" | "bridge" | "metaapi" {
  const v = (source.MT5_BACKEND ?? "").trim().toLowerCase();
  return v === "bridge" || v === "metaapi" ? v : "auto";
}

export const isBridge = (a: Pick<AccountRef, "region">) => a.region === BRIDGE_REGION;

const PROVISIONING = "https://mt-provisioning-api-v1.agiliumtrade.agiliumtrade.ai";
const clientBase = (region: string) => `https://mt-client-api-v1.${region}.agiliumtrade.ai`;
const marketDataBase = (region: string) => `https://mt-market-data-client-api-v1.${region}.agiliumtrade.ai`;

export class MetaApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

async function call<T>(url: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { "auth-token": requireMetaApiToken(), accept: "application/json", "content-type": "application/json", ...init.headers },
    cache: "no-store",
    signal: AbortSignal.timeout(25_000),
  });
  const text = await res.text();
  if (!res.ok) {
    let msg = text.slice(0, 300);
    try {
      const j = JSON.parse(text);
      msg = j.message ?? msg;
      // MetaApi puts the failing field(s) in `details`; without them "Validation failed" says nothing.
      if (j.details) msg += " " + JSON.stringify(j.details).slice(0, 400);
    } catch {}
    if (res.status === 401) msg = "Token MetaApi invalid sau expirat. " + msg;
    throw new MetaApiError(`MetaApi ${res.status}: ${msg}`, res.status);
  }
  return (text ? JSON.parse(text) : undefined) as T;
}

// ---------- Accounts ----------

interface RawAccount {
  _id?: string;
  id?: string;
  name?: string;
  login?: string | number;
  server?: string;
  platform?: string;
  region?: string;
  state?: string;
  connectionStatus?: string;
  type?: string;
}

export interface AccountRef {
  id: string; // MetaApi account id
  name: string;
  login: string;
  server: string;
  platform: string;
  region: string;
  state: string; // DEPLOYED, UNDEPLOYED, DEPLOYING...
  connectionStatus: string;
}

export interface AccountInformation {
  platform: string;
  broker: string;
  currency: string;
  server: string;
  balance: number;
  equity: number;
  margin: number;
  freeMargin: number;
  leverage: number;
  marginLevel?: number;
  name: string;
  login: number;
  type: string; // ACCOUNT_TRADE_MODE_DEMO | _CONTEST | _REAL
}

let accountCache: { at: number; list: AccountRef[] } | undefined;

export async function listAccounts(fresh = false): Promise<AccountRef[]> {
  if (!fresh && accountCache && Date.now() - accountCache.at < 15_000) return accountCache.list;
  const mode = backendMode();
  const useMetaApi = mode !== "bridge" && (mode === "metaapi" || env().metaApiToken !== "");
  const [meta, terminals] = await Promise.all([
    useMetaApi ? listMetaApiAccounts() : Promise.resolve([] as AccountRef[]),
    mode === "metaapi" ? Promise.resolve([]) : bridgeTerminals().catch(() => []),
  ]);
  const now = Date.now();
  const bridge: AccountRef[] = terminals.map((t) => ({
    id: `${BRIDGE_ID_PREFIX}${t.login}`,
    name: t.name ? `${t.name} (MT5 direct)` : "MT5 direct",
    login: t.login,
    server: t.server,
    platform: "mt5",
    region: BRIDGE_REGION,
    state: isOnline(t, now) ? "DEPLOYED" : "OFFLINE",
    connectionStatus: isOnline(t, now) ? "CONNECTED" : "DISCONNECTED",
  }));
  // Same login on both: the robot wins while it is online, MetaApi otherwise.
  const online = new Set(bridge.filter((b) => b.state === "DEPLOYED").map((b) => b.login));
  const metaLogins = new Set(meta.map((m) => m.login));
  const list = [
    ...bridge.filter((b) => b.state === "DEPLOYED" || !metaLogins.has(b.login)),
    ...meta.filter((m) => !online.has(m.login)),
  ];
  accountCache = { at: now, list };
  return list;
}

async function listMetaApiAccounts(): Promise<AccountRef[]> {
  const raw = await call<RawAccount[] | { items?: RawAccount[] }>(`${PROVISIONING}/users/current/accounts?limit=1000`);
  const items = Array.isArray(raw) ? raw : (raw.items ?? []);
  const list = items.map((a) => ({
    id: String(a._id ?? a.id),
    name: a.name ?? "",
    login: String(a.login ?? ""),
    server: a.server ?? "",
    platform: a.platform ?? "mt5",
    region: a.region ?? "new-york",
    state: a.state ?? "UNKNOWN",
    connectionStatus: a.connectionStatus ?? "UNKNOWN",
  }));
  return list;
}

/** Finds an account by MetaApi id, MT5 login or (part of) its name. */
export async function resolveAccount(query: string): Promise<AccountRef> {
  const q = query.trim().toLowerCase();
  const all = await listAccounts();
  const exact = all.find((a) => a.id.toLowerCase() === q || a.login === q);
  if (exact) return exact;
  const byName = all.filter((a) => a.name.toLowerCase().includes(q));
  if (byName.length === 1) return byName[0];
  const names = all.map((a) => `${a.name || "fără nume"} (login ${a.login})`).join(", ");
  if (byName.length > 1) throw new MetaApiError(`Mai multe conturi se potrivesc cu „${query}”: ${byName.map((a) => a.login).join(", ")}. Folosește login-ul.`);
  throw new MetaApiError(`Nu găsesc contul „${query}”. Conturi disponibile: ${names || "niciunul — adaugă conturile în MetaApi"}.`);
}

function assertDeployed(a: AccountRef) {
  if (isBridge(a)) {
    if (a.state !== "DEPLOYED")
      throw new MetaApiError(
        `Robotul din MT5 pentru contul ${a.login} nu e conectat. Verifică: Mac-ul e pornit și nu e în sleep, MT5 e deschis și robotul TradersInsightBridge e pe un grafic.`,
      );
    return;
  }
  if (a.state !== "DEPLOYED")
    throw new MetaApiError(`Contul ${a.name || a.login} nu este pornit în MetaApi (stare: ${a.state}). Folosește unealta deploy_account sau apasă „Deploy” în MetaApi.`);
}

const accountUrl = (a: AccountRef) => `${clientBase(a.region)}/users/current/accounts/${a.id}`;

export async function deployAccount(a: AccountRef): Promise<void> {
  if (isBridge(a)) throw new MetaApiError("Contul e legat direct prin robotul din MT5: pornește MT5 pe Mac și pune robotul pe un grafic.");
  await call(`${PROVISIONING}/users/current/accounts/${a.id}/deploy`, { method: "POST" });
  accountCache = undefined;
}

export async function getAccountInformation(a: AccountRef): Promise<AccountInformation> {
  assertDeployed(a);
  if (isBridge(a)) return bridgeRpc<AccountInformation>(a.login, "info");
  return call<AccountInformation>(`${accountUrl(a)}/account-information`);
}

export interface AccountContext {
  ref: AccountRef;
  info: AccountInformation;
  kind: AccountKind;
  policy: TradingPolicy;
}

export async function accountContext(query: string): Promise<AccountContext> {
  const ref = await resolveAccount(query);
  const info = await getAccountInformation(ref);
  const kind = classifyAccount({ name: ref.name, server: info.server || ref.server, broker: info.broker, tradeMode: info.type });
  return { ref, info, kind, policy: tradingPolicy(ref.login || info.login, kind) };
}

// ---------- Positions, orders, history ----------

export interface Position {
  id: string;
  symbol: string;
  type: string; // POSITION_TYPE_BUY | POSITION_TYPE_SELL
  volume: number;
  openPrice: number;
  currentPrice?: number;
  stopLoss?: number;
  takeProfit?: number;
  profit?: number;
  swap?: number;
  commission?: number;
  time?: string;
  comment?: string;
  clientId?: string;
}

export interface Order {
  id: string;
  symbol: string;
  type: string; // ORDER_TYPE_BUY_LIMIT ...
  state?: string;
  volume?: number;
  currentVolume?: number;
  openPrice?: number;
  stopLoss?: number;
  takeProfit?: number;
  time?: string;
  comment?: string;
  clientId?: string;
}

export interface Deal {
  id: string;
  type: string;
  entryType?: string; // DEAL_ENTRY_IN | DEAL_ENTRY_OUT ...
  symbol?: string;
  volume?: number;
  price?: number;
  profit?: number;
  swap?: number;
  commission?: number;
  time: string;
  positionId?: string;
  orderId?: string;
  comment?: string;
  clientId?: string;
}

/** Reads through the robot in MT5 when the account is linked directly. */
function viaBridge<T>(a: AccountRef, method: string, params: Record<string, string | number | undefined> = {}): Promise<T> {
  assertDeployed(a);
  return bridgeRpc<T>(a.login, method, params);
}

const unix = (d: Date) => Math.floor(d.getTime() / 1000);

export const getPositions = (a: AccountRef) => (isBridge(a) ? viaBridge<Position[]>(a, "positions") : call<Position[]>(`${accountUrl(a)}/positions`));
export const getOrders = (a: AccountRef) => (isBridge(a) ? viaBridge<Order[]>(a, "orders") : call<Order[]>(`${accountUrl(a)}/orders`));

export async function getDeals(a: AccountRef, from: Date, to: Date): Promise<Deal[]> {
  if (isBridge(a)) return viaBridge<Deal[]>(a, "deals", { from: unix(from), to: unix(to) });
  const raw = await call<Deal[] | { deals?: Deal[] }>(`${accountUrl(a)}/history-deals/time/${from.toISOString()}/${to.toISOString()}`);
  return Array.isArray(raw) ? raw : (raw.deals ?? []);
}

// ---------- Market data ----------

export interface SymbolSpec {
  symbol: string;
  tickSize: number;
  minVolume: number;
  maxVolume: number;
  volumeStep: number;
  contractSize?: number;
  profitCurrency?: string;
  digits: number;
  stopsLevel?: number;
  description?: string;
}

export interface SymbolPrice {
  symbol: string;
  bid: number;
  ask: number;
  profitTickValue?: number;
  lossTickValue?: number;
  time?: string;
}

export const getSymbols = (a: AccountRef) => (isBridge(a) ? viaBridge<string[]>(a, "symbols") : call<string[]>(`${accountUrl(a)}/symbols`));
export const getSpecification = (a: AccountRef, symbol: string) =>
  isBridge(a)
    ? viaBridge<SymbolSpec>(a, "spec", { symbol })
    : call<SymbolSpec>(`${accountUrl(a)}/symbols/${encodeURIComponent(symbol)}/specification`);
export const getPrice = (a: AccountRef, symbol: string) =>
  isBridge(a)
    ? viaBridge<SymbolPrice>(a, "price", { symbol })
    : call<SymbolPrice>(`${accountUrl(a)}/symbols/${encodeURIComponent(symbol)}/current-price`);

export const TIMEFRAMES = ["1m", "3m", "5m", "10m", "15m", "30m", "1h", "4h", "1d", "1w", "1mn"] as const;
export type Timeframe = (typeof TIMEFRAMES)[number];

interface RawCandle {
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  tickVolume?: number;
  volume?: number;
}

export async function getCandles(a: AccountRef, symbol: string, timeframe: Timeframe, limit = 300): Promise<Candle[]> {
  assertDeployed(a);
  // MetaApi has no 3-minute candles; the robot in MT5 has (PERIOD_M3).
  if (timeframe === "3m" && !isBridge(a))
    throw new MetaApiError("Lumânările de 3m merg doar prin robotul din MT5 (MetaApi nu le are). Folosește 1m sau 5m pe acest cont.");
  if (isBridge(a)) {
    const rows = await bridgeRpc<RawCandle[]>(a.login, "candles", { symbol, tf: timeframe, limit: Math.min(Math.max(limit, 1), 1000) }, { timeoutMs: 30_000 });
    return toCandles(rows);
  }
  const url = `${marketDataBase(a.region)}/users/current/accounts/${a.id}/historical-market-data/symbols/${encodeURIComponent(symbol)}/timeframes/${timeframe}/candles?limit=${Math.min(Math.max(limit, 1), 1000)}`;
  return toCandles(await call<RawCandle[]>(url));
}

function toCandles(raw: RawCandle[]): Candle[] {
  return raw
    .map((c) => ({
      time: Math.floor(new Date(c.time).getTime() / 1000),
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      // Forex has no real volume; tick volume is the usual proxy.
      volume: c.volume || c.tickVolume || 0,
    }))
    .sort((x, y) => x.time - y.time);
}

// ---------- Trading ----------

export interface TradeResult {
  numericCode: number;
  stringCode: string;
  message: string;
  orderId?: string;
  positionId?: string;
}

const TRADE_OK = new Set([10008, 10009, 10010]); // placed, done, done partially

export async function sendTrade(a: AccountRef, body: Record<string, unknown>): Promise<TradeResult> {
  assertDeployed(a);
  const r = isBridge(a) ? await bridgeTrade(a, body) : await call<TradeResult>(`${accountUrl(a)}/trade`, { method: "POST", body: JSON.stringify(body) });
  if (!TRADE_OK.has(r.numericCode)) throw new MetaApiError(`Brokerul a refuzat: ${r.stringCode} (${r.numericCode}) ${r.message ?? ""}`.trim());
  return r;
}

export interface HistoryOrder extends Order {
  positionId?: string;
  doneTime?: string;
  doneTimeOpen?: string;
}

/** Filled/cancelled orders: the opening order keeps the original SL/TP and comment. */
async function bridgeTrade(a: AccountRef, body: Record<string, unknown>): Promise<TradeResult> {
  const params = bridgeTradeParams(body);
  // One confirmation code = at most one order, even if the call is retried.
  if (typeof body.clientId === "string" && !(await claimTrade(body.clientId)))
    throw new MetaApiError("Tranzacția asta a fost deja trimisă la MT5. Verifică get_account; pentru una nouă fă din nou preview_trade.");
  return bridgeRpc<TradeResult>(a.login, "trade", params, {
    timeoutMs: 25_000,
    timeoutMsg:
      "MT5 nu a confirmat tranzacția în 25 s. NU o trimite din nou: verifică întâi cu get_account dacă ordinul a apărut (robotul ignoră cererile expirate, deci cel mai probabil nu s-a plasat).",
  });
}

export async function getHistoryOrders(a: AccountRef, from: Date, to: Date): Promise<HistoryOrder[]> {
  if (isBridge(a)) return viaBridge<HistoryOrder[]>(a, "horders", { from: unix(from), to: unix(to) });
  const raw = await call<HistoryOrder[] | { historyOrders?: HistoryOrder[] }>(`${accountUrl(a)}/history-orders/time/${from.toISOString()}/${to.toISOString()}`);
  return Array.isArray(raw) ? raw : (raw.historyOrders ?? []);
}

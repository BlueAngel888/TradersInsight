// Direct link to MT5 without MetaApi: a small robot (EA, mql5/TradersInsightBridge.mq5)
// runs inside the MT5 terminal on Florin's computer and polls /api/bridge every few
// seconds. The server leaves requests for it in Redis and waits for the answers:
//
//   Claude → MCP tool → bridgeRpc() → RPUSH br:q:<login> "id\tmethod\tk=v&…"
//   EA → POST /api/bridge (answers + heartbeat) ← LPOP br:q:<login> (new requests)
//   bridgeRpc() ← MGET br:r:<id>
//
// Data comes back in the same shapes as MetaApi, so the tools, the safety checks
// and the web pages work unchanged on either backend.

import { createHmac, timingSafeEqual } from "node:crypto";
import { classifyAccount, signingKey, type AccountKind } from "./config";
import { pipeline, redisReady } from "./redis";

export const BRIDGE_REGION = "bridge";
export const BRIDGE_ID_PREFIX = "ea-";
/** A terminal counts as online if it sent a heartbeat this recently. */
export const ONLINE_MS = 75_000;
/** How long a terminal can stay silent before its heartbeat key expires. */
const HEARTBEAT_TTL_S = 90;
const RESULT_TTL_S = 120;

const qKey = (login: string) => `br:q:${login}`;
const rKey = (id: string) => `br:r:${id}`;
const hbKey = (login: string) => `br:hb:${login}`;
const LOGINS = "br:logins";

// ---------- Shared secret for the EA ----------

/** The key typed into the EA. BRIDGE_SECRET if set, otherwise derived from the server's signing key. */
export function bridgeKey(source: Record<string, string | undefined> = process.env): string {
  const own = source.BRIDGE_SECRET?.trim();
  if (own && own.length >= 16) return own;
  return createHmac("sha256", signingKey()).update("mt5-bridge-v1").digest("hex").slice(0, 32);
}

export function bridgeKeyOk(given: string | null): boolean {
  if (!given) return false;
  const a = Buffer.from(given.trim());
  const b = Buffer.from(bridgeKey());
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------- Protocol ----------

export type Params = Record<string, string | number | undefined>;

/** One request line for the EA: id, method and URL-encoded parameters, tab-separated. */
export function encodeCommand(id: string, method: string, params: Params = {}): string {
  const q = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join("&");
  return `${id}\t${method}\t${q}`;
}

export interface Heartbeat {
  login: string;
  server: string;
  company: string;
  name: string;
  currency: string;
  tradeMode: string; // ACCOUNT_TRADE_MODE_DEMO | _REAL | _CONTEST
  version?: string;
  at: number; // ms
}

export interface PollBody {
  login?: unknown;
  hb?: Partial<Heartbeat>;
  results?: { id?: unknown; ok?: unknown; data?: unknown; error?: unknown }[];
}

export type PollOutcome = { status: 200; text: string } | { status: 400 | 403; text: string };

export const bridgeAccountKind = (hb: Pick<Heartbeat, "name" | "server" | "company" | "tradeMode">): AccountKind =>
  classifyAccount({ name: hb.name, server: hb.server, broker: hb.company, tradeMode: hb.tradeMode });

/** Handles one poll from the EA: stores its answers and heartbeat, hands out new requests. */
export async function handlePoll(body: PollBody, now = Date.now()): Promise<PollOutcome> {
  const login = String(body.login ?? "").trim();
  if (!/^\d{3,20}$/.test(login)) return { status: 400, text: "ERR login lipsă sau invalid" };
  const cmds: (string | number)[][] = [];
  if (body.hb) {
    const hb: Heartbeat = {
      login,
      server: String(body.hb.server ?? ""),
      company: String(body.hb.company ?? ""),
      name: String(body.hb.name ?? ""),
      currency: String(body.hb.currency ?? ""),
      tradeMode: String(body.hb.tradeMode ?? ""),
      version: body.hb.version ? String(body.hb.version) : undefined,
      at: now,
    };
    // Prop and real accounts are accepted (Florin's own choice, 2026-12-11). They stay
    // read-only for trades until their login is in TRADING_LOGINS (config.ts).
    // A terminal that is not logged in to its broker reports an empty account
    // (no currency, balance 0). Treat it as offline so MetaApi keeps serving the account.
    if (hb.currency) cmds.push(["SET", hbKey(login), JSON.stringify(hb), "EX", HEARTBEAT_TTL_S], ["SADD", LOGINS, login]);
    else cmds.push(["DEL", hbKey(login)]);
  }
  for (const r of body.results ?? []) {
    const id = String(r.id ?? "");
    if (!/^[A-Za-z0-9_-]{4,64}$/.test(id)) continue;
    const value = r.ok === true || r.ok === 1 ? { ok: true, data: r.data } : { ok: false, error: String(r.error ?? "eroare necunoscută în MT5") };
    cmds.push(["SET", rKey(id), JSON.stringify(value), "EX", RESULT_TTL_S]);
  }
  cmds.push(["LPOP", qKey(login), 50]);
  const out = await pipeline(cmds);
  const queued = (out[out.length - 1] as string[] | null) ?? [];
  return { status: 200, text: queued.join("\n") };
}

// ---------- Terminals ----------

export async function bridgeTerminals(): Promise<Heartbeat[]> {
  if (!redisReady()) return [];
  const [logins] = (await pipeline([["SMEMBERS", LOGINS]])) as [string[]];
  if (!logins?.length) return [];
  const [raw] = (await pipeline([["MGET", ...logins.map(hbKey)]])) as [(string | null)[]];
  return raw.flatMap((r, i) => {
    if (!r) return [{ login: logins[i], server: "", company: "", name: "", currency: "", tradeMode: "", at: 0 }];
    try {
      return [JSON.parse(r) as Heartbeat];
    } catch {
      return [];
    }
  });
}

export const isOnline = (hb: Pick<Heartbeat, "at">, now = Date.now()) => hb.at > 0 && now - hb.at < ONLINE_MS;

// ---------- Requests to the EA ----------

export class BridgeError extends Error {}

interface Pending {
  key: string;
  deadline: number;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timeoutMsg: string;
}

const pending = new Map<string, Pending>();
const outbox = new Map<string, string[]>();
let flushScheduled = false;
let waiting = false;

let seq = 0;
const newId = () => `${Date.now().toString(36)}${(seq++ % 1296).toString(36).padStart(2, "0")}${Math.random().toString(36).slice(2, 8)}`;

function scheduleFlush() {
  if (flushScheduled) return;
  flushScheduled = true;
  // Requests made in the same tick (e.g. a scan over 14 symbols) go out in one RPUSH per terminal.
  setTimeout(async () => {
    flushScheduled = false;
    const batch = [...outbox.entries()];
    outbox.clear();
    try {
      await pipeline(batch.flatMap(([login, lines]) => [["RPUSH", qKey(login), ...lines], ["EXPIRE", qKey(login), 300]]));
    } catch (e) {
      for (const [, lines] of batch)
        for (const l of lines) {
          const p = pending.get(l.split("\t")[0]);
          if (p) {
            pending.delete(l.split("\t")[0]);
            p.reject(e instanceof Error ? e : new Error(String(e)));
          }
        }
    }
    void waitLoop();
  }, 0);
}

async function waitLoop() {
  if (waiting) return;
  waiting = true;
  try {
    while (pending.size) {
      await new Promise((r) => setTimeout(r, 400));
      const ids = [...pending.keys()];
      let values: (string | null)[] = [];
      try {
        [values] = (await pipeline([["MGET", ...ids.map((id) => pending.get(id)!.key)]])) as [(string | null)[]];
      } catch {
        values = ids.map(() => null); // try again on the next round
      }
      const now = Date.now();
      ids.forEach((id, i) => {
        const p = pending.get(id);
        if (!p) return;
        const v = values[i];
        if (v) {
          pending.delete(id);
          try {
            const r = JSON.parse(v) as { ok: boolean; data?: unknown; error?: string };
            if (r.ok) p.resolve(r.data);
            else p.reject(new BridgeError(`MT5: ${r.error}`));
          } catch {
            p.reject(new BridgeError("Răspuns invalid de la robotul din MT5."));
          }
        } else if (now > p.deadline) {
          pending.delete(id);
          p.reject(new BridgeError(p.timeoutMsg));
        }
      });
    }
  } finally {
    waiting = false;
  }
}

export interface RpcOptions {
  timeoutMs?: number;
  timeoutMsg?: string;
}

/** Sends one request to the EA logged into `login` and waits for its answer. */
export function bridgeRpc<T>(login: string, method: string, params: Params = {}, opts: RpcOptions = {}): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const id = newId();
  // The EA drops requests older than `exp`, so a late answer can never act on a stale request.
  const line = encodeCommand(id, method, { ...params, exp: Math.floor((Date.now() + timeoutMs - 2_000) / 1000) });
  return new Promise<T>((resolve, reject) => {
    pending.set(id, {
      key: rKey(id),
      deadline: Date.now() + timeoutMs,
      resolve: resolve as (v: unknown) => void,
      reject,
      timeoutMsg:
        opts.timeoutMsg ??
        `Robotul din MT5 (cont ${login}) nu a răspuns în ${Math.round(timeoutMs / 1000)} s. Verifică: Mac-ul e pornit și nu e în sleep, MT5 e deschis și robotul e pe grafic (fața zâmbitoare).`,
    });
    outbox.set(login, [...(outbox.get(login) ?? []), line]);
    scheduleFlush();
  });
}

/** Marks a trade as sent; false if the same confirmation was already used. */
export async function claimTrade(cid: string): Promise<boolean> {
  const [r] = await pipeline([["SET", `br:done:${cid}`, "1", "NX", "EX", 86_400]]);
  return r === "OK";
}

// ---------- Trades: MetaApi-shaped body → EA parameters ----------

const OPEN_TYPES: Record<string, string> = {
  ORDER_TYPE_BUY: "buy",
  ORDER_TYPE_SELL: "sell",
  ORDER_TYPE_BUY_LIMIT: "buy_limit",
  ORDER_TYPE_SELL_LIMIT: "sell_limit",
  ORDER_TYPE_BUY_STOP: "buy_stop",
  ORDER_TYPE_SELL_STOP: "sell_stop",
};

type Num = number | undefined;

export function bridgeTradeParams(body: Record<string, unknown>): Params {
  const n = (k: string) => (typeof body[k] === "number" ? (body[k] as number) : undefined) as Num;
  const s = (k: string) => (body[k] === undefined ? undefined : String(body[k]));
  const action = String(body.actionType ?? "");
  if (OPEN_TYPES[action]) {
    const tsl = body.trailingStopLoss as { threshold?: { thresholds?: { threshold: number; stopLoss: number }[] } } | undefined;
    const steps = tsl?.threshold?.thresholds ?? [];
    return {
      a: "open",
      type: OPEN_TYPES[action],
      symbol: s("symbol"),
      volume: n("volume"),
      price: n("openPrice"),
      sl: n("stopLoss"),
      tp: n("takeProfit"),
      comment: s("comment"),
      cid: s("clientId"),
      trail: steps.length ? steps.map((x) => `${x.threshold}:${x.stopLoss}`).join(",") : undefined,
    };
  }
  switch (action) {
    case "POSITION_MODIFY":
      return { a: "pmod", position: s("positionId"), sl: n("stopLoss"), tp: n("takeProfit") };
    case "ORDER_MODIFY":
      return { a: "omod", order: s("orderId"), price: n("openPrice"), sl: n("stopLoss"), tp: n("takeProfit") };
    case "POSITION_PARTIAL":
      return { a: "close", position: s("positionId"), volume: n("volume") };
    case "POSITION_CLOSE_ID":
      return { a: "close", position: s("positionId") };
    case "ORDER_CANCEL":
      return { a: "cancel", order: s("orderId") };
  }
  throw new BridgeError(`Tip de tranzacție necunoscut pentru robotul MT5: ${action}`);
}

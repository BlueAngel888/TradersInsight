// Round trip without network: an in-memory Redis, the real bridge code and a
// fake EA that answers through handlePoll, exactly as the MQL5 robot does.
import { describe, expect, it, vi } from "vitest";

const kv = new Map<string, unknown>();
vi.mock("./redis", () => ({
  redisReady: () => true,
  pipeline: async (cmds: (string | number)[][]) =>
    cmds.map(([op, key, ...rest]) => {
      const k = String(key);
      switch (op) {
        case "SET":
          if (rest.includes("NX") && kv.has(k)) return null;
          kv.set(k, String(rest[0]));
          return "OK";
        case "MGET":
          return [k, ...rest].map((x) => (kv.get(String(x)) as string) ?? null);
        case "RPUSH": {
          const l = (kv.get(k) as string[]) ?? [];
          l.push(...rest.map(String));
          kv.set(k, l);
          return l.length;
        }
        case "LPOP": {
          const l = (kv.get(k) as string[]) ?? [];
          const out = l.splice(0, Number(rest[0]));
          return out.length ? out : null;
        }
        case "SADD": {
          const s = (kv.get(k) as Set<string>) ?? new Set();
          rest.forEach((x) => s.add(String(x)));
          kv.set(k, s);
          return 1;
        }
        case "SMEMBERS":
          return [...((kv.get(k) as Set<string>) ?? [])];
        default:
          return 1;
      }
    }),
}));

process.env.MCP_PASSWORD = "parola-de-test-lunga";
delete process.env.METAAPI_TOKEN;
process.env.MT5_BACKEND = "bridge";

const { handlePoll } = await import("./bridge");
const m = await import("./metaapi");

const LOGIN = "116714995";
const sent: string[] = [];

/** One poll of a fake EA: answers every request it got on the previous poll. */
async function eaPoll(answers: { id: string; ok: boolean; data?: unknown; error?: string }[], hb = false) {
  const r = await handlePoll({ login: LOGIN, results: answers, hb: hb ? { server: "MetaQuotes-Demo", company: "MetaQuotes Ltd.", currency: "USD", name: "demo100k", tradeMode: "ACCOUNT_TRADE_MODE_DEMO" } : undefined });
  return r.text ? r.text.split("\n") : [];
}

function answer(line: string) {
  sent.push(line);
  const [id, method, q] = line.split("\t");
  const p = Object.fromEntries(new URLSearchParams(q));
  if (method === "info") return { id, ok: true, data: { balance: 100000, equity: 100000, currency: "USD", server: "MetaQuotes-Demo", broker: "MetaQuotes Ltd.", type: "ACCOUNT_TRADE_MODE_DEMO", login: Number(LOGIN) } };
  if (method === "price") return { id, ok: true, data: { symbol: p.symbol, bid: 2000, ask: 2000.3 } };
  if (method === "candles") return { id, ok: true, data: [{ time: "2026-12-10T10:00:00.000Z", open: 1, high: 2, low: 0.5, close: 1.5, tickVolume: 10, volume: 0 }] };
  if (method === "trade") return { id, ok: true, data: { numericCode: 10008, stringCode: "TRADE_RETCODE_PLACED", message: "ok", orderId: "555" } };
  return { id, ok: false, error: "nu știu" };
}

async function runEa(until: () => boolean) {
  let pendingLines: string[] = [];
  for (let i = 0; i < 40 && !until(); i++) {
    pendingLines = await eaPoll(pendingLines.map(answer));
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe("bridge end to end", () => {
  it("lists the terminal, reads info, price and candles, and places a trade once", async () => {
    await eaPoll([], true);
    const accounts = await m.listAccounts(true);
    expect(accounts).toEqual([expect.objectContaining({ id: `ea-${LOGIN}`, login: LOGIN, state: "DEPLOYED", region: "bridge" })]);
    const ref = await m.resolveAccount(LOGIN);

    let done = false;
    const reads = Promise.all([m.getAccountInformation(ref), m.getPrice(ref, "XAUUSD"), m.getCandles(ref, "XAUUSD", "1h", 10)]).finally(() => (done = true));
    await runEa(() => done);
    const [info, price, candles] = await reads;
    expect(info.balance).toBe(100000);
    expect(price.ask).toBe(2000.3);
    expect(candles[0]).toEqual({ time: Date.parse("2026-12-10T10:00:00Z") / 1000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 });
    // A scan's parallel reads go out together and carry an expiry for the EA.
    expect(sent.every((l) => /exp=\d+/.test(l))).toBe(true);

    done = false;
    const body = { actionType: "ORDER_TYPE_BUY_LIMIT", symbol: "XAUUSD", volume: 0.1, openPrice: 1990, stopLoss: 1980, clientId: "TE_T_1234" };
    const trade = m.sendTrade(ref, body).finally(() => (done = true));
    await runEa(() => done);
    expect((await trade).orderId).toBe("555");
    expect(sent.at(-1)).toMatch(/\ttrade\ta=open&type=buy_limit&symbol=XAUUSD&volume=0.1&price=1990&sl=1980&cid=TE_T_1234&exp=/);

    // The same confirmation can't be sent twice.
    await expect(m.sendTrade(ref, body)).rejects.toThrow(/deja trimisă/);
  }, 20_000);
});

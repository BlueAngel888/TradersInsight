import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: unknown[][][] = [];
let replies: unknown[] = [];
vi.mock("./redis", () => ({
  redisReady: () => true,
  pipeline: vi.fn(async (cmds: unknown[][]) => {
    calls.push(cmds);
    return replies.length ? replies : cmds.map(() => "OK");
  }),
}));

process.env.MCP_PASSWORD = "parola-de-test-lunga";
process.env.METAAPI_TOKEN = "tok";

const { bridgeKey, bridgeKeyOk, bridgeTradeParams, encodeCommand, handlePoll, isOnline } = await import("./bridge");
const { tradeBody } = await import("./trade");

beforeEach(() => {
  calls.length = 0;
  replies = [];
});

describe("protocol", () => {
  it("encodes one tab-separated line with URL-encoded values", () => {
    expect(encodeCommand("abc1", "candles", { symbol: "US30.cash", tf: "1h", limit: 300, skip: undefined })).toBe("abc1\tcandles\tsymbol=US30.cash&tf=1h&limit=300");
    expect(encodeCommand("abc2", "trade", { comment: "a&b=c d" })).toBe("abc2\ttrade\tcomment=a%26b%3Dc%20d");
  });

  it("maps an open order with trailing to EA parameters", () => {
    const body = tradeBody(
      { action: "open", symbol: "XAUUSD", side: "buy", orderType: "limit", volume: 0.2, entryPrice: 2000, stopLoss: 1990, takeProfit: 2030, comment: "B-xau 1", trailing: [{ threshold: 2010, stopLoss: 2000 }, { threshold: 2015, stopLoss: 2005 }] },
      "TE_T_ab12",
    );
    expect(bridgeTradeParams(body)).toEqual({
      a: "open",
      type: "buy_limit",
      symbol: "XAUUSD",
      volume: 0.2,
      price: 2000,
      sl: 1990,
      tp: 2030,
      comment: "Bxau1",
      cid: "TE_T_ab12",
      trail: "2010:2000,2015:2005",
    });
  });

  it("maps modify, close, partial close and cancel", () => {
    expect(bridgeTradeParams(tradeBody({ action: "modify_position", positionId: "7", stopLoss: 1 }, "x"))).toEqual({ a: "pmod", position: "7", sl: 1, tp: undefined });
    expect(bridgeTradeParams(tradeBody({ action: "close_position", positionId: "7" }, "x"))).toEqual({ a: "close", position: "7" });
    expect(bridgeTradeParams(tradeBody({ action: "close_position", positionId: "7", volume: 0.1 }, "x"))).toEqual({ a: "close", position: "7", volume: 0.1 });
    expect(bridgeTradeParams(tradeBody({ action: "cancel_order", orderId: "9" }, "x"))).toEqual({ a: "cancel", order: "9" });
    expect(bridgeTradeParams(tradeBody({ action: "modify_order", orderId: "9", entryPrice: 5 }, "x"))).toMatchObject({ a: "omod", order: "9", price: 5 });
  });
});

describe("key", () => {
  it("is stable, secret-derived and checked in constant time", () => {
    const k = bridgeKey();
    expect(k).toMatch(/^[0-9a-f]{32}$/);
    expect(bridgeKeyOk(k)).toBe(true);
    expect(bridgeKeyOk(k.slice(1))).toBe(false);
    expect(bridgeKeyOk(null)).toBe(false);
    expect(bridgeKey({ BRIDGE_SECRET: "my-own-very-long-secret" })).toBe("my-own-very-long-secret");
  });
});

describe("poll", () => {
  it("rejects a bad login", async () => {
    expect((await handlePoll({ login: "abc" })).status).toBe(400);
  });

  it("accepts prop-firm accounts (read-only until TRADING_LOGINS)", async () => {
    replies = ["OK", 1, null];
    const r = await handlePoll({ login: "14168342", hb: { server: "FundedNext-Server", company: "FundedNext", currency: "USD", tradeMode: "ACCOUNT_TRADE_MODE_DEMO" } });
    expect(r.status).toBe(200);
    expect(calls[0][0][1]).toBe("br:hb:14168342");
  });

  it("stores answers and heartbeat, then hands out queued requests", async () => {
    replies = ["OK", 1, "OK", ["id1\tinfo\t", "id2\tprice\tsymbol=XAUUSD"]];
    const r = await handlePoll(
      { login: "116714995", hb: { server: "MetaQuotes-Demo", company: "MetaQuotes Ltd.", currency: "USD", tradeMode: "ACCOUNT_TRADE_MODE_DEMO" }, results: [{ id: "id0abc", ok: true, data: { bid: 1 } }, { id: "bad id!", ok: true }] },
      1_000,
    );
    expect(r).toEqual({ status: 200, text: "id1\tinfo\t\nid2\tprice\tsymbol=XAUUSD" });
    const cmds = calls[0];
    expect(cmds[0][0]).toBe("SET");
    expect(cmds[0][1]).toBe("br:hb:116714995");
    expect(cmds[1]).toEqual(["SADD", "br:logins", "116714995"]);
    expect(cmds[2]).toEqual(["SET", "br:r:id0abc", JSON.stringify({ ok: true, data: { bid: 1 } }), "EX", 120]);
    expect(cmds[3]).toEqual(["LPOP", "br:q:116714995", 50]);
    expect(cmds).toHaveLength(4); // the malformed id is dropped
  });

  it("a terminal not logged in to its broker counts as offline", async () => {
    replies = [1, null];
    await handlePoll({ login: "116714995", hb: { server: "metaquotes-demo", company: "", currency: "", tradeMode: "ACCOUNT_TRADE_MODE_DEMO" } });
    expect(calls[0]).toEqual([["DEL", "br:hb:116714995"], ["LPOP", "br:q:116714995", 50]]);
  });

  it("an idle poll costs one Redis command", async () => {
    replies = [null];
    const r = await handlePoll({ login: "116714995", results: [] });
    expect(r).toEqual({ status: 200, text: "" });
    expect(calls[0]).toEqual([["LPOP", "br:q:116714995", 50]]);
  });
});

describe("online", () => {
  it("needs a recent heartbeat", () => {
    expect(isOnline({ at: 1_000 }, 50_000)).toBe(true);
    expect(isOnline({ at: 1_000 }, 200_000)).toBe(false);
    expect(isOnline({ at: 0 }, 1)).toBe(false);
  });
});

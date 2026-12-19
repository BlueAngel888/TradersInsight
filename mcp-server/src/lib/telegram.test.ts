import { describe, expect, it } from "vitest";
import { signalMessage, telegramConfigured } from "./telegram";

describe("signalMessage", () => {
  it("formats an opening trade with entry, SL, TP and ratio", () => {
    const m = signalMessage({ action: "open", symbol: "XAUUSD", side: "buy", orderType: "limit", volume: 0.1, entryPrice: 3790, stopLoss: 3780, takeProfit: 3820, comment: "B4Rtrail" }, 3790, 2, "https://x.app/semnale")!;
    expect(m).toContain("🟢 BUY XAUUSD · ordin LIMIT");
    expect(m).toContain("SL: 3780.00");
    expect(m).toContain("TP: 3820.00 (1:3.0)");
    expect(m).toContain("B: trend 4H");
    expect(m).toContain("https://x.app/semnale");
    expect(m).not.toContain("0.1"); // no volume: each person sizes their own
  });
  it("never announces test trades", () => {
    expect(signalMessage({ action: "open", symbol: "XAUUSD", side: "sell", orderType: "market", volume: 0.01, stopLoss: 1, comment: "TESTexec" }, 2, 2)).toBeNull();
  });
  it("needs both token and chat", () => {
    expect(telegramConfigured({ TELEGRAM_BOT_TOKEN: "x" })).toBe(false);
    expect(telegramConfigured({ TELEGRAM_BOT_TOKEN: "x", TELEGRAM_CHAT_ID: "@c" })).toBe(true);
  });
});

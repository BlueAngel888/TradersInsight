// Announces the strategies' new trades in Florin's Telegram channel, so other
// people can copy them by hand. Free: a Telegram bot needs no paid plan.
//   TELEGRAM_BOT_TOKEN  token from @BotFather (secret, set in Vercel)
//   TELEGRAM_CHAT_ID    channel, e.g. @numecanal or -100..., where the bot is admin
//   SIGNAL_LOGINS       optional: MT5 logins whose trades are announced
//                       (default: the copytrade account, i.e. demo)
// Test trades (comment TEST...) are never announced. Only opening trades are
// sent; SL/TP hits show on the public /semnale page.

import { strategyOf } from "./copytrade";
import type { TradeIntent } from "./trade";

export const telegramConfigured = (e: Record<string, string | undefined> = process.env) => !!e.TELEGRAM_BOT_TOKEN?.trim() && !!e.TELEGRAM_CHAT_ID?.trim();

const fmt = (v: number | undefined, digits: number) => (v === undefined || !Number.isFinite(v) ? "–" : v.toFixed(digits));

export function signalMessage(t: Extract<TradeIntent, { action: "open" }>, entry: number | undefined, digits: number, publicUrl?: string): string | null {
  const strat = strategyOf(t.comment);
  if (strat.code === "TEST") return null;
  const risk = entry !== undefined && t.stopLoss ? Math.abs(entry - t.stopLoss) : undefined;
  const reward = entry !== undefined && t.takeProfit ? Math.abs(t.takeProfit - entry) : undefined;
  const rr = risk && reward ? ` (1:${(reward / risk).toFixed(1)})` : "";
  const how = t.orderType === "market" ? "la piață" : t.orderType === "limit" ? "ordin LIMIT" : "ordin STOP";
  const lines = [
    `${t.side === "buy" ? "🟢 BUY" : "🔴 SELL"} ${t.symbol} · ${how}`,
    `Intrare: ${fmt(entry, digits)}`,
    `SL: ${fmt(t.stopLoss, digits)}`,
    `TP: ${fmt(t.takeProfit, digits)}${rr}`,
    t.trailing?.length ? "Trailing: SL la break-even la +1R, apoi la 1R în urma prețului." : "",
    `Strategie: ${strat.code === "?" ? "manual" : strat.name}`,
    "",
    "Volumul îl calculezi pentru contul tău (ex. 0.5% risc la SL). Informativ, nu e sfat financiar; tranzacționarea poate duce la pierderi.",
    publicUrl ? `Toate trade-urile: ${publicUrl}` : "",
  ];
  return lines.filter((l, i, a) => l !== "" || (i > 0 && a[i - 1] !== "")).join("\n").trim();
}

export async function sendTelegram(text: string, e: Record<string, string | undefined> = process.env): Promise<boolean> {
  if (!telegramConfigured(e)) return false;
  try {
    const res = await fetch(`https://api.telegram.org/bot${e.TELEGRAM_BOT_TOKEN!.trim()}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: e.TELEGRAM_CHAT_ID!.trim(), text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(8000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

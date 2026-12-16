// The MT5 robot TradersInsightF posts its events here (same BridgeKey as the bridge robot).

import { ConfigError } from "@/lib/config";
import { bridgeKeyOk } from "@/lib/bridge";
import { parseFEvent, pushFEvent } from "@/lib/fevents";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const text = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

export async function POST(req: Request) {
  try {
    if (!bridgeKeyOk(req.headers.get("x-bridge-key"))) return text("ERR cheia robotului e greșită (BridgeKey)", 401);
    let raw: unknown;
    try {
      raw = await req.json();
    } catch {
      return text("ERR JSON invalid", 400);
    }
    const e = parseFEvent(raw);
    if (typeof e === "string") return text(`ERR ${e}`, 400);
    await pushFEvent(e);
    return text("OK");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return text(`ERR ${msg}`, err instanceof ConfigError ? 503 : 500);
  }
}

export const GET = () => text("Traders Insight F: folosește POST din robotul TradersInsightF.");

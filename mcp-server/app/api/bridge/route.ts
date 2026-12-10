// Poll endpoint for the robot (EA) inside MT5. The EA posts its answers and a
// heartbeat, and gets back the requests waiting for it, one per line.
// See src/lib/bridge.ts for the protocol.

import { ConfigError } from "@/lib/config";
import { bridgeKeyOk, handlePoll, type PollBody } from "@/lib/bridge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const text = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

export async function POST(req: Request) {
  try {
    if (!bridgeKeyOk(req.headers.get("x-bridge-key"))) return text("ERR cheia robotului e greșită (BridgeKey)", 401);
    let body: PollBody;
    try {
      body = (await req.json()) as PollBody;
    } catch {
      return text("ERR JSON invalid", 400);
    }
    const r = await handlePoll(body);
    return text(r.text, r.status);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return text(`ERR ${msg}`, e instanceof ConfigError ? 503 : 500);
  }
}

export const GET = () => text("Traders Insight bridge: folosește POST din robotul MT5.");

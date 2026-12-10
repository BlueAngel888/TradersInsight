// Minimal Upstash Redis REST client (no extra dependency). Vercel's
// Marketplace "Upstash for Redis" sets KV_REST_API_URL / KV_REST_API_TOKEN;
// a database made directly at upstash.com gives UPSTASH_REDIS_REST_URL / _TOKEN.

import { ConfigError } from "./config";

type Cmd = (string | number)[];

export function redisConfig(source: Record<string, string | undefined> = process.env) {
  const url = (source.KV_REST_API_URL || source.UPSTASH_REDIS_REST_URL || "").trim().replace(/\/+$/, "");
  const token = (source.KV_REST_API_TOKEN || source.UPSTASH_REDIS_REST_TOKEN || "").trim();
  return url && token ? { url, token } : null;
}

export const redisReady = () => redisConfig() !== null;

function requireRedis() {
  const c = redisConfig();
  if (!c) throw new ConfigError("Lipsește baza Redis pentru robotul MT5 (Vercel → Storage → Upstash for Redis → Connect to project).");
  return c;
}

/** Runs several commands in one HTTP request; returns their results in order. */
export async function pipeline(cmds: Cmd[]): Promise<unknown[]> {
  if (!cmds.length) return [];
  const { url, token } = requireRedis();
  const res = await fetch(`${url}/pipeline`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(cmds.map((c) => c.map(String))),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Redis ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const out = (await res.json()) as { result?: unknown; error?: string }[];
  return out.map((r) => {
    if (r.error) throw new Error(`Redis: ${r.error}`);
    return r.result;
  });
}

export const redis = async (...cmd: Cmd) => (await pipeline([cmd]))[0];

// Events from the MT5 robot TradersInsightF (strategy F-lite running
// continuously on the Mac): status snapshots, virtual/real trade opens and
// closes. Kept in Redis as a capped list, newest first.

import { pipeline } from "./redis";

export const F_EVENTS_KEY = "f:events";
export const F_EVENTS_MAX = 2000;

export interface FEvent {
  at: string; // ISO UTC, set by the server on arrival
  type: string; // status | open | close | error | start
  [k: string]: unknown;
}

const ALLOWED_TYPES = new Set(["status", "open", "close", "error", "start", "skip", "orig"]);

/** Validates and normalises an event posted by the robot. */
export function parseFEvent(raw: unknown, now = new Date()): FEvent | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "evenimentul trebuie să fie un obiect JSON";
  const r = raw as Record<string, unknown>;
  const type = typeof r.type === "string" ? r.type : "";
  if (!ALLOWED_TYPES.has(type)) return `tip necunoscut: ${type || "(lipsă)"}`;
  const text = JSON.stringify(r);
  if (text.length > 4000) return "eveniment prea mare";
  return { ...r, type, at: now.toISOString() };
}

export async function pushFEvent(e: FEvent): Promise<void> {
  await pipeline([
    ["LPUSH", F_EVENTS_KEY, JSON.stringify(e)],
    ["LTRIM", F_EVENTS_KEY, 0, F_EVENTS_MAX - 1],
  ]);
}

/** Newest first; `since` (ISO) keeps only events that arrived after it. */
export async function readFEvents(limit: number, since?: string): Promise<FEvent[]> {
  const [rows] = await pipeline([["LRANGE", F_EVENTS_KEY, 0, Math.max(0, limit - 1)]]);
  const list = (Array.isArray(rows) ? rows : []).map((s) => {
    try {
      return JSON.parse(String(s)) as FEvent;
    } catch {
      return null;
    }
  });
  return list.filter((e): e is FEvent => !!e && (!since || e.at > since));
}

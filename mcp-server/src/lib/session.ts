// Login for the web pages (analysis + copytrade): the same MCP_PASSWORD,
// kept as a signed httpOnly cookie for 30 days. Nothing is stored.

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { signingKey } from "./config";
import { sign, verify } from "./tokens";

export const SESSION_COOKIE = "ti_session";
export const SESSION_TTL_S = 30 * 24 * 60 * 60;

export const issueSession = (now = Date.now()) => sign({ typ: "ui", exp: now + SESSION_TTL_S * 1000 }, signingKey());

export async function loggedIn(): Promise<boolean> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return false;
  try {
    return verify(token, signingKey(), "ui") !== null;
  } catch {
    return false;
  }
}

/** Use at the top of every protected page. */
export async function requireLogin(next: string) {
  if (!(await loggedIn())) redirect(`/login?next=${encodeURIComponent(next)}`);
}

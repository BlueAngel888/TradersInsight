import { ConfigError } from "@/lib/config";
import { checkPassword } from "@/lib/oauth";
import { SESSION_COOKIE, SESSION_TTL_S, issueSession } from "@/lib/session";

export const dynamic = "force-dynamic";

// Only same-site relative paths, so the form can't be used as an open redirect.
const safeNext = (v: unknown) => (typeof v === "string" && /^\/(?!\/)[\w\-/%.?=&]*$/.test(v) ? v : "/copytrade");

export async function POST(req: Request) {
  const form = await req.formData();
  const next = safeNext(form.get("next"));
  const back = (err: string) => new Response(null, { status: 303, headers: { location: `/login?err=${err}&next=${encodeURIComponent(next)}` } });
  try {
    if (!checkPassword(String(form.get("password") ?? ""))) {
      await new Promise((r) => setTimeout(r, 800)); // slows down guessing
      return back("parola");
    }
    const res = new Response(null, { status: 303, headers: { location: next } });
    res.headers.append("set-cookie", `${SESSION_COOKIE}=${issueSession()}; Path=/; Max-Age=${SESSION_TTL_S}; HttpOnly; Secure; SameSite=Lax`);
    return res;
  } catch (e) {
    if (e instanceof ConfigError) return back("config");
    throw e;
  }
}

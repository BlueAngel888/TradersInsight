import { SESSION_COOKIE } from "@/lib/session";

export async function POST() {
  const res = new Response(null, { status: 303, headers: { location: "/login" } });
  res.headers.append("set-cookie", `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
  return res;
}

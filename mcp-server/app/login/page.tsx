export const dynamic = "force-dynamic";

const ERRORS: Record<string, string> = {
  parola: "Parolă greșită.",
  config: "Serverul nu are MCP_PASSWORD setat în Vercel.",
};

export default async function Login({ searchParams }: { searchParams: Promise<{ next?: string; err?: string }> }) {
  const { next, err } = await searchParams;
  return (
    <main className="login">
      <div className="brand big">
        Traders<span>Insight</span>
      </div>
      <form method="post" action="/api/ui/login" className="card">
        <p className="muted">Intră cu aceeași parolă pe care o folosești la conectorul Claude (MCP_PASSWORD).</p>
        <input type="hidden" name="next" value={next ?? "/copytrade"} />
        <input type="password" name="password" placeholder="Parola" autoComplete="current-password" required autoFocus />
        {err && <p className="neg">{ERRORS[err] ?? "Nu am putut intra."}</p>}
        <button type="submit">Intră</button>
      </form>
    </main>
  );
}

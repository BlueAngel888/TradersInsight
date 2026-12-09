import Link from "next/link";
import { fmtPrice, guessDigits, sign, TREND_RO } from "@/components/format";
import { loadOverview, type OverviewRow } from "@/lib/dashboard";
import { requireLogin } from "@/lib/session";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function Trend({ t }: { t: string }) {
  return <span className={`badge ${t}`}>{TREND_RO[t] ?? t}</span>;
}

function Group({ title, rows }: { title: string; rows: OverviewRow[] }) {
  if (!rows.length) return null;
  return (
    <>
      <h2>{title}</h2>
      <div className="card scroll" style={{ padding: 0 }}>
        <table>
          <thead>
            <tr>
              <th>Simbol</th>
              <th className="num">Preț</th>
              <th className="num">24h</th>
              <th>4H</th>
              <th>1H</th>
              <th className="num hide-sm">RSI 1H</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.symbol}>
                <td>
                  <Link href={`/analiza/${r.symbol}`}>
                    <b>{r.symbol}</b>
                  </Link>{" "}
                  {r.aligned && <span className={`badge ${r.aligned}`}>aliniat</span>}
                </td>
                {r.error ? (
                  <td colSpan={5} className="muted small">
                    indisponibil: {r.error.slice(0, 80)}
                  </td>
                ) : (
                  <>
                    <td className="num mono">{fmtPrice(r.price, guessDigits(r.symbol, r.price ?? undefined))}</td>
                    <td className={`num mono ${sign(r.change24h)}`}>{r.change24h === null ? "–" : `${r.change24h > 0 ? "+" : ""}${r.change24h.toFixed(2)}%`}</td>
                    <td>
                      <Trend t={r.trend4h} />
                    </td>
                    <td>
                      <Trend t={r.trend1h} />
                    </td>
                    <td className="num mono hide-sm">{r.rsi1h === null ? "–" : r.rsi1h.toFixed(0)}</td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

export default async function Analiza() {
  await requireLogin("/analiza");
  let rows: OverviewRow[];
  try {
    rows = await loadOverview();
  } catch (e) {
    return (
      <main>
        <h1>Analiză</h1>
        <div className="note">Nu am putut citi piața: {e instanceof Error ? e.message : String(e)}</div>
      </main>
    );
  }
  const by = (g: string) => rows.filter((r) => r.group === g);
  return (
    <main>
      <h1>Analiză</h1>
      <div className="muted small">
        Simbolurile pe care rulează strategiile, cu prețuri de la broker (MT5 demo). Trendul e structura SMC (BOS/CHoCH); „aliniat” = 4H și 1H în aceeași direcție, prima
        condiție a strategiilor. Apasă pe un simbol pentru grafic și analiza completă.
      </div>
      <Group title="Metale" rows={by("Metale")} />
      <Group title="Forex" rows={by("Forex")} />
      <Group title="Acțiuni" rows={by("Acțiuni")} />
      <p className="muted small" style={{ marginTop: 20 }}>
        Analiză generată automat, informativă, nu sfat financiar.
      </p>
    </main>
  );
}

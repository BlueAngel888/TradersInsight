import { notFound } from "next/navigation";
import { AutoRefresh } from "@/components/AutoRefresh";
import { LocalTime } from "@/components/LocalTime";
import { fmtPrice, fmtR, guessDigits, sign } from "@/components/format";
import { loadCopytrade } from "@/lib/dashboard";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
export const metadata = { title: "TradersInsight · Semnale", robots: { index: false } };

// Public, read-only view of the strategies' trades for people who copy them by
// hand. No balance, no money amounts, no login. Off unless PUBLIC_SIGNALS=on.

const SIDE = { buy: "BUY", sell: "SELL" };

function KV({ k, v, cls = "" }: { k: string; v: string; cls?: string }) {
  return (
    <div>
      <div className="k">{k}</div>
      <div className={`v ${cls}`}>{v}</div>
    </div>
  );
}

export default async function Semnale() {
  if (process.env.PUBLIC_SIGNALS !== "on") notFound();
  let data;
  try {
    data = await loadCopytrade(30);
  } catch {
    return (
      <main>
        <h1>Semnale</h1>
        <div className="empty">Datele nu sunt disponibile acum. Încearcă din nou în câteva minute.</div>
      </main>
    );
  }
  const real = <T extends { strategy: { code: string } }>(x: T[]) => x.filter((t) => t.strategy.code !== "TEST");
  const open = real(data.open);
  const pending = real(data.pending);
  const closed = real(data.closed);
  return (
    <>
      <header className="top">
        <div className="inner">
          <span className="brand">
            Traders<span>Insight</span>
          </span>
          <span className="muted small">Semnale</span>
        </div>
      </header>
      <main>
        <h1>Trade-urile strategiilor</h1>
        <div className="muted small">
          Intrare, stop loss și take profit pentru fiecare trade. Volumul îl alegi tu pentru contul tău. Rezultatele sunt în R (1R = distanța până la stop loss).
        </div>
        <div style={{ marginTop: 4 }}>
          <AutoRefresh seconds={60} updatedAt={data.updatedAt} />
        </div>

        <h2>Deschise acum ({open.length})</h2>
        {open.length ? (
          <div className="grid">
            {open.map((t) => {
              const d = guessDigits(t.symbol, t.entry);
              return (
                <div key={t.id} className="card trade">
                  <div className="head">
                    <span className="sym">{t.symbol}</span>
                    <span className={`badge ${t.side}`}>{SIDE[t.side]}</span>
                    <span className={`pl ${sign(t.r)}`}>{fmtR(t.r)}</span>
                  </div>
                  <div className="kv">
                    <KV k="Intrare" v={fmtPrice(t.entry, d)} />
                    <KV k="Stop loss" v={fmtPrice(t.stopLoss, d)} />
                    <KV k="Take profit" v={fmtPrice(t.takeProfit, d)} />
                  </div>
                  <div className="foot">
                    <span className="badge strat">{t.strategy.code === "?" ? "manual" : t.strategy.name}</span>
                    <span>
                      <LocalTime iso={t.openedAt} />
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="empty">Niciun trade deschis acum.</div>
        )}

        {pending.length > 0 && (
          <>
            <h2>Ordine în așteptare ({pending.length})</h2>
            <div className="grid">
              {pending.map((o) => {
                const d = guessDigits(o.symbol, o.entry);
                return (
                  <div key={o.id} className="card trade">
                    <div className="head">
                      <span className="sym">{o.symbol}</span>
                      <span className={`badge ${o.side}`}>
                        {SIDE[o.side]} {o.kind.toUpperCase()}
                      </span>
                    </div>
                    <div className="kv">
                      <KV k="Intrare" v={fmtPrice(o.entry, d)} />
                      <KV k="Stop loss" v={fmtPrice(o.stopLoss, d)} />
                      <KV k="Take profit" v={fmtPrice(o.takeProfit, d)} />
                    </div>
                    <div className="foot">
                      <span className="badge strat">{o.strategy.code === "?" ? "manual" : o.strategy.name}</span>
                      <span>
                        <LocalTime iso={o.placedAt} />
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}

        <h2>Închise în ultimele 30 de zile ({closed.length})</h2>
        {closed.length ? (
          <div className="grid">
            {closed.map((t) => {
              const d = guessDigits(t.symbol, t.exit);
              return (
                <div key={t.positionId} className="card trade">
                  <div className="head">
                    <span className="sym">{t.symbol}</span>
                    <span className={`badge ${t.side}`}>{SIDE[t.side]}</span>
                    <span className={`pl ${sign(t.r ?? t.net)}`}>{t.r !== null ? fmtR(t.r) : t.net > 0 ? "câștig" : "pierdere"}</span>
                  </div>
                  <div className="kv">
                    <KV k="Intrare" v={fmtPrice(t.entry, d)} />
                    <KV k={`Ieșire (${t.exitReason})`} v={fmtPrice(t.exit, d)} />
                    <KV k="Stop loss" v={fmtPrice(t.stopLoss, d)} />
                  </div>
                  <div className="foot">
                    <span className="badge strat">{t.strategy.code === "?" ? "manual" : t.strategy.name}</span>
                    <span>
                      <LocalTime iso={t.closedAt} />
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="empty">Încă niciun trade închis.</div>
        )}

        <p className="muted small" style={{ marginTop: 20 }}>
          Trade-urile sunt luate automat de strategii pe un cont demo, în test. Informațiile sunt doar informative și nu sunt sfat financiar sau recomandare personală.
          Tranzacționarea cu efect de levier poate duce la pierderea întregului capital. Rezultatele trecute nu garantează rezultate viitoare.
        </p>
      </main>
    </>
  );
}

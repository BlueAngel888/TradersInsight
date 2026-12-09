import Link from "next/link";
import { AutoRefresh } from "@/components/AutoRefresh";
import { LocalTime } from "@/components/LocalTime";
import { fmtMoney, fmtPrice, fmtR, guessDigits, sign } from "@/components/format";
import type { ClosedTrade, OpenTrade, PendingOrder } from "@/lib/copytrade";
import { loadCopytrade } from "@/lib/dashboard";
import { requireLogin } from "@/lib/session";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const SIDE_RO = { buy: "BUY", sell: "SELL" };

function Strat({ code, name }: { code: string; name: string }) {
  return (
    <span className={`badge ${code === "?" || code === "TEST" ? "" : "strat"}`} title={name}>
      {code === "?" ? "manual / fără etichetă" : name}
    </span>
  );
}

function KV({ k, v }: { k: string; v: string }) {
  return (
    <div>
      <div className="k">{k}</div>
      <div className="v">{v}</div>
    </div>
  );
}

function OpenCard({ t, currency }: { t: OpenTrade; currency: string }) {
  const d = guessDigits(t.symbol, t.entry);
  return (
    <div className="card trade">
      <div className="head">
        <Link href={`/analiza/${t.symbol}`} className="sym">
          {t.symbol}
        </Link>
        <span className={`badge ${t.side}`}>{SIDE_RO[t.side]}</span>
        <span className={`pl ${sign(t.profit)}`}>{fmtMoney(t.profit, currency)}</span>
      </div>
      <div className="kv">
        <KV k="Intrare" v={fmtPrice(t.entry, d)} />
        <KV k="Acum" v={fmtPrice(t.current, d)} />
        <KV k="Volum" v={String(t.volume)} />
        <KV k="Stop loss" v={fmtPrice(t.stopLoss, d)} />
        <KV k="Take profit" v={fmtPrice(t.takeProfit, d)} />
        <KV k="R acum" v={fmtR(t.r)} />
      </div>
      <div className="foot">
        <Strat {...t.strategy} />
        <span>
          deschis <LocalTime iso={t.openedAt} />
        </span>
      </div>
    </div>
  );
}

function PendingCard({ o }: { o: PendingOrder }) {
  const d = guessDigits(o.symbol, o.entry);
  return (
    <div className="card trade">
      <div className="head">
        <Link href={`/analiza/${o.symbol}`} className="sym">
          {o.symbol}
        </Link>
        <span className={`badge ${o.side}`}>
          {SIDE_RO[o.side]} {o.kind.toUpperCase()}
        </span>
        <span className="pl muted">în așteptare</span>
      </div>
      <div className="kv">
        <KV k="Intrare" v={fmtPrice(o.entry, d)} />
        <KV k="Stop loss" v={fmtPrice(o.stopLoss, d)} />
        <KV k="Take profit" v={fmtPrice(o.takeProfit, d)} />
      </div>
      <div className="foot">
        <Strat {...o.strategy} />
        <span>
          pus <LocalTime iso={o.placedAt} /> · volum {o.volume ?? "–"}
        </span>
      </div>
    </div>
  );
}

function ClosedCard({ t, currency }: { t: ClosedTrade; currency: string }) {
  const d = guessDigits(t.symbol, t.exit);
  return (
    <div className="card trade">
      <div className="head">
        <Link href={`/analiza/${t.symbol}`} className="sym">
          {t.symbol}
        </Link>
        <span className={`badge ${t.side}`}>{SIDE_RO[t.side]}</span>
        <span className={`pl ${sign(t.net)}`}>{fmtMoney(t.net, currency)}</span>
      </div>
      <div className="kv">
        <KV k="Intrare" v={fmtPrice(t.entry, d)} />
        <KV k={`Ieșire (${t.exitReason})`} v={fmtPrice(t.exit, d)} />
        <KV k="R" v={fmtR(t.r)} />
        <KV k="Stop loss" v={fmtPrice(t.stopLoss, d)} />
        <KV k="Take profit" v={fmtPrice(t.takeProfit, d)} />
        <KV k="Volum" v={String(t.volume)} />
      </div>
      <div className="foot">
        <Strat {...t.strategy} />
        <span>
          închis <LocalTime iso={t.closedAt} />
        </span>
      </div>
    </div>
  );
}

function ClosedTable({ trades, currency }: { trades: ClosedTrade[]; currency: string }) {
  return (
    <>
    <div className="grid only-sm">
      {trades.map((t) => (
        <ClosedCard key={t.positionId} t={t} currency={currency} />
      ))}
    </div>
    <div className="card scroll hide-sm" style={{ padding: 0 }}>
      <table>
        <thead>
          <tr>
            <th>Închis</th>
            <th>Simbol</th>
            <th>Dir.</th>
            <th className="num">Intrare</th>
            <th className="num">Ieșire</th>
            <th className="num">SL</th>
            <th className="num">TP</th>
            <th className="num">R</th>
            <th className="num">Profit</th>
            <th>Strategie</th>
          </tr>
        </thead>
        <tbody>
          {trades.map((t) => {
            const d = guessDigits(t.symbol, t.exit);
            return (
              <tr key={t.positionId}>
                <td>
                  <LocalTime iso={t.closedAt} />
                </td>
                <td>
                  <Link href={`/analiza/${t.symbol}`}>{t.symbol}</Link>
                </td>
                <td>
                  <span className={`badge ${t.side}`}>{SIDE_RO[t.side]}</span>
                </td>
                <td className="num mono">{fmtPrice(t.entry, d)}</td>
                <td className="num mono">
                  {fmtPrice(t.exit, d)} <span className="muted small">{t.exitReason}</span>
                </td>
                <td className="num mono">{fmtPrice(t.stopLoss, d)}</td>
                <td className="num mono">{fmtPrice(t.takeProfit, d)}</td>
                <td className={`num mono ${sign(t.r)}`}>{fmtR(t.r)}</td>
                <td className={`num mono ${sign(t.net)}`}>{fmtMoney(t.net, currency)}</td>
                <td>
                  <Strat {...t.strategy} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
    </>
  );
}

export default async function Copytrade() {
  await requireLogin("/copytrade");
  let data;
  try {
    data = await loadCopytrade(30);
  } catch (e) {
    return (
      <main>
        <h1>Copytrade</h1>
        <div className="note">Nu am putut citi contul: {e instanceof Error ? e.message : String(e)}</div>
      </main>
    );
  }
  const { account: a, open, pending, closed, stats, totals } = data;
  const floating = Math.round(open.reduce((s, t) => s + t.profit, 0) * 100) / 100;
  return (
    <main>
      <h1>Copytrade</h1>
      <div className="muted small">
        Trade-urile luate automat de strategii pe contul demo {a.name} · login {a.login} · {a.server}
      </div>
      <div style={{ marginTop: 4 }}>
        <AutoRefresh seconds={30} updatedAt={data.updatedAt} />
      </div>

      <div className="note">
        Doar urmărire: nimic de pe pagina asta nu copiază automat pe contul cash sau FundedNext. Dacă copiezi manual, recalculează volumul pentru contul tău
        (risc 0.5% la SL). Rezultatele de pe demo nu garantează rezultate pe real.
      </div>

      <div className="stats">
        <div className="card stat">
          <div className="label">Sold</div>
          <div className="value mono">{fmtPrice(a.balance, 2)}</div>
        </div>
        <div className="card stat">
          <div className="label">Equity</div>
          <div className="value mono">{fmtPrice(a.equity, 2)}</div>
        </div>
        <div className="card stat">
          <div className="label">Profit flotant</div>
          <div className={`value mono ${sign(floating)}`}>{fmtMoney(floating, a.currency)}</div>
        </div>
        <div className="card stat">
          <div className="label">Închise în {totals.days} zile</div>
          <div className={`value mono ${sign(totals.net)}`}>{fmtMoney(totals.net, a.currency)}</div>
          <div className="muted small">{totals.trades} trade-uri</div>
        </div>
      </div>

      <h2>Poziții deschise ({open.length})</h2>
      {open.length ? (
        <div className="grid">
          {open.map((t) => (
            <OpenCard key={t.id} t={t} currency={a.currency} />
          ))}
        </div>
      ) : (
        <div className="empty">Nicio poziție deschisă acum. Strategiile scanează în fiecare oră și intră când apare un setup.</div>
      )}

      <h2>Ordine în așteptare ({pending.length})</h2>
      {pending.length ? (
        <div className="grid">
          {pending.map((o) => (
            <PendingCard key={o.id} o={o} />
          ))}
        </div>
      ) : (
        <div className="empty">Niciun ordin limit în așteptare.</div>
      )}

      <h2>Pe strategii ({totals.days} zile)</h2>
      {stats.length ? (
        <div className="card scroll" style={{ padding: 0 }}>
          <table>
            <thead>
              <tr>
                <th>Strategie</th>
                <th className="num">Trade-uri</th>
                <th className="num">Rată câștig</th>
                <th className="num">R mediu</th>
                <th className="num">Profit</th>
              </tr>
            </thead>
            <tbody>
              {stats.map((s) => (
                <tr key={s.code}>
                  <td>{s.code === "?" ? "Manual / fără etichetă" : s.name}</td>
                  <td className="num mono">{s.trades}</td>
                  <td className="num mono">{s.winRate === null ? "–" : `${s.winRate}%`}</td>
                  <td className={`num mono ${sign(s.avgR)}`}>{fmtR(s.avgR)}</td>
                  <td className={`num mono ${sign(s.net)}`}>{fmtMoney(s.net, a.currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="empty">Încă niciun trade închis de strategii (testele de execuție nu se numără).</div>
      )}

      <h2>Istoric ({closed.length})</h2>
      {closed.length ? <ClosedTable trades={closed} currency={a.currency} /> : <div className="empty">Niciun trade închis în ultimele {totals.days} zile.</div>}

      <p className="muted small" style={{ marginTop: 20 }}>
        R = câștigul împărțit la riscul inițial (distanța până la SL-ul de la intrare). Strategia se citește din comentariul ordinului: B = trend 4H + pullback 1H, A = sweep
        London/NY, FL = doji + fib 0.768. Informativ, nu sfat financiar.
      </p>
    </main>
  );
}

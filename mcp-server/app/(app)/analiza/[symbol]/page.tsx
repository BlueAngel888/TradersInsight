import Link from "next/link";
import { LocalTime } from "@/components/LocalTime";
import { IndicatorChart } from "@/components/IndicatorChart";
import { SignalList, SummaryCard } from "@/components/Verdicts";
import { PriceChart, type ChartLine, type ChartMarker } from "@/components/PriceChart";
import { fmtMoney, fmtPrice, sign, TREND_RO } from "@/components/format";
import { STRATEGY } from "@/lib/tools";
import { CHART_TIMEFRAMES, loadSymbol, watchlist } from "@/lib/dashboard";
import type { Timeframe } from "@/lib/metaapi";
import { requireLogin } from "@/lib/session";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const fmtBig = (v: number) => (v >= 1e12 ? `${(v / 1e12).toFixed(2)} mii mld.` : v >= 1e9 ? `${(v / 1e9).toFixed(1)} mld.` : `${(v / 1e6).toFixed(0)} mil.`);

const TF_RO: Record<string, string> = { "5m": "5m", "15m": "15m", "1h": "1H", "4h": "4H", "1d": "1D" };
const ZONE_RO: Record<string, string> = { premium: "Premium (scump)", discount: "Discount (ieftin)", equilibrium: "Echilibru" };

interface SetupInfo {
  status?: string;
  reason?: string;
  direction?: string;
  dojiTime?: string;
  suggestedOrder?: { side: string; entryPrice: number; stopLoss: number; takeProfits: { ratio: number; price: number }[] } | null;
  confluence?: string[];
}

function Row({ k, v, cls = "" }: { k: string; v: React.ReactNode; cls?: string }) {
  return (
    <div>
      <span className="muted">{k}</span>
      <span className={`v ${cls}`}>{v}</span>
    </div>
  );
}

export default async function SymbolPage({ params, searchParams }: { params: Promise<{ symbol: string }>; searchParams: Promise<{ tf?: string }> }) {
  const { symbol: raw } = await params;
  const symbol = decodeURIComponent(raw).toUpperCase();
  const { tf: tfRaw } = await searchParams;
  const tf = (CHART_TIMEFRAMES as string[]).includes(tfRaw ?? "") ? (tfRaw as Timeframe) : "1h";
  await requireLogin(`/analiza/${symbol}?tf=${tf}`);

  let d;
  try {
    d = await loadSymbol(symbol, tf);
  } catch (e) {
    return (
      <main>
        <Link href="/analiza" className="small">
          ← Analiză
        </Link>
        <h1>{symbol}</h1>
        <div className="note">Nu am putut încărca simbolul: {e instanceof Error ? e.message : String(e)}</div>
      </main>
    );
  }

  const digits = d.digits;
  const s = "error" in d.summary ? null : d.summary;
  const lines: ChartLine[] = [];
  if (s) {
    for (const l of s.support) if (l.price) lines.push({ price: l.price, color: "#22c55e", title: `S${"★".repeat(l.strength)}`, dashed: true });
    for (const l of s.resistance) if (l.price) lines.push({ price: l.price, color: "#ef4444", title: `R${"★".repeat(l.strength)}`, dashed: true });
    if (s.volumeProfile?.poc) lines.push({ price: s.volumeProfile.poc, color: "#eab308", title: "POC", dashed: true });
  }
  for (const t of d.open) {
    lines.push({ price: t.entry, color: "#38bdf8", title: `Intrare ${t.strategy.code}` });
    if (t.stopLoss) lines.push({ price: t.stopLoss, color: "#ef4444", title: "SL" });
    if (t.takeProfit) lines.push({ price: t.takeProfit, color: "#22c55e", title: "TP" });
  }
  for (const o of d.pending) if (o.entry) lines.push({ price: o.entry, color: "#a78bfa", title: `Limit ${o.strategy.code}` });

  const markers: ChartMarker[] = d.structure.map((e) => ({
    time: e.time,
    above: e.direction === "bearish",
    color: e.direction === "bullish" ? "#22c55e" : "#ef4444",
    text: e.kind,
  }));

  const setup = d.setup as Record<string, unknown>;
  const ltfSetups = STRATEGY.ltfs.map((ltf) => [ltf, setup[ltf] as SetupInfo | undefined] as const).filter(([, v]) => v);
  const waiting = ltfSetups.find(([, v]) => v?.status === "waiting");
  if (waiting?.[1]?.suggestedOrder) {
    const o = waiting[1].suggestedOrder;
    lines.push({ price: o.entryPrice, color: "#a78bfa", title: `Setup ${waiting[0]}` });
  }

  const others = watchlist().filter((x) => x !== symbol);

  return (
    <main>
      <Link href="/analiza" className="small">
        ← Analiză
      </Link>
      <h1>
        {symbol} <span className="muted small">{d.description}</span>
      </h1>
      <div style={{ display: "flex", gap: 10, alignItems: "baseline", flexWrap: "wrap" }}>
        <span className="mono" style={{ fontSize: 26, fontWeight: 700 }}>
          {fmtPrice(d.price?.bid, digits)}
        </span>
        {d.change24h !== null && (
          <span className={`mono ${sign(d.change24h)}`}>
            {d.change24h > 0 ? "+" : ""}
            {d.change24h.toFixed(2)}% 24h
          </span>
        )}
        {d.price && <span className="muted small">spread {fmtPrice(d.price.ask - d.price.bid, digits)}</span>}
      </div>

      <div className="tabs">
        {CHART_TIMEFRAMES.map((x) => (
          <Link key={x} href={`/analiza/${symbol}?tf=${x}`} className={x === tf ? "on" : ""} replace>
            {TF_RO[x]}
          </Link>
        ))}
      </div>

      <PriceChart candles={d.candles} ema20={d.ema20} ema50={d.ema50} lines={lines} markers={markers} digits={digits} />
      <div className="legend">
        <span>
          <i style={{ background: "#60a5fa" }} />
          EMA 20
        </span>
        <span>
          <i style={{ background: "#f59e0b" }} />
          EMA 50
        </span>
        <span>
          <i style={{ background: "#22c55e" }} />
          Suport
        </span>
        <span>
          <i style={{ background: "#ef4444" }} />
          Rezistență
        </span>
        <span>
          <i style={{ background: "#eab308" }} />
          POC
        </span>
        <span>
          <i style={{ background: "#38bdf8" }} />
          Poziție deschisă
        </span>
        <span>
          <i style={{ background: "#a78bfa" }} />
          Ordin / setup
        </span>
      </div>

      <div className="ind">
        <IndicatorChart title={`RSI (14) · ${TF_RO[tf]}`} lines={[{ data: d.rsi, color: "#38bdf8" }]} levels={[30, 70]} precision={1} />
        <IndicatorChart
          title={`MACD (12, 26, 9) · ${TF_RO[tf]}`}
          lines={[
            { data: d.macd.macd, color: "#38bdf8" },
            { data: d.macd.signal, color: "#f59e0b" },
          ]}
          histogram={d.macd.histogram}
          precision={digits + 1}
        />
      </div>

      <div className="two" style={{ marginTop: 16 }}>
        <div>
          <h2 style={{ margin: "8px 0 0" }}>Analiză tehnică</h2>
          {d.technical ? (
            <>
              <SummaryCard title="Rezumat tehnic (Daily)" s={d.technical.summary} />
              <SignalList signals={d.technical.signals} />
            </>
          ) : (
            <div className="empty">Nu sunt destule lumânări zilnice pentru analiza tehnică.</div>
          )}
        </div>
        <div>
          <h2 style={{ margin: "8px 0 0" }}>Analiză fundamentală</h2>
          <SummaryCard title="Rezumat fundamental" s={d.fundamental.summary} empty="Datele fundamentale nu sunt disponibile acum." />
          {d.fundamental.company && (
            <div className="card small">
              <b>{d.fundamental.company.name ?? symbol}</b>
              {d.fundamental.company.sector && <span className="muted"> · {d.fundamental.company.sector}{d.fundamental.company.industry ? ` / ${d.fundamental.company.industry}` : ""}</span>}
              {d.fundamental.company.marketCap && <div className="muted">Capitalizare {fmtBig(d.fundamental.company.marketCap)} USD · beta {d.fundamental.company.beta?.toFixed(2) ?? "–"}</div>}
              {d.fundamental.company.fiftyTwoWeekLow && d.fundamental.company.fiftyTwoWeekHigh && (
                <div className="muted">
                  Interval 52 săptămâni: {fmtPrice(d.fundamental.company.fiftyTwoWeekLow, 2)} – {fmtPrice(d.fundamental.company.fiftyTwoWeekHigh, 2)}
                </div>
              )}
              {d.fundamental.company.nextEarnings && (
                <div style={{ marginTop: 4 }}>
                  Următoarele rezultate: <b><LocalTime iso={d.fundamental.company.nextEarnings} /></b>
                  {d.fundamental.company.earningsEstimate ? " (estimat)" : ""}. Strategia B nu intră cu 2 zile înainte și după.
                </div>
              )}
            </div>
          )}
          {d.fundamental.companyAnalysis && <SignalList signals={d.fundamental.companyAnalysis.signals} />}
          {d.fundamental.macro.signals.length > 0 && (
            <>
              <div className="muted small" style={{ marginTop: 4 }}>
                Factori de piață care mișcă {symbol}
              </div>
              <SignalList signals={d.fundamental.macro.signals} />
            </>
          )}
          <div className="card">
            <b>Știri importante săptămâna asta</b>
            {d.fundamental.news === null ? (
              <p className="muted small">Calendarul economic nu e disponibil acum.</p>
            ) : d.fundamental.news.length === 0 ? (
              <p className="muted small">Nicio știre cu impact mare pentru {symbol} în zilele rămase.</p>
            ) : (
              <div className="rows" style={{ marginTop: 6 }}>
                {d.fundamental.news.map((n, i) => (
                  <div key={i}>
                    <span>
                      <span className="badge warn">{n.country}</span> {n.title}
                    </span>
                    <span className="v small">
                      <LocalTime iso={n.date} />
                    </span>
                  </div>
                ))}
              </div>
            )}
            <p className="muted small" style={{ marginBottom: 0 }}>Serverul blochează intrările cu 15 minute înainte și după aceste știri.</p>
          </div>
        </div>
      </div>

      {(d.open.length > 0 || d.pending.length > 0) && (
        <>
          <h2>Trade-uri pe {symbol}</h2>
          <div className="card rows">
            {d.open.map((t) => (
              <Row
                key={t.id}
                k={`${t.side.toUpperCase()} ${t.volume} · ${t.strategy.name}`}
                v={`${fmtPrice(t.entry, digits)} → ${fmtMoney(t.profit)}`}
                cls={sign(t.profit)}
              />
            ))}
            {d.pending.map((o) => (
              <Row key={o.id} k={`${o.side.toUpperCase()} ${o.kind} · ${o.strategy.name}`} v={`${fmtPrice(o.entry, digits)} · SL ${fmtPrice(o.stopLoss, digits)}`} />
            ))}
          </div>
        </>
      )}

      <div className="grid" style={{ marginTop: 16 }}>
        <div className="card">
          <h2 style={{ marginTop: 0 }}>Trend și structură (SMC)</h2>
          <div className="rows">
            <Row k="4H" v={<span className={`badge ${d.trend.h4}`}>{TREND_RO[d.trend.h4]}</span>} />
            <Row k="1H" v={<span className={`badge ${d.trend.h1}`}>{TREND_RO[d.trend.h1]}</span>} />
            <Row
              k="4H + 1H aliniat"
              v={d.trend.aligned ? <span className={`badge ${d.trend.aligned}`}>{TREND_RO[d.trend.aligned]}</span> : <span className="badge">Nu</span>}
            />
            {s && (
              <>
                <Row k={`Trend SMC ${TF_RO[tf]}`} v={TREND_RO[s.smcTrend] ?? s.smcTrend} />
                <Row k="Ultima structură" v={s.lastStructure ? `${s.lastStructure.kind} ${TREND_RO[s.lastStructure.direction]} la ${fmtPrice(s.lastStructure.level, digits)}` : "–"} />
                <Row k="Zonă" v={ZONE_RO[s.premiumDiscount] ?? s.premiumDiscount} />
              </>
            )}
          </div>
        </div>

        {s && (
          <div className="card">
            <h2 style={{ marginTop: 0 }}>Indicatori ({TF_RO[tf]})</h2>
            <div className="rows">
              <Row k="EMA" v={s.ema.stack ?? "–"} />
              <Row k="RSI 14" v={s.rsi14 ?? "–"} cls={s.rsi14 !== null && s.rsi14 > 70 ? "neg" : s.rsi14 !== null && s.rsi14 < 30 ? "pos" : ""} />
              <Row k="ATR 14" v={fmtPrice(s.atr14, digits)} />
              <Row k="POC / VAH / VAL" v={s.volumeProfile ? `${fmtPrice(s.volumeProfile.poc, digits)} / ${fmtPrice(s.volumeProfile.vah, digits)} / ${fmtPrice(s.volumeProfile.val, digits)}` : "–"} />
              <Row k="Suporturi" v={s.support.map((l) => fmtPrice(l.price, digits)).join(" · ") || "–"} />
              <Row k="Rezistențe" v={s.resistance.map((l) => fmtPrice(l.price, digits)).join(" · ") || "–"} />
            </div>
          </div>
        )}

        {s && (s.orderBlocks.length > 0 || s.fairValueGaps.length > 0) && (
          <div className="card">
            <h2 style={{ marginTop: 0 }}>Zone SMC ({TF_RO[tf]})</h2>
            <div className="rows">
              {s.orderBlocks.map((z, i) => (
                <Row key={`ob${i}`} k={`Order block ${TREND_RO[z.direction]?.toLowerCase()}`} v={`${fmtPrice(z.bottom, digits)} – ${fmtPrice(z.top, digits)}`} cls={z.direction === "bullish" ? "pos" : "neg"} />
              ))}
              {s.fairValueGaps.map((z, i) => (
                <Row key={`fvg${i}`} k={`FVG ${TREND_RO[z.direction]?.toLowerCase()}`} v={`${fmtPrice(z.bottom, digits)} – ${fmtPrice(z.top, digits)}`} cls={z.direction === "bullish" ? "pos" : "neg"} />
              ))}
            </div>
          </div>
        )}

        <div className="card">
          <h2 style={{ marginTop: 0 }}>Setup strategia ta (doji + fib {STRATEGY.fibLevel})</h2>
          {"error" in setup && setup.error ? (
            <p className="muted">Scanarea a eșuat: {String(setup.error)}</p>
          ) : !ltfSetups.length ? (
            <p className="muted">{String(setup.reason ?? "Niciun setup.")}</p>
          ) : (
            <div className="rows">
              {ltfSetups.map(([ltf, v]) => (
                <div key={ltf} style={{ display: "block" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                    <b>{ltf}</b>
                    <span className={`badge ${v?.status === "waiting" ? "warn" : ""}`}>
                      {v?.status === "waiting" ? "ordin limit posibil" : v?.status === "triggered" ? "atins deja" : v?.status === "invalidated" ? "invalidat" : "nimic"}
                    </span>
                  </div>
                  <div className="muted small">{v?.reason}</div>
                  {v?.suggestedOrder && (
                    <div className="mono small" style={{ marginTop: 4 }}>
                      {v.suggestedOrder.side.toUpperCase()} LIMIT {fmtPrice(v.suggestedOrder.entryPrice, digits)} · SL {fmtPrice(v.suggestedOrder.stopLoss, digits)} · TP{" "}
                      {v.suggestedOrder.takeProfits.map((t) => `${t.ratio}R ${fmtPrice(t.price, digits)}`).join(" / ")}
                    </div>
                  )}
                  {v?.dojiTime && (
                    <div className="muted small">
                      doji <LocalTime iso={v.dojiTime} />
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <h2>Alte simboluri</h2>
      <div className="tabs">
        {others.map((x) => (
          <Link key={x} href={`/analiza/${x}?tf=${tf}`}>
            {x}
          </Link>
        ))}
      </div>

      <p className="muted small" style={{ marginTop: 20 }}>
        Date de la broker (MT5 demo, MetaApi). Analiză generată automat, informativă, nu sfat financiar. Ora: fusul orar al telefonului.
      </p>
    </main>
  );
}

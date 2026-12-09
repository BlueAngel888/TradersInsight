import type { Signal, Summary, Verdict } from "@/analysis/verdicts";

const LABEL: Record<Verdict, string> = { positive: "Pozitiv", negative: "Negativ", neutral: "Neutru" };
const CLS: Record<Verdict, string> = { positive: "bullish", negative: "bearish", neutral: "" };

export function VerdictBadge({ v }: { v: Verdict }) {
  return <span className={`badge ${CLS[v]}`}>{LABEL[v]}</span>;
}

export function SummaryCard({ title, s, empty }: { title: string; s: Summary; empty?: string }) {
  const total = s.positives + s.negatives + s.neutrals;
  return (
    <div className="card">
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center" }}>
        <b>{title}</b>
        {total > 0 && <VerdictBadge v={s.verdict} />}
      </div>
      <p className="muted small" style={{ margin: "6px 0" }}>
        {total === 0
          ? (empty ?? "Nu sunt date suficiente.")
          : s.verdict === "positive"
            ? "Majoritatea semnalelor sunt favorabile creșterii."
            : s.verdict === "negative"
              ? "Majoritatea semnalelor sunt nefavorabile."
              : "Semnalele sunt împărțite: nu există o direcție clară."}
      </p>
      {total > 0 && (
        <div className="small">
          <span className="pos">▲ {s.positives} pozitive</span> · <span className="muted">● {s.neutrals} neutre</span> · <span className="neg">▼ {s.negatives} negative</span>
        </div>
      )}
    </div>
  );
}

export function SignalList({ signals }: { signals: Signal[] }) {
  if (!signals.length) return null;
  return (
    <div className="card signals">
      {signals.map((x) => (
        <div key={x.id} className="signal">
          <div className="sig-head">
            <b>{x.name}</b>
            <VerdictBadge v={x.verdict} />
          </div>
          <div className="mono small">{x.value}</div>
          <div className="small" style={{ marginTop: 4 }}>
            {x.simple}
          </div>
          <div className="muted small" style={{ marginTop: 2 }}>
            {x.detail}
          </div>
        </div>
      ))}
    </div>
  );
}

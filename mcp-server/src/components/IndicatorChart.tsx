"use client";

import { ColorType, LineStyle, createChart, type UTCTimestamp } from "lightweight-charts";
import { useEffect, useRef } from "react";

type Point = { time: number; value: number };

interface Props {
  title: string;
  lines: { data: Point[]; color: string }[];
  histogram?: Point[];
  levels?: number[];
  precision: number;
}

/** Small chart under the price chart: RSI with 30/70 levels, or MACD with its histogram. */
export function IndicatorChart({ title, lines, histogram, levels = [], precision }: Props) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const chart = createChart(el, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: "#0b0f17" }, textColor: "#9ca3af", fontSize: 10 },
      grid: { vertLines: { visible: false }, horzLines: { color: "#151c28" } },
      rightPriceScale: { borderColor: "#1f2937" },
      timeScale: { borderColor: "#1f2937", timeVisible: true, visible: false },
      handleScroll: false,
      handleScale: false,
    });
    const format = { type: "price" as const, precision, minMove: 1 / 10 ** precision };
    const ts = (d: Point[]) => d.map((p) => ({ ...p, time: p.time as UTCTimestamp }));
    if (histogram)
      chart
        .addHistogramSeries({ priceFormat: format, priceLineVisible: false, lastValueVisible: false })
        .setData(histogram.map((p) => ({ time: p.time as UTCTimestamp, value: p.value, color: p.value >= 0 ? "rgba(34,197,94,0.6)" : "rgba(239,68,68,0.6)" })));
    lines.forEach((l, i) => {
      const s = chart.addLineSeries({ color: l.color, lineWidth: 1, priceLineVisible: false, lastValueVisible: i === 0, crosshairMarkerVisible: false, priceFormat: format });
      s.setData(ts(l.data));
      if (i === 0) for (const v of levels) s.createPriceLine({ price: v, color: "#4b5563", lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false, title: "" });
    });
    const n = lines[0]?.data.length ?? 0;
    if (n > 120) chart.timeScale().setVisibleLogicalRange({ from: n - 120, to: n + 3 });
    return () => chart.remove();
  }, [lines, histogram, levels, precision]);
  return (
    <div className="card" style={{ padding: 10 }}>
      <div className="small" style={{ fontWeight: 600, marginBottom: 4 }}>
        {title}
      </div>
      <div ref={box} style={{ height: 130 }} />
    </div>
  );
}

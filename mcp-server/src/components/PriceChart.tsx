"use client";

import { ColorType, CrosshairMode, LineStyle, createChart, type SeriesMarker, type Time, type UTCTimestamp } from "lightweight-charts";
import { useEffect, useRef } from "react";

export interface ChartLine {
  price: number;
  color: string;
  title: string;
  dashed?: boolean;
}

export interface ChartMarker {
  time: number;
  above: boolean;
  color: string;
  text: string;
}

interface Props {
  candles: { time: number; open: number; high: number; low: number; close: number }[];
  ema20: { time: number; value: number }[];
  ema50: { time: number; value: number }[];
  lines: ChartLine[];
  markers: ChartMarker[];
  digits: number;
}

export function PriceChart({ candles, ema20, ema50, lines, markers, digits }: Props) {
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const chart = createChart(el, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: "#0b0f17" }, textColor: "#9ca3af", fontSize: 11 },
      grid: { vertLines: { color: "#151c28" }, horzLines: { color: "#151c28" } },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: "#1f2937" },
      timeScale: { borderColor: "#1f2937", timeVisible: true, secondsVisible: false },
      localization: { priceFormatter: (p: number) => p.toFixed(digits) },
    });
    const format = { type: "price" as const, precision: digits, minMove: 1 / 10 ** digits };
    const series = chart.addCandlestickSeries({
      upColor: "#22c55e",
      downColor: "#ef4444",
      borderVisible: false,
      wickUpColor: "#22c55e",
      wickDownColor: "#ef4444",
      priceFormat: format,
    });
    series.setData(candles.map((c) => ({ ...c, time: c.time as UTCTimestamp })));
    const line = (color: string, data: { time: number; value: number }[]) =>
      chart
        .addLineSeries({ color, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, priceFormat: format })
        .setData(data.map((p) => ({ ...p, time: p.time as UTCTimestamp })));
    line("#60a5fa", ema20);
    line("#f59e0b", ema50);
    for (const l of lines)
      series.createPriceLine({ price: l.price, color: l.color, title: l.title, lineWidth: 1, lineStyle: l.dashed ? LineStyle.Dashed : LineStyle.Solid, axisLabelVisible: true });
    const m: SeriesMarker<Time>[] = [...markers]
      .sort((a, b) => a.time - b.time)
      .map((x) => ({ time: x.time as UTCTimestamp, position: x.above ? "aboveBar" : "belowBar", color: x.color, shape: x.above ? "arrowDown" : "arrowUp", text: x.text }));
    series.setMarkers(m);
    // Show the last ~120 bars: readable on a phone, scroll back for more.
    if (candles.length > 120) chart.timeScale().setVisibleLogicalRange({ from: candles.length - 120, to: candles.length + 3 });
    else chart.timeScale().fitContent();
    return () => chart.remove();
  }, [candles, ema20, ema50, lines, markers, digits]);

  return <div ref={box} className="chart" />;
}

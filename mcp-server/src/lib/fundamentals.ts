// Fundamental data the broker doesn't have: company figures for stocks and
// intermarket drivers (DXY, US yields, oil, VIX, S&P 500) for metals and forex.
// Source: Yahoo Finance (free, unofficial, no key). Every call can fail; the
// page then shows what it has. Cached in memory for 15 minutes.

import YahooFinance from "yahoo-finance2";
import { DRIVERS, type DriverId, type DriverQuote, type Fundamentals } from "../analysis/verdicts";

const yf = new YahooFinance({ suppressNotices: ["yahooSurvey", "ripHistorical"] });

const TTL = 15 * 60_000;
const memo = new Map<string, { at: number; value: Promise<unknown> }>();
function cached<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.value as Promise<T>;
  const value = fn().catch((e) => {
    memo.delete(key);
    throw e;
  });
  memo.set(key, { at: Date.now(), value });
  return value;
}

const timeout = <T>(p: Promise<T>, ms = 8000) => Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("Yahoo nu a răspuns la timp")), ms))]);

export function stockFundamentals(symbol: string): Promise<Fundamentals> {
  return cached(`fund:${symbol}`, async () => {
    const r = await timeout(
      yf.quoteSummary(symbol, { modules: ["price", "summaryDetail", "financialData", "defaultKeyStatistics", "assetProfile", "calendarEvents"] }),
    );
    const sd = r.summaryDetail;
    const fd = r.financialData;
    const ks = r.defaultKeyStatistics;
    const next = r.calendarEvents?.earnings?.earningsDate?.find((d) => new Date(d).getTime() > Date.now() - 86_400_000);
    return {
      name: r.price?.longName ?? r.price?.shortName ?? undefined,
      sector: r.assetProfile?.sector,
      industry: r.assetProfile?.industry,
      marketCap: sd?.marketCap,
      trailingPE: sd?.trailingPE,
      forwardPE: sd?.forwardPE ?? ks?.forwardPE,
      revenueGrowth: fd?.revenueGrowth,
      earningsGrowth: fd?.earningsGrowth,
      profitMargin: fd?.profitMargins ?? ks?.profitMargins,
      operatingMargin: fd?.operatingMargins,
      returnOnEquity: fd?.returnOnEquity,
      debtToEquity: fd?.debtToEquity,
      currentRatio: fd?.currentRatio,
      dividendYield: sd?.dividendYield,
      beta: sd?.beta,
      fiftyTwoWeekHigh: sd?.fiftyTwoWeekHigh,
      fiftyTwoWeekLow: sd?.fiftyTwoWeekLow,
      recommendation: fd?.recommendationKey,
      targetPrice: fd?.targetMeanPrice,
      analysts: fd?.numberOfAnalystOpinions,
      nextEarnings: next ? new Date(next).toISOString() : undefined,
      earningsEstimate: r.calendarEvents?.earnings?.isEarningsDateEstimate,
    } satisfies Fundamentals;
  });
}

async function dailyCloses(ticker: string): Promise<{ time: number; close: number }[]> {
  const res = await timeout(yf.chart(ticker, { period1: new Date(Date.now() - 60 * 86_400_000), interval: "1d" }));
  return res.quotes.filter((q) => q.close != null).map((q) => ({ time: new Date(q.date).getTime(), close: q.close as number }));
}

/** Change over ~n calendar days: relative, or absolute (in points) for yields. */
export function changeSince(series: { time: number; close: number }[], days: number, absolute = false): number | null {
  if (series.length < 2) return null;
  const last = series[series.length - 1];
  const cutoff = last.time - days * 86_400_000;
  const past = [...series].reverse().find((p) => p.time <= cutoff);
  if (!past || !past.close) return null;
  return absolute ? last.close - past.close : last.close / past.close - 1;
}

export function macroDrivers(ids: DriverId[]): Promise<DriverQuote[]> {
  const key = `macro:${[...ids].sort().join(",")}`;
  return cached(key, async () => {
    const out = await Promise.all(
      ids.map(async (id): Promise<DriverQuote | null> => {
        try {
          let series: { time: number; close: number }[];
          if (id === "goldSilver") {
            const [g, s] = await Promise.all([dailyCloses("GC=F"), dailyCloses("SI=F")]);
            const silver = new Map(s.map((p) => [new Date(p.time).toISOString().slice(0, 10), p.close]));
            series = g.flatMap((p) => {
              const sv = silver.get(new Date(p.time).toISOString().slice(0, 10));
              return sv ? [{ time: p.time, close: p.close / sv }] : [];
            });
          } else series = await dailyCloses(DRIVERS[id].yahoo);
          if (!series.length) return null;
          const abs = !!DRIVERS[id].absolute;
          return { id, value: series[series.length - 1].close, change1w: changeSince(series, 7, abs), change1m: changeSince(series, 30, abs) };
        } catch {
          return null;
        }
      }),
    );
    return out.filter((x): x is DriverQuote => x !== null);
  });
}

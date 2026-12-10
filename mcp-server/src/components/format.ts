export function fmtPrice(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "–";
  return v.toLocaleString("ro-RO", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** Digits for display when the symbol spec is not at hand. */
export function guessDigits(symbol: string, price?: number): number {
  if (/JPY/.test(symbol)) return 3;
  if (/^[A-Z]{6}$/.test(symbol) && !/^X(AU|AG)/.test(symbol)) return 5;
  if (/^XAG/.test(symbol)) return 3;
  return price !== undefined && price < 10 ? 4 : 2;
}

export const fmtMoney = (v: number, currency = "USD") =>
  `${v > 0 ? "+" : ""}${v.toLocaleString("ro-RO", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;

export const fmtR = (r: number | null | undefined) => (r === null || r === undefined ? "–" : `${r > 0 ? "+" : ""}${r.toFixed(2)}R`);

export const sign = (v: number | null | undefined) => (v === null || v === undefined ? "" : v > 0 ? "pos" : v < 0 ? "neg" : "");

export const TREND_RO: Record<string, string> = { bullish: "Urcare", bearish: "Coborâre", neutral: "Neutru" };

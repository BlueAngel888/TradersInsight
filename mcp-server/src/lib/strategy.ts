// Florin's trading rules, combined with Andrew NFX's (Andrei Neagu) risk and
// session rules. Pure checks for new trades; the MCP layer passes in the time,
// the economic calendar and, on prop accounts, today's numbers.
//
//   Setup (Florin): 4H + 1H trend agree → doji that swept liquidity on 5/10/15m
//                   → big move → limit at Fibonacci 0.768, SL beyond the doji.
//   Exits:          two halves, TP1 at 1:2 and TP2 at 1:3; after TP1 the stop
//                   of the second half goes to break-even. Minimum 1:1.8 (NFX).
//   Risk (NFX):     max 0.5% per trade, stop for the day at -1% of the account.
//   Session (NFX):  new trades only 08:30–11:30 New York time.
//   News (NFX):     no new trade 15 min before / after a high-impact release
//                   for the symbol's currencies.
//
// Env:
//   STRATEGY_RULES          "off" turns these checks off (default on).
//   STRATEGY_SESSION        "HH:MM-HH:MM" New York time, or "off" (default 08:30-11:30).
//   DAILY_STOP_PERCENT      Personal daily stop, % of account size (default 1, 0 = off).

export const STRATEGY_TIMEZONE = "America/New_York";
export const MIN_REWARD_RATIO = 1.8;
export const NEWS_BLACKOUT_MINUTES = 15;
export const DEFAULT_RISK_PERCENT = 0.5;

export interface StrategyConfig {
  enabled: boolean;
  session: { from: number; to: number } | null; // minutes after midnight, New York
  dailyStopPercent: number;
}

const minutes = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};

export function strategyConfig(source: Record<string, string | undefined> = process.env): StrategyConfig {
  const enabled = (source.STRATEGY_RULES ?? "on").trim().toLowerCase() !== "off";
  const raw = (source.STRATEGY_SESSION ?? "08:30-11:30").trim().toLowerCase();
  const match = /^(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})$/.exec(raw);
  const session = raw === "off" || !match ? null : { from: minutes(match[1]), to: minutes(match[2]) };
  const stop = Number(source.DAILY_STOP_PERCENT ?? "1");
  return { enabled, session, dailyStopPercent: Number.isFinite(stop) && stop > 0 ? stop : 0 };
}

/** Minutes after midnight in New York for `now`. */
export function newYorkMinutes(now: Date): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: STRATEGY_TIMEZONE, hourCycle: "h23", hour: "2-digit", minute: "2-digit" })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return +parts.hour * 60 + +parts.minute;
}

const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

export function sessionLabel(c: StrategyConfig): string {
  return c.session ? `${hhmm(c.session.from)}–${hhmm(c.session.to)} ora New York` : "oricând";
}

export function inSession(c: StrategyConfig, now: Date): boolean {
  if (!c.session) return true;
  const m = newYorkMinutes(now);
  return m >= c.session.from && m < c.session.to;
}

export interface CalendarEvent {
  title: string;
  country: string; // currency code, e.g. "USD"
  date: string; // ISO with offset
  impact: string; // "High" | "Medium" | "Low" | "Holiday"
}

/** Currencies a symbol moves with: XAUUSD → USD, EURUSD → EUR + USD. Metals and suffixes are handled. */
export function symbolCurrencies(symbol: string): string[] {
  const s = symbol.toUpperCase().replace(/[^A-Z]/g, "").slice(0, 6);
  const out = [s.slice(0, 3), s.slice(3, 6)].filter((c) => c.length === 3 && !["XAU", "XAG", "XPT", "XPD"].includes(c));
  return out.length ? [...new Set(out)] : ["USD"];
}

/** High-impact releases for the symbol within ±NEWS_BLACKOUT_MINUTES of `now`. */
export function newsBlackout(events: CalendarEvent[], symbol: string, now: Date): CalendarEvent[] {
  const ccys = symbolCurrencies(symbol);
  const window = NEWS_BLACKOUT_MINUTES * 60_000;
  return events.filter((e) => e.impact === "High" && ccys.includes(e.country) && Math.abs(new Date(e.date).getTime() - now.getTime()) <= window);
}

/** Next high-impact releases for the symbol (for analysis output). */
export function upcomingNews(events: CalendarEvent[], symbol: string, now: Date, hours = 24): CalendarEvent[] {
  const ccys = symbolCurrencies(symbol);
  const t = now.getTime();
  return events
    .filter((e) => e.impact === "High" && ccys.includes(e.country))
    .filter((e) => {
      const d = new Date(e.date).getTime();
      return d >= t - NEWS_BLACKOUT_MINUTES * 60_000 && d <= t + hours * 3_600_000;
    })
    .sort((a, b) => a.date.localeCompare(b.date));
}

export interface OpenTradeFacts {
  symbol: string;
  entry?: number;
  stopLoss?: number;
  takeProfit?: number;
  now: Date;
  /** null when the calendar could not be loaded. */
  calendar: CalendarEvent[] | null;
  /** Prop accounts only: today's start balance, equity, size and open risk (simulated money). */
  day?: { startOfDayBalance: number; equity: number; accountSize: number; openRisk: number; newRisk?: number };
}

export interface StrategyCheck {
  errors: string[];
  warnings: string[];
}

export function strategyChecks(c: StrategyConfig, f: OpenTradeFacts): StrategyCheck {
  const out: StrategyCheck = { errors: [], warnings: [] };
  if (!c.enabled) return out;

  if (!inSession(c, f.now)) out.errors.push(`În afara sesiunii de lucru (${sessionLabel(c)}). Acum e ${hhmm(newYorkMinutes(f.now))} la New York.`);

  if (f.calendar === null) out.warnings.push("Nu am putut încărca calendarul economic: verifică manual știrile importante.");
  else
    for (const e of newsBlackout(f.calendar, f.symbol, f.now))
      out.errors.push(`Știre importantă ${e.country} „${e.title}” la ${new Date(e.date).toISOString().slice(11, 16)} UTC: fără tranzacții noi cu ${NEWS_BLACKOUT_MINUTES} min înainte și după.`);

  if (f.takeProfit === undefined) out.errors.push(`Take profit obligatoriu (minim 1:${MIN_REWARD_RATIO}).`);
  else if (f.entry !== undefined && f.stopLoss !== undefined) {
    const rr = Math.abs(f.takeProfit - f.entry) / Math.abs(f.entry - f.stopLoss);
    if (Number.isFinite(rr) && rr < MIN_REWARD_RATIO - 1e-9) out.errors.push(`Raport risc/câștig 1:${Math.round(rr * 100) / 100}, sub minimul de 1:${MIN_REWARD_RATIO}.`);
  }

  if (f.day && c.dailyStopPercent > 0) {
    const stop = (c.dailyStopPercent / 100) * f.day.accountSize;
    const floor = f.day.startOfDayBalance - stop;
    const r = (x: number) => Math.round(x * 100) / 100;
    if (f.day.equity <= floor) out.errors.push(`Stop pe ziua de azi: ai pierdut ${c.dailyStopPercent}% (${r(stop)}). Reiei mâine.`);
    else if (f.day.newRisk !== undefined && Number.isFinite(f.day.openRisk)) {
      const worst = f.day.equity - f.day.openRisk - f.day.newRisk;
      if (worst < floor - 1e-6)
        out.errors.push(`Dacă stopurile se ating, ai pierde azi mai mult de ${c.dailyStopPercent}% (${r(stop)}). Mai ai ${r(f.day.equity - f.day.openRisk - floor)} disponibil azi.`);
    }
  }
  return out;
}

export type MacroBias = "bullish" | "bearish" | "neutral";

/**
 * Compares a setup's direction with the fundamental (news / intermarket) bias Claude
 * passes in from its briefing. Informative only: it never blocks an order.
 */
export function macroCheck(bias: MacroBias | undefined, direction: "bullish" | "bearish"): { bias: MacroBias; aligned: boolean | null; note: string } | undefined {
  if (!bias) return undefined;
  if (bias === "neutral") return { bias, aligned: null, note: "Bias macro neutru: setup-ul se judecă doar tehnic." };
  const aligned = bias === direction;
  return {
    bias,
    aligned,
    note: aligned ? "Setup în direcția bias-ului macro." : "ATENȚIE: setup contra bias-ului macro (știri/indicatori). Risc mai mare de eșec; cere confirmare suplimentară.",
  };
}

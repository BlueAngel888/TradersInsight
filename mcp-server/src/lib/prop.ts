// Prop-firm challenge rules (FundedNext Stellar), simulated on any account.
// Pure functions: the MCP layer passes in balance, equity, today's deals and
// open-position risk, and these decide whether a new trade is allowed.
//
// Env:
//   PROP_RULES          2step | 1step | lite | funded   (empty = off)
//   PROP_ACCOUNT_SIZE   Size to simulate, e.g. 200000.
//   PROP_START_BALANCE  Real starting balance of the account (e.g. 100000 on a
//                       demo). Results are shifted onto PROP_ACCOUNT_SIZE.
//   PROP_LOGINS         Only apply to these MT5 logins (empty = all accounts).
//   PROP_START_DATE     YYYY-MM-DD the simulated challenge started (for trading days).

export interface PropModel {
  name: string;
  targets: number[]; // % per phase; empty = no target (funded)
  dailyLossPercent: number;
  maxLossPercent: number;
  minTradingDays: number;
  /** Max money at risk across all open stops, % of account size (dashboard "Risk limit"). */
  openRiskPercent: number;
}

// Official values, fundednext.com/general-rules (checked 2026-12-05).
export const PROP_MODELS: Record<string, PropModel> = {
  "2step": { name: "FundedNext Stellar 2-Step", targets: [8, 5], dailyLossPercent: 5, maxLossPercent: 10, minTradingDays: 5, openRiskPercent: 3 },
  "1step": { name: "FundedNext Stellar 1-Step", targets: [10], dailyLossPercent: 3, maxLossPercent: 6, minTradingDays: 2, openRiskPercent: 3 },
  lite: { name: "FundedNext Stellar Lite", targets: [8, 4], dailyLossPercent: 4, maxLossPercent: 8, minTradingDays: 2, openRiskPercent: 3 },
  funded: { name: "FundedNext cont funded", targets: [], dailyLossPercent: 5, maxLossPercent: 10, minTradingDays: 0, openRiskPercent: 3 },
};

export const MAX_TRADES_PER_DAY = 200; // FundedNext "hyperactivity" limit
export const PROP_TIMEZONE = "Europe/Athens"; // FundedNext server time: GMT+2, GMT+3 in summer

export interface PropConfig {
  model: PropModel;
  key: string;
  size: number;
  startBalance: number;
  logins: Set<string>;
  startDate?: string;
}

export function propConfig(source: Record<string, string | undefined> = process.env): PropConfig | null {
  const key = (source.PROP_RULES ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  const model = PROP_MODELS[key];
  if (!model) return null;
  const size = Number(source.PROP_ACCOUNT_SIZE) > 0 ? Number(source.PROP_ACCOUNT_SIZE) : 0;
  const start = Number(source.PROP_START_BALANCE) > 0 ? Number(source.PROP_START_BALANCE) : 0;
  if (!size && !start) return null;
  return {
    model,
    key,
    size: size || start,
    startBalance: start || size,
    logins: new Set((source.PROP_LOGINS ?? "").split(/[,;\s]+/).filter(Boolean)),
    startDate: /^\d{4}-\d{2}-\d{2}$/.test(source.PROP_START_DATE ?? "") ? source.PROP_START_DATE : undefined,
  };
}

export const appliesTo = (c: PropConfig, login: string | number) => c.logins.size === 0 || c.logins.has(String(login));

/** Start of the current trading day (00:00 in PROP_TIMEZONE), as a Date. */
export function dayStart(now = new Date(), tz = PROP_TIMEZONE): Date {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  const offset = asUtc - Math.floor(now.getTime() / 1000) * 1000; // tz offset in ms
  const midnightLocalAsUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day);
  return new Date(midnightLocalAsUtc - offset);
}

export interface PropInput {
  balance: number; // real
  equity: number; // real
  /** Net result (profit+swap+commission) of everything that hit the balance since dayStart, incl. deposits. */
  balanceChangeToday: number;
  tradesToday: number;
  /** Money that would be lost if every open position and pending order hit its stop. Infinity if one has no SL. */
  openRisk: number;
  tradingDays: number;
}

export interface PropStatus {
  rules: string;
  accountSize: number;
  balance: number; // simulated
  equity: number; // simulated
  profit: number;
  profitPercent: number;
  targets: { phase: number; percent: number; amount: number; reached: boolean }[];
  daily: { limit: number; startOfDayBalance: number; floor: number; used: number; remaining: number };
  max: { limit: number; floor: number; remaining: number };
  tradesToday: number;
  openRiskLimit: number;
  tradingDays: { done: number; required: number };
  breached: string[];
}

const r2 = (x: number) => Math.round(x * 100) / 100;

export function propStatus(c: PropConfig, i: PropInput): PropStatus {
  const shift = c.size - c.startBalance; // real → simulated
  const balance = i.balance + shift;
  const equity = i.equity + shift;
  const dayStartBalance = balance - i.balanceChangeToday;
  const dailyLimit = (c.model.dailyLossPercent / 100) * c.size;
  const maxLimit = (c.model.maxLossPercent / 100) * c.size;
  const dailyFloor = dayStartBalance - dailyLimit;
  const maxFloor = c.size - maxLimit;
  const breached: string[] = [];
  if (equity <= dailyFloor) breached.push(`Limita zilnică depășită (equity ${r2(equity)} ≤ ${r2(dailyFloor)}).`);
  if (equity <= maxFloor) breached.push(`Pierderea maximă depășită (equity ${r2(equity)} ≤ ${r2(maxFloor)}).`);
  const profit = balance - c.size; // targets count closed trades only
  return {
    rules: c.model.name,
    accountSize: c.size,
    balance: r2(balance),
    equity: r2(equity),
    profit: r2(profit),
    profitPercent: r2((profit / c.size) * 100),
    targets: c.model.targets.map((p, k) => ({ phase: k + 1, percent: p, amount: r2((p / 100) * c.size), reached: profit >= (p / 100) * c.size })),
    daily: {
      limit: r2(dailyLimit),
      startOfDayBalance: r2(dayStartBalance),
      floor: r2(dailyFloor),
      used: r2(Math.max(0, dayStartBalance - equity)),
      remaining: r2(equity - dailyFloor),
    },
    max: { limit: r2(maxLimit), floor: r2(maxFloor), remaining: r2(equity - maxFloor) },
    tradesToday: i.tradesToday,
    openRiskLimit: r2((c.model.openRiskPercent / 100) * c.size),
    tradingDays: { done: i.tradingDays, required: c.model.minTradingDays },
    breached,
  };
}

/**
 * Errors that block a trade adding `newRisk` (money lost at its stop).
 * Worst case = every open position and order stops out, plus this one.
 */
export function propTradeErrors(s: PropStatus, openRisk: number, newRisk: number | undefined, opensNew: boolean): string[] {
  const errors = [...s.breached];
  if (opensNew && s.tradesToday >= MAX_TRADES_PER_DAY) errors.push(`Ai atins ${MAX_TRADES_PER_DAY} tranzacții azi (regula de hiperactivitate).`);
  if (newRisk === undefined) return errors;
  if (!Number.isFinite(openRisk)) {
    errors.push("Ai poziții sau ordine fără stop loss: nu pot calcula pierderea maximă posibilă. Pune SL pe ele întâi.");
    return errors;
  }
  if (openRisk + newRisk > s.openRiskLimit)
    errors.push(`Risc total deschis ${r2(openRisk + newRisk)} peste limita de ${s.openRiskLimit} (3% din cont, „Risk limit” FundedNext).`);
  const worst = s.equity - openRisk - newRisk;
  if (worst <= s.daily.floor)
    errors.push(
      `Dacă toate stopurile se ating, equity ar ajunge la ${r2(worst)}, sub limita zilnică de ${s.daily.floor} (${s.rules}). Mai ai ${r2(s.daily.remaining - openRisk)} disponibil azi.`,
    );
  if (worst <= s.max.floor) errors.push(`Dacă toate stopurile se ating, equity ar ajunge la ${r2(worst)}, sub pierderea maximă de ${s.max.floor}.`);
  return errors;
}

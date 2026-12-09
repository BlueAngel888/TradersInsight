import { describe, expect, it } from "vitest";
import { env } from "./config";
import { inSession, macroCheck, newsBlackout, strategyChecks, strategyConfig, symbolCurrencies, type CalendarEvent } from "./strategy";

const cfg = strategyConfig({});
// 2026-12-08 is a Tuesday; New York is UTC-5 in December.
const at = (nyTime: string) => new Date(`2026-12-08T${nyTime}:00-05:00`);
const nfp: CalendarEvent = { title: "Non-Farm Employment Change", country: "USD", date: "2026-12-08T08:30:00-05:00", impact: "High" };
const ok = { symbol: "XAUUSD", entry: 3800, stopLoss: 3795, takeProfit: 3810, calendar: [] as CalendarEvent[] };

describe("combined strategy rules", () => {
  it("defaults: on, NY session 08:30–11:30, daily stop 1%, risk 0.5%", () => {
    expect(cfg).toEqual({ enabled: true, session: { from: 510, to: 690 }, dailyStopPercent: 1 });
    expect(env({}).maxRiskPercent).toBe(0.5);
    expect(strategyConfig({ STRATEGY_SESSION: "off" }).session).toBeNull();
    expect(strategyConfig({ STRATEGY_RULES: "off" }).enabled).toBe(false);
  });

  it("only opens trades in the New York session", () => {
    expect(inSession(cfg, at("08:29"))).toBe(false);
    expect(inSession(cfg, at("08:30"))).toBe(true);
    expect(inSession(cfg, at("11:29"))).toBe(true);
    expect(inSession(cfg, at("11:30"))).toBe(false);
    expect(strategyChecks(cfg, { ...ok, now: at("09:30") }).errors).toEqual([]);
    expect(strategyChecks(cfg, { ...ok, now: at("14:00") }).errors.join()).toMatch(/sesiunii/);
  });

  it("blocks 15 minutes around high-impact news for the symbol's currencies", () => {
    expect(symbolCurrencies("XAUUSD")).toEqual(["USD"]);
    expect(symbolCurrencies("EURUSD.m")).toEqual(["EUR", "USD"]);
    expect(newsBlackout([nfp], "XAUUSD", at("08:20"))).toHaveLength(1);
    expect(newsBlackout([nfp], "XAUUSD", at("08:44"))).toHaveLength(1);
    expect(newsBlackout([nfp], "XAUUSD", at("08:50"))).toHaveLength(0);
    expect(newsBlackout([nfp], "EURJPY", at("08:30"))).toHaveLength(0);
    expect(newsBlackout([{ ...nfp, impact: "Medium" }], "XAUUSD", at("08:30"))).toHaveLength(0);
    expect(strategyChecks(cfg, { ...ok, now: at("08:40"), calendar: [nfp] }).errors.join()).toMatch(/Știre/);
    expect(strategyChecks(cfg, { ...ok, now: at("09:00"), calendar: null }).warnings.join()).toMatch(/calendarul/);
  });

  it("needs a take profit of at least 1:1.8", () => {
    const now = at("09:00");
    expect(strategyChecks(cfg, { ...ok, now, takeProfit: undefined }).errors.join()).toMatch(/Take profit obligatoriu/);
    expect(strategyChecks(cfg, { ...ok, now, takeProfit: 3808 }).errors.join()).toMatch(/1:1.6/);
    expect(strategyChecks(cfg, { ...ok, now, takeProfit: 3809 }).errors).toEqual([]);
  });

  it("stops for the day at -1% of the account", () => {
    const now = at("09:00");
    const day = { startOfDayBalance: 100_000, accountSize: 100_000, openRisk: 0 };
    expect(strategyChecks(cfg, { ...ok, now, day: { ...day, equity: 99_000 } }).errors.join()).toMatch(/Stop pe ziua/);
    // Down 500 today, one trade risking 500 still fits; 600 does not.
    expect(strategyChecks(cfg, { ...ok, now, day: { ...day, equity: 99_500, newRisk: 500 } }).errors).toEqual([]);
    expect(strategyChecks(cfg, { ...ok, now, day: { ...day, equity: 99_500, newRisk: 600 } }).errors.join()).toMatch(/Mai ai 500/);
    expect(strategyChecks(strategyConfig({ DAILY_STOP_PERCENT: "0" }), { ...ok, now, day: { ...day, equity: 98_000 } }).errors).toEqual([]);
  });

  it("does nothing when turned off", () => {
    expect(strategyChecks(strategyConfig({ STRATEGY_RULES: "off" }), { ...ok, now: at("20:00"), takeProfit: undefined }).errors).toEqual([]);
  });
});

describe("macroCheck", () => {
  it("is absent without a bias", () => expect(macroCheck(undefined, "bullish")).toBeUndefined());
  it("marks aligned and counter-bias setups", () => {
    expect(macroCheck("bullish", "bullish")?.aligned).toBe(true);
    expect(macroCheck("bearish", "bullish")?.aligned).toBe(false);
    expect(macroCheck("neutral", "bearish")?.aligned).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import { dayStart, propConfig, propStatus, propTradeErrors, MAX_TRADES_PER_DAY } from "./prop";

const cfg = propConfig({ PROP_RULES: "2step", PROP_ACCOUNT_SIZE: "200000", PROP_START_BALANCE: "100000" })!;
const base = { balance: 100_000, equity: 100_000, balanceChangeToday: 0, tradesToday: 0, openRisk: 0, tradingDays: 0 };

describe("prop config", () => {
  it("is off unless rules and a size are set", () => {
    expect(propConfig({})).toBeNull();
    expect(propConfig({ PROP_RULES: "2step" })).toBeNull();
    expect(propConfig({ PROP_RULES: "Stellar 2-Step" })).toBeNull();
    expect(propConfig({ PROP_RULES: "2-Step", PROP_ACCOUNT_SIZE: "200000" })?.model.dailyLossPercent).toBe(5);
  });
});

describe("FundedNext 2-Step on a 100k demo simulating 200k", () => {
  it("maps the demo onto 200k and computes the limits", () => {
    const s = propStatus(cfg, { ...base, balance: 101_000, equity: 100_500, balanceChangeToday: 1_000 });
    expect(s.balance).toBe(201_000);
    expect(s.equity).toBe(200_500);
    expect(s.daily).toMatchObject({ limit: 10_000, startOfDayBalance: 200_000, floor: 190_000, remaining: 10_500 });
    expect(s.max).toMatchObject({ limit: 20_000, floor: 180_000 });
    expect(s.targets[0]).toMatchObject({ percent: 8, amount: 16_000, reached: false });
    expect(s.openRiskLimit).toBe(6_000);
  });

  it("matches Florin's real dashboard ($881.40 left)", () => {
    const real = propConfig({ PROP_RULES: "2step", PROP_ACCOUNT_SIZE: "200000" })!;
    const s = propStatus(real, { ...base, balance: 180_881.4, equity: 180_881.4 });
    expect(s.max.remaining).toBe(881.4);
    expect(propTradeErrors(s, 0, 900, true).join()).toMatch(/pierderea maximă/);
    expect(propTradeErrors(s, 0, 800, true)).toEqual([]);
  });

  it("blocks trades past the daily floor, the 3% risk limit or without stops", () => {
    const s = propStatus(cfg, { ...base, equity: 96_000 }); // simulated 196k, 4k down today
    expect(propTradeErrors(s, 0, 2_000, true)).toEqual([]);
    expect(propTradeErrors(s, 0, 6_500, true).join()).toMatch(/limita zilnică/);
    expect(propTradeErrors(s, 4_000, 2_500, true).join()).toMatch(/Risc total/);
    expect(propTradeErrors(s, Infinity, 100, true).join()).toMatch(/fără stop loss/);
    expect(propTradeErrors(propStatus(cfg, { ...base, tradesToday: MAX_TRADES_PER_DAY }), 0, 10, true).join()).toMatch(/200/);
  });

  it("gives back the day's banked profit as extra room", () => {
    const s = propStatus(cfg, { ...base, balance: 102_000, equity: 102_000, balanceChangeToday: 2_000 });
    expect(s.daily.remaining).toBe(12_000);
  });

  it("reports a breach", () => {
    expect(propStatus(cfg, { ...base, equity: 79_000 }).breached.length).toBe(2);
  });
});

describe("day start in FundedNext server time", () => {
  it("is 00:00 GMT+2 in winter and GMT+3 in summer", () => {
    expect(dayStart(new Date("2026-12-05T15:00:00Z")).toISOString()).toBe("2026-12-04T22:00:00.000Z");
    expect(dayStart(new Date("2026-07-05T15:00:00Z")).toISOString()).toBe("2026-07-04T21:00:00.000Z");
    expect(dayStart(new Date("2026-12-05T21:30:00Z")).toISOString()).toBe("2026-12-04T22:00:00.000Z"); // 23:30 local, same day
    expect(dayStart(new Date("2026-12-05T22:30:00Z")).toISOString()).toBe("2026-12-05T22:00:00.000Z"); // 00:30 next day
  });
});

describe("same percentages on the demo's own 100k", () => {
  it("uses 8% target, 5% daily, 10% max of 100k", () => {
    const c = propConfig({ PROP_RULES: "2step", PROP_ACCOUNT_SIZE: "100000" })!;
    const s = propStatus(c, base);
    expect(s.targets[0].amount).toBe(8_000);
    expect(s.daily.limit).toBe(5_000);
    expect(s.max.floor).toBe(90_000);
    expect(s.openRiskLimit).toBe(3_000);
  });
});

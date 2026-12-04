import { describe, it, expect } from 'vitest';
import { DEFAULT_BOT_CONFIG, pickMarketSellMultiplier, sanitizeBotConfig } from './botConfig.js';
import { planBotDonationAmount } from './botSacrifice.js';

describe('sanitizeBotConfig', () => {
  it('returns defaults for empty/invalid input', () => {
    expect(sanitizeBotConfig(null)).toEqual(DEFAULT_BOT_CONFIG);
    expect(sanitizeBotConfig({})).toEqual(DEFAULT_BOT_CONFIG);
    expect(sanitizeBotConfig({ difficulty: 'abc', marketSellMultiplierMin: NaN })).toEqual(DEFAULT_BOT_CONFIG);
  });

  it('defaults donation rate to 1 percent', () => {
    expect(DEFAULT_BOT_CONFIG.donationRatePercent).toBe(1);
  });

  it('preserves valid values and enabled flag', () => {
    expect(sanitizeBotConfig({ enabled: false, difficulty: 2.5, marketSellMultiplierMin: 0.5, marketSellMultiplierMax: 2, donationRatePercent: 10 }))
      .toEqual({ enabled: false, difficulty: 2.5, marketSellMultiplierMin: 0.5, marketSellMultiplierMax: 2, donationRatePercent: 10 });
  });

  it('clamps out-of-range values', () => {
    const cfg = sanitizeBotConfig({ difficulty: 99, marketSellMultiplierMin: -3, marketSellMultiplierMax: 99, donationRatePercent: 1000 });
    expect(cfg.difficulty).toBe(5);
    expect(cfg.marketSellMultiplierMin).toBe(0.1);
    expect(cfg.marketSellMultiplierMax).toBe(10);
    expect(cfg.donationRatePercent).toBe(100);
  });

  it('swaps min/max when inverted', () => {
    const cfg = sanitizeBotConfig({ marketSellMultiplierMin: 3, marketSellMultiplierMax: 0.5 });
    expect(cfg.marketSellMultiplierMin).toBe(0.5);
    expect(cfg.marketSellMultiplierMax).toBe(3);
  });

  it('migrates legacy single marketSellMultiplier into min=max', () => {
    const cfg = sanitizeBotConfig({ marketSellMultiplier: 2 });
    expect(cfg.marketSellMultiplierMin).toBe(2);
    expect(cfg.marketSellMultiplierMax).toBe(2);
  });
});

describe('pickMarketSellMultiplier', () => {
  it('returns a value inside the configured range', () => {
    const cfg = { marketSellMultiplierMin: 0.5, marketSellMultiplierMax: 2 };
    expect(pickMarketSellMultiplier(cfg, () => 0)).toBe(0.5);
    expect(pickMarketSellMultiplier(cfg, () => 1)).toBe(2);
    expect(pickMarketSellMultiplier(cfg, () => 0.5)).toBe(1.25);
  });

  it('fixed range (min=max) always returns that value', () => {
    expect(pickMarketSellMultiplier({ marketSellMultiplierMin: 1, marketSellMultiplierMax: 1 }, () => 0.7)).toBe(1);
  });
});

describe('planBotDonationAmount', () => {
  it('donates exactly the remaining target when assets cover it (尽可能捐到目标)', () => {
    expect(planBotDonationAmount(1_000_000, 1, 50_000)).toBe(50_000);
  });

  it('donates all assets when the target exceeds assets', () => {
    expect(planBotDonationAmount(10_000, 1, 50_000)).toBe(10_000);
  });

  it('minimum is the configured percent when remaining is tiny', () => {
    expect(planBotDonationAmount(10_000, 1, 5)).toBe(100);
    expect(planBotDonationAmount(10_000, 5, 0)).toBe(500);
  });

  it('skips when assets cannot produce the minimum donation (资产不够不捐)', () => {
    expect(planBotDonationAmount(99, 1, 1000)).toBe(0);
    expect(planBotDonationAmount(0, 1, 1000)).toBe(0);
  });

  it('skips when rate is 0 or assets invalid', () => {
    expect(planBotDonationAmount(10_000, 0, 1000)).toBe(0);
    expect(planBotDonationAmount(NaN, 1, 1000)).toBe(0);
  });
});
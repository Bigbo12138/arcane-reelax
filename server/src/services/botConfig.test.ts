import { describe, it, expect } from 'vitest';
import { DEFAULT_BOT_CONFIG, sanitizeBotConfig } from './botConfig.js';
import { planBotDonationAmount } from './botSacrifice.js';

describe('sanitizeBotConfig', () => {
  it('returns defaults for empty/invalid input', () => {
    expect(sanitizeBotConfig(null)).toEqual(DEFAULT_BOT_CONFIG);
    expect(sanitizeBotConfig({})).toEqual(DEFAULT_BOT_CONFIG);
    expect(sanitizeBotConfig({ difficulty: 'abc', marketSellMultiplier: NaN })).toEqual(DEFAULT_BOT_CONFIG);
  });

  it('defaults donation rate to 1 percent', () => {
    expect(DEFAULT_BOT_CONFIG.donationRatePercent).toBe(1);
  });

  it('preserves valid values and enabled flag', () => {
    expect(sanitizeBotConfig({ enabled: false, difficulty: 2.5, marketSellMultiplier: 0.5, donationRatePercent: 10 }))
      .toEqual({ enabled: false, difficulty: 2.5, marketSellMultiplier: 0.5, donationRatePercent: 10 });
  });

  it('clamps out-of-range values', () => {
    const cfg = sanitizeBotConfig({ difficulty: 99, marketSellMultiplier: -3, donationRatePercent: 1000 });
    expect(cfg.difficulty).toBe(5);
    expect(cfg.marketSellMultiplier).toBe(0.1);
    expect(cfg.donationRatePercent).toBe(100);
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
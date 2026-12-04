import { describe, it, expect } from 'vitest';
import { DEFAULT_BOT_CONFIG, pickMarketSellMultiplier, sanitizeBotConfig } from './botConfig.js';
import { planBotDonationAmount, rollDonationOffsetPercent } from './botSacrifice.js';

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
  // 固定 rng 使偏移可预测：u=0.5 → t=ln2≈0.693 → offset=maxOffset·0.693/(0.693+60)
  const midRng = () => 0.5;

  it('donates roughly the configured percent plus a small offset, not the whole remaining target', () => {
    // 1% of 1,000,000 = 10,000 minimum; offset≈99·0.0114≈1.13% → ratio≈2.13% → ≈21,300
    const amount = planBotDonationAmount(1_000_000, 1, midRng);
    expect(amount).toBeGreaterThanOrEqual(10_000);
    expect(amount).toBeLessThan(30_000); // 远小于旧逻辑的「捐满剩余」
  });

  it('never exceeds total assets even with a large offset', () => {
    const highRng = () => 1 - 1e-9; // t 很大 → offset 渐近 maxOffset
    const amount = planBotDonationAmount(10_000, 1, highRng);
    expect(amount).toBeLessThanOrEqual(10_000);
    expect(amount).toBeGreaterThanOrEqual(100);
  });

  it('always pays at least the configured minimum when assets suffice', () => {
    const zeroRng = () => 0; // offset=0 → 恰好最低比例
    expect(planBotDonationAmount(10_000, 1, zeroRng)).toBe(100);
    expect(planBotDonationAmount(10_000, 5, zeroRng)).toBe(500);
  });

  it('skips when assets cannot produce the minimum donation (资产不够不捐)', () => {
    expect(planBotDonationAmount(99, 1, midRng)).toBe(0);
    expect(planBotDonationAmount(0, 1, midRng)).toBe(0);
  });

  it('skips when rate is 0 or assets invalid', () => {
    expect(planBotDonationAmount(10_000, 0, midRng)).toBe(0);
    expect(planBotDonationAmount(NaN, 1, midRng)).toBe(0);
  });
});

describe('rollDonationOffsetPercent', () => {
  it('stays within [0, 100-rate) and never reaches the cap', () => {
    for (const u of [0, 0.5, 0.9, 0.99, 1 - 1e-9]) {
      const off = rollDonationOffsetPercent(1, () => u);
      expect(off).toBeGreaterThanOrEqual(0);
      expect(off).toBeLessThan(99);
    }
  });

  it('is monotonic increasing in the random draw (越往上越难)', () => {
    const a = rollDonationOffsetPercent(1, () => 0.5);
    const b = rollDonationOffsetPercent(1, () => 0.9);
    const c = rollDonationOffsetPercent(1, () => 0.99);
    expect(a).toBeLessThan(b);
    expect(b).toBeLessThan(c);
  });

  it('keeps the normal case within 5% for the vast majority of draws', () => {
    let over5 = 0;
    const N = 20_000;
    for (let i = 0; i < N; i++) {
      // 均匀分布样本
      const off = rollDonationOffsetPercent(1, () => (i + 0.5) / N);
      if (off > 5) over5++;
    }
    expect(over5 / N).toBeLessThan(0.06); // 常态 ≤5%
  });

  it('returns 0 when rate already at 100 (no headroom)', () => {
    expect(rollDonationOffsetPercent(100, () => 0.9)).toBe(0);
  });
});
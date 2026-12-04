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
  // 偏移现在抽两次随机数：第一次 <0.8 → 0 偏移（恰好按设定倍率）；第二次驱动指数分布。
  const seqRng = (...vals: number[]) => { let i = 0; return () => vals[i++ % vals.length]; };
  const zeroRng = () => 0; // 第一次 0 < 0.8 → 偏移 0
  const nonzeroMidRng = seqRng(0.9, 0.5); // 非零分支，t=ln2 → offset≈99·0.693/45.693≈1.50

  it('base is the server-wide round target, not bot assets (全服目标 1% 回归)', () => {
    // 目标 100_000 × 1% = 1_000，即使资产高达 1_000_000 也只捐 1_000
    expect(planBotDonationAmount(100_000, 1_000_000, 1, zeroRng)).toBe(1_000);
    expect(planBotDonationAmount(1_000_000, 10_000_000, 1, zeroRng)).toBe(10_000);
  });

  it('most donations stay exactly at the configured percent (0 偏移)', () => {
    expect(planBotDonationAmount(1_000_000, 10_000_000, 1, zeroRng)).toBe(10_000);
    expect(planBotDonationAmount(10_000, 1_000_000, 5, zeroRng)).toBe(500);
  });

  it('nonzero branch adds only a small offset, not the whole remaining target', () => {
    // 1% of 1,000,000 = 10,000 minimum; offset≈1.50% → ratio≈2.50% → ≈25,016
    const amount = planBotDonationAmount(1_000_000, 10_000_000, 1, nonzeroMidRng);
    expect(amount).toBeGreaterThanOrEqual(10_000);
    expect(amount).toBeLessThan(30_000); // 远小于旧逻辑的「捐满剩余」
  });

  it('never exceeds total assets even with a large offset', () => {
    const highRng = () => 1 - 1e-9; // 第一次≈1≥0.8 → 非零；第二次≈1 → 大偏移
    const amount = planBotDonationAmount(1_000_000, 25_000, 1, highRng);
    expect(amount).toBeLessThanOrEqual(25_000);
    expect(amount).toBeGreaterThanOrEqual(10_000);
  });

  it('skips when assets are below the target-based minimum (资产不够不捐)', () => {
    // 目标 1_000_000 × 1% = 10_000 最低额
    expect(planBotDonationAmount(1_000_000, 9_999, 1, zeroRng)).toBe(0);
    expect(planBotDonationAmount(1_000_000, 0, 1, zeroRng)).toBe(0);
  });

  it('skips when rate is 0 or inputs invalid', () => {
    expect(planBotDonationAmount(1_000_000, 10_000, 0, zeroRng)).toBe(0);
    expect(planBotDonationAmount(1_000_000, NaN, 1, zeroRng)).toBe(0);
    expect(planBotDonationAmount(0, 10_000, 1, zeroRng)).toBe(0);
  });
});

describe('rollDonationOffsetPercent', () => {
  const seqRng = (...vals: number[]) => { let i = 0; return () => vals[i++ % vals.length]; };
  // 确定性 LCG（Numerical Recipes），保证两次抽样独立、结果可复现
  const lcg = (start: number) => { let seed = start; return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }; };

  it('stays within [0, 100-rate) and never reaches the cap', () => {
    for (const second of [0, 0.5, 0.9, 0.99, 1 - 1e-9]) {
      const off = rollDonationOffsetPercent(1, seqRng(0.9, second));
      expect(off).toBeGreaterThanOrEqual(0);
      expect(off).toBeLessThan(99);
    }
  });

  it('returns 0 for the zero-branch (first draw < 0.8) — 大多保持设定值', () => {
    expect(rollDonationOffsetPercent(1, seqRng(0.0, 0.99))).toBe(0);
    expect(rollDonationOffsetPercent(1, seqRng(0.79, 0.99))).toBe(0);
  });

  it('is monotonic increasing in the second draw (越往上越难)', () => {
    const a = rollDonationOffsetPercent(1, seqRng(0.9, 0.5));
    const b = rollDonationOffsetPercent(1, seqRng(0.9, 0.9));
    const c = rollDonationOffsetPercent(1, seqRng(0.9, 0.99));
    expect(a).toBeLessThan(b);
    expect(b).toBeLessThan(c);
  });

  it('keeps P(offset>5%) ≤ 2% and ~80% exact-zero across many draws (rate=1)', () => {
    const rng = lcg(123456789);
    const N = 100_000;
    let over5 = 0, zero = 0;
    for (let i = 0; i < N; i++) {
      const off = rollDonationOffsetPercent(1, rng);
      if (off > 5) over5++;
      if (off === 0) zero++;
    }
    expect(over5 / N).toBeLessThanOrEqual(0.02); // 超过设定值 5% 的捐赠很少（≤2%）
    expect(zero / N).toBeGreaterThan(0.78);
    expect(zero / N).toBeLessThan(0.82);
  });

  it('worst-case rate→0 still keeps P(offset>5%) ≤ 2%', () => {
    const rng = lcg(987654321);
    const N = 100_000;
    let over5 = 0;
    for (let i = 0; i < N; i++) if (rollDonationOffsetPercent(0, rng) > 5) over5++;
    expect(over5 / N).toBeLessThanOrEqual(0.02);
  });

  it('returns 0 when rate already at 100 (no headroom)', () => {
    expect(rollDonationOffsetPercent(100, () => 0.9)).toBe(0);
  });
});
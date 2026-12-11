import { describe, it, expect } from 'vitest';
import { RARITY_ORDER } from '../constants.js';
import {
  BOT_FISH_LISTING_PRICE_MULTIPLIERS,
  canListAnotherBotOrder,
  clampBotBuyPriceBelowBotAsks,
  clampBotSellPriceAboveBotBids,
  getBotFishListingMultiplier,
  getBotFishListingUnitPrice,
  isBotAccountEmail,
  pricesMergeable,
} from './botFishMarket.js';
import { getOfficialFishBuybackPrice } from './officialFishBuyback.js';

describe('botFishMarket', () => {
  it('defines multipliers within [1, 3] for every rarity in RARITY_ORDER', () => {
    for (const rarity of RARITY_ORDER) {
      expect(rarity in BOT_FISH_LISTING_PRICE_MULTIPLIERS).toBe(true);
      const mult = getBotFishListingMultiplier(rarity);
      expect(mult).toBeGreaterThanOrEqual(1);
      expect(mult).toBeLessThanOrEqual(3);
    }
  });

  it('has non-decreasing multipliers ascending by rarity and strictly increasing through mythic', () => {
    const multipliers = RARITY_ORDER.map((r) => getBotFishListingMultiplier(r));
    for (let i = 1; i < multipliers.length; i += 1) {
      expect(multipliers[i]!).toBeGreaterThanOrEqual(multipliers[i - 1]!);
    }
    const mythicIdx = RARITY_ORDER.indexOf('mythic');
    for (let i = 1; i <= mythicIdx; i += 1) {
      expect(multipliers[i]!).toBeGreaterThan(multipliers[i - 1]!);
    }
    expect(getBotFishListingMultiplier('common')).toBe(1.0);
    expect(getBotFishListingMultiplier('exotic')).toBe(3.0);
    expect(getBotFishListingMultiplier('arcane')).toBe(3.0);
  });

  it('matches official buyback price for exotic and arcane fish', () => {
    const exotic = { rarity: 'exotic', sellPrice: 250_000 };
    const arcane = { rarity: 'arcane', sellPrice: 1_500_000 };
    expect(getBotFishListingUnitPrice(exotic)).toBe(getOfficialFishBuybackPrice(exotic));
    expect(getBotFishListingUnitPrice(arcane)).toBe(getOfficialFishBuybackPrice(arcane));
  });

  it('rounds prices cleanly and enforces minimum unit price of 1', () => {
    expect(getBotFishListingUnitPrice({ rarity: 'uncommon', sellPrice: 35 })).toBe(46);
    expect(getBotFishListingUnitPrice({ rarity: 'common', sellPrice: 0 })).toBe(1);
    expect(getBotFishListingUnitPrice({ rarity: 'unknown_rarity', sellPrice: 100 })).toBe(100);
  });

  it('applies the admin market sell multiplier on top of the rarity multiplier', () => {
    expect(getBotFishListingUnitPrice({ rarity: 'common', sellPrice: 100 }, 2)).toBe(200);
    expect(getBotFishListingUnitPrice({ rarity: 'rare', sellPrice: 100 }, 0.5)).toBe(95);
    expect(getBotFishListingUnitPrice({ rarity: 'common', sellPrice: 100 })).toBe(100);
    expect(getBotFishListingUnitPrice({ rarity: 'common', sellPrice: 100 }, 0)).toBe(100);
    expect(getBotFishListingUnitPrice({ rarity: 'common', sellPrice: 1 }, 0.1)).toBe(1);
  });

  it('sell-side clamp keeps bot sell price strictly above the highest bot bid', () => {
    // 计算价低于最高人机求购 → 抬到 求购+1；同价也不行，必须严格更高
    expect(clampBotSellPriceAboveBotBids(100, 150)).toBe(151);
    expect(clampBotSellPriceAboveBotBids(150, 150)).toBe(151);
    // 计算价已高于求购 → 保持不变
    expect(clampBotSellPriceAboveBotBids(100, 1)).toBe(100);
    expect(clampBotSellPriceAboveBotBids(151, 150)).toBe(151);
    // 没有人机求购 → 不约束，原价返回
    expect(clampBotSellPriceAboveBotBids(100, null)).toBe(100);
    expect(clampBotSellPriceAboveBotBids(100, 0)).toBe(100);
    // 不变量：结果恒严格高于求购价
    for (const [price, bid] of [[100, 150], [5, 3], [999_999, 1_000_000]] as const) {
      const clamped = clampBotSellPriceAboveBotBids(price, bid);
      expect(clamped).toBeGreaterThan(bid);
    }
  });

  it('buy-side clamp keeps bot bid strictly below the lowest bot ask or gives up', () => {
    // 计算价高于最低人机卖价 → 压到 卖价−1
    expect(clampBotBuyPriceBelowBotAsks(200, 150)).toBe(149);
    expect(clampBotBuyPriceBelowBotAsks(200, 1)).toBe(null); // 卖价≤1 无处可压 → 放弃
    expect(clampBotBuyPriceBelowBotAsks(200, 2)).toBe(1);
    // 计算价已合规 → 保持不变
    expect(clampBotBuyPriceBelowBotAsks(100, 150)).toBe(100);
    expect(clampBotBuyPriceBelowBotAsks(149, 150)).toBe(149);
    // 没有人机卖价 → 不约束，原价返回
    expect(clampBotBuyPriceBelowBotAsks(100, null)).toBe(100);
    expect(clampBotBuyPriceBelowBotAsks(100, 0)).toBe(100);
    // 不变量：非 null 结果恒严格低于卖价
    for (const [price, ask] of [[200, 150], [3, 5], [1_000_000, 999_999]] as const) {
      const clamped = clampBotBuyPriceBelowBotAsks(price, ask);
      expect(clamped).not.toBe(null);
      expect(clamped!).toBeLessThan(ask);
    }
  });

  it('pricesMergeable: 同价 / 差 1 金币 / 差 ≤0.5% 视为附近价，其余不合并', () => {
    expect(pricesMergeable(100, 100)).toBe(true);
    // 差 1 金币：任何价位都算附近价（小额鱼避免被拆单）
    expect(pricesMergeable(2, 3)).toBe(true);
    expect(pricesMergeable(150, 151)).toBe(true);
    // 差 0.5%：1000 → 1005 合并，1006 不合并
    expect(pricesMergeable(1000, 1005)).toBe(true);
    expect(pricesMergeable(1000, 1006)).toBe(false);
    // 价款不对称时按高价为基准
    expect(pricesMergeable(1006, 1000)).toBe(false);
    // 非法输入一律不合并
    expect(pricesMergeable(Number.NaN, 100)).toBe(false);
    expect(pricesMergeable(100, Number.POSITIVE_INFINITY)).toBe(false);
    expect(pricesMergeable(0, 0)).toBe(true);
    expect(pricesMergeable(-5, -5)).toBe(true);
  });

  it('canListAnotherBotOrder: 活跃单或同鱼种单达到上限即拒绝新开', () => {
    const base = {
      activeOrdersInDb: 0, tickOrdersAdded: 0, maxActiveOrders: 50,
      activeFishOrdersInDb: 0, tickFishOrdersAdded: 0, maxActiveOrdersPerFish: 3,
    };
    expect(canListAnotherBotOrder(base)).toBe(true);
    // 总数：库内 + 本 tick 已达上限 → 拒绝
    expect(canListAnotherBotOrder({ ...base, activeOrdersInDb: 50 })).toBe(false);
    expect(canListAnotherBotOrder({ ...base, activeOrdersInDb: 49, tickOrdersAdded: 1 })).toBe(false);
    // 本 tick 新增让总数触顶也算拒绝（这正是旧实现在事务外漏掉的并发穿透）
    expect(canListAnotherBotOrder({ ...base, activeOrdersInDb: 48, tickOrdersAdded: 2 })).toBe(false);
    expect(canListAnotherBotOrder({ ...base, activeOrdersInDb: 48, tickOrdersAdded: 1 })).toBe(true);
    // 同鱼种：库内 + 本 tick 达 3 张 → 拒绝
    expect(canListAnotherBotOrder({ ...base, activeFishOrdersInDb: 3 })).toBe(false);
    expect(canListAnotherBotOrder({ ...base, activeFishOrdersInDb: 2, tickFishOrdersAdded: 1 })).toBe(false);
    expect(canListAnotherBotOrder({ ...base, activeFishOrdersInDb: 2, tickFishOrdersAdded: 0 })).toBe(true);
  });

  it('detects bot emails accurately', () => {
    expect(isBotAccountEmail('bot_001@bot.reelax.local')).toBe(true);
    expect(isBotAccountEmail('BOT_999@BOT.REELAX.LOCAL')).toBe(true);
    expect(isBotAccountEmail('player@example.com')).toBe(false);
    expect(isBotAccountEmail('official-buyback@system.reelax.local')).toBe(false);
    expect(isBotAccountEmail(null)).toBe(false);
  });
});

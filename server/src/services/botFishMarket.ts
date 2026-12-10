import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { MARKET_CONFIG } from '../constants.js';
import { matchFishBook } from '../routes/market.js';
import { loadBotConfig, pickMarketSellMultiplier } from './botConfig.js';
import { getOfficialFishBuybackPrice } from './officialFishBuyback.js';
import { loadMarketFeeSettings } from './marketFees.js';

export const BOT_EMAIL_SUFFIX = '@bot.reelax.local';

export const BOT_FISH_LISTING_PRICE_MULTIPLIERS: Record<string, number> = {
  common: 1.0,
  uncommon: 1.3,
  fine: 1.6,
  rare: 1.9,
  epic: 2.2,
  legendary: 2.5,
  mythic: 2.75,
  exotic: 3.0,
  arcane: 3.0,
};

export function isBotAccountEmail(email: string | null | undefined): boolean {
  return typeof email === 'string' && email.toLowerCase().endsWith(BOT_EMAIL_SUFFIX);
}

export function getBotFishListingMultiplier(rarity: string): number {
  return BOT_FISH_LISTING_PRICE_MULTIPLIERS[rarity] ?? 1.0;
}

export function getBotFishListingUnitPrice(
  fish: { rarity: string; sellPrice: number },
  marketSellMultiplier = 1,
): number {
  const mult = Number.isFinite(marketSellMultiplier) && marketSellMultiplier > 0 ? marketSellMultiplier : 1;
  return Math.max(1, Math.round(fish.sellPrice * getBotFishListingMultiplier(fish.rarity) * mult));
}

/** 单个 bot 卖单的数量上限：仿真人分批挂单，不堆巨墙单 */
export const MAX_BOT_ORDER_QUANTITY = 300;

/**
 * 仿真人定价：
 * - 锚点 = max(近期真实成交均价, 玩家最低卖价×0.92)——围绕玩家要价竞争，有低有高，
 *   不系统性压价（避免无限供给把人机卖价螺旋压到地板、玩家挂单永远卖不掉）；
 * - 样本不足回退 基础售价×稀有度倍率；叠加配置倍率与 ±8% 抖动；
 * - 官方回收兜底：奇异/奥秘卖价绝不低于官方回收价（杜绝「买人机鱼→卖官方」套利）。
 */
export function getBotFishListingUnitPriceAnchored(
  fish: { rarity: string; sellPrice: number },
  recentAvgPrice: number | null,
  marketSellMultiplier = 1,
  rng: () => number = Math.random,
  playerAsk: number | null = null,
  buybackFloor: number | null = null,
): number {
  const baseAnchor = Number.isFinite(recentAvgPrice as number) && (recentAvgPrice as number) > 0
    ? (recentAvgPrice as number)
    : fish.sellPrice * getBotFishListingMultiplier(fish.rarity);
  const askAnchor = Number.isFinite(playerAsk as number) && (playerAsk as number) > 0
    ? (playerAsk as number) * 0.92
    : 0;
  const anchor = Math.max(baseAnchor, askAnchor);
  const mult = Number.isFinite(marketSellMultiplier) && marketSellMultiplier > 0 ? marketSellMultiplier : 1;
  const jitter = 0.92 + Math.min(1, Math.max(0, rng())) * 0.16;
  const floor = Number.isFinite(buybackFloor as number) && (buybackFloor as number) > 0 ? (buybackFloor as number) : 0;
  return Math.max(1, floor, Math.round(anchor * mult * jitter));
}

/**
 * 人机盘口不变量（卖单侧）：人机卖价必须严格高于现存最高人机求购价。
 * 抬价到 最高求购+1；无人机求购或求购价无效时原价返回。
 * 注意：人机卖价仍允许低于「真人」求购价——那由撮合按真人求购价成交（自动卖给真人）。
 */
export function clampBotSellPriceAboveBotBids(unitPrice: number, highestBotBid: number | null): number {
  if (Number.isFinite(highestBotBid as number) && (highestBotBid as number) > 0) {
    return Math.max(unitPrice, Math.floor(highestBotBid as number) + 1);
  }
  return unitPrice;
}

/**
 * 人机盘口不变量（买单侧）：人机求购价必须严格低于现存最低人机卖价（否则反向交叉）。
 * 压价到 最低卖价−1；若压到 <1（卖价 ≤1）返回 null，调用方放弃本次挂求购。
 */
export function clampBotBuyPriceBelowBotAsks(unitPrice: number, lowestBotAsk: number | null): number | null {
  if (Number.isFinite(lowestBotAsk as number) && (lowestBotAsk as number) > 0) {
    const clamped = Math.min(unitPrice, Math.ceil(lowestBotAsk as number) - 1);
    return clamped >= 1 ? clamped : null;
  }
  return unitPrice;
}

/** 当前玩家（非人机）最低卖价；没有玩家挂单返回 null。 */
async function cheapestPlayerAsk(fishId: string): Promise<number | null> {
  const rows = await db.select({ price: schema.marketOrders.limitUnitPrice })
    .from(schema.marketOrders)
    .where(and(
      eq(schema.marketOrders.assetType, 'fish'),
      eq(schema.marketOrders.fishId, fishId),
      eq(schema.marketOrders.side, 'sell'),
      eq(schema.marketOrders.status, 'active'),
      sql`${schema.marketOrders.remainingQuantity} > 0`,
      sql`NOT EXISTS (SELECT 1 FROM players p JOIN accounts a ON p.account_id = a.id WHERE p.id = ${schema.marketOrders.ownerId} AND LOWER(a.email) LIKE '%@bot.reelax.local')`,
    ))
    .orderBy(asc(schema.marketOrders.limitUnitPrice))
    .limit(1);
  return rows.length ? Number(rows[0].price) : null;
}

async function recentTradeAvgPrice(fishId: string): Promise<number | null> {
  const trades = await db.select({ unitPrice: schema.marketTrades.unitPrice })
    .from(schema.marketTrades)
    .where(eq(schema.marketTrades.fishId, fishId))
    .orderBy(desc(schema.marketTrades.createdAt))
    .limit(20);
  if (trades.length < 3) return null;
  const sum = trades.reduce((s, t) => s + Number(t.unitPrice ?? 0), 0);
  return sum / trades.length;
}

async function retainFishInInventory(playerId: string, fishId: string, quantity: number): Promise<void> {
  if (quantity <= 0) return;
  await db.insert(schema.playerInventoryFish).values({ playerId, fishId, quantity, totalCaught: 0, lastCaughtAt: new Date() })
    .onConflictDoUpdate({
      target: [schema.playerInventoryFish.playerId, schema.playerInventoryFish.fishId],
      set: { quantity: sql`${schema.playerInventoryFish.quantity} + ${quantity}` },
    });
}

/**
 * Consolidates newly caught bot fish into at most one active bot sell order per (fishId, unitPrice),
 * then runs matchFishBook(fishId) so resting player buy orders can fill immediately.
 */
export async function listBotCaughtFishOnMarket(
  entries: Map<string, { quantity: number; sellerId: string }>,
  fishById: Map<string, { id: string; rarity: string; sellPrice: number }>,
): Promise<{ listedSpecies: number; listedQuantity: number }> {
  let listedSpecies = 0;
  let listedQuantity = 0;
  const botCfg = await loadBotConfig();
  // 可编辑市场税率：人机卖单与玩家卖单同口径，按订单快照写入 feeBasisPoints。
  const feeSettings = await loadMarketFeeSettings();

  for (const [fishId, entry] of entries) {
    const quantity = Math.floor(Number(entry.quantity ?? 0));
    if (quantity <= 0) continue;
    const fish = fishById.get(fishId);
    if (!fish || !Number.isFinite(fish.sellPrice) || fish.sellPrice <= 0) continue;

    const recentAvg = await recentTradeAvgPrice(fishId);
    const playerAsk = await cheapestPlayerAsk(fishId);
    const buybackFloor = getOfficialFishBuybackPrice(fish);
    const unitPrice = getBotFishListingUnitPriceAnchored(fish, recentAvg, pickMarketSellMultiplier(botCfg), Math.random, playerAsk, buybackFloor);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + MARKET_CONFIG.orderDurationSeconds * 1000);

    try {
      // 仿真人挂单上限：活跃单已满则这批鱼留包不挂
      const activeOrderCount = (await db.select({ id: schema.marketOrders.id }).from(schema.marketOrders).where(and(
        eq(schema.marketOrders.ownerId, entry.sellerId),
        eq(schema.marketOrders.status, 'active'),
      ))).length;
      let listed = 0;
      if (activeOrderCount < MARKET_CONFIG.maxActiveOrdersPerPlayer) {
        await db.transaction(async (tx) => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'market:fish:' + fishId})::bigint)`);

          // 盘口不变量（卖侧）：持锁复核现存最高人机求购，人机卖价必须严格高于它。
          // 真人求购价不是约束——人机卖价低于真人求购价时由撮合按真人求购价成交（自动卖给真人）。
          const botBids = await tx
            .select({ price: schema.marketOrders.limitUnitPrice })
            .from(schema.marketOrders)
            .where(and(
              eq(schema.marketOrders.assetType, 'fish'),
              eq(schema.marketOrders.fishId, fishId),
              eq(schema.marketOrders.side, 'buy'),
              eq(schema.marketOrders.status, 'active'),
              sql`${schema.marketOrders.remainingQuantity} > 0`,
              sql`EXISTS (SELECT 1 FROM players p JOIN accounts a ON p.account_id = a.id WHERE p.id = ${schema.marketOrders.ownerId} AND LOWER(a.email) LIKE '%@bot.reelax.local')`,
            ))
            .orderBy(desc(schema.marketOrders.limitUnitPrice))
            .limit(1);
          const finalUnitPrice = clampBotSellPriceAboveBotBids(unitPrice, botBids.length ? Number(botBids[0].price) : null);

          const existing = (await tx
            .select({ id: schema.marketOrders.id, remainingQuantity: schema.marketOrders.remainingQuantity })
            .from(schema.marketOrders)
            .innerJoin(schema.players, eq(schema.marketOrders.ownerId, schema.players.id))
            .innerJoin(schema.accounts, eq(schema.players.accountId, schema.accounts.id))
            .where(and(
              eq(schema.marketOrders.assetType, 'fish'),
              eq(schema.marketOrders.fishId, fishId),
              eq(schema.marketOrders.side, 'sell'),
              eq(schema.marketOrders.status, 'active'),
              eq(schema.marketOrders.limitUnitPrice, finalUnitPrice),
              sql`LOWER(${schema.accounts.email}) LIKE '%@bot.reelax.local'`,
              sql`${schema.marketOrders.remainingQuantity} < ${MAX_BOT_ORDER_QUANTITY}`,
            ))
            .orderBy(asc(schema.marketOrders.createdAt))
            .limit(1))[0];

          if (existing) {
            const room = Math.max(0, MAX_BOT_ORDER_QUANTITY - Number(existing.remainingQuantity));
            const add = Math.min(quantity, room);
            if (add > 0) {
              await tx.update(schema.marketOrders).set({
                initialQuantity: sql`${schema.marketOrders.initialQuantity} + ${add}`,
                remainingQuantity: sql`${schema.marketOrders.remainingQuantity} + ${add}`,
                updatedAt: now,
                expiresAt,
              }).where(eq(schema.marketOrders.id, existing.id));
              listed += add;
            }
          } else {
            const chunk = Math.min(quantity, MAX_BOT_ORDER_QUANTITY);
            await tx.insert(schema.marketOrders).values({
              ownerId: entry.sellerId,
              assetType: 'fish',
              side: 'sell',
              status: 'active',
              limitUnitPrice: finalUnitPrice,
              initialQuantity: chunk,
              remainingQuantity: chunk,
              feeBasisPoints: feeSettings.fishBasisPoints,
              fishId,
              createdAt: now,
              updatedAt: now,
              expiresAt,
            });
            listed += chunk;
          }
        });
        await matchFishBook(fishId);
      }
      // 挂不下的（单量上限/挂单数上限）留进背包，仿真人「包满了先留着」
      const retained = quantity - listed;
      if (retained > 0) await retainFishInInventory(entry.sellerId, fishId, retained);
      if (listed > 0) {
        listedSpecies += 1;
        listedQuantity += listed;
      }
    } catch (err) {
      console.error('[bot] market fish listing error', fishId, err);
    }
  }

  return { listedSpecies, listedQuantity };
}

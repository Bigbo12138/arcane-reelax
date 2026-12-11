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
 * 同鱼种「附近价」合并容差（= 改动 B）：
 * 定价带 ±8% 抖动会让同一鱼种在每次 tick 得到不同价格，原先只合并「完全同价」，
 * 导致同一鱼种被拆成数百条单。这里把「同价 ±1 或相差 ≤0.5%」也视为可合并，
 * 从而把同鱼种的单数压到个位数。纯函数，便于单测。
 */
export function pricesMergeable(a: number, b: number): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  if (a === b) return true;
  if (Math.abs(a - b) <= 1) return true;
  const hi = Math.max(a, b);
  if (hi <= 0) return false;
  return Math.abs(a - b) / hi <= 0.005;
}

/**
 * 挂单额度判定（= 改动 A，纯函数）：
 * 在「已在库的活跃单数」之上，再加上「本 tick 已经挂出的额度」，
 * 避免同一 tick 内对同一 bot 反复从库里读旧计数而突破上限。
 * 返回本次是否还能为这个鱼种新开一条单。
 */
export function canListAnotherBotOrder(params: {
  activeOrdersInDb: number;
  tickOrdersAdded: number;
  maxActiveOrders: number;
  activeFishOrdersInDb: number;
  tickFishOrdersAdded: number;
  maxActiveOrdersPerFish: number;
}): boolean {
  if (params.activeOrdersInDb + params.tickOrdersAdded >= params.maxActiveOrders) return false;
  if (params.activeFishOrdersInDb + params.tickFishOrdersAdded >= params.maxActiveOrdersPerFish) return false;
  return true;
}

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
 * Consolidates newly caught bot fish into at most one active bot sell order per
 * (fishId, unitPrice), then runs matchFishBook(fishId) so resting player buy orders can fill immediately.
 *
 * entries 的 key 是 `${fishId}\u0000${sellerId}`：同一鱼种由不同人机钓到的鱼不能被算到第一个卖家名下，
 * 否则单个人机会背上全服同鱼种的挂单量（这是此前单 bot 挂到数千张单的成因之一）。
 */
export async function listBotCaughtFishOnMarket(
  entries: Map<string, { fishId: string; quantity: number; sellerId: string }>,
  fishById: Map<string, { id: string; rarity: string; sellPrice: number }>,
): Promise<{ listedSpecies: number; listedQuantity: number }> {
  let listedSpecies = 0;
  let listedQuantity = 0;
  const botCfg = await loadBotConfig();
  // 可编辑市场税率：人机卖单与玩家卖单同口径，按订单快照写入 feeBasisPoints。
  const feeSettings = await loadMarketFeeSettings();
  // 本 tick 内每个卖家已新开的单数 / 已新开的同鱼种单数（纯内存，不新增任何任务）
  const tickOrdersBySeller = new Map<string, number>();
  const tickOrdersBySellerFish = new Map<string, number>();
  const maxPerFish = MARKET_CONFIG.maxActiveOrdersPerFishPerBot ?? 3;

  for (const [, entry] of entries) {
    const fishId = entry.fishId;
    const sellerId = entry.sellerId;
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

    let listed = 0;
    try {
      listed = await db.transaction(async (tx) => {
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

        // 持锁读取该卖家的活跃单（总数 + 本鱼种数），与插入在同一把锁内，避免并发穿透上限。
        const activeRows = await tx
          .select({ id: schema.marketOrders.id, fishId: schema.marketOrders.fishId, remainingQuantity: schema.marketOrders.remainingQuantity, limitUnitPrice: schema.marketOrders.limitUnitPrice })
          .from(schema.marketOrders)
          .where(and(
            eq(schema.marketOrders.assetType, 'fish'),
            eq(schema.marketOrders.side, 'sell'),
            eq(schema.marketOrders.status, 'active'),
            eq(schema.marketOrders.ownerId, sellerId),
            sql`${schema.marketOrders.remainingQuantity} > 0`,
          ));
        const fishRows = activeRows.filter((r) => r.fishId === fishId);

        // 优先「宽松同价合并」（改动 B）：本鱼种里已有附近价且未满量的单，直接加量，不再新开单。
        const mergeTarget = fishRows
          .filter((r) => Number(r.remainingQuantity) < MAX_BOT_ORDER_QUANTITY && pricesMergeable(finalUnitPrice, Number(r.limitUnitPrice)))
          .sort((a, b) => Math.abs(Number(a.limitUnitPrice) - finalUnitPrice) - Math.abs(Number(b.limitUnitPrice) - finalUnitPrice) || Number(a.id) - Number(b.id))[0];
        if (mergeTarget) {
          const room = Math.max(0, MAX_BOT_ORDER_QUANTITY - Number(mergeTarget.remainingQuantity));
          const add = Math.min(quantity, room);
          if (add > 0) {
            await tx.update(schema.marketOrders).set({
              initialQuantity: sql`${schema.marketOrders.initialQuantity} + ${add}`,
              remainingQuantity: sql`${schema.marketOrders.remainingQuantity} + ${add}`,
              updatedAt: now,
              expiresAt,
            }).where(eq(schema.marketOrders.id, mergeTarget.id));
            return add;
          }
        }

        // 额度判定（改动 A）：库里已挂的 + 本 tick 已新开的，必须都低于上限才允许新开单。
        const tickAdded = tickOrdersBySeller.get(sellerId) ?? 0;
        const tickFishAdded = tickOrdersBySellerFish.get(`${sellerId}\u0000${fishId}`) ?? 0;
        if (!canListAnotherBotOrder({
          activeOrdersInDb: activeRows.length,
          tickOrdersAdded: tickAdded,
          maxActiveOrders: MARKET_CONFIG.maxActiveOrdersPerPlayer,
          activeFishOrdersInDb: fishRows.length,
          tickFishOrdersAdded: tickFishAdded,
          maxActiveOrdersPerFish: maxPerFish,
        })) {
          return 0;
        }

        const chunk = Math.min(quantity, MAX_BOT_ORDER_QUANTITY);
        await tx.insert(schema.marketOrders).values({
          ownerId: sellerId,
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
        tickOrdersBySeller.set(sellerId, tickAdded + 1);
        tickOrdersBySellerFish.set(`${sellerId}\u0000${fishId}`, tickFishAdded + 1);
        return chunk;
      });
      if (listed > 0) await matchFishBook(fishId);
      // 挂不下的（单量上限/挂单数上限）留进背包，仿真人「包满了先留着」
      const retained = quantity - listed;
      if (retained > 0) await retainFishInInventory(sellerId, fishId, retained);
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

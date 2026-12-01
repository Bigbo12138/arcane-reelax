import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { eq, and, sql, desc, asc, gt, lt, lte, inArray } from 'drizzle-orm';
import { requireAuth, requireAuthOrNull } from '../services/auth.js';
import { assertPlayerAllowedForMarket, isPlayerAllowedForMarket } from '../services/qqWhitelist.js';
import { AppError } from '../util/errors.js';
import { parseOffsetCursor, finalizePage } from '../util/pagination.js';
import { MARKET_CONFIG } from '../constants.js';
import { gearPublic, gearValue } from './inventory.js';
import { gearCumulativeUpgradeCost, gearSellValue } from '../services/gearGeneration.js';
import { nextLevelExp } from './auth.js';
import { loadPlayerContext } from '../services/playerState.js';
import { withPlayerLock } from '../services/playerLock.js';
import {
  OFFICIAL_BUYBACK_DISPLAY_QUANTITY,
  ensureOfficialBuybackPlayerId,
  getOfficialFishBuybackPrice,
  mergeOfficialBuybackIntoLevels,
  resolveFishOrderExecutionPrice,
} from '../services/officialFishBuyback.js';

const FEE_BP = MARKET_CONFIG.sellerFeeBasisPoints;

export async function registerMarketRoutes(app: FastifyInstance) {
  app.get('/api/market/config', async (req, reply) => {
    const player = await requireAuthOrNull(req, reply);
    let activeOrderCount = 0;
    if (player) {
      const [marketActive, barterActive] = await Promise.all([
        db.select({ count: sql<number>`count(*)::int` }).from(schema.marketOrders).where(and(
          eq(schema.marketOrders.ownerId, player.id),
          eq(schema.marketOrders.status, 'active'),
        )),
        db.select({ count: sql<number>`count(*)::int` }).from(schema.barterOffers).where(and(
          eq(schema.barterOffers.ownerId, player.id),
          eq(schema.barterOffers.status, 'active'),
        )),
      ]);
      activeOrderCount = Number(marketActive[0]?.count ?? 0) + Number(barterActive[0]?.count ?? 0);
    }
    const minimums = [
      ['common', 7500], ['uncommon', 15000], ['fine', 25000], ['rare', 50000], ['epic', 100000],
      ['legendary', 200000], ['mythic', 400000], ['exotic', 10000000], ['arcane', 300000000],
    ] as const;
    const prices = minimums.map(([rarity, minimum]) => {
      const cumulativeUpgradeCosts: number[] = [];
      for (let level = 0; level <= 10; level += 1) {
        cumulativeUpgradeCosts.push(gearCumulativeUpgradeCost(rarity, level));
      }
      return {
        rarity,
        configuredBaseMinimumUnitPrice: ['mythic', 'exotic', 'arcane'].includes(rarity) ? minimum : null,
        effectiveBaseMinimumUnitPrice: minimum,
        cumulativeUpgradeCosts,
      };
    });
    return {
      ...MARKET_CONFIG,
      updatedAt: '2026-07-24T16:55:03.353Z',
      fishMinimumPrices: [],
      gearMinimumPrices: prices,
      magicStoneMinimumPrices: prices,
      activeOrderCount,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/market/reference-prices', async (req, reply) => {
    await requireAuth(req, reply);
    const fishRows = await db.select().from(schema.fish);
    const highRarities = new Set(['mythic', 'exotic', 'arcane']);
    const gearRefRarities = ['common', 'uncommon', 'fine', 'rare', 'epic', 'legendary', 'mythic', 'exotic', 'arcane'] as const;
    return {
      fish: fishRows.map((fish) => ({ fishId: fish.id, groupType: 'global', referenceUnitPrice: fish.sellPrice, sampleCount: 0 })),
      gear: gearRefRarities.map((rarity) => ({
        rarity,
        qualityBand: highRarities.has(rarity) ? null : { minimum: 0, maximum: 100 },
        normalizedReferenceUnitPrice: gearSellValue(rarity),
        sampleCount: 0,
      })),
      statistics: { windowDays: 14, maximumSamplesPerGroup: 100, minimumSamples: 3, trimBasisPointsPerSide: 1000 },
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/market/fish/overview', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const [fishDefs, inv, activeOrders, latestTrades] = await Promise.all([
      db.select().from(schema.fish),
      db.select().from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.playerId, player.id)),
      db.select().from(schema.marketOrders).where(eq(schema.marketOrders.status, 'active')),
      db.select().from(schema.marketTrades).where(gt(schema.marketTrades.createdAt, new Date(Date.now() - 24 * 3600 * 1000))),
    ]);
    const invMap = new Map(inv.map((i) => [i.fishId, i]));
    const orderMap = new Map<string, { sell: number; buy: number }>();
    for (const o of activeOrders) {
      if (!o.fishId) continue;
      const entry = orderMap.get(o.fishId) ?? { sell: 0, buy: 0 };
      if (o.side === 'sell') entry.sell += o.remainingQuantity;
      else entry.buy += o.remainingQuantity;
      orderMap.set(o.fishId, entry);
    }
    const tradeMap = new Map<string, { price: number; count: number; prev: number }>();
    for (const t of latestTrades) {
      if (!t.fishId) continue;
      const entry = tradeMap.get(t.fishId) ?? { price: 0, count: 0, prev: 0 };
      entry.price = t.unitPrice;
      entry.count += t.quantity;
      tradeMap.set(t.fishId, entry);
    }
    return {
      fish: fishDefs.map((f) => {
        const orders = orderMap.get(f.id);
        const trade = tradeMap.get(f.id);
        const holding = invMap.get(f.id);
        const officialBuybackUnitPrice = getOfficialFishBuybackPrice(f);
        const officialBuyQty = officialBuybackUnitPrice !== null ? OFFICIAL_BUYBACK_DISPLAY_QUANTITY : 0;
        return {
          fishId: f.id,
          name: f.name,
          rarity: f.rarity,
          biomeId: f.biomeId,
          latestTradeUnitPrice: trade?.price ?? null,
          priceChange24hBasisPoints: 0,
          sellOrderQuantity: orders?.sell ?? 0,
          buyOrderQuantity: (orders?.buy ?? 0) + officialBuyQty,
          officialBuybackUnitPrice,
          heldQuantity: holding?.quantity ?? 0,
          heldValue: (holding?.quantity ?? 0) * (trade?.price ?? f.sellPrice),
        };
      }).filter((f) => f.sellOrderQuantity > 0 || f.buyOrderQuantity > 0 || (f.heldQuantity ?? 0) > 0),
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/market/fish/:fishId/order-book', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const fishId = String((req.params as any).fishId);
    const limit = Math.min(50, Math.max(1, Number((req.query as any).limit ?? 20)));
    const orderFetchLimit = Math.max(limit * 4, 200);
    const [fish, sells, buys, holding] = await Promise.all([
      db.select().from(schema.fish).where(eq(schema.fish.id, fishId)),
      db.select().from(schema.marketOrders).where(and(eq(schema.marketOrders.fishId, fishId), eq(schema.marketOrders.side, 'sell'), eq(schema.marketOrders.status, 'active'))).orderBy(asc(schema.marketOrders.limitUnitPrice)).limit(orderFetchLimit),
      db.select().from(schema.marketOrders).where(and(eq(schema.marketOrders.fishId, fishId), eq(schema.marketOrders.side, 'buy'), eq(schema.marketOrders.status, 'active'))).orderBy(desc(schema.marketOrders.limitUnitPrice)).limit(orderFetchLimit),
      db.select().from(schema.playerInventoryFish).where(and(eq(schema.playerInventoryFish.playerId, player.id), eq(schema.playerInventoryFish.fishId, fishId))),
    ]);
    if (!fish[0]) throw new AppError('FISH_NOT_FOUND', '鱼种不存在。', 404);
    const levels = (orders: typeof sells) => {
      const grouped = new Map<number, { unitPrice: number; quantity: number; orderCount: number; myOrderIds: string[] }>();
      for (const order of orders) {
        const row = grouped.get(order.limitUnitPrice) ?? { unitPrice: order.limitUnitPrice, quantity: 0, orderCount: 0, myOrderIds: [] };
        row.quantity += order.remainingQuantity;
        row.orderCount += 1;
        if (order.ownerId === player.id) row.myOrderIds.push(order.id);
        grouped.set(order.limitUnitPrice, row);
      }
      return [...grouped.values()];
    };
    const buyLevels = mergeOfficialBuybackIntoLevels(fish[0], levels(buys), { limit, includeMyOrderIds: true });
    const sellLevels = levels(sells).slice(0, limit);
    return {
      version: Date.now(),
      fish: fish[0],
      holdingQuantity: holding[0]?.quantity ?? 0,
      officialBuybackUnitPrice: getOfficialFishBuybackPrice(fish[0]),
      buyLevels,
      sellLevels,
      nextBuyCursor: null,
      nextSellCursor: null,
      serverTime: new Date().toISOString(),
    };
  });

  app.post('/api/market/orders', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const body = z.object({
      assetType: z.enum(['fish', 'gear', 'item']),
      side: z.enum(['sell', 'buy']),
      fishId: z.string().optional(),
      gearId: z.string().optional(),
      itemType: z.string().optional(),
      itemId: z.string().optional(),
      quantity: z.coerce.number().int().min(1).max(1_000_000).optional().default(1),
      limitUnitPrice: z.coerce.number().int().min(1),
    }).parse(req.body as any);

    if (player.marketAccessStatus !== 'enabled') throw new AppError('MARKET_BANNED', '市场功能已被限制。');
    await assertPlayerAllowedForMarket(player.id);
    const activeCount = await db.select({ count: sql<number>`count(*)::int` }).from(schema.marketOrders).where(and(
      eq(schema.marketOrders.ownerId, player.id), eq(schema.marketOrders.status, 'active'),
    ));
    if (Number(activeCount[0]?.count ?? 0) >= MARKET_CONFIG.maxActiveOrdersPerPlayer) {
      throw new AppError('ORDER_LIMIT', '在售订单数量已达上限。');
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + MARKET_CONFIG.orderDurationSeconds * 1000);

    // Prevent self-crossing orders on fish/item books
    if (body.assetType === 'fish' && body.fishId) {
      const oppositeSide = body.side === 'buy' ? 'sell' : 'buy';
      const ownOpposite = await db.select().from(schema.marketOrders).where(and(
        eq(schema.marketOrders.ownerId, player.id),
        eq(schema.marketOrders.assetType, 'fish'),
        eq(schema.marketOrders.fishId, body.fishId),
        eq(schema.marketOrders.side, oppositeSide),
        eq(schema.marketOrders.status, 'active'),
      ));
      const wouldCross = ownOpposite.some((o) =>
        body.side === 'buy' ? o.limitUnitPrice <= body.limitUnitPrice : o.limitUnitPrice >= body.limitUnitPrice,
      );
      if (wouldCross) {
        throw new AppError('SELF_TRADE', '该价格会与你自己的挂单成交，请调整价格或先撤销原订单。');
      }
    } else if (body.assetType === 'item') {
      const itemType = body.itemId ?? body.itemType;
      if (itemType) {
        const oppositeSide = body.side === 'buy' ? 'sell' : 'buy';
        const ownOpposite = await db.select().from(schema.marketOrders).where(and(
          eq(schema.marketOrders.ownerId, player.id),
          eq(schema.marketOrders.assetType, 'item'),
          eq(schema.marketOrders.itemType, itemType),
          eq(schema.marketOrders.side, oppositeSide),
          eq(schema.marketOrders.status, 'active'),
        ));
        const wouldCross = ownOpposite.some((o) =>
          body.side === 'buy' ? o.limitUnitPrice <= body.limitUnitPrice : o.limitUnitPrice >= body.limitUnitPrice,
        );
        if (wouldCross) {
          throw new AppError('SELF_TRADE', '该价格会与你自己的挂单成交，请调整价格或先撤销原订单。');
        }
      }
    }

    // For sell orders: escrow asset
    let createdOrderId: string | null = null;
    if (body.side === 'sell') {
      if (body.assetType === 'fish') {
        if (!body.fishId) throw new AppError('VALIDATION_ERROR', '缺少鱼种。');
        if (body.quantity > MARKET_CONFIG.maxFishOrderQuantity) {
          throw new AppError('VALIDATION_ERROR', `单笔鱼类委托数量不能超过 ${MARKET_CONFIG.maxFishOrderQuantity}。`);
        }
        const fishId = body.fishId;
        const fishDef = (await db.select().from(schema.fish).where(eq(schema.fish.id, fishId)))[0];
        if (!fishDef) throw new AppError('FISH_NOT_FOUND', '鱼种不存在。', 404);
        createdOrderId = await withPlayerLock(player.id, async (tx) => {
          const inv = (await tx.select().from(schema.playerInventoryFish).where(and(
            eq(schema.playerInventoryFish.playerId, player.id), eq(schema.playerInventoryFish.fishId, fishId),
          )))[0];
          if (!inv || inv.quantity < body.quantity) throw new AppError('INSUFFICIENT_FISH', '鱼获数量不足。');
          if (inv.isLocked) throw new AppError('FISH_LOCKED', '已锁定的鱼无法上架。');
          const [deducted] = await tx.update(schema.playerInventoryFish)
            .set({ quantity: sql`${schema.playerInventoryFish.quantity} - ${body.quantity}` })
            .where(and(
              eq(schema.playerInventoryFish.playerId, player.id),
              eq(schema.playerInventoryFish.fishId, fishId),
              eq(schema.playerInventoryFish.isLocked, false),
              sql`${schema.playerInventoryFish.quantity} >= ${body.quantity}`,
            ))
            .returning({ fishId: schema.playerInventoryFish.fishId });
          if (!deducted) throw new AppError('INSUFFICIENT_FISH', '鱼获数量不足或已锁定。');
          const [inserted] = await tx.insert(schema.marketOrders).values({
            ownerId: player.id, assetType: 'fish', side: 'sell', status: 'active',
            limitUnitPrice: body.limitUnitPrice, initialQuantity: body.quantity, remainingQuantity: body.quantity,
            feeBasisPoints: FEE_BP, fishId, createdAt: now, updatedAt: now, expiresAt,
          }).returning({ id: schema.marketOrders.id });
          return inserted.id;
        });
      } else if (body.assetType === 'gear') {
        if (!body.gearId) throw new AppError('VALIDATION_ERROR', '缺少装备。');
        const gear = (await db.select().from(schema.gearItems).where(and(eq(schema.gearItems.id, body.gearId), eq(schema.gearItems.ownerId, player.id))))[0];
        if (!gear) throw new AppError('GEAR_NOT_FOUND', '装备不存在。');
        if (gear.isEquipped) throw new AppError('GEAR_EQUIPPED', '请先卸下装备。');
        if (gear.isMarketListed) throw new AppError('GEAR_LISTED', '装备已上架。');
        createdOrderId = await db.transaction(async (tx) => {
          await tx.update(schema.gearItems).set({ isMarketListed: true }).where(eq(schema.gearItems.id, gear.id));
          const [inserted] = await tx.insert(schema.marketOrders).values({
            ownerId: player.id, assetType: 'gear', side: 'sell', status: 'active',
            limitUnitPrice: body.limitUnitPrice, initialQuantity: 1, remainingQuantity: 1,
            feeBasisPoints: FEE_BP, gearId: gear.id, createdAt: now, updatedAt: now, expiresAt,
          }).returning({ id: schema.marketOrders.id });
          return inserted.id;
        });
      } else if (body.assetType === 'item') {
        const itemType = body.itemId ?? body.itemType;
        if (!itemType) throw new AppError('VALIDATION_ERROR', '缺少道具类型。');
        const feeBp = ITEM_DEFINITIONS[itemType]?.marketSellerFeeBasisPoints ?? FEE_BP;
        if (itemType === 'relic' || itemType === 'fragment') {
          const balances = (await db.select().from(schema.players).where(eq(schema.players.id, player.id)))[0];
          const has = itemType === 'relic' ? balances.relics : balances.fragments;
          if (has < body.quantity) throw new AppError('INSUFFICIENT_ITEM', '道具数量不足。');
          createdOrderId = await db.transaction(async (tx) => {
            await tx.update(schema.players).set({
              relics: itemType === 'relic' ? sql`${schema.players.relics} - ${body.quantity}` : schema.players.relics,
              fragments: itemType === 'fragment' ? sql`${schema.players.fragments} - ${body.quantity}` : schema.players.fragments,
            }).where(eq(schema.players.id, player.id));
            const [inserted] = await tx.insert(schema.marketOrders).values({
              ownerId: player.id, assetType: 'item', side: 'sell', status: 'active',
              limitUnitPrice: body.limitUnitPrice, initialQuantity: body.quantity, remainingQuantity: body.quantity,
              feeBasisPoints: feeBp, itemType, createdAt: now, updatedAt: now, expiresAt,
            }).returning({ id: schema.marketOrders.id });
            return inserted.id;
          });
        } else {
          const counts = await loadMarketItemCounts(player.id);
          if ((counts[itemType] ?? 0) < body.quantity) throw new AppError('INSUFFICIENT_ITEM', '道具数量不足。');
          counts[itemType] = (counts[itemType] ?? 0) - body.quantity;
          createdOrderId = await db.transaction(async (tx) => {
            await saveMarketItemCounts(player.id, counts, tx);
            const [inserted] = await tx.insert(schema.marketOrders).values({
              ownerId: player.id, assetType: 'item', side: 'sell', status: 'active',
              limitUnitPrice: body.limitUnitPrice, initialQuantity: body.quantity, remainingQuantity: body.quantity,
              feeBasisPoints: feeBp, itemType, createdAt: now, updatedAt: now, expiresAt,
            }).returning({ id: schema.marketOrders.id });
            return inserted.id;
          });
        }
      }
    } else {
      // buy order: escrow gold
      const escrow = body.limitUnitPrice * body.quantity;
      if (body.assetType === 'fish') {
        if (!body.fishId) throw new AppError('VALIDATION_ERROR', '缺少鱼种。');
        if (body.quantity > MARKET_CONFIG.maxFishOrderQuantity) {
          throw new AppError('VALIDATION_ERROR', `单笔鱼类委托数量不能超过 ${MARKET_CONFIG.maxFishOrderQuantity}。`);
        }
        const fishDef = (await db.select().from(schema.fish).where(eq(schema.fish.id, body.fishId)))[0];
        if (!fishDef) throw new AppError('FISH_NOT_FOUND', '鱼种不存在。', 404);
      }
      createdOrderId = await withPlayerLock(player.id, async (tx) => {
        const [debited] = await tx.update(schema.players)
          .set({ gold: sql`${schema.players.gold} - ${escrow}` })
          .where(and(eq(schema.players.id, player.id), sql`${schema.players.gold} >= ${escrow}`))
          .returning({ id: schema.players.id });
        if (!debited) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
        const [inserted] = await tx.insert(schema.marketOrders).values({
          ownerId: player.id, assetType: body.assetType, side: 'buy', status: 'active',
          limitUnitPrice: body.limitUnitPrice, initialQuantity: body.quantity, remainingQuantity: body.quantity,
          feeBasisPoints: 0, fishId: body.fishId, gearId: null, itemType: body.itemId ?? body.itemType ?? null,
          escrowGold: escrow, createdAt: now, updatedAt: now, expiresAt,
        }).returning({ id: schema.marketOrders.id });
        return inserted.id;
      });
    }

    const matchedTrades = await tryMatch(body.assetType, body.fishId);
    const latestOrder = createdOrderId
      ? (await db.select().from(schema.marketOrders).where(eq(schema.marketOrders.id, createdOrderId)))[0]
      : (await db.select().from(schema.marketOrders).where(eq(schema.marketOrders.ownerId, player.id)).orderBy(desc(schema.marketOrders.createdAt)).limit(1))[0];
    const orderPub = latestOrder ? (await orderPublicMany([latestOrder], player.id))[0] : null;
    const orderTrades = createdOrderId
      ? matchedTrades.filter((t) => t.sellerOrderId === createdOrderId || t.buyerOrderId === createdOrderId)
      : [];
    const tradesPub = await tradePublicMany(orderTrades, player.id);
    return { success: true, order: orderPub, trades: tradesPub, player: await marketPlayer(player.id), serverTime: new Date().toISOString() };
  });

  app.post('/api/market/orders/:orderId/cancel', async (req, reply) => {
    const player = await requireAuth(req, reply);
    return cancelMarketOrder(String((req.params as any).orderId), player.id);
  });

  app.get('/api/market/orders', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const q = req.query as any;
    const assetType = String(q.assetType ?? 'fish');
    const side = String(q.side ?? 'sell');
    const limit = Math.min(50, Math.max(1, Number(q.limit ?? 24)));
    const offset = parseOffsetCursor(q.cursor);
    const excludeOwn = q.excludeOwn === 'true';
    const conds: any[] = [eq(schema.marketOrders.assetType, assetType), eq(schema.marketOrders.side, side), eq(schema.marketOrders.status, 'active')];
    if (q.fishId) conds.push(eq(schema.marketOrders.fishId, String(q.fishId)));
    if (q.itemId) conds.push(eq(schema.marketOrders.itemType, String(q.itemId)));
    if (excludeOwn) conds.push(sql`${schema.marketOrders.ownerId} != ${player.id}`);
    const sort = side === 'buy' ? desc(schema.marketOrders.limitUnitPrice) : asc(schema.marketOrders.limitUnitPrice);
    const rawOrders = await db.select().from(schema.marketOrders).where(and(...conds)).orderBy(sort, asc(schema.marketOrders.id)).limit(limit + 1).offset(offset);
    const { items: orders, nextCursor } = finalizePage(rawOrders, offset, limit);
    return { orders: await orderPublicMany(orders, player.id), nextCursor, serverTime: new Date().toISOString() };
  });

  app.get('/api/market/me/orders', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const q = req.query as any;
    const limit = Math.min(50, Math.max(1, Number(q.limit ?? 20)));
    const offset = parseOffsetCursor(q.cursor);
    const conds: any[] = [
      eq(schema.marketOrders.ownerId, player.id),
      eq(schema.marketOrders.status, 'active'),
    ];
    if (q.assetType && ['fish', 'gear', 'item'].includes(String(q.assetType))) {
      conds.push(eq(schema.marketOrders.assetType, String(q.assetType)));
    }
    if (q.side && ['buy', 'sell'].includes(String(q.side))) {
      conds.push(eq(schema.marketOrders.side, String(q.side)));
    }
    const rawRows = await db.select().from(schema.marketOrders).where(and(...conds)).orderBy(desc(schema.marketOrders.createdAt), asc(schema.marketOrders.id)).limit(limit + 1).offset(offset);
    const { items: rows, nextCursor } = finalizePage(rawRows, offset, limit);
    return { orders: await orderPublicMany(rows, player.id), nextCursor, serverTime: new Date().toISOString() };
  });

  app.get('/api/market/me/trades', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const q = (req.query ?? {}) as any;
    const limit = Math.min(50, Math.max(1, Number(q.limit ?? 20)));
    const offset = parseOffsetCursor(q.cursor);
    const conds: any[] = [
      sql`(${schema.marketTrades.sellerId} = ${player.id} OR ${schema.marketTrades.buyerId} = ${player.id})`,
    ];
    if (q.assetType && ['fish', 'gear', 'item'].includes(String(q.assetType))) {
      conds.push(eq(schema.marketTrades.assetType, String(q.assetType)));
    }
    const rawRows = await db.select().from(schema.marketTrades)
      .where(and(...conds))
      .orderBy(desc(schema.marketTrades.createdAt), asc(schema.marketTrades.id))
      .limit(limit + 1)
      .offset(offset);
    const { items: rows, nextCursor } = finalizePage(rawRows, offset, limit);
    return { trades: await tradePublicMany(rows, player.id), nextCursor, serverTime: new Date().toISOString() };
  });

  app.get('/api/market/me/state', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const orders = await db.select().from(schema.marketOrders).where(eq(schema.marketOrders.ownerId, player.id));
    return {
      fishRevision: orders.filter((o) => o.assetType === 'fish').length,
      gearRevision: orders.filter((o) => o.assetType === 'gear').length,
      itemRevision: orders.filter((o) => o.assetType === 'item').length,
      latestMarketFishTradeAt: null,
      latestMarketGearTradeAt: null,
      latestMarketItemTradeAt: null,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/market/me/fish-holdings', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const rows = await db.select().from(schema.playerInventoryFish).where(and(eq(schema.playerInventoryFish.playerId, player.id), gt(schema.playerInventoryFish.quantity, 0)));
    return { fish: rows.map((row) => ({ fishId: row.fishId, quantity: row.quantity })), serverTime: new Date().toISOString() };
  });

  app.delete('/api/market/orders/:orderId', async (req, reply) => {
    const player = await requireAuth(req, reply);
    return cancelMarketOrder(String((req.params as any).orderId), player.id);
  });

  app.post('/api/market/orders/:orderId/purchase', async (req, reply) => {
    const player = await requireAuth(req, reply);
    await assertPlayerAllowedForMarket(player.id);
    const orderId = String((req.params as any).orderId);
    const order = (await db.select().from(schema.marketOrders).where(eq(schema.marketOrders.id, orderId)))[0];
    if (!order || order.status !== 'active' || order.side !== 'sell') throw new AppError('ORDER_NOT_FOUND', '订单不存在或不可购买。');
    if (order.ownerId === player.id) throw new AppError('OWN_ORDER', '不能购买自己的订单。');
    const quantity = Math.max(1, Math.min(order.remainingQuantity, Number((req.body as any)?.quantity ?? order.remainingQuantity)));
    const total = order.limitUnitPrice * quantity;
    if (player.gold < total) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
    const seller = (await db.select().from(schema.players).where(eq(schema.players.id, order.ownerId)))[0];
    if (!seller) throw new AppError('SELLER_NOT_FOUND', '卖家不存在。');
    const fee = Math.floor(total * order.feeBasisPoints / 10000);
    await db.transaction(async (tx) => {
      await tx.update(schema.players).set({ gold: sql`${schema.players.gold} - ${total}` }).where(eq(schema.players.id, player.id));
      await tx.update(schema.players).set({ gold: sql`${schema.players.gold} + ${total - fee}` }).where(eq(schema.players.id, seller.id));
      if (order.assetType === 'gear' && order.gearId) {
        await tx.update(schema.gearItems).set({ ownerId: player.id, isMarketListed: false, isEquipped: false }).where(eq(schema.gearItems.id, order.gearId));
      } else if (order.assetType === 'fish' && order.fishId) {
        await tx.insert(schema.playerInventoryFish).values({ playerId: player.id, fishId: order.fishId, quantity, totalCaught: 0, lastCaughtAt: new Date() })
          .onConflictDoUpdate({ target: [schema.playerInventoryFish.playerId, schema.playerInventoryFish.fishId], set: { quantity: sql`${schema.playerInventoryFish.quantity} + ${quantity}` } });
      } else if (order.assetType === 'item' && order.itemType) {
        if (order.itemType === 'relic' || order.itemType === 'fragment') {
          await tx.update(schema.players).set({
            relics: order.itemType === 'relic' ? sql`${schema.players.relics} + ${quantity}` : schema.players.relics,
            fragments: order.itemType === 'fragment' ? sql`${schema.players.fragments} + ${quantity}` : schema.players.fragments,
          }).where(eq(schema.players.id, player.id));
        } else {
          const counts = await loadMarketItemCounts(player.id, tx);
          counts[order.itemType] = (counts[order.itemType] ?? 0) + quantity;
          await saveMarketItemCounts(player.id, counts, tx);
        }
      }
      await tx.insert(schema.marketTrades).values({ assetType: order.assetType, fishId: order.fishId, buyerId: player.id, sellerId: seller.id, quantity, unitPrice: order.limitUnitPrice, sellerOrderId: order.id });
      if (quantity >= order.remainingQuantity) await tx.update(schema.marketOrders).set({ status: 'completed', remainingQuantity: 0, updatedAt: new Date() }).where(eq(schema.marketOrders.id, order.id));
      else await tx.update(schema.marketOrders).set({ remainingQuantity: sql`${schema.marketOrders.remainingQuantity} - ${quantity}`, updatedAt: new Date() }).where(eq(schema.marketOrders.id, order.id));
    });
    const updatedOrder = (await db.select().from(schema.marketOrders).where(eq(schema.marketOrders.id, order.id)))[0] ?? order;
    const orderPub = (await orderPublicMany([updatedOrder], player.id))[0];
    return { success: true, order: orderPub, trades: [], player: await marketPlayer(player.id), serverTime: new Date().toISOString() };
  });

  app.post('/api/market/orders/:orderId/captcha-challenge', async (req, reply) => {
    await requireAuth(req, reply);
    return { required: false, provider: null, appId: null, aidEncrypted: null, aidEncryptedType: null, serverTime: new Date().toISOString() };
  });

  app.get('/api/market/fish/events', async (req, reply) => {
    const fishId = String((req.query as any)?.fishId ?? '').trim();
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const nowIso = new Date().toISOString();
    reply.raw.write(`event: ready\ndata: ${JSON.stringify({ type: 'ready', assetType: 'fish', serverTime: nowIso })}\n\n`);

    const fishRow = fishId
      ? (await db.select().from(schema.fish).where(eq(schema.fish.id, fishId)))[0] ?? null
      : null;

    let closed = false;
    let lastSig = '';
    const pushOrderBook = async (force = false) => {
      if (closed || !fishId) return;
      try {
        const [sells, buys] = await Promise.all([
          db.select().from(schema.marketOrders)
            .where(and(eq(schema.marketOrders.fishId, fishId), eq(schema.marketOrders.side, 'sell'), eq(schema.marketOrders.status, 'active')))
            .orderBy(asc(schema.marketOrders.limitUnitPrice)).limit(200),
          db.select().from(schema.marketOrders)
            .where(and(eq(schema.marketOrders.fishId, fishId), eq(schema.marketOrders.side, 'buy'), eq(schema.marketOrders.status, 'active')))
            .orderBy(desc(schema.marketOrders.limitUnitPrice)).limit(200),
        ]);
        const groupLevels = (orders: typeof sells) => {
          const grouped = new Map<number, { unitPrice: number; quantity: number; orderCount: number }>();
          for (const order of orders) {
            const row = grouped.get(order.limitUnitPrice) ?? { unitPrice: order.limitUnitPrice, quantity: 0, orderCount: 0 };
            row.quantity += order.remainingQuantity;
            row.orderCount += 1;
            grouped.set(order.limitUnitPrice, row);
          }
          return [...grouped.values()];
        };
        const buyLevels = mergeOfficialBuybackIntoLevels(fishRow, groupLevels(buys), { limit: 50, includeMyOrderIds: false });
        const sellLevels = groupLevels(sells).slice(0, 50);
        const sig = JSON.stringify([buyLevels, sellLevels]);
        if (!force && sig === lastSig) return;
        lastSig = sig;
        if (closed) return;
        const payload = {
          type: 'order-book-updated',
          assetType: 'fish',
          fishId,
          version: Date.now(),
          buyLevels,
          sellLevels,
          nextBuyCursor: null,
          nextSellCursor: null,
          occurredAt: new Date().toISOString(),
        };
        reply.raw.write(`event: order-book-updated\ndata: ${JSON.stringify(payload)}\n\n`);
      } catch {
        // ignore transient query errors while SSE is open
      }
    };

    await pushOrderBook(true);
    const pollTimer = setInterval(() => { void pushOrderBook(false); }, 5_000);
    const pingTimer = setInterval(() => { if (!closed) reply.raw.write(': keep-alive\n\n'); }, 20_000);
    req.raw.on('close', () => {
      closed = true;
      clearInterval(pollTimer);
      clearInterval(pingTimer);
    });
  });

  app.get('/api/barter/orders', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const q = req.query as any;
    const limit = Math.min(30, Math.max(1, Number(q.limit ?? 20)));
    const offset = q.cursor ? parseOffsetCursor(q.cursor) : (Math.max(1, Number(q.page ?? 1)) - 1) * limit;
    const conds: any[] = [eq(schema.barterOffers.status, 'active'), sql`${schema.barterOffers.ownerId} != ${player.id}`];
    if (q.onlyMyTargets === 'true') {
      // offers where wantFishId is in player's inventory
      const inv = await db.select().from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.playerId, player.id));
      const fishIds = inv.filter((i) => i.quantity > 0).map((i) => i.fishId);
      if (fishIds.length) conds.push(inArray(schema.barterOffers.wantFishId, fishIds));
      else return { items: [], nextCursor: null };
    }
    const rawRows = await db.select().from(schema.barterOffers).where(and(...conds)).orderBy(desc(schema.barterOffers.createdAt), asc(schema.barterOffers.id)).limit(limit + 1).offset(offset);
    const { items: rows, nextCursor } = finalizePage(rawRows, offset, limit);
    return { orders: rows.map(barterPublic), items: rows.map(barterPublic), nextCursor, serverTime: new Date().toISOString() };
  });

  app.post('/api/barter/orders', async (req, reply) => {
    const player = await requireAuth(req, reply);
    await assertPlayerAllowedForMarket(player.id);
    const body = z.object({
      giveFishId: z.string(),
      wantFishId: z.string(),
      quantity: z.number().int().min(1).max(1000).default(1),
    }).parse(req.body as any);
    const [giveDef, wantDef] = await Promise.all([
      db.select().from(schema.fish).where(eq(schema.fish.id, body.giveFishId)),
      db.select().from(schema.fish).where(eq(schema.fish.id, body.wantFishId)),
    ]);
    if (!giveDef[0] || !wantDef[0]) throw new AppError('FISH_NOT_FOUND', '鱼种不存在。');
    for (const d of [giveDef[0], wantDef[0]]) {
      const idx = ['common', 'uncommon', 'fine', 'rare', 'epic', 'legendary', 'mythic', 'exotic', 'arcane'].indexOf(d.rarity);
      if (idx < 6) throw new AppError('RARITY_REQUIRED', '仅限神话、奇异、奥秘鱼进行交换。');
    }
    if (giveDef[0].rarity !== wantDef[0].rarity) throw new AppError('RARITY_MISMATCH', '只能同稀有度一比一交换。');
    const inv = (await db.select().from(schema.playerInventoryFish).where(and(
      eq(schema.playerInventoryFish.playerId, player.id), eq(schema.playerInventoryFish.fishId, body.giveFishId),
    )))[0];
    if (!inv || inv.quantity < body.quantity) throw new AppError('INSUFFICIENT_FISH', '鱼获数量不足。');

    await db.transaction(async (tx) => {
      await tx.update(schema.playerInventoryFish).set({ quantity: inv.quantity - body.quantity })
        .where(and(eq(schema.playerInventoryFish.playerId, player.id), eq(schema.playerInventoryFish.fishId, body.giveFishId)));
      await tx.insert(schema.barterOffers).values({
        ownerId: player.id, giveFishId: body.giveFishId, wantFishId: body.wantFishId,
        quantity: body.quantity, expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
      });
    });
    return { success: true, player: await marketPlayer(player.id), serverTime: new Date().toISOString() };
  });

  app.post('/api/barter/orders/:offerId/accept', async (req, reply) => {
    const player = await requireAuth(req, reply);
    await assertPlayerAllowedForMarket(player.id);
    const offerId = String((req.params as any).offerId);
    const offer = (await db.select().from(schema.barterOffers).where(eq(schema.barterOffers.id, offerId)))[0];
    if (!offer || offer.status !== 'active') throw new AppError('OFFER_NOT_FOUND', '交换单不存在或已关闭。');
    if (offer.ownerId === player.id) throw new AppError('SELF_TRADE', '不能交换自己的订单。');

    const [wantInv, giveInv] = await Promise.all([
      db.select().from(schema.playerInventoryFish).where(and(eq(schema.playerInventoryFish.playerId, player.id), eq(schema.playerInventoryFish.fishId, offer.wantFishId))),
      db.select().from(schema.playerInventoryFish).where(and(eq(schema.playerInventoryFish.playerId, offer.ownerId), eq(schema.playerInventoryFish.fishId, offer.giveFishId))),
    ]);
    if (!wantInv[0] || wantInv[0].quantity < offer.quantity) throw new AppError('INSUFFICIENT_FISH', '你的鱼获数量不足。');

    await db.transaction(async (tx) => {
      await tx.update(schema.playerInventoryFish).set({ quantity: wantInv[0].quantity - offer.quantity })
        .where(and(eq(schema.playerInventoryFish.playerId, player.id), eq(schema.playerInventoryFish.fishId, offer.wantFishId)));
      await tx.insert(schema.playerInventoryFish).values({ playerId: player.id, fishId: offer.giveFishId, quantity: offer.quantity })
        .onConflictDoUpdate({ target: [schema.playerInventoryFish.playerId, schema.playerInventoryFish.fishId], set: { quantity: sql`${schema.playerInventoryFish.quantity} + ${offer.quantity}` } });
      // give giver the wanted fish
      await tx.insert(schema.playerInventoryFish).values({ playerId: offer.ownerId, fishId: offer.wantFishId, quantity: offer.quantity })
        .onConflictDoUpdate({ target: [schema.playerInventoryFish.playerId, schema.playerInventoryFish.fishId], set: { quantity: sql`${schema.playerInventoryFish.quantity} + ${offer.quantity}` } });
      await tx.update(schema.barterOffers).set({ status: 'accepted', acceptedAt: new Date() }).where(eq(schema.barterOffers.id, offer.id));
      await tx.insert(schema.barterTrades).values({
        offerId: offer.id, giverId: offer.ownerId, receiverId: player.id,
        giveFishId: offer.giveFishId, wantFishId: offer.wantFishId, quantity: offer.quantity,
      });
    });
    return { success: true, player: await marketPlayer(player.id), serverTime: new Date().toISOString() };
  });

  app.post('/api/barter/orders/:offerId/cancel', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const offerId = String((req.params as any).offerId);
    const offer = (await db.select().from(schema.barterOffers).where(and(eq(schema.barterOffers.id, offerId), eq(schema.barterOffers.ownerId, player.id))))[0];
    if (!offer || offer.status !== 'active') throw new AppError('OFFER_NOT_FOUND', '交换单不存在。');
    await db.transaction(async (tx) => {
      await tx.update(schema.barterOffers).set({ status: 'cancelled', cancelledAt: new Date() }).where(eq(schema.barterOffers.id, offer.id));
      await tx.update(schema.playerInventoryFish).set({ quantity: sql`${schema.playerInventoryFish.quantity} + ${offer.quantity}` })
        .where(and(eq(schema.playerInventoryFish.playerId, player.id), eq(schema.playerInventoryFish.fishId, offer.giveFishId)));
    });
    return { success: true, player: await marketPlayer(player.id), serverTime: new Date().toISOString() };
  });

  app.post('/api/barter/orders/:offerId/fill', async (req, reply) => {
    const player = await requireAuth(req, reply);
    await assertPlayerAllowedForMarket(player.id);
    const offerId = String((req.params as any).offerId);
    const offer = (await db.select().from(schema.barterOffers).where(eq(schema.barterOffers.id, offerId)))[0];
    if (!offer || offer.status !== 'active') throw new AppError('OFFER_NOT_FOUND', '交换单不存在或已关闭。');
    if (offer.ownerId === player.id) throw new AppError('SELF_TRADE', '不能交换自己的订单。');
    const inventory = (await db.select().from(schema.playerInventoryFish).where(and(eq(schema.playerInventoryFish.playerId, player.id), eq(schema.playerInventoryFish.fishId, offer.wantFishId))))[0];
    if (!inventory || inventory.quantity < offer.quantity) throw new AppError('INSUFFICIENT_FISH', '你的鱼获数量不足。');
    await db.transaction(async (tx) => {
      await tx.update(schema.playerInventoryFish).set({ quantity: inventory.quantity - offer.quantity }).where(and(eq(schema.playerInventoryFish.playerId, player.id), eq(schema.playerInventoryFish.fishId, offer.wantFishId)));
      await tx.insert(schema.playerInventoryFish).values({ playerId: player.id, fishId: offer.giveFishId, quantity: offer.quantity }).onConflictDoUpdate({ target: [schema.playerInventoryFish.playerId, schema.playerInventoryFish.fishId], set: { quantity: sql`${schema.playerInventoryFish.quantity} + ${offer.quantity}` } });
      await tx.insert(schema.playerInventoryFish).values({ playerId: offer.ownerId, fishId: offer.wantFishId, quantity: offer.quantity }).onConflictDoUpdate({ target: [schema.playerInventoryFish.playerId, schema.playerInventoryFish.fishId], set: { quantity: sql`${schema.playerInventoryFish.quantity} + ${offer.quantity}` } });
      await tx.update(schema.barterOffers).set({ status: 'accepted', acceptedAt: new Date() }).where(eq(schema.barterOffers.id, offer.id));
      await tx.insert(schema.barterTrades).values({ offerId: offer.id, giverId: offer.ownerId, receiverId: player.id, giveFishId: offer.giveFishId, wantFishId: offer.wantFishId, quantity: offer.quantity });
    });
    return { success: true, player: await marketPlayer(player.id), serverTime: new Date().toISOString() };
  });

  app.delete('/api/barter/orders/:offerId', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const offerId = String((req.params as any).offerId);
    const offer = (await db.select().from(schema.barterOffers).where(and(eq(schema.barterOffers.id, offerId), eq(schema.barterOffers.ownerId, player.id))))[0];
    if (!offer || offer.status !== 'active') throw new AppError('OFFER_NOT_FOUND', '交换单不存在或已关闭。');
    await db.transaction(async (tx) => {
      await tx.update(schema.playerInventoryFish).set({ quantity: sql`${schema.playerInventoryFish.quantity} + ${offer.quantity}` }).where(and(eq(schema.playerInventoryFish.playerId, player.id), eq(schema.playerInventoryFish.fishId, offer.giveFishId)));
      await tx.update(schema.barterOffers).set({ status: 'cancelled', cancelledAt: new Date() }).where(eq(schema.barterOffers.id, offer.id));
    });
    return { success: true, player: await marketPlayer(player.id), serverTime: new Date().toISOString() };
  });

  app.get('/api/market/items/:itemId/order-book', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const itemId = String((req.params as any).itemId);
    const rows = await db.select().from(schema.marketOrders).where(and(eq(schema.marketOrders.assetType, 'item'), eq(schema.marketOrders.itemType, itemId), eq(schema.marketOrders.status, 'active')));
    const levels = (side: 'buy' | 'sell') => {
      const grouped = new Map<number, { unitPrice: number; quantity: number }>();
      for (const row of rows.filter((item) => item.side === side)) {
        const level = grouped.get(row.limitUnitPrice) ?? { unitPrice: row.limitUnitPrice, quantity: 0 };
        level.quantity += row.remainingQuantity;
        grouped.set(row.limitUnitPrice, level);
      }
      return [...grouped.values()].sort((a, b) => side === 'buy' ? b.unitPrice - a.unitPrice : a.unitPrice - b.unitPrice);
    };
    return {
      version: Date.now(),
      item: itemDefinition(itemId),
      holdingQuantity: 0,
      buyLevels: levels('buy'),
      sellLevels: levels('sell'),
      nextBuyCursor: null,
      nextSellCursor: null,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/barter/me/orders', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const q = (req.query ?? {}) as any;
    const limit = Math.min(50, Math.max(1, Number(q.limit ?? 20)));
    const offset = parseOffsetCursor(q.cursor);
    const rawRows = await db.select().from(schema.barterOffers).where(and(
      eq(schema.barterOffers.ownerId, player.id),
      eq(schema.barterOffers.status, 'active'),
    )).orderBy(desc(schema.barterOffers.createdAt), asc(schema.barterOffers.id)).limit(limit + 1).offset(offset);
    const { items: rows, nextCursor } = finalizePage(rawRows, offset, limit);
    return { orders: rows.map(barterPublic), items: rows.map(barterPublic), nextCursor };
  });

  app.get('/api/barter/me/trades', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const q = (req.query ?? {}) as any;
    const limit = Math.min(50, Math.max(1, Number(q.limit ?? 20)));
    const offset = parseOffsetCursor(q.cursor);
    const rawRows = await db.select().from(schema.barterTrades).where(and(
      sql`(${schema.barterTrades.giverId} = ${player.id} OR ${schema.barterTrades.receiverId} = ${player.id})`,
    )).orderBy(desc(schema.barterTrades.createdAt), asc(schema.barterTrades.id)).limit(limit + 1).offset(offset);
    const { items: rows, nextCursor } = finalizePage(rawRows, offset, limit);
    const mapped = rows.map((t) => ({ id: t.id, giveFishId: t.giveFishId, wantFishId: t.wantFishId, quantity: t.quantity, createdAt: t.createdAt.toISOString() }));
    return { trades: mapped, items: mapped, nextCursor };
  });

  if (process.env.NODE_ENV !== 'test') {
    setTimeout(() => {
      sweepOfficialFishBuyback().catch((err) => {
        console.error('[market] initial official buyback sweep failed', err);
      });
    }, 3000);
  }
}

const ITEM_DEFINITIONS: Record<string, { itemId: string; name: string; description: string; imagePath: string; marketSellerFeeBasisPoints: number; category: string }> = {
  furnace_carbon: { itemId: 'furnace_carbon', name: '炉岩碳', description: '用于魔法石升阶与单槽重随。永烬炉海与回环岁海的神器掉落事件分别产出 10 / 12 份，可在道具市场交易。', imagePath: '/items/furnace-carbon.webp', marketSellerFeeBasisPoints: 1500, category: 'material' },
  legendary_gear_crystal: { itemId: 'legendary_gear_crystal', name: '传说结晶', description: '分解同档装备获得，用于装备破限与魔法石培养，可在道具市场交易。', imagePath: '/items/legendary-gear-crystal.webp', marketSellerFeeBasisPoints: 1500, category: 'material' },
  mythic_gear_crystal: { itemId: 'mythic_gear_crystal', name: '神话结晶', description: '分解同档装备获得，用于装备破限与魔法石培养，可在道具市场交易。', imagePath: '/items/mythic-gear-crystal.webp', marketSellerFeeBasisPoints: 1500, category: 'material' },
  exotic_gear_crystal: { itemId: 'exotic_gear_crystal', name: '奇异结晶', description: '分解同档装备获得，用于装备破限与魔法石培养，可在道具市场交易。', imagePath: '/items/exotic-gear-crystal.webp', marketSellerFeeBasisPoints: 1500, category: 'material' },
  relic_fragment_gift_box: { itemId: 'relic_fragment_gift_box', name: '遗物碎片礼盒', description: '开启后固定获得 800 遗物和 80 奥秘碎片。', imagePath: '/items/relic-fragment-gift-box.webp', marketSellerFeeBasisPoints: 1800, category: 'consumable' },
};

async function loadMarketItemCounts(playerId: string, conn: any = db): Promise<Record<string, number>> {
  const row = (await conn.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `player-items:${playerId}`)))[0];
  return row?.value && typeof row.value === 'object' ? { ...(row.value as Record<string, number>) } : {};
}

async function saveMarketItemCounts(playerId: string, value: Record<string, number>, conn: any = db) {
  const key = `player-items:${playerId}`;
  await conn.insert(schema.globalSettings).values({ key, value }).onConflictDoUpdate({ target: schema.globalSettings.key, set: { value, updatedAt: new Date() } });
}

function itemDefinition(itemId: string) {
  return ITEM_DEFINITIONS[itemId] ?? { itemId, name: itemId, description: '', imagePath: '/fish/b_001_common_01.webp', marketSellerFeeBasisPoints: 1000, category: 'material' };
}

async function orderPublicMany(rows: (typeof schema.marketOrders.$inferSelect)[], currentPlayerId?: string) {
  const fishIds = [...new Set(rows.map((row) => row.fishId).filter((id): id is string => !!id))];
  const gearIds = [...new Set(rows.map((row) => row.gearId).filter((id): id is string => !!id))];
  const ownerIds = [...new Set(rows.map((row) => row.ownerId))];
  const [fishRows, gearRows, owners] = await Promise.all([
    fishIds.length ? db.select().from(schema.fish).where(inArray(schema.fish.id, fishIds)) : Promise.resolve([]),
    gearIds.length ? db.select().from(schema.gearItems).where(inArray(schema.gearItems.id, gearIds)) : Promise.resolve([]),
    ownerIds.length ? db.select().from(schema.players).where(inArray(schema.players.id, ownerIds)) : Promise.resolve([]),
  ]);
  const fishMap = new Map(fishRows.map((fish) => [fish.id, fish]));
  const gearMap = new Map(gearRows.map((gear) => [gear.id, gear]));
  const ownerMap = new Map(owners.map((owner) => [owner.id, owner]));
  return rows.map((order) => {
    const fish = order.fishId ? fishMap.get(order.fishId) : null;
    const gear = order.gearId ? gearMap.get(order.gearId) : null;
    const item = order.itemType ? itemDefinition(order.itemType) : null;
    return {
      id: order.id,
      ownerNickname: ownerMap.get(order.ownerId)?.nickname ?? '未知玩家',
      isOwnOrder: order.ownerId === currentPlayerId,
      assetType: order.assetType,
      side: order.side,
      status: order.status,
      limitUnitPrice: order.limitUnitPrice,
      initialQuantity: order.initialQuantity,
      remainingQuantity: order.remainingQuantity,
      grossFilled: order.grossFilled,
      feeCharged: order.feeCharged,
      feeBasisPoints: order.feeBasisPoints,
      escrow: {
        fishQuantity: order.side === 'sell' && order.assetType === 'fish' ? order.remainingQuantity : 0,
        itemQuantity: order.side === 'sell' && order.assetType === 'item' ? order.remainingQuantity : 0,
        gold: order.escrowGold,
        isGearLocked: order.assetType === 'gear',
      },
      asset: fish ? { type: 'fish', fish } : gear ? { type: 'gear', gear: gearPublic(gear) } : item ? { type: 'item', item } : null,
      createdAt: order.createdAt.toISOString(),
      updatedAt: order.updatedAt.toISOString(),
      expiresAt: order.expiresAt.toISOString(),
      filledAt: order.filledAt?.toISOString() ?? null,
      cancelledAt: order.cancelledAt?.toISOString() ?? null,
      expiredAt: order.status === 'expired' ? order.updatedAt.toISOString() : null,
    };
  });
}

async function marketPlayer(playerId: string) {
  const player = (await db.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
  const [context, qqAllowed] = await Promise.all([
    loadPlayerContext(playerId),
    isPlayerAllowedForMarket(player.accountId),
  ]);
  const title = player.equippedTitleId ? (await db.select().from(schema.titles).where(eq(schema.titles.id, player.equippedTitleId)))[0] : null;
  return {
    id: player.id,
    nickname: player.nickname,
    level: player.level,
    experience: player.experience,
    experienceToNextLevel: nextLevelExp(player.level),
    gold: player.gold,
    goldPenaltyTotal: player.goldPenaltyTotal,
    acknowledgedGoldPenaltyTotal: player.acknowledgedGoldPenaltyTotal,
    relics: player.relics,
    fragments: player.fragments,
    unspentStatPoints: player.unspentStatPoints,
    freeRodResetCredits: player.freeRodResetCredits,
    marketAccessStatus: player.marketAccessStatus,
    canAccessMarket: player.marketAccessStatus === 'enabled' && qqAllowed,
    currentBiomeId: player.currentBiomeId,
    equippedRodId: player.equippedRodId,
    selectedBaitId: player.selectedBaitId,
    equippedTitle: title ? {
      id: title.id,
      name: title.name,
      description: title.description,
      imagePath: title.imagePath,
      style: title.textColor ? { textColor: title.textColor, backgroundColor: title.backgroundColor, borderColor: title.borderColor, borderEffect: title.borderEffect } : undefined,
    } : null,
    stats: context.stats,
    reincarnation: {
      round: context.reincarnation.round,
      points: {
        strength: context.reincarnation.strengthPoints,
        intelligence: context.reincarnation.intelligencePoints,
        luck: context.reincarnation.luckPoints,
        endurance: context.reincarnation.endurancePoints,
      },
    },
  };
}

async function cancelMarketOrder(orderId: string, playerId: string) {
  const order = (await db.select().from(schema.marketOrders).where(and(eq(schema.marketOrders.id, orderId), eq(schema.marketOrders.ownerId, playerId))))[0];
  if (!order || order.status !== 'active') throw new AppError('ORDER_NOT_FOUND', '订单不存在或已完成。');

  const cancelledOrder = await db.transaction(async (tx) => {
    if (order.assetType === 'fish' && order.fishId) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'market:fish:' + order.fishId})::bigint)`);
    }
    const [cancelled] = await tx.update(schema.marketOrders)
      .set({ status: 'cancelled', cancelledAt: new Date(), updatedAt: new Date() })
      .where(and(
        eq(schema.marketOrders.id, order.id),
        eq(schema.marketOrders.ownerId, playerId),
        eq(schema.marketOrders.status, 'active'),
      ))
      .returning();
    if (!cancelled) throw new AppError('ORDER_NOT_FOUND', '订单不存在或已完成。');

    if (cancelled.side === 'buy') {
      const refund = cancelled.escrowGold * (cancelled.remainingQuantity / cancelled.initialQuantity);
      await tx.update(schema.players).set({ gold: sql`${schema.players.gold} + ${Math.floor(refund)}` }).where(eq(schema.players.id, playerId));
    } else if (cancelled.assetType === 'fish' && cancelled.fishId) {
      await tx.update(schema.playerInventoryFish).set({ quantity: sql`${schema.playerInventoryFish.quantity} + ${cancelled.remainingQuantity}` })
        .where(and(eq(schema.playerInventoryFish.playerId, playerId), eq(schema.playerInventoryFish.fishId, cancelled.fishId)));
    } else if (cancelled.assetType === 'gear' && cancelled.gearId) {
      await tx.update(schema.gearItems).set({ isMarketListed: false }).where(eq(schema.gearItems.id, cancelled.gearId));
    } else if (cancelled.assetType === 'item' && cancelled.itemType) {
      if (cancelled.itemType === 'relic' || cancelled.itemType === 'fragment') {
        await tx.update(schema.players).set({
          relics: cancelled.itemType === 'relic' ? sql`${schema.players.relics} + ${cancelled.remainingQuantity}` : schema.players.relics,
          fragments: cancelled.itemType === 'fragment' ? sql`${schema.players.fragments} + ${cancelled.remainingQuantity}` : schema.players.fragments,
        }).where(eq(schema.players.id, playerId));
      } else {
        const counts = await loadMarketItemCounts(playerId, tx);
        counts[cancelled.itemType] = (counts[cancelled.itemType] ?? 0) + cancelled.remainingQuantity;
        await saveMarketItemCounts(playerId, counts, tx);
      }
    }
    return cancelled;
  });

  const orderPub = (await orderPublicMany([cancelledOrder], playerId))[0];
  return { success: true, order: orderPub, trades: [], player: await marketPlayer(playerId), serverTime: new Date().toISOString() };
}

async function tryMatch(assetType: string, targetFishId?: string): Promise<(typeof schema.marketTrades.$inferSelect)[]> {
  if (assetType === 'fish' && targetFishId) {
    return matchFishBook(targetFishId);
  }
  const books = await db.select({ fishId: schema.marketOrders.fishId })
    .from(schema.marketOrders)
    .where(and(eq(schema.marketOrders.assetType, assetType), eq(schema.marketOrders.status, 'active'), sql`${schema.marketOrders.fishId} is not null`))
    .groupBy(schema.marketOrders.fishId);
  const allTrades: (typeof schema.marketTrades.$inferSelect)[] = [];
  for (const b of books) {
    if (!b.fishId) continue;
    const trades = await matchFishBook(b.fishId);
    allTrades.push(...trades);
  }
  return allTrades;
}

async function matchFishBook(fishId: string): Promise<(typeof schema.marketTrades.$inferSelect)[]> {
  const fishRow = (await db.select().from(schema.fish).where(eq(schema.fish.id, fishId)))[0];
  if (!fishRow) return [];

  const officialPrice = getOfficialFishBuybackPrice(fishRow);
  const officialBuyerId = officialPrice !== null ? await ensureOfficialBuybackPlayerId() : null;

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'market:fish:' + fishId})::bigint)`);
    const executedTrades: (typeof schema.marketTrades.$inferSelect)[] = [];
    const now = new Date();

    // Phase 1: P2P matching (if official buyback exists, only player bids >= officialPrice outbid it)
    for (let i = 0; i < 50; i++) {
      const [buys, sells] = await Promise.all([
        tx.select().from(schema.marketOrders).where(and(
          eq(schema.marketOrders.assetType, 'fish'),
          eq(schema.marketOrders.fishId, fishId),
          eq(schema.marketOrders.side, 'buy'),
          eq(schema.marketOrders.status, 'active'),
        )).orderBy(desc(schema.marketOrders.limitUnitPrice), asc(schema.marketOrders.createdAt)).limit(50),
        tx.select().from(schema.marketOrders).where(and(
          eq(schema.marketOrders.assetType, 'fish'),
          eq(schema.marketOrders.fishId, fishId),
          eq(schema.marketOrders.side, 'sell'),
          eq(schema.marketOrders.status, 'active'),
        )).orderBy(asc(schema.marketOrders.limitUnitPrice), asc(schema.marketOrders.createdAt)).limit(50),
      ]);

      let buy: typeof buys[number] | undefined;
      let sell: typeof sells[number] | undefined;
      for (const b of buys) {
        if (officialPrice !== null && b.limitUnitPrice < officialPrice) break;
        const s = sells.find((candidate) => candidate.ownerId !== b.ownerId && candidate.limitUnitPrice <= b.limitUnitPrice);
        if (s) {
          buy = b;
          sell = s;
          break;
        }
      }
      if (!buy || !sell) break;

      const price = resolveFishOrderExecutionPrice({
        buyPrice: buy.limitUnitPrice,
        sellPrice: sell.limitUnitPrice,
        buyCreatedAt: buy.createdAt,
        sellCreatedAt: sell.createdAt,
      });
      const qty = Math.min(buy.remainingQuantity, sell.remainingQuantity);
      const gross = qty * price;
      const buyRefund = Math.max(0, (buy.limitUnitPrice - price) * qty);
      const fee = Math.floor(gross * (sell.feeBasisPoints ?? FEE_BP) / 10000);
      const sellerNet = gross - fee;

      await tx.update(schema.marketOrders).set({
        remainingQuantity: sell.remainingQuantity - qty,
        grossFilled: sell.grossFilled + gross,
        feeCharged: sell.feeCharged + fee,
        status: sell.remainingQuantity - qty <= 0 ? 'filled' : 'active',
        filledAt: sell.remainingQuantity - qty <= 0 ? now : undefined,
        updatedAt: now,
      }).where(eq(schema.marketOrders.id, sell.id));
      await tx.update(schema.marketOrders).set({
        remainingQuantity: buy.remainingQuantity - qty,
        grossFilled: buy.grossFilled + gross,
        status: buy.remainingQuantity - qty <= 0 ? 'filled' : 'active',
        filledAt: buy.remainingQuantity - qty <= 0 ? now : undefined,
        updatedAt: now,
      }).where(eq(schema.marketOrders.id, buy.id));

      await tx.update(schema.players).set({ gold: sql`${schema.players.gold} + ${sellerNet}` }).where(eq(schema.players.id, sell.ownerId));
      if (buyRefund > 0) {
        await tx.update(schema.players).set({ gold: sql`${schema.players.gold} + ${buyRefund}` }).where(eq(schema.players.id, buy.ownerId));
      }
      const [tradeRow] = await tx.insert(schema.marketTrades).values({
        assetType: 'fish', fishId, unitPrice: price, quantity: qty,
        sellerId: sell.ownerId, buyerId: buy.ownerId,
        sellerOrderId: sell.id, buyerOrderId: buy.id,
      }).returning();
      if (tradeRow) executedTrades.push(tradeRow);

      await tx.insert(schema.playerInventoryFish).values({ playerId: buy.ownerId, fishId, quantity: qty })
        .onConflictDoUpdate({ target: [schema.playerInventoryFish.playerId, schema.playerInventoryFish.fishId], set: { quantity: sql`${schema.playerInventoryFish.quantity} + ${qty}` } });
    }

    // Phase 2: Official Buyback settles remaining qualifying sell orders at 3x standard price
    if (officialPrice !== null && officialBuyerId) {
      const qualifyingSells = await tx.select().from(schema.marketOrders).where(and(
        eq(schema.marketOrders.assetType, 'fish'),
        eq(schema.marketOrders.fishId, fishId),
        eq(schema.marketOrders.side, 'sell'),
        eq(schema.marketOrders.status, 'active'),
        lte(schema.marketOrders.limitUnitPrice, officialPrice),
      )).orderBy(asc(schema.marketOrders.limitUnitPrice), asc(schema.marketOrders.createdAt));

      for (const sell of qualifyingSells) {
        if (sell.ownerId === officialBuyerId) continue;
        const qty = sell.remainingQuantity;
        if (qty <= 0) continue;
        const gross = qty * officialPrice;
        const fee = Math.floor(gross * (sell.feeBasisPoints ?? FEE_BP) / 10000);
        const sellerNet = gross - fee;

        await tx.update(schema.marketOrders).set({
          remainingQuantity: 0,
          grossFilled: sell.grossFilled + gross,
          feeCharged: sell.feeCharged + fee,
          status: 'filled',
          filledAt: now,
          updatedAt: now,
        }).where(eq(schema.marketOrders.id, sell.id));

        await tx.update(schema.players).set({ gold: sql`${schema.players.gold} + ${sellerNet}` }).where(eq(schema.players.id, sell.ownerId));

        const [tradeRow] = await tx.insert(schema.marketTrades).values({
          assetType: 'fish',
          fishId,
          unitPrice: officialPrice,
          quantity: qty,
          sellerId: sell.ownerId,
          buyerId: officialBuyerId,
          sellerOrderId: sell.id,
          buyerOrderId: null,
        }).returning();
        if (tradeRow) executedTrades.push(tradeRow);
      }
    }

    return executedTrades;
  });
}

export async function sweepOfficialFishBuyback(): Promise<number> {
  const candidates = await db
    .select({ fishId: schema.marketOrders.fishId })
    .from(schema.marketOrders)
    .innerJoin(schema.fish, eq(schema.marketOrders.fishId, schema.fish.id))
    .where(and(
      eq(schema.marketOrders.assetType, 'fish'),
      eq(schema.marketOrders.side, 'sell'),
      eq(schema.marketOrders.status, 'active'),
      inArray(schema.fish.rarity, ['exotic', 'arcane']),
      sql`${schema.marketOrders.limitUnitPrice} <= ${schema.fish.sellPrice} * 3`,
    ));

  const fishIds = [...new Set(candidates.map((c) => c.fishId).filter((id): id is string => Boolean(id)))];
  let settledCount = 0;
  for (const fishId of fishIds) {
    const trades = await matchFishBook(fishId);
    settledCount += trades.length;
  }
  return settledCount;
}

function orderPublic(o: typeof schema.marketOrders.$inferSelect) {
  return {
    id: o.id,
    ownerNickname: '',
    isOwnOrder: false,
    assetType: o.assetType,
    side: o.side,
    status: o.status,
    limitUnitPrice: o.limitUnitPrice,
    initialQuantity: o.initialQuantity,
    remainingQuantity: o.remainingQuantity,
    grossFilled: o.grossFilled,
    feeCharged: o.feeCharged,
    feeBasisPoints: o.feeBasisPoints,
    escrow: { fishQuantity: 0, itemQuantity: 0, gold: o.escrowGold, isGearLocked: o.assetType === 'gear' },
    asset: null,
    createdAt: o.createdAt.toISOString(),
    updatedAt: o.updatedAt.toISOString(),
    expiresAt: o.expiresAt.toISOString(),
    filledAt: o.filledAt?.toISOString() ?? null,
    cancelledAt: o.cancelledAt?.toISOString() ?? null,
    expiredAt: null,
  };
}

async function tradePublicMany(rows: (typeof schema.marketTrades.$inferSelect)[], currentPlayerId: string) {
  if (!rows.length) return [];
  const fishIds = [...new Set(rows.map((r) => r.fishId).filter((id): id is string => !!id))];
  const orderIds = [...new Set(rows.map((r) => r.sellerOrderId).filter((id): id is string => !!id))];
  const playerIds = [...new Set(rows.flatMap((r) => [r.buyerId, r.sellerId]).filter(Boolean))];

  const [fishRows, orderRows, playerRows] = await Promise.all([
    fishIds.length ? db.select().from(schema.fish).where(inArray(schema.fish.id, fishIds)) : Promise.resolve([]),
    orderIds.length ? db.select().from(schema.marketOrders).where(inArray(schema.marketOrders.id, orderIds)) : Promise.resolve([]),
    playerIds.length ? db.select().from(schema.players).where(inArray(schema.players.id, playerIds)) : Promise.resolve([]),
  ]);

  const gearIds = [...new Set(orderRows.map((o) => o.gearId).filter((id): id is string => !!id))];
  const gearRows = gearIds.length ? await db.select().from(schema.gearItems).where(inArray(schema.gearItems.id, gearIds)) : [];

  const fishMap = new Map(fishRows.map((f) => [f.id, f]));
  const orderMap = new Map(orderRows.map((o) => [o.id, o]));
  const gearMap = new Map(gearRows.map((g) => [g.id, g]));
  const playerMap = new Map(playerRows.map((p) => [p.id, p]));

  return rows.map((t) => {
    const order = t.sellerOrderId ? orderMap.get(t.sellerOrderId) : null;
    const buyer = playerMap.get(t.buyerId);
    const gross = Number(t.unitPrice) * Number(t.quantity);
    const feeBp = order?.feeBasisPoints ?? FEE_BP;
    const fee = Math.floor(gross * feeBp / 10000);
    const sellerProceeds = Math.max(0, gross - fee);
    const role: 'buyer' | 'seller' = t.buyerId === currentPlayerId ? 'buyer' : 'seller';

    let asset: any;
    if (t.assetType === 'gear') {
      const gear = order?.gearId ? gearMap.get(order.gearId) : null;
      asset = {
        type: 'gear',
        gear: gear ? gearPublic(gear) : {
          id: order?.gearId ?? t.id,
          name: '已成交装备',
          rarity: 'common',
          slot: 'head',
          quality: 0,
          upgradeLevel: 0,
          specialAffixes: [],
        },
      };
    } else if (t.assetType === 'item') {
      const itemId = order?.itemType ?? 'relic';
      asset = { type: 'item', item: itemDefinition(itemId) };
    } else {
      const f = t.fishId ? fishMap.get(t.fishId) : null;
      asset = {
        type: 'fish',
        fish: f ?? { id: t.fishId ?? '', name: t.fishId ?? '未知鱼获', rarity: 'common', biomeId: 'b_001', sellPrice: 0, imagePath: '' },
      };
    }

    return {
      id: t.id,
      assetType: t.assetType,
      role,
      asset,
      fishId: t.fishId,
      unitPrice: Number(t.unitPrice),
      quantity: Number(t.quantity),
      gross,
      fee,
      sellerProceeds,
      sellerId: t.sellerId,
      buyerId: t.buyerId,
      buyer: {
        publicId: buyer?.publicId ?? 0,
        nickname: buyer?.nickname ?? '未知玩家',
      },
      listedAt: (order?.createdAt ?? t.createdAt).toISOString(),
      createdAt: t.createdAt.toISOString(),
    };
  });
}

function barterPublic(o: typeof schema.barterOffers.$inferSelect) {
  return {
    id: o.id,
    ownerId: o.ownerId,
    giveFishId: o.giveFishId,
    wantFishId: o.wantFishId,
    quantity: o.quantity,
    status: o.status,
    createdAt: o.createdAt.toISOString(),
    expiresAt: o.expiresAt.toISOString(),
  };
}

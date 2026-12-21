import { and, asc, eq, lte, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { closeMarketOrder, settleExpiredGearOrders } from './marketOrderLifecycle.js';
/**
 * 市场超时下架（7 天到期）统一结算：
 * - 装备单沿用 settleExpiredGearOrders；
 * - 鱼卖单到期：剩余鱼退回卖家背包；鱼求购单到期：托管金币按剩余比例退回；
 * - 交换单到期：未成交的付出鱼退回挂单人背包。
 * 全程复用既有关闭逻辑（closeMarketOrder / 交换单退仓），不复制资产处理代码。
 * 鱼单每轮最多处理 limit 张（处理完即移出筛选集）；交换单同样按批处理，由每 30 秒的超时任务接力清完。
 */
/** 到期鱼单：卖单退鱼、求购单退金币，状态置为 expired。传 fishId 时只结算该鱼种（盘口打开时用）。 */
export async function settleExpiredFishOrders(options = {}) {
    const limit = options.limit ?? 200;
    const rows = await db.select({ id: schema.marketOrders.id }).from(schema.marketOrders).where(and(eq(schema.marketOrders.assetType, 'fish'), eq(schema.marketOrders.status, 'active'), options.fishId ? eq(schema.marketOrders.fishId, options.fishId) : undefined, sql `${schema.marketOrders.remainingQuantity} > 0`, lte(schema.marketOrders.expiresAt, new Date()))).orderBy(asc(schema.marketOrders.expiresAt), asc(schema.marketOrders.id)).limit(limit);
    let settled = 0;
    for (const row of rows) {
        try {
            await closeMarketOrder(row.id, { status: 'expired' });
            settled += 1;
        }
        catch (error) {
            const code = error?.code;
            if (!['ORDER_NOT_FOUND', 'ORDER_NOT_EXPIRED'].includes(String(code)))
                throw error;
        }
    }
    return settled;
}
/** 交换单到期：未成交的付出鱼退回挂单人，状态置为 expired。 */
export async function settleExpiredBarterOffers(limit = 200) {
    const rows = await db.select({ id: schema.barterOffers.id }).from(schema.barterOffers).where(and(eq(schema.barterOffers.status, 'active'), sql `${schema.barterOffers.expiresAt} <= now()`)).orderBy(asc(schema.barterOffers.expiresAt), asc(schema.barterOffers.id)).limit(limit);
    let settled = 0;
    for (const row of rows) {
        const done = await db.transaction(async (tx) => {
            // 与接单路径同序：先锁交换单行再退仓，避免和真人/人机接单并发退仓两次。
            const [order] = await tx.select().from(schema.barterOffers).where(and(eq(schema.barterOffers.id, row.id), eq(schema.barterOffers.status, 'active'))).for('update');
            if (!order || order.expiresAt.getTime() > Date.now())
                return false;
            const items = await tx.select().from(schema.barterItems).where(eq(schema.barterItems.barterOfferId, order.id));
            for (const item of items) {
                const left = Number(item.remainingQuantity);
                if (item.kind !== 'offer' || left <= 0)
                    continue;
                await tx.insert(schema.playerInventoryFish).values({ playerId: order.ownerId, fishId: item.fishId, quantity: left, totalCaught: 0, lastCaughtAt: new Date() })
                    .onConflictDoUpdate({
                    target: [schema.playerInventoryFish.playerId, schema.playerInventoryFish.fishId],
                    set: { quantity: sql `${schema.playerInventoryFish.quantity} + ${left}` },
                });
            }
            await tx.update(schema.barterOffers).set({ status: 'expired', updatedAt: new Date() })
                .where(and(eq(schema.barterOffers.id, order.id), eq(schema.barterOffers.status, 'active')));
            return true;
        });
        if (done)
            settled += 1;
    }
    return settled;
}
/** 一次扫完三类到期单（装备 / 鱼市 / 交换）。任意一类失败都不影响其他类的结算。 */
export async function sweepExpiredMarketOrders() {
    const result = { gear: 0, fish: 0, barter: 0 };
    try {
        result.gear = await settleExpiredGearOrders();
    }
    catch (e) {
        console.error('[expiry] gear order sweep error', e);
    }
    try {
        result.fish = await settleExpiredFishOrders();
    }
    catch (e) {
        console.error('[expiry] fish order sweep error', e);
    }
    try {
        result.barter = await settleExpiredBarterOffers();
    }
    catch (e) {
        console.error('[expiry] barter offer sweep error', e);
    }
    return result;
}

import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { grantGlobalBuff } from './buffs.js';
/** 人机只购买奥秘碎片商店里的这两款全服增益：万流共鸣（经验）与淘金热潮（金币） */
export const BOT_FRAGMENT_SHOP_PRODUCT_IDS = ['fragment-xp', 'fragment-gold'];
/** 每个 tick（60s）以此概率尝试一次购买 → 平均约 20 分钟一次（"不时"购买） */
export const BOT_FRAGMENT_SHOP_PURCHASE_PROBABILITY = 0.05;
/** 排队保护：同类全服增益剩余时长已超过 24 小时则不再叠加购买，避免队列无限增长 */
export const BOT_FRAGMENT_SHOP_MAX_QUEUE_MS = 24 * 3600_000;
/**
 * 人机不时购买碎片商店的全服增益：
 * - 随机挑一名人机与一款商品（万流共鸣/淘金热潮），碎片足够才扣款购买；
 * - 复用玩家购买的 grantGlobalBuff 排队逻辑（同类同档位剩余时长累加）；
 * - 同类增益排队超过 24h 时退款跳过，防止 buff 队列无限膨胀。
 */
export async function runBotFragmentShopPurchases(botPlayerIds, rng = Math.random) {
    if (!botPlayerIds.length || rng() >= BOT_FRAGMENT_SHOP_PURCHASE_PROBABILITY)
        return { purchased: 0 };
    const products = await db.select().from(schema.shopBuffs)
        .where(inArray(schema.shopBuffs.id, BOT_FRAGMENT_SHOP_PRODUCT_IDS));
    if (!products.length)
        return { purchased: 0 };
    const product = products[Math.min(products.length - 1, Math.floor(rng() * products.length))];
    const playerId = botPlayerIds[Math.min(botPlayerIds.length - 1, Math.floor(rng() * botPlayerIds.length))];
    const price = Number(product.price);
    if (!Number.isFinite(price) || price <= 0)
        return { purchased: 0 };
    try {
        const ok = await db.transaction(async (tx) => {
            const deducted = await tx.update(schema.players)
                .set({ fragments: sql `${schema.players.fragments} - ${price}` })
                .where(and(eq(schema.players.id, playerId), sql `${schema.players.fragments} >= ${price}`))
                .returning({ id: schema.players.id });
            if (!deducted.length)
                return false; // 碎片不足：不购买
            const rows = await tx.select().from(schema.globalBuffs).where(and(eq(schema.globalBuffs.buffType, product.buffCategory), eq(schema.globalBuffs.bonusBasisPoints, product.bonusBasisPoints)));
            const nowMs = Date.now();
            const remainingMs = rows.reduce((sum, row) => sum + Math.max(0, row.endsAt.getTime() - nowMs), 0);
            if (remainingMs > BOT_FRAGMENT_SHOP_MAX_QUEUE_MS) {
                // 队列已过长：退款并跳过本次购买
                await tx.update(schema.players)
                    .set({ fragments: sql `${schema.players.fragments} + ${price}` })
                    .where(eq(schema.players.id, playerId));
                return false;
            }
            await grantGlobalBuff(tx, {
                purchaserId: playerId,
                buffType: product.buffCategory,
                bonusBasisPoints: product.bonusBasisPoints,
                durationSeconds: product.durationSeconds,
            });
            return true;
        });
        return ok ? { purchased: 1, productId: product.id } : { purchased: 0 };
    }
    catch (err) {
        console.error('[bot] fragment shop purchase error', err);
        return { purchased: 0 };
    }
}

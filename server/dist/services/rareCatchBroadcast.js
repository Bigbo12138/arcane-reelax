import * as schema from '../db/schema.js';
/**
 * 珍稀钓获全局播报：exotic/arcane 鱼获写入 rare_catch 通知（arcane 展示 60s、exotic 30s），
 * 礼盒写入 arcane_surge_gift_box。真人钓鱼结算与人机模拟共用同一逻辑，
 * 因此人机的珍稀钓获也会出现在珍稀钓获记录与全服播报中。
 */
export async function broadcastRareCatchTx(tx, playerId, results) {
    const rare = results.find((r) => r.kind === 'fish' && ['exotic', 'arcane'].includes(r.rarity));
    if (rare) {
        const durationMs = rare.rarity === 'arcane' ? 60 * 1000 : 30 * 1000;
        const startsAt = new Date(rare.caughtAt ?? Date.now());
        await tx.insert(schema.globalNotifications).values({
            kind: 'rare_catch',
            playerId,
            fishId: rare.fishId,
            quantity: rare.quantity ?? 1,
            startsAt,
            endsAt: new Date(startsAt.getTime() + durationMs),
        });
    }
    const giftBoxes = results.filter((r) => Number(r.giftBoxCount ?? 0) > 0);
    if (giftBoxes.length > 0) {
        const totalBoxes = giftBoxes.reduce((sum, r) => sum + Number(r.giftBoxCount ?? 0), 0);
        const startsAt = new Date(giftBoxes[0].caughtAt ?? Date.now());
        await tx.insert(schema.globalNotifications).values({
            kind: 'arcane_surge_gift_box',
            playerId,
            fishId: null,
            quantity: totalBoxes,
            startsAt,
            endsAt: new Date(startsAt.getTime() + 60 * 1000),
        });
    }
}

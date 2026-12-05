import { and, asc, eq, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { MARKET_CONFIG } from '../constants.js';
import { matchFishBook } from '../routes/market.js';
import { loadBotConfig, pickMarketSellMultiplier } from './botConfig.js';
export const BOT_EMAIL_SUFFIX = '@bot.reelax.local';
export const BOT_FISH_LISTING_PRICE_MULTIPLIERS = {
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
export function isBotAccountEmail(email) {
    return typeof email === 'string' && email.toLowerCase().endsWith(BOT_EMAIL_SUFFIX);
}
export function getBotFishListingMultiplier(rarity) {
    return BOT_FISH_LISTING_PRICE_MULTIPLIERS[rarity] ?? 1.0;
}
export function getBotFishListingUnitPrice(fish, marketSellMultiplier = 1) {
    const mult = Number.isFinite(marketSellMultiplier) && marketSellMultiplier > 0 ? marketSellMultiplier : 1;
    return Math.max(1, Math.round(fish.sellPrice * getBotFishListingMultiplier(fish.rarity) * mult));
}
/**
 * Consolidates newly caught bot fish into at most one active bot sell order per (fishId, unitPrice),
 * then runs matchFishBook(fishId) so resting player buy orders can fill immediately.
 */
export async function listBotCaughtFishOnMarket(entries, fishById) {
    let listedSpecies = 0;
    let listedQuantity = 0;
    const botCfg = await loadBotConfig();
    for (const [fishId, entry] of entries) {
        const quantity = Math.floor(Number(entry.quantity ?? 0));
        if (quantity <= 0)
            continue;
        const fish = fishById.get(fishId);
        if (!fish || !Number.isFinite(fish.sellPrice) || fish.sellPrice <= 0)
            continue;
        const unitPrice = getBotFishListingUnitPrice(fish, pickMarketSellMultiplier(botCfg));
        const now = new Date();
        const expiresAt = new Date(now.getTime() + MARKET_CONFIG.orderDurationSeconds * 1000);
        try {
            await db.transaction(async (tx) => {
                await tx.execute(sql `SELECT pg_advisory_xact_lock(hashtext(${'market:fish:' + fishId})::bigint)`);
                const existing = (await tx
                    .select({ id: schema.marketOrders.id })
                    .from(schema.marketOrders)
                    .innerJoin(schema.players, eq(schema.marketOrders.ownerId, schema.players.id))
                    .innerJoin(schema.accounts, eq(schema.players.accountId, schema.accounts.id))
                    .where(and(eq(schema.marketOrders.assetType, 'fish'), eq(schema.marketOrders.fishId, fishId), eq(schema.marketOrders.side, 'sell'), eq(schema.marketOrders.status, 'active'), eq(schema.marketOrders.limitUnitPrice, unitPrice), sql `LOWER(${schema.accounts.email}) LIKE '%@bot.reelax.local'`))
                    .orderBy(asc(schema.marketOrders.createdAt))
                    .limit(1))[0];
                if (existing) {
                    await tx.update(schema.marketOrders).set({
                        initialQuantity: sql `${schema.marketOrders.initialQuantity} + ${quantity}`,
                        remainingQuantity: sql `${schema.marketOrders.remainingQuantity} + ${quantity}`,
                        updatedAt: now,
                        expiresAt,
                    }).where(eq(schema.marketOrders.id, existing.id));
                }
                else {
                    await tx.insert(schema.marketOrders).values({
                        ownerId: entry.sellerId,
                        assetType: 'fish',
                        side: 'sell',
                        status: 'active',
                        limitUnitPrice: unitPrice,
                        initialQuantity: quantity,
                        remainingQuantity: quantity,
                        feeBasisPoints: MARKET_CONFIG.sellerFeeBasisPoints,
                        fishId,
                        createdAt: now,
                        updatedAt: now,
                        expiresAt,
                    });
                }
            });
            await matchFishBook(fishId);
            listedSpecies += 1;
            listedQuantity += quantity;
        }
        catch (err) {
            console.error('[bot] market fish listing error', fishId, err);
        }
    }
    return { listedSpecies, listedQuantity };
}

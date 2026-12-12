import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { loadBotConfig } from './botConfig.js';
import { loadSacrificeWindowHours, extensionFromRounds, latestOtherSurgeEnd, laterSurgeEnd, roundWindowBounds, surgeEndsAtOnComplete } from './sacrificeWindow.js';
import { ARCANE_SACRIFICE_FISH_POINTS, planFishContribution } from './routeAssistantSacrifice.js';
import { invalidateArcaneSurgeWeatherCache, consumeArcaneSurgeOverride } from './weather.js';
import { serverNow } from './testClock.js';
const ALLOWED_FISH_RARITIES = Object.keys(ARCANE_SACRIFICE_FISH_POINTS);
const ASSET_CHANGED_SENTINEL = 'BOT_SACRIFICE_ASSET_CHANGED';
function chinaDate(d = serverNow()) {
    const p = (n) => String(n).padStart(2, '0');
    const china = new Date(d.getTime() + 8 * 3600 * 1000);
    return `${china.getUTCFullYear()}-${p(china.getUTCMonth() + 1)}-${p(china.getUTCDate())}`;
}
/** 偏移衰减常数：越大偏移越集中在低位。K=45 时非零分支中位偏移≈1.5%、P(>5%|非零)≈9.4%。 */
export const DONATION_OFFSET_K = 45;
/** 大多数捐赠保持设定倍率：以此概率直接返回 0 偏移（恰好按设定百分比捐赠）。 */
export const DONATION_OFFSET_ZERO_PROBABILITY = 0.8;
/**
 * 捐赠偏移量（百分点）：在基础捐赠倍率之上额外多捐的比例。
 * - 80% 的捐赠偏移为 0，恰好按设定倍率捐赠（大多保持设定值）；
 * - 其余 20% 叠加一个小额偏移：offset = maxOffset · t/(t+K)，t = -ln(1-u) ~ Exp(1)。
 *   t/(t+K) ∈ [0,1) 单调递增、上界 1，故 offset 渐近 maxOffset=(100-rate) 而永不可达。
 * 综合分布下 P(偏移>5%) ≤ 2%（最坏 rate→0 时约 1.87%），超过设定值 5% 的捐赠很少。
 */
export function rollDonationOffsetPercent(ratePercent, rng = Math.random) {
    const maxOffset = Math.max(0, 100 - Math.max(0, Number.isFinite(ratePercent) ? ratePercent : 0));
    if (maxOffset <= 0)
        return 0;
    if (rng() < DONATION_OFFSET_ZERO_PROBABILITY)
        return 0;
    const u = Math.min(1 - 1e-12, Math.max(0, rng()));
    const t = -Math.log(1 - u);
    return maxOffset * (t / (t + DONATION_OFFSET_K));
}
/**
 * 人机捐赠额：基数是「全服本轮献祭目标」，不是人机自身资产。
 * 大多数恰好捐「目标 × 捐赠倍率%」，少数叠加一个小额随机偏移（>5% 的占比 ≤2%，渐近 100%）。
 * 资产低于最低捐赠额（目标×倍率% 向下取整）时返回 0（不捐赠）；
 * 资产够最低额但不足期望额时捐出全部资产。
 */
export function planBotDonationAmount(roundTarget, assets, ratePercent, rng = Math.random) {
    if (!Number.isFinite(roundTarget) || roundTarget <= 0 || !Number.isFinite(assets) || assets <= 0 || !Number.isFinite(ratePercent) || ratePercent <= 0)
        return 0;
    const minimum = Math.floor((roundTarget * ratePercent) / 100);
    if (minimum <= 0 || assets < minimum)
        return 0;
    const ratio = Math.min(100, ratePercent + rollDonationOffsetPercent(ratePercent, rng));
    const amount = Math.floor((roundTarget * ratio) / 100);
    return Math.max(minimum, Math.min(Math.floor(assets), amount));
}
/**
 * 奥术献祭窗口期内，人机按捐赠倍率向当前开放轮次捐赠（每轮每人机只捐一次）：
 * - 捐赠基数 = 全服本轮献祭目标：总额 = 目标 × (设定倍率 + 一次性偏移)，偏移分布：80% 为 0、>5% 占比 ≤2%；
 * - 窗口开始后的首个 tick 立即捐赠，不做时刻分散——允许一瞬间捐满；
 * - 金币/遗物轮：直接扣减对应资产；鱼获轮：从市场在售挂单中扣减并按稀有度计分；
 * - 资产不够最低捐赠额（目标×倍率%）的人机跳过，之后资产补足仍可捐（仍只一次）；
 * - 达标后窗口期内未捐过的人机仍可捐赠（溢出）；溢出延长在窗口结束结算时一次性追加；
 * - 奖励由定时任务在窗口结束时统一结算。
 */
export async function runBotSacrificeDonations(botPlayerIds) {
    const empty = { donatedBots: 0, contributionValue: 0, roundCompleted: false };
    const cfg = await loadBotConfig();
    if (!cfg.enabled || cfg.donationRatePercent <= 0 || botPlayerIds.length === 0)
        return empty;
    const now = serverNow();
    const today = chinaDate(now);
    const windowHours = await loadSacrificeWindowHours();
    let donatedBots = 0;
    let contributionValue = 0;
    let roundCompleted = false;
    for (const playerId of botPlayerIds) {
        try {
            const outcome = await db.transaction(async (tx) => {
                const lockedRoundRes = await tx.execute(sql `
          SELECT id, resource_type, target, progress, round_number, completed_at, opens_at
          FROM "arcane_sacrifice_rounds"
          WHERE day_date = ${today} AND status = 'open'
          ORDER BY round_number ASC
          LIMIT 1
          FOR UPDATE
        `);
                const round = lockedRoundRes.rows?.[0] ?? (Array.isArray(lockedRoundRes) ? lockedRoundRes[0] : null);
                if (!round)
                    return { stop: true };
                // 按轮次校验窗口期（第二轮 max(14:00, 第一轮涌流结束)）
                const todayRounds = await tx.select({
                    id: schema.arcaneSacrificeRounds.id,
                    completedAt: schema.arcaneSacrificeRounds.completedAt,
                    effectEndsAt: schema.arcaneSacrificeRounds.effectEndsAt,
                }).from(schema.arcaneSacrificeRounds)
                    .where(eq(schema.arcaneSacrificeRounds.dayDate, today))
                    .orderBy(schema.arcaneSacrificeRounds.roundNumber);
                const opensAt = round.opens_at ? new Date(round.opens_at) : null;
                const bounds = roundWindowBounds(today, Number(round.round_number), windowHours, extensionFromRounds(todayRounds, today), opensAt);
                if (now >= bounds.endAt) {
                    return { stop: true };
                }
                // 每轮只捐一次：本轮已有贡献记录则跳过（排行榜总额 = 全服目标 × (设定倍率+偏移)）
                const already = await tx.select({ id: schema.arcaneSacrificeContributions.id })
                    .from(schema.arcaneSacrificeContributions)
                    .where(and(eq(schema.arcaneSacrificeContributions.roundId, round.id), eq(schema.arcaneSacrificeContributions.playerId, playerId)))
                    .limit(1);
                if (already.length)
                    return {};
                let value = 0;
                let inputQuantity = 0;
                if (round.resource_type === 'gold' || round.resource_type === 'relic') {
                    const isGold = round.resource_type === 'gold';
                    const assetColumn = isGold ? schema.players.gold : schema.players.relics;
                    const playerRow = (await tx.select({ assets: assetColumn }).from(schema.players).where(eq(schema.players.id, playerId)))[0];
                    const amount = planBotDonationAmount(Number(round.target), Number(playerRow?.assets ?? 0), cfg.donationRatePercent);
                    if (amount <= 0)
                        return {};
                    const deducted = isGold
                        ? await tx.update(schema.players)
                            .set({ gold: sql `${schema.players.gold} - ${amount}` })
                            .where(and(eq(schema.players.id, playerId), sql `${schema.players.gold} >= ${amount}`))
                            .returning({ id: schema.players.id })
                        : await tx.update(schema.players)
                            .set({ relics: sql `${schema.players.relics} - ${amount}` })
                            .where(and(eq(schema.players.id, playerId), sql `${schema.players.relics} >= ${amount}`))
                            .returning({ id: schema.players.id });
                    if (!deducted.length)
                        return {};
                    value = amount;
                    inputQuantity = amount;
                }
                else if (round.resource_type === 'fish') {
                    // 人机钓获的鱼立即挂单出售，因此其鱼资产 = 活跃卖单剩余数量
                    const orders = await tx.select({
                        orderId: schema.marketOrders.id,
                        fishId: schema.marketOrders.fishId,
                        rarity: schema.fish.rarity,
                        remaining: schema.marketOrders.remainingQuantity,
                        createdAt: schema.marketOrders.createdAt,
                    })
                        .from(schema.marketOrders)
                        .innerJoin(schema.fish, eq(schema.fish.id, schema.marketOrders.fishId))
                        .where(and(eq(schema.marketOrders.ownerId, playerId), eq(schema.marketOrders.assetType, 'fish'), eq(schema.marketOrders.side, 'sell'), eq(schema.marketOrders.status, 'active'), inArray(schema.fish.rarity, ALLOWED_FISH_RARITIES)));
                    const inventoryByRarity = {};
                    let assetPoints = 0;
                    for (const o of orders) {
                        const qty = Math.max(0, Number(o.remaining ?? 0));
                        if (qty <= 0)
                            continue;
                        inventoryByRarity[o.rarity] = (inventoryByRarity[o.rarity] ?? 0) + qty;
                        assetPoints += qty * (ARCANE_SACRIFICE_FISH_POINTS[o.rarity] ?? 0);
                    }
                    // 基数是全服本轮目标（点数）：资产低于最低捐赠额（目标×倍率%）则不捐
                    const roundTarget = Number(round.target);
                    const minimum = Math.floor((roundTarget * cfg.donationRatePercent) / 100);
                    if (minimum <= 0 || assetPoints < minimum)
                        return {};
                    const ratio = Math.min(100, cfg.donationRatePercent + rollDonationOffsetPercent(cfg.donationRatePercent));
                    const desired = Math.max(minimum, Math.min(assetPoints, Math.floor((roundTarget * ratio) / 100)));
                    const plan = planFishContribution({
                        needed: desired,
                        maximumContribution: desired,
                        allowedRarities: ALLOWED_FISH_RARITIES,
                        inventoryByRarity,
                    });
                    if (!plan)
                        return {};
                    for (const step of plan.steps) {
                        let toTake = step.quantity;
                        const rarityOrders = orders
                            .filter((o) => o.rarity === step.rarity && Number(o.remaining ?? 0) > 0)
                            .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
                        for (const o of rarityOrders) {
                            if (toTake <= 0)
                                break;
                            const take = Math.min(toTake, Number(o.remaining));
                            if (take <= 0)
                                continue;
                            await tx.execute(sql `SELECT pg_advisory_xact_lock(hashtext(${'market:fish:' + o.fishId})::bigint)`);
                            const updated = await tx.update(schema.marketOrders)
                                .set({
                                remainingQuantity: sql `${schema.marketOrders.remainingQuantity} - ${take}`,
                                initialQuantity: sql `${schema.marketOrders.initialQuantity} - ${take}`,
                                updatedAt: new Date(),
                            })
                                .where(and(eq(schema.marketOrders.id, o.orderId), sql `${schema.marketOrders.remainingQuantity} >= ${take}`))
                                .returning({ remaining: schema.marketOrders.remainingQuantity });
                            if (!updated.length)
                                continue;
                            if (Number(updated[0].remaining) <= 0) {
                                await tx.update(schema.marketOrders)
                                    .set({ status: 'cancelled', cancelledAt: new Date() })
                                    .where(eq(schema.marketOrders.id, o.orderId));
                            }
                            toTake -= take;
                        }
                        if (toTake > 0) {
                            // 挂单被并发成交导致资产不足：回滚本次捐赠，下轮再试
                            throw new Error(ASSET_CHANGED_SENTINEL);
                        }
                    }
                    value = plan.contributionValue;
                    inputQuantity = plan.steps.reduce((sum, s) => sum + s.quantity, 0);
                }
                else {
                    return { stop: true };
                }
                if (value <= 0)
                    return {};
                await tx.insert(schema.arcaneSacrificeContributions).values({
                    roundId: round.id,
                    playerId,
                    resourceType: round.resource_type,
                    amount: value,
                    inputQuantity,
                    idempotencyKey: null,
                });
                const [updatedRound] = await tx.update(schema.arcaneSacrificeRounds)
                    .set({ progress: sql `${schema.arcaneSacrificeRounds.progress} + ${value}` })
                    .where(eq(schema.arcaneSacrificeRounds.id, round.id))
                    .returning();
                let completed = false;
                if (updatedRound && Number(updatedRound.progress) >= Number(updatedRound.target)) {
                    completed = true;
                    // 首次达标：立即 +4h 涌流，其他轮次涌流仍在生效时在其结束时间之上叠加。
                    // 保持 open 供窗口期内溢出捐赠；溢出延长在窗口结束结算时一次性追加。
                    if (!updatedRound.completedAt) {
                        const completedAt = serverNow();
                        const otherSurgeEnd = latestOtherSurgeEnd(todayRounds, String(round.id));
                        // 后台天气覆盖的奥秘涌流也作为叠加基准（吸收后由本轮涌流接管显示）
                        const overrideEnd = await consumeArcaneSurgeOverride(tx);
                        await tx.update(schema.arcaneSacrificeRounds).set({
                            completedAt,
                            effectEndsAt: surgeEndsAtOnComplete(completedAt, laterSurgeEnd(otherSurgeEnd, overrideEnd)),
                        }).where(eq(schema.arcaneSacrificeRounds.id, round.id));
                    }
                }
                return { value, completed, roundId: round.id };
            });
            if (!outcome || outcome.stop)
                break;
            if (outcome.value) {
                donatedBots += 1;
                contributionValue += outcome.value;
            }
            if (outcome.completed) {
                invalidateArcaneSurgeWeatherCache();
                roundCompleted = true;
            }
        }
        catch (err) {
            if (String(err?.message ?? err) === ASSET_CHANGED_SENTINEL)
                continue;
            console.error('[bot] sacrifice donation error for', playerId, err);
        }
    }
    return { donatedBots, contributionValue, roundCompleted };
}

import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { MARKET_CONFIG } from '../constants.js';
import { MASTERY_RARITIES, biomeMasteryCounts, computeMasteryBonusBasisPoints, computeMasteryRequiredQuantity, ensureNextMasteryTarget } from './mastery.js';
import { contributeMastery } from '../routes/progression.js';
import { clampBotBuyPriceBelowBotAsks, getBotFishListingMultiplier } from './botFishMarket.js';
import { matchFishBook } from '../routes/market.js';
/**
 * 人机专精目标行为：人机为推进当前地图专精，会贡献库存鱼、去市场买鱼、
 * 接交换单、自己挂交换单或挂求购单。仿 botFragmentShop 的概率/批次门控接线到既有 bot tick，
 * 不新增任何定时任务。
 */
/** 每个 tick 最多处理的人机数（控制 DB 负载；400 人机约每小时轮一遍） */
export const PURSUIT_BOTS_PER_TICK = 8;
/** 单次购买/求购的数量上限（按稀有度分档，仿真人分批吃单） */
export const PURSUIT_CHUNK_CAP = {
    common: 500, uncommon: 300, fine: 200, rare: 100, epic: 40, legendary: 15, mythic: 6, exotic: 3, arcane: 2,
};
/** 单个人机活跃求购单上限 / 活跃交换单上限 */
export const BOT_MAX_BUY_ORDERS = 5;
export const BOT_MAX_BARTER_ORDERS = 3;
/** 挂交换单的富余门槛：同档另有 ≥N 条即可挂出（1 条就够，降低交换单出现门槛） */
export const BOT_BARTER_SURPLUS_MIN = 1;
/**
 * 人机交换单「一对多」：一张单只需求 1 种专精鱼，但可换取里放多种同档富余鱼（玩家任选其一）。
 * 不写死种类数——有富余就多挂，没富余就少挂；上限与玩家挂单一致（每侧最多 5 种）。
 */
export const BOT_BARTER_MAX_OFFER_TYPES = 5;
/** 购买预算占金币比例上限 */
export const PURSUIT_BUDGET_RATIO = 0.1;
/**
 * 每 tick 每台人机、每个稀有度最多处理的专精需求条数（窗口期）。
 * 各稀有度独立计算窗口，互不挤占——多地图并行后一个稀有度可能有多张地图的需求，
 * 每个稀有度仍最多处理 3 条，控制单次 DB 负载。
 */
export const PURSUIT_NEEDS_PER_BOT = 3;
/** 需求处理顺序：稀有度由高到低（高稀有度先被处理，交换单才轮得到）。 */
export const NEED_PRIORITY_RARITIES = [...MASTERY_RARITIES].reverse();
/** 挂交换单时可用的付出鱼地图跨度：以人机缺的图为中心，前后各 span 张。 */
export const BARTER_BIOME_SPAN = 3;
/** 可挂/可接交换单的稀有度（神话及以上） */
export const BARTER_RARITIES = ['mythic', 'exotic', 'arcane'];
/** 仿真人犹豫：被抽中也有概率「看了没买」；出手后进入不规则冷却（分钟） */
export const PURSUIT_SKIP_PROBABILITY = 0.25;
export const PURSUIT_COOLDOWN_MIN_MS = 5 * 60_000;
export const PURSUIT_COOLDOWN_MAX_MS = 25 * 60_000;
const pursuitCooldownUntil = new Map();
/** 冷却期内的 bot 不参与本轮抽选（纯内存，进程重启自然重置，无持久化/无定时任务）。 */
export function isPursuitCoolingDown(playerId, nowMs = Date.now()) {
    const until = pursuitCooldownUntil.get(playerId);
    if (until === undefined)
        return false;
    if (nowMs >= until) {
        pursuitCooldownUntil.delete(playerId);
        return false;
    }
    return true;
}
export function startPursuitCooldown(playerId, rng, nowMs = Date.now()) {
    const span = PURSUIT_COOLDOWN_MAX_MS - PURSUIT_COOLDOWN_MIN_MS;
    pursuitCooldownUntil.set(playerId, nowMs + PURSUIT_COOLDOWN_MIN_MS + Math.floor(rng() * span));
}
function shuffled(items, rng) {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
}
/**
 * 每档窗口期内的待办需求：每个稀有度独立 shuffle 后截断到 PURSUIT_NEEDS_PER_BOT 条。
 * shuffle 保证同档多地图时名额不会永远落在 orderIndex 靠前的地图；档间互不挤占。
 */
export function selectPursuitWindow(needs, rng = Math.random) {
    const byRarity = new Map();
    for (const need of needs) {
        const list = byRarity.get(need.rarity) ?? [];
        list.push(need);
        byRarity.set(need.rarity, list);
    }
    const out = [];
    for (const rarity of NEED_PRIORITY_RARITIES) {
        const list = byRarity.get(rarity);
        if (!list?.length)
            continue;
        out.push(...shuffled(list, rng).slice(0, PURSUIT_NEEDS_PER_BOT));
    }
    return out;
}
/**
 * 计算一批人机当前的专精需求：所有「已解锁地图 × 未完成目标」并行列出，不再只挑瓶颈档。
 * 返回：
 * - needs：Map<playerId, Map<fishId, remaining>>，供钓鱼 tick 保留所需鱼与 pursuit 共用；
 * - needsByBot：Map<playerId, BotMasteryNeed[]>，每档窗口期内的需求（含 targetId）：
 *   稀有度由高到低排列，同档多地图时随机取 PURSUIT_NEEDS_PER_BOT 条。
 * 为什么按稀有度排列：交换单只支持神话/奇异/奥秘，高档需求排在窗口前面，才能优先拿到处理机会。
 * 同一鱼种出现在多条需求里时 needs 取最大缺口（保留鱼的目的是凑完成量）。
 */
export async function loadBotMasteryNeeds(botPlayerIds, rng = Math.random) {
    const out = new Map();
    const needsByBot = new Map();
    if (!botPlayerIds.length)
        return { needs: out, needsByBot };
    const [players, unlockedRows, biomes] = await Promise.all([
        db.select({ id: schema.players.id, currentBiomeId: schema.players.currentBiomeId })
            .from(schema.players).where(inArray(schema.players.id, botPlayerIds)),
        db.select({ playerId: schema.playerBiomes.playerId, biomeId: schema.playerBiomes.biomeId })
            .from(schema.playerBiomes).where(and(inArray(schema.playerBiomes.playerId, botPlayerIds), eq(schema.playerBiomes.isUnlocked, true))),
        db.select({ id: schema.biomes.id, orderIndex: schema.biomes.orderIndex }).from(schema.biomes),
    ]);
    const unlockedByPlayer = new Map();
    for (const row of unlockedRows) {
        const set = unlockedByPlayer.get(row.playerId) ?? new Set();
        set.add(row.biomeId);
        unlockedByPlayer.set(row.playerId, set);
    }
    // b_001 永远解锁（与玩家端口径一致）
    for (const p of players) {
        const set = unlockedByPlayer.get(p.id) ?? new Set();
        set.add('b_001');
        unlockedByPlayer.set(p.id, set);
    }
    const biomeIds = [...new Set([...unlockedByPlayer.values()].flatMap((s) => [...s]))];
    if (!biomeIds.length)
        return { needs: out, needsByBot };
    const [targets, progress] = await Promise.all([
        db.select().from(schema.masteryTargets).where(inArray(schema.masteryTargets.biomeId, biomeIds)),
        db.select().from(schema.playerMasteryProgress).where(inArray(schema.playerMasteryProgress.playerId, botPlayerIds)),
    ]);
    const progressByPlayer = new Map();
    const contributedByPlayer = new Map();
    for (const row of progress) {
        let m = progressByPlayer.get(row.playerId);
        if (!m) {
            m = new Map();
            progressByPlayer.set(row.playerId, m);
        }
        m.set(row.targetId, Number(row.completedLevel ?? 0));
        let c = contributedByPlayer.get(row.playerId);
        if (!c) {
            c = new Map();
            contributedByPlayer.set(row.playerId, c);
        }
        c.set(row.targetId, Number(row.contributedQuantity ?? 0));
    }
    const targetsByBiome = new Map();
    for (const t of targets) {
        const list = targetsByBiome.get(t.biomeId) ?? [];
        list.push(t);
        targetsByBiome.set(t.biomeId, list);
    }
    const orderIndexById = new Map(biomes.map((b) => [b.id, b.orderIndex]));
    for (const p of players) {
        const biomeSet = unlockedByPlayer.get(p.id) ?? new Set(['b_001']);
        const completed = progressByPlayer.get(p.id) ?? new Map();
        const contributed = contributedByPlayer.get(p.id) ?? new Map();
        // 地图按 orderIndex 由近及远：当前地图优先，其次离当前地图最近的已解锁地图
        const ordered = orderUnlockedBiomes([...biomeSet].filter((id) => targetsByBiome.has(id)), orderIndexById, p.currentBiomeId);
        let m;
        const allNeeds = [];
        for (const biomeId of ordered) {
            const biomeTargets = targetsByBiome.get(biomeId) ?? [];
            const { completedByRarity } = biomeMasteryCounts(biomeTargets, completed);
            // 并行推进：每个稀有度都取它自己的下一个未完成目标，不再按地图瓶颈档排队
            for (const rarity of MASTERY_RARITIES) {
                const levelIndex = completedByRarity.get(rarity) ?? 0;
                let target = biomeTargets.find((t) => t.rarity === rarity && t.levelIndex === levelIndex);
                if (!target)
                    target = (await ensureNextMasteryTarget(db, biomeId, rarity, levelIndex)) ?? undefined;
                if (!target)
                    continue;
                const remaining = Math.max(0, Number(target.requiredQuantity) - (contributed.get(target.id) ?? 0));
                if (remaining <= 0)
                    continue;
                if (!m) {
                    m = new Map();
                    out.set(p.id, m);
                }
                m.set(target.fishId, Math.max(m.get(target.fishId) ?? 0, remaining));
                allNeeds.push({ biomeId, rarity, targetId: target.id, fishId: target.fishId, remaining });
            }
        }
        // 每档独立窗口期：shuffle 后同档只保留 PURSUIT_NEEDS_PER_BOT 条，避免名额被单张地图吃光
        const orderedNeeds = selectPursuitWindow(allNeeds, rng);
        if (orderedNeeds.length)
            needsByBot.set(p.id, orderedNeeds);
    }
    return { needs: out, needsByBot };
}
/** 解锁地图按 orderIndex 由近及远排序（当前地图优先，其次离当前地图最近），与需求排序同口径。 */
function orderUnlockedBiomes(unlocked, orderIndexById, currentBiomeId) {
    const curIdx = orderIndexById.get(currentBiomeId ?? '') ?? 0;
    return [...new Set(unlocked)].map((id) => ({
        id,
        idx: orderIndexById.get(id) ?? 0,
        dist: id === currentBiomeId ? 0 : Math.abs((orderIndexById.get(id) ?? 0) - curIdx),
    })).sort((a, b) => a.dist - b.dist || a.idx - b.idx).map((b) => b.id);
}
/**
 * 人机已解锁地图（b_001 永远解锁，与玩家端口径一致），按由近及远排序。
 * 挂交换单用：以「缺的鱼所在图」为中心，取跨度 ±BARTER_BIOME_SPAN 内的地图当付出鱼池。
 */
export async function unlockedBiomesOrdered(playerId, currentBiomeId) {
    const [unlockedRows, biomes] = await Promise.all([
        db.select({ biomeId: schema.playerBiomes.biomeId }).from(schema.playerBiomes).where(and(eq(schema.playerBiomes.playerId, playerId), eq(schema.playerBiomes.isUnlocked, true))),
        db.select({ id: schema.biomes.id, orderIndex: schema.biomes.orderIndex }).from(schema.biomes),
    ]);
    const orderIndexById = new Map(biomes.map((b) => [b.id, b.orderIndex]));
    const unlocked = new Set(unlockedRows.map((r) => r.biomeId));
    unlocked.add('b_001');
    return orderUnlockedBiomes(unlocked, orderIndexById, currentBiomeId);
}
/** 人机当前所有未完成专精目标需要的鱼（判断「是不是专精鱼」用）。 */
export function pursueNeededFishIds(needMap) {
    return new Set(needMap ? [...needMap.keys()] : []);
}
/**
 * 一次性把某人机某地图的专精基线播种到合成等级（syncBotPopulation 调用）：
 * 低于基线的各稀有度目标标记完成，此后真实贡献在其上累加，避免真实进度从 0 开始时属性倒退。
 */
export async function seedBotMasteryBaseline(playerId, biomeId, baselineLevel) {
    const level = Math.max(0, Math.floor(baselineLevel));
    if (level <= 0)
        return;
    const [fishRows, existingTargets] = await Promise.all([
        db.select().from(schema.fish).where(eq(schema.fish.biomeId, biomeId)).orderBy(asc(schema.fish.id)),
        db.select().from(schema.masteryTargets).where(eq(schema.masteryTargets.biomeId, biomeId)),
    ]);
    const fishByRarity = new Map();
    for (const f of fishRows) {
        const arr = fishByRarity.get(f.rarity) ?? [];
        arr.push(f);
        fishByRarity.set(f.rarity, arr);
    }
    const targetByKey = new Map(existingTargets.map((t) => [`${t.rarity}:${t.levelIndex}`, t]));
    const missingTargets = [];
    const progressRows = [];
    for (const rarity of MASTERY_RARITIES) {
        const pool = fishByRarity.get(rarity) ?? [];
        if (!pool.length)
            continue;
        for (let lv = 0; lv < level; lv++) {
            const id = `${biomeId}_${rarity}_lv${lv}`;
            let target = targetByKey.get(`${rarity}:${lv}`);
            if (!target) {
                const requiredQuantity = computeMasteryRequiredQuantity(rarity, lv);
                const bonusBp = computeMasteryBonusBasisPoints(rarity);
                missingTargets.push({
                    id, biomeId, rarity, fishId: pool[lv % pool.length].id, levelIndex: lv,
                    requiredQuantity, xpBonusBasisPointsPerLevel: bonusBp, directGoldBonusBasisPointsPerLevel: bonusBp, maxLevel: 1,
                });
                target = { id, requiredQuantity };
            }
            progressRows.push({ playerId, targetId: target.id, contributedQuantity: Number(target.requiredQuantity), completedLevel: 1 });
        }
    }
    if (missingTargets.length) {
        for (let i = 0; i < missingTargets.length; i += 250) {
            await db.insert(schema.masteryTargets).values(missingTargets.slice(i, i + 250)).onConflictDoNothing();
        }
    }
    for (let i = 0; i < progressRows.length; i += 250) {
        await db.insert(schema.playerMasteryProgress).values(progressRows.slice(i, i + 250)).onConflictDoNothing();
    }
}
/** 从玩家进度重算地图等级与加成（真实口径，与 contributeMastery 一致）。 */
export function realMasteryFromProgress(biomeTargets, completedLevelByTargetId) {
    const { biomeLevel } = biomeMasteryCounts(biomeTargets, completedLevelByTargetId);
    let xp = 0, gold = 0;
    for (const t of biomeTargets) {
        if ((completedLevelByTargetId.get(t.id) ?? 0) >= 1) {
            xp += Number(t.xpBonusBasisPointsPerLevel ?? computeMasteryBonusBasisPoints(t.rarity));
            gold += Number(t.directGoldBonusBasisPointsPerLevel ?? computeMasteryBonusBasisPoints(t.rarity));
        }
    }
    return { masteryLevel: biomeLevel, xpBonusBasisPoints: xp, directGoldBonusBasisPoints: gold };
}
function chunkCap(rarity) {
    return PURSUIT_CHUNK_CAP[rarity] ?? 100;
}
/** 人机只与真人交易：给定一批 owner，返回其中的人机账号集合（用于排除 bot×bot 成交）。 */
async function botOwnerSet(ownerIds) {
    if (!ownerIds.length)
        return new Set();
    const rows = await db.select({ id: schema.players.id }).from(schema.players)
        .innerJoin(schema.accounts, eq(schema.players.accountId, schema.accounts.id))
        .where(and(inArray(schema.players.id, ownerIds), sql `LOWER(${schema.accounts.email}) LIKE '%@bot.reelax.local'`));
    return new Set(rows.map((r) => r.id));
}
/** 市场买鱼：吃最便宜的活跃卖单，预算与数量都仿真人分批。 */
async function buyNeededFishFromMarket(playerId, gold, fishId, rarity, need, rng) {
    const sells = await db.select().from(schema.marketOrders).where(and(eq(schema.marketOrders.assetType, 'fish'), eq(schema.marketOrders.fishId, fishId), eq(schema.marketOrders.side, 'sell'), eq(schema.marketOrders.status, 'active'), sql `${schema.marketOrders.remainingQuantity} > 0`, sql `${schema.marketOrders.expiresAt} > NOW()`, sql `${schema.marketOrders.ownerId} <> ${playerId}`)).orderBy(asc(schema.marketOrders.limitUnitPrice)).limit(15);
    if (!sells.length)
        return false;
    // 只吃真人的卖单（人机之间不互相成交）
    const botOwners = await botOwnerSet([...new Set(sells.map((o) => o.ownerId))]);
    const playerSells = sells.filter((o) => !botOwners.has(o.ownerId));
    if (!playerSells.length)
        return false;
    const budget = Math.floor(gold * PURSUIT_BUDGET_RATIO);
    const fishRow = (await db.select().from(schema.fish).where(eq(schema.fish.id, fishId)))[0];
    const priceCap = fishRow ? Math.max(1, Math.round(fishRow.sellPrice * getBotFishListingMultiplier(rarity) * 1.5)) : Infinity;
    for (const order of playerSells) {
        const price = Number(order.limitUnitPrice);
        if (price > priceCap)
            continue;
        const qty = Math.min(need, Number(order.remainingQuantity), Math.floor(budget / Math.max(1, price)), chunkCap(rarity));
        if (qty <= 0)
            continue;
        const total = price * qty;
        const fee = Math.floor((total * Number(order.feeBasisPoints ?? MARKET_CONFIG.sellerFeeBasisPoints)) / 10_000);
        try {
            await db.transaction(async (tx) => {
                const locked = (await tx.select().from(schema.marketOrders).where(eq(schema.marketOrders.id, order.id)).for('update'))[0];
                if (!locked || locked.status !== 'active' || locked.side !== 'sell' || Number(locked.remainingQuantity) < qty)
                    throw new Error('ORDER_CHANGED');
                if (locked.ownerId === playerId)
                    throw new Error('OWN_ORDER');
                const [debited] = await tx.update(schema.players)
                    .set({ gold: sql `${schema.players.gold} - ${total}` })
                    .where(and(eq(schema.players.id, playerId), sql `${schema.players.gold} >= ${total}`))
                    .returning({ id: schema.players.id });
                if (!debited)
                    throw new Error('INSUFFICIENT_GOLD');
                const left = Number(locked.remainingQuantity) - qty;
                await tx.update(schema.marketOrders).set({
                    remainingQuantity: left,
                    status: left <= 0 ? 'filled' : 'active',
                    filledAt: left <= 0 ? new Date() : locked.filledAt,
                    updatedAt: new Date(),
                }).where(eq(schema.marketOrders.id, locked.id));
                await tx.update(schema.players).set({ gold: sql `${schema.players.gold} + ${total - fee}` }).where(eq(schema.players.id, locked.ownerId));
                await tx.insert(schema.playerInventoryFish).values({ playerId, fishId, quantity: qty, totalCaught: 0, lastCaughtAt: new Date() })
                    .onConflictDoUpdate({ target: [schema.playerInventoryFish.playerId, schema.playerInventoryFish.fishId], set: { quantity: sql `${schema.playerInventoryFish.quantity} + ${qty}` } });
                await tx.insert(schema.marketTrades).values({ assetType: 'fish', fishId, buyerId: playerId, sellerId: locked.ownerId, quantity: qty, unitPrice: price, sellerOrderId: locked.id, createdAt: new Date() });
            });
            return true;
        }
        catch {
            continue;
        }
    }
    return false;
}
/**
 * 接交换单：不限地图/档位——只要别人单里提供的是人机需要的专精鱼就直接接。
 * 付给对方的存鱼是「对方单里请求、人机持有、且不是人机专精需要的鱼」，
 * 数量取请求缺口、对方提供量、人机持有量中最小者；池里没有合适的鱼就换下一张单。
 */
async function fillBarterForNeed(playerId, needFishId, needRarity, need, pursueNeeded = new Set()) {
    const offerItems = await db.select().from(schema.barterItems).where(and(eq(schema.barterItems.kind, 'offer'), eq(schema.barterItems.fishId, needFishId), sql `${schema.barterItems.remainingQuantity} > 0`));
    if (!offerItems.length)
        return false;
    const offerIds = [...new Set(offerItems.map((i) => i.barterOfferId))];
    const offers = await db.select().from(schema.barterOffers).where(and(inArray(schema.barterOffers.id, offerIds), eq(schema.barterOffers.status, 'active'), sql `${schema.barterOffers.expiresAt} > NOW()`, sql `${schema.barterOffers.ownerId} <> ${playerId}`));
    if (!offers.length)
        return false;
    // 只接真人的交换单（人机之间不互相成交）
    const botOwners = await botOwnerSet([...new Set(offers.map((o) => o.ownerId))]);
    const playerOffers = offers.filter((o) => !botOwners.has(o.ownerId));
    if (!playerOffers.length)
        return false;
    const [inv, allItems] = await Promise.all([
        db.select().from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.playerId, playerId)),
        db.select().from(schema.barterItems).where(inArray(schema.barterItems.barterOfferId, playerOffers.map((o) => o.id))),
    ]);
    const heldByFish = new Map(inv.map((i) => [i.fishId, Number(i.quantity ?? 0)]));
    const pursue = new Set([...pursueNeeded].filter((id) => id !== needFishId));
    pursue.add(needFishId);
    for (const offer of playerOffers) {
        const items = allItems.filter((i) => i.barterOfferId === offer.id);
        const offItem = items.find((i) => i.kind === 'offer' && i.fishId === needFishId && Number(i.remainingQuantity) > 0);
        if (!offItem)
            continue;
        // 付给对方的鱼：对方单里请求、人机持有、且不是人机专精需要的鱼
        const reqItem = items.find((i) => i.kind === 'request' && (heldByFish.get(i.fishId) ?? 0) > 0 && !pursue.has(i.fishId));
        if (!reqItem)
            continue;
        const surplus = heldByFish.get(reqItem.fishId) ?? 0;
        const qty = Math.min(Number(reqItem.remainingQuantity), Number(offItem.remainingQuantity), surplus, need);
        if (qty <= 0)
            continue;
        try {
            await db.transaction(async (tx) => {
                await tx.execute(sql `SELECT pg_advisory_xact_lock(hashtext(${offer.id})::bigint)`);
                const live = (await tx.select().from(schema.barterOffers).where(eq(schema.barterOffers.id, offer.id)))[0];
                if (!live || live.status !== 'active' || live.ownerId === playerId)
                    throw new Error('OFFER_CHANGED');
                const liveItems = await tx.select().from(schema.barterItems).where(eq(schema.barterItems.barterOfferId, offer.id));
                const lr = liveItems.find((i) => i.id === reqItem.id);
                const lo = liveItems.find((i) => i.id === offItem.id);
                const q = Math.min(Number(lr.remainingQuantity), Number(lo.remainingQuantity), qty);
                if (q <= 0)
                    throw new Error('OFFER_CHANGED');
                const [deducted] = await tx.update(schema.playerInventoryFish)
                    .set({ quantity: sql `${schema.playerInventoryFish.quantity} - ${q}` })
                    .where(and(eq(schema.playerInventoryFish.playerId, playerId), eq(schema.playerInventoryFish.fishId, reqItem.fishId), sql `${schema.playerInventoryFish.quantity} >= ${q}`))
                    .returning({ id: schema.playerInventoryFish.playerId });
                if (!deducted)
                    throw new Error('INSUFFICIENT_FISH');
                await tx.insert(schema.playerInventoryFish).values({ playerId, fishId: needFishId, quantity: q, totalCaught: 0, lastCaughtAt: new Date() })
                    .onConflictDoUpdate({ target: [schema.playerInventoryFish.playerId, schema.playerInventoryFish.fishId], set: { quantity: sql `${schema.playerInventoryFish.quantity} + ${q}` } });
                await tx.insert(schema.playerInventoryFish).values({ playerId: live.ownerId, fishId: reqItem.fishId, quantity: q, totalCaught: 0, lastCaughtAt: new Date() })
                    .onConflictDoUpdate({ target: [schema.playerInventoryFish.playerId, schema.playerInventoryFish.fishId], set: { quantity: sql `${schema.playerInventoryFish.quantity} + ${q}` } });
                await tx.update(schema.barterItems).set({ remainingQuantity: Number(lr.remainingQuantity) - q }).where(eq(schema.barterItems.id, lr.id));
                await tx.update(schema.barterItems).set({ remainingQuantity: Number(lo.remainingQuantity) - q }).where(eq(schema.barterItems.id, lo.id));
                const after = await tx.select().from(schema.barterItems).where(eq(schema.barterItems.barterOfferId, offer.id));
                const reqLeft = after.filter((i) => i.kind === 'request').reduce((s, i) => s + Number(i.remainingQuantity), 0);
                const offLeft = after.filter((i) => i.kind === 'offer').reduce((s, i) => s + Number(i.remainingQuantity), 0);
                if (reqLeft <= 0 || offLeft <= 0) {
                    await tx.update(schema.barterOffers).set({ status: 'filled', completionReason: reqLeft <= 0 ? 'requests_fulfilled' : 'offers_exhausted', updatedAt: new Date(), acceptedAt: new Date() }).where(eq(schema.barterOffers.id, offer.id));
                }
                else {
                    await tx.update(schema.barterOffers).set({ updatedAt: new Date() }).where(eq(schema.barterOffers.id, offer.id));
                }
                await tx.insert(schema.barterTrades).values({ offerId: offer.id, giverId: live.ownerId, receiverId: playerId, giveFishId: reqItem.fishId, wantFishId: needFishId, quantity: q });
            });
            return true;
        }
        catch {
            continue;
        }
    }
    return false;
}
/**
 * 挂交换单：只挂神话/奇异/奥秘（镜像玩家挂单门槛），需求只写 1 种专精缺鱼，
 * 但「可换取」是一对多——以缺的鱼所在图为中心、跨度为 ±BARTER_BIOME_SPAN 的已解锁地图里，
 * 人机库存的「同稀有度、非专精」鱼按「地图由近及远、同图按持有量从多到少」排出前 BOT_BARTER_MAX_OFFER_TYPES 种，
 * 每种各挂一份（上限 PURSUIT_CHUNK_CAP），玩家任选其中一种即可换走。有富余就多挂几种，没有就只挂已有的一条。
 */
async function postBarterOrder(playerId, needFishId, needRarity, need, pursueNeeded = new Set()) {
    if (!BARTER_RARITIES.includes(needRarity))
        return false;
    const activeCount = (await db.select({ id: schema.barterOffers.id }).from(schema.barterOffers).where(and(eq(schema.barterOffers.ownerId, playerId), eq(schema.barterOffers.status, 'active')))).length;
    if (activeCount >= BOT_MAX_BARTER_ORDERS)
        return false;
    const [needFishRow, inv, rarityRows] = await Promise.all([
        db.select().from(schema.fish).where(eq(schema.fish.id, needFishId)),
        db.select().from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.playerId, playerId)),
        db.select({ id: schema.fish.id, biomeId: schema.fish.biomeId, rarity: schema.fish.rarity })
            .from(schema.fish).where(eq(schema.fish.rarity, needRarity)),
    ]);
    const center = needFishRow[0]?.biomeId;
    if (!center)
        return false;
    const metaByFish = new Map(rarityRows.map((f) => [f.id, f]));
    const ordered = await unlockedBiomesOrdered(playerId, center);
    const centerIdx = ordered.indexOf(center);
    const centerOrder = centerIdx >= 0 ? centerIdx : 0;
    const pursue = new Set(pursueNeeded);
    pursue.add(needFishId);
    const inPool = new Set(ordered.filter((id, idx) => Math.abs(idx - centerOrder) <= BARTER_BIOME_SPAN));
    const chunk = PURSUIT_CHUNK_CAP[needRarity] ?? 10000;
    // 一对多：同档富余鱼按「地图由近及远 → 同图持有量从多到少」排序，取前 N 种各挂一份
    const candidates = inv
        .filter((i) => metaByFish.has(i.fishId) && Number(i.quantity ?? 0) >= BOT_BARTER_SURPLUS_MIN && !pursue.has(i.fishId))
        .map((i) => ({ fishId: i.fishId, qty: Number(i.quantity ?? 0), idx: ordered.indexOf(metaByFish.get(i.fishId).biomeId) }))
        .filter((c) => c.idx >= 0 && inPool.has(metaByFish.get(c.fishId).biomeId))
        .sort((a, b) => a.idx - b.idx || b.qty - a.qty)
        .slice(0, BOT_BARTER_MAX_OFFER_TYPES)
        .map((c) => ({ fishId: c.fishId, qty: Math.min(c.qty, chunk) }))
        .filter((c) => c.qty > 0);
    if (!candidates.length)
        return false;
    const requestQty = Math.min(need, Math.max(...candidates.map((c) => c.qty)), chunk);
    if (requestQty <= 0)
        return false;
    try {
        await db.transaction(async (tx) => {
            for (const c of candidates) {
                const [deducted] = await tx.update(schema.playerInventoryFish)
                    .set({ quantity: sql `${schema.playerInventoryFish.quantity} - ${c.qty}` })
                    .where(and(eq(schema.playerInventoryFish.playerId, playerId), eq(schema.playerInventoryFish.fishId, c.fishId), sql `${schema.playerInventoryFish.quantity} >= ${c.qty}`))
                    .returning({ id: schema.playerInventoryFish.playerId });
                if (!deducted)
                    throw new Error('INSUFFICIENT_FISH');
            }
            const [created] = await tx.insert(schema.barterOffers).values({
                ownerId: playerId, status: 'active', rarity: needRarity,
                expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
            }).returning();
            await tx.insert(schema.barterItems).values([
                { barterOfferId: created.id, kind: 'request', fishId: needFishId, quantity: requestQty, remainingQuantity: requestQty },
                ...candidates.map((c) => ({ barterOfferId: created.id, kind: 'offer', fishId: c.fishId, quantity: c.qty, remainingQuantity: c.qty })),
            ]);
        });
        return true;
    }
    catch {
        return false;
    }
}
/** 挂求购单：没有便宜卖单时按略低于常见挂价的价格求购（托管金币，镜像 buy 单规则）。 */
async function postBuyOrder(playerId, gold, fishId, rarity, need, rng) {
    const activeCount = (await db.select({ id: schema.marketOrders.id }).from(schema.marketOrders).where(and(eq(schema.marketOrders.ownerId, playerId), eq(schema.marketOrders.side, 'buy'), eq(schema.marketOrders.status, 'active')))).length;
    if (activeCount >= BOT_MAX_BUY_ORDERS)
        return false;
    const fishRow = (await db.select().from(schema.fish).where(eq(schema.fish.id, fishId)))[0];
    if (!fishRow)
        return false;
    try {
        await db.transaction(async (tx) => {
            await tx.execute(sql `SELECT pg_advisory_xact_lock(hashtext(${'market:fish:' + fishId})::bigint)`);
            // 盘口不变量（买侧）：持锁复核现存最低人机卖价，人机求购价必须严格低于它（否则反向交叉）。
            // 真人卖价不是约束。若最低人机卖价 ≤1 无处可压则放弃本次挂求购。
            const botAsks = await tx
                .select({ price: schema.marketOrders.limitUnitPrice })
                .from(schema.marketOrders)
                .where(and(eq(schema.marketOrders.assetType, 'fish'), eq(schema.marketOrders.fishId, fishId), eq(schema.marketOrders.side, 'sell'), eq(schema.marketOrders.status, 'active'), sql `${schema.marketOrders.remainingQuantity} > 0`, sql `EXISTS (SELECT 1 FROM players p JOIN accounts a ON p.account_id = a.id WHERE p.id = ${schema.marketOrders.ownerId} AND LOWER(a.email) LIKE '%@bot.reelax.local')`))
                .orderBy(asc(schema.marketOrders.limitUnitPrice))
                .limit(1);
            const basePrice = Math.max(1, Math.round(fishRow.sellPrice * getBotFishListingMultiplier(rarity) * (0.85 + rng() * 0.25)));
            const unitPrice = clampBotBuyPriceBelowBotAsks(basePrice, botAsks.length ? Number(botAsks[0].price) : null);
            if (unitPrice === null)
                throw new Error('BOT_BUY_PRICE_CLAMPED');
            const qty = Math.min(need, chunkCap(rarity), Math.floor((gold * 0.15) / unitPrice));
            if (qty <= 0)
                throw new Error('QTY_TOO_SMALL');
            const escrow = unitPrice * qty;
            const [debited] = await tx.update(schema.players)
                .set({ gold: sql `${schema.players.gold} - ${escrow}` })
                .where(and(eq(schema.players.id, playerId), sql `${schema.players.gold} >= ${escrow}`))
                .returning({ id: schema.players.id });
            if (!debited)
                throw new Error('INSUFFICIENT_GOLD');
            const now = new Date();
            await tx.insert(schema.marketOrders).values({
                ownerId: playerId, assetType: 'fish', side: 'buy', status: 'active',
                limitUnitPrice: unitPrice, initialQuantity: qty, remainingQuantity: qty,
                feeBasisPoints: 0, escrowGold: escrow, fishId,
                createdAt: now, updatedAt: now, expiresAt: new Date(now.getTime() + MARKET_CONFIG.orderDurationSeconds * 1000),
            });
        });
        await matchFishBook(fishId);
        return true;
    }
    catch {
        return false;
    }
}
/**
 * 每 tick 入口：随机挑至多 PURSUIT_BOTS_PER_TICK 个人机执行一轮专精追求。
 * 并行推进所有已解锁地图 × 所有档位：每个稀有度各自有 PURSUIT_NEEDS_PER_BOT 条窗口期，
 * 各档互不挤占（多地图时同档按当前地图优先、由近及远取前 3 条）。
 * 每条需求先贡献库存 → 仍缺则按权重尝试 买鱼/接交换单/挂交换单/挂求购单（失败顺延到下一条需求）。
 * 每台人机每 tick 最多进入一次冷却。
 */
export async function runBotMasteryPursuit(botPlayerIds, rng = Math.random) {
    let acted = 0, contributed = 0;
    if (!botPlayerIds.length)
        return { acted, contributed };
    const picked = [];
    const pool = botPlayerIds.filter((id) => !isPursuitCoolingDown(id));
    for (let i = 0; i < PURSUIT_BOTS_PER_TICK && pool.length; i++) {
        const id = pool.splice(Math.floor(rng() * pool.length), 1)[0];
        // 仿真人犹豫：被抽中也可能「看了没买」
        if (rng() < PURSUIT_SKIP_PROBABILITY)
            continue;
        picked.push(id);
    }
    const loaded = await loadBotMasteryNeeds(picked, rng);
    for (const playerId of picked) {
        const needMap = loaded.needs.get(playerId);
        const orderedNeeds = loaded.needsByBot.get(playerId) ?? [];
        if (!needMap?.size || !orderedNeeds.length)
            continue;
        const pursueNeeded = pursueNeededFishIds(needMap);
        const player = (await db.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
        if (!player)
            continue;
        const gold = Number(player.gold ?? 0);
        // 每个稀有度独立的窗口期：同档最多处理 PURSUIT_NEEDS_PER_BOT 条，其它档的需求不会被挤掉
        const handledByRarity = new Map();
        let cooled = false;
        for (const need of orderedNeeds) {
            const used = handledByRarity.get(need.rarity) ?? 0;
            if (used >= PURSUIT_NEEDS_PER_BOT)
                continue;
            handledByRarity.set(need.rarity, used + 1);
            let remaining = need.remaining;
            const inv = (await db.select().from(schema.playerInventoryFish).where(and(eq(schema.playerInventoryFish.playerId, playerId), eq(schema.playerInventoryFish.fishId, need.fishId))))[0];
            const held = Number(inv?.quantity ?? 0);
            if (held > 0) {
                try {
                    const res = await contributeMastery(playerId, need.targetId, Math.min(held, remaining));
                    remaining = Math.max(0, remaining - Number(res?.contributed ?? 0));
                    contributed += Number(res?.contributed ?? 0);
                }
                catch {
                    // 目标已完成 / 领先 3 级等待 / 库存不足等：跳过贡献，继续尝试获取
                }
            }
            if (remaining <= 0) {
                if (!cooled) {
                    acted++;
                    startPursuitCooldown(playerId, rng);
                    cooled = true;
                }
                continue;
            }
            const roll = rng();
            const actions = [
                () => buyNeededFishFromMarket(playerId, gold, need.fishId, need.rarity, remaining, rng),
                () => fillBarterForNeed(playerId, need.fishId, need.rarity, remaining, pursueNeeded),
                () => postBarterOrder(playerId, need.fishId, need.rarity, remaining, pursueNeeded),
                () => postBuyOrder(playerId, gold, need.fishId, need.rarity, remaining, rng),
            ];
            const order = roll < 0.45 ? [0, 1, 2, 3] : roll < 0.7 ? [1, 0, 2, 3] : roll < 0.85 ? [2, 1, 0, 3] : [3, 0, 1, 2];
            let succeeded = false;
            for (const idx of order) {
                if (await actions[idx]()) {
                    succeeded = true;
                    break;
                }
            }
            if (succeeded && !cooled) {
                acted++;
                startPursuitCooldown(playerId, rng);
                cooled = true;
            }
        }
    }
    return { acted, contributed };
}

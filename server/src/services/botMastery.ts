import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { MARKET_CONFIG } from '../constants.js';
import { MASTERY_RARITIES, MAX_RARITY_LEAD, biomeMasteryCounts, computeMasteryBonusBasisPoints, computeMasteryRequiredQuantity, ensureNextMasteryTarget } from './mastery.js';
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
export const PURSUIT_CHUNK_CAP: Record<string, number> = {
  common: 500, uncommon: 300, fine: 200, rare: 100, epic: 40, legendary: 15, mythic: 6, exotic: 3, arcane: 2,
};
/** 单个人机活跃求购单上限 / 活跃交换单上限 */
export const BOT_MAX_BUY_ORDERS = 5;
export const BOT_MAX_BARTER_ORDERS = 3;
/** 挂交换单的富余门槛：同档另有 ≥N 条即可挂出（1 条就够，降低交换单出现门槛） */
export const BOT_BARTER_SURPLUS_MIN = 1;
/** 购买预算占金币比例上限 */
export const PURSUIT_BUDGET_RATIO = 0.1;

/** 仿真人犹豫：被抽中也有概率「看了没买」；出手后进入不规则冷却（分钟） */
export const PURSUIT_SKIP_PROBABILITY = 0.25;
export const PURSUIT_COOLDOWN_MIN_MS = 5 * 60_000;
export const PURSUIT_COOLDOWN_MAX_MS = 25 * 60_000;
const pursuitCooldownUntil = new Map<string, number>();

/** 冷却期内的 bot 不参与本轮抽选（纯内存，进程重启自然重置，无持久化/无定时任务）。 */
export function isPursuitCoolingDown(playerId: string, nowMs: number = Date.now()): boolean {
  const until = pursuitCooldownUntil.get(playerId);
  if (until === undefined) return false;
  if (nowMs >= until) { pursuitCooldownUntil.delete(playerId); return false; }
  return true;
}

export function startPursuitCooldown(playerId: string, rng: () => number, nowMs: number = Date.now()): void {
  const span = PURSUIT_COOLDOWN_MAX_MS - PURSUIT_COOLDOWN_MIN_MS;
  pursuitCooldownUntil.set(playerId, nowMs + PURSUIT_COOLDOWN_MIN_MS + Math.floor(rng() * span));
}

export interface BotMasteryNeed {
  biomeId: string;
  rarity: string;
  targetId: string;
  fishId: string;
  remaining: number;
}

/**
 * 计算一批人机当前的专精需求（当前地图、完成数最少且未领先 3 级的稀有度、第一个未完成目标）。
 * 返回 Map<playerId, Map<fishId, remaining>>，供钓鱼 tick 保留所需鱼与 pursuit 行为共用。
 */
export async function loadBotMasteryNeeds(botPlayerIds: string[]): Promise<Map<string, Map<string, number>>> {
  const out = new Map<string, Map<string, number>>();
  if (!botPlayerIds.length) return out;
  const players = await db.select({ id: schema.players.id, currentBiomeId: schema.players.currentBiomeId })
    .from(schema.players).where(inArray(schema.players.id, botPlayerIds));
  const biomeIds = [...new Set(players.map((p) => p.currentBiomeId).filter(Boolean))] as string[];
  if (!biomeIds.length) return out;
  const [targets, progress] = await Promise.all([
    db.select().from(schema.masteryTargets).where(inArray(schema.masteryTargets.biomeId, biomeIds)),
    db.select().from(schema.playerMasteryProgress).where(inArray(schema.playerMasteryProgress.playerId, botPlayerIds)),
  ]);
  const progressByPlayer = new Map<string, Map<string, number>>();
  for (const row of progress) {
    let m = progressByPlayer.get(row.playerId);
    if (!m) { m = new Map(); progressByPlayer.set(row.playerId, m); }
    m.set(row.targetId, Number(row.completedLevel ?? 0));
  }
  for (const p of players) {
    if (!p.currentBiomeId) continue;
    const biomeTargets = targets.filter((t) => t.biomeId === p.currentBiomeId);
    if (!biomeTargets.length) continue;
    const completed = progressByPlayer.get(p.id) ?? new Map<string, number>();
    const { completedByRarity } = biomeMasteryCounts(biomeTargets, completed);
    const minCount = Math.min(...MASTERY_RARITIES.map((r) => completedByRarity.get(r) ?? 0));
    // 选完成数最少、且未领先最低档 3 级的稀有度（推进地图等级的瓶颈档）
    const candidates = MASTERY_RARITIES.filter((r) => {
      const c = completedByRarity.get(r) ?? 0;
      return c === minCount && c < minCount + MAX_RARITY_LEAD;
    });
    if (!candidates.length) continue;
    const rarity = candidates[0];
    const levelIndex = completedByRarity.get(rarity) ?? 0;
    let target = biomeTargets.find((t) => t.rarity === rarity && t.levelIndex === levelIndex);
    if (!target) target = (await ensureNextMasteryTarget(db, p.currentBiomeId, rarity, levelIndex)) ?? undefined;
    if (!target) continue;
    const t = target;
    const contributed = Number((progress.find((row) => row.playerId === p.id && row.targetId === t.id)?.contributedQuantity) ?? 0);
    const remaining = Math.max(0, Number(t.requiredQuantity) - contributed);
    if (remaining <= 0) continue;
    let m = out.get(p.id);
    if (!m) { m = new Map(); out.set(p.id, m); }
    m.set(t.fishId, remaining);
  }
  return out;
}

/**
 * 一次性把某人机某地图的专精基线播种到合成等级（syncBotPopulation 调用）：
 * 低于基线的各稀有度目标标记完成，此后真实贡献在其上累加，避免真实进度从 0 开始时属性倒退。
 */
export async function seedBotMasteryBaseline(playerId: string, biomeId: string, baselineLevel: number): Promise<void> {
  const level = Math.max(0, Math.floor(baselineLevel));
  if (level <= 0) return;
  const [fishRows, existingTargets] = await Promise.all([
    db.select().from(schema.fish).where(eq(schema.fish.biomeId, biomeId)).orderBy(asc(schema.fish.id)),
    db.select().from(schema.masteryTargets).where(eq(schema.masteryTargets.biomeId, biomeId)),
  ]);
  const fishByRarity = new Map<string, typeof fishRows>();
  for (const f of fishRows) {
    const arr = fishByRarity.get(f.rarity) ?? [];
    arr.push(f);
    fishByRarity.set(f.rarity, arr);
  }
  const targetByKey = new Map(existingTargets.map((t) => [`${t.rarity}:${t.levelIndex}`, t]));
  const missingTargets: Array<typeof schema.masteryTargets.$inferInsert> = [];
  const progressRows: Array<typeof schema.playerMasteryProgress.$inferInsert> = [];
  for (const rarity of MASTERY_RARITIES) {
    const pool = fishByRarity.get(rarity) ?? [];
    if (!pool.length) continue;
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
        target = { id, requiredQuantity } as any;
      }
      progressRows.push({ playerId, targetId: target!.id, contributedQuantity: Number(target!.requiredQuantity), completedLevel: 1 });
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
export function realMasteryFromProgress(
  biomeTargets: Array<{ id: string; biomeId: string; rarity: string; levelIndex: number; xpBonusBasisPointsPerLevel?: number | null; directGoldBonusBasisPointsPerLevel?: number | null }>,
  completedLevelByTargetId: Map<string, number>,
): { masteryLevel: number; xpBonusBasisPoints: number; directGoldBonusBasisPoints: number } {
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

function chunkCap(rarity: string): number {
  return PURSUIT_CHUNK_CAP[rarity] ?? 100;
}

/** 人机只与真人交易：给定一批 owner，返回其中的人机账号集合（用于排除 bot×bot 成交）。 */
async function botOwnerSet(ownerIds: string[]): Promise<Set<string>> {
  if (!ownerIds.length) return new Set();
  const rows = await db.select({ id: schema.players.id }).from(schema.players)
    .innerJoin(schema.accounts, eq(schema.players.accountId, schema.accounts.id))
    .where(and(inArray(schema.players.id, ownerIds), sql`LOWER(${schema.accounts.email}) LIKE '%@bot.reelax.local'`));
  return new Set(rows.map((r) => r.id));
}

/** 市场买鱼：吃最便宜的活跃卖单，预算与数量都仿真人分批。 */
async function buyNeededFishFromMarket(playerId: string, gold: number, fishId: string, rarity: string, need: number, rng: () => number): Promise<boolean> {
  const sells = await db.select().from(schema.marketOrders).where(and(
    eq(schema.marketOrders.assetType, 'fish'),
    eq(schema.marketOrders.fishId, fishId),
    eq(schema.marketOrders.side, 'sell'),
    eq(schema.marketOrders.status, 'active'),
    sql`${schema.marketOrders.remainingQuantity} > 0`,
    sql`${schema.marketOrders.expiresAt} > NOW()`,
    sql`${schema.marketOrders.ownerId} <> ${playerId}`,
  )).orderBy(asc(schema.marketOrders.limitUnitPrice)).limit(15);
  if (!sells.length) return false;
  // 只吃真人的卖单（人机之间不互相成交）
  const botOwners = await botOwnerSet([...new Set(sells.map((o) => o.ownerId))]);
  const playerSells = sells.filter((o) => !botOwners.has(o.ownerId));
  if (!playerSells.length) return false;
  const budget = Math.floor(gold * PURSUIT_BUDGET_RATIO);
  const fishRow = (await db.select().from(schema.fish).where(eq(schema.fish.id, fishId)))[0];
  const priceCap = fishRow ? Math.max(1, Math.round(fishRow.sellPrice * getBotFishListingMultiplier(rarity) * 1.5)) : Infinity;
  for (const order of playerSells) {
    const price = Number(order.limitUnitPrice);
    if (price > priceCap) continue;
    const qty = Math.min(need, Number(order.remainingQuantity), Math.floor(budget / Math.max(1, price)), chunkCap(rarity));
    if (qty <= 0) continue;
    const total = price * qty;
    const fee = Math.floor((total * Number(order.feeBasisPoints ?? MARKET_CONFIG.sellerFeeBasisPoints)) / 10_000);
    try {
      await db.transaction(async (tx) => {
        const locked = (await tx.select().from(schema.marketOrders).where(eq(schema.marketOrders.id, order.id)).for('update'))[0];
        if (!locked || locked.status !== 'active' || locked.side !== 'sell' || Number(locked.remainingQuantity) < qty) throw new Error('ORDER_CHANGED');
        if (locked.ownerId === playerId) throw new Error('OWN_ORDER');
        const [debited] = await tx.update(schema.players)
          .set({ gold: sql`${schema.players.gold} - ${total}` })
          .where(and(eq(schema.players.id, playerId), sql`${schema.players.gold} >= ${total}`))
          .returning({ id: schema.players.id });
        if (!debited) throw new Error('INSUFFICIENT_GOLD');
        const left = Number(locked.remainingQuantity) - qty;
        await tx.update(schema.marketOrders).set({
          remainingQuantity: left,
          status: left <= 0 ? 'filled' : 'active',
          filledAt: left <= 0 ? new Date() : locked.filledAt,
          updatedAt: new Date(),
        }).where(eq(schema.marketOrders.id, locked.id));
        await tx.update(schema.players).set({ gold: sql`${schema.players.gold} + ${total - fee}` }).where(eq(schema.players.id, locked.ownerId));
        await tx.insert(schema.playerInventoryFish).values({ playerId, fishId, quantity: qty, totalCaught: 0, lastCaughtAt: new Date() })
          .onConflictDoUpdate({ target: [schema.playerInventoryFish.playerId, schema.playerInventoryFish.fishId], set: { quantity: sql`${schema.playerInventoryFish.quantity} + ${qty}` } });
        await tx.insert(schema.marketTrades).values({ assetType: 'fish', fishId, buyerId: playerId, sellerId: locked.ownerId, quantity: qty, unitPrice: price, sellerOrderId: locked.id, createdAt: new Date() });
      });
      return true;
    } catch {
      continue;
    }
  }
  return false;
}

/** 接交换单：付出自己富余的同档鱼，换进需要的鱼（镜像 /api/barter/orders/:id/fill 的不变量）。 */
async function fillBarterForNeed(playerId: string, needFishId: string, needRarity: string, need: number): Promise<boolean> {
  const offerItems = await db.select().from(schema.barterItems).where(and(
    eq(schema.barterItems.kind, 'offer'),
    eq(schema.barterItems.fishId, needFishId),
    sql`${schema.barterItems.remainingQuantity} > 0`,
  ));
  if (!offerItems.length) return false;
  const offerIds = [...new Set(offerItems.map((i) => i.barterOfferId))];
  const offers = await db.select().from(schema.barterOffers).where(and(
    inArray(schema.barterOffers.id, offerIds),
    eq(schema.barterOffers.status, 'active'),
    sql`${schema.barterOffers.expiresAt} > NOW()`,
    sql`${schema.barterOffers.ownerId} <> ${playerId}`,
  ));
  if (!offers.length) return false;
  // 只接真人的交换单（人机之间不互相成交）
  const botOwners = await botOwnerSet([...new Set(offers.map((o) => o.ownerId))]);
  const playerOffers = offers.filter((o) => !botOwners.has(o.ownerId));
  if (!playerOffers.length) return false;
  const [inv, allItems] = await Promise.all([
    db.select().from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.playerId, playerId)),
    db.select().from(schema.barterItems).where(inArray(schema.barterItems.barterOfferId, playerOffers.map((o) => o.id))),
  ]);
  const heldByFish = new Map(inv.map((i) => [i.fishId, Number(i.quantity ?? 0)]));
  for (const offer of playerOffers) {
    const items = allItems.filter((i) => i.barterOfferId === offer.id);
    const offItem = items.find((i) => i.kind === 'offer' && i.fishId === needFishId && Number(i.remainingQuantity) > 0);
    if (!offItem) continue;
    const reqItem = items.find((i) => i.kind === 'request' && (heldByFish.get(i.fishId) ?? 0) > 0 && i.fishId !== needFishId);
    if (!reqItem) continue;
    const surplus = heldByFish.get(reqItem.fishId) ?? 0;
    const qty = Math.min(Number(reqItem.remainingQuantity), Number(offItem.remainingQuantity), surplus, need);
    if (qty <= 0) continue;
    try {
      await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${offer.id})::bigint)`);
        const live = (await tx.select().from(schema.barterOffers).where(eq(schema.barterOffers.id, offer.id)))[0];
        if (!live || live.status !== 'active' || live.ownerId === playerId) throw new Error('OFFER_CHANGED');
        const liveItems = await tx.select().from(schema.barterItems).where(eq(schema.barterItems.barterOfferId, offer.id));
        const lr = liveItems.find((i) => i.id === reqItem.id)!;
        const lo = liveItems.find((i) => i.id === offItem.id)!;
        const q = Math.min(Number(lr.remainingQuantity), Number(lo.remainingQuantity), qty);
        if (q <= 0) throw new Error('OFFER_CHANGED');
        const [deducted] = await tx.update(schema.playerInventoryFish)
          .set({ quantity: sql`${schema.playerInventoryFish.quantity} - ${q}` })
          .where(and(eq(schema.playerInventoryFish.playerId, playerId), eq(schema.playerInventoryFish.fishId, reqItem.fishId), sql`${schema.playerInventoryFish.quantity} >= ${q}`))
          .returning({ id: schema.playerInventoryFish.playerId });
        if (!deducted) throw new Error('INSUFFICIENT_FISH');
        await tx.insert(schema.playerInventoryFish).values({ playerId, fishId: needFishId, quantity: q, totalCaught: 0, lastCaughtAt: new Date() })
          .onConflictDoUpdate({ target: [schema.playerInventoryFish.playerId, schema.playerInventoryFish.fishId], set: { quantity: sql`${schema.playerInventoryFish.quantity} + ${q}` } });
        await tx.insert(schema.playerInventoryFish).values({ playerId: live.ownerId, fishId: reqItem.fishId, quantity: q, totalCaught: 0, lastCaughtAt: new Date() })
          .onConflictDoUpdate({ target: [schema.playerInventoryFish.playerId, schema.playerInventoryFish.fishId], set: { quantity: sql`${schema.playerInventoryFish.quantity} + ${q}` } });
        await tx.update(schema.barterItems).set({ remainingQuantity: Number(lr.remainingQuantity) - q }).where(eq(schema.barterItems.id, lr.id));
        await tx.update(schema.barterItems).set({ remainingQuantity: Number(lo.remainingQuantity) - q }).where(eq(schema.barterItems.id, lo.id));
        const after = await tx.select().from(schema.barterItems).where(eq(schema.barterItems.barterOfferId, offer.id));
        const reqLeft = after.filter((i) => i.kind === 'request').reduce((s, i) => s + Number(i.remainingQuantity), 0);
        const offLeft = after.filter((i) => i.kind === 'offer').reduce((s, i) => s + Number(i.remainingQuantity), 0);
        if (reqLeft <= 0 || offLeft <= 0) {
          await tx.update(schema.barterOffers).set({ status: 'filled', completionReason: reqLeft <= 0 ? 'requests_fulfilled' : 'offers_exhausted', updatedAt: new Date(), acceptedAt: new Date() }).where(eq(schema.barterOffers.id, offer.id));
        } else {
          await tx.update(schema.barterOffers).set({ updatedAt: new Date() }).where(eq(schema.barterOffers.id, offer.id));
        }
        await tx.insert(schema.barterTrades).values({ offerId: offer.id, giverId: live.ownerId, receiverId: playerId, giveFishId: reqItem.fishId, wantFishId: needFishId, quantity: q });
      });
      return true;
    } catch {
      continue;
    }
  }
  return false;
}

/** 挂交换单：用富余的同档鱼换需要的鱼（仅神话/奇异/奥秘，镜像挂单不变量）。 */
async function postBarterOrder(playerId: string, needFishId: string, needRarity: string, need: number): Promise<boolean> {
  if (!['mythic', 'exotic', 'arcane'].includes(needRarity)) return false;
  const activeCount = (await db.select({ id: schema.barterOffers.id }).from(schema.barterOffers).where(and(
    eq(schema.barterOffers.ownerId, playerId), eq(schema.barterOffers.status, 'active'),
  ))).length;
  if (activeCount >= BOT_MAX_BARTER_ORDERS) return false;
  const inv = await db.select().from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.playerId, playerId));
  const fishRows = await db.select().from(schema.fish).where(eq(schema.fish.rarity, needRarity));
  const rarityById = new Map(fishRows.map((f) => [f.id, f.rarity]));
  const surplus = inv.find((i) => i.fishId !== needFishId && rarityById.get(i.fishId) === needRarity && Number(i.quantity ?? 0) >= BOT_BARTER_SURPLUS_MIN);
  if (!surplus) return false;
  const qty = Math.min(need, Number(surplus.quantity), 10000);
  if (qty <= 0) return false;
  try {
    await db.transaction(async (tx) => {
      const [deducted] = await tx.update(schema.playerInventoryFish)
        .set({ quantity: sql`${schema.playerInventoryFish.quantity} - ${qty}` })
        .where(and(eq(schema.playerInventoryFish.playerId, playerId), eq(schema.playerInventoryFish.fishId, surplus.fishId), sql`${schema.playerInventoryFish.quantity} >= ${qty}`))
        .returning({ id: schema.playerInventoryFish.playerId });
      if (!deducted) throw new Error('INSUFFICIENT_FISH');
      const [created] = await tx.insert(schema.barterOffers).values({
        ownerId: playerId, status: 'active', rarity: needRarity,
        expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
      }).returning();
      await tx.insert(schema.barterItems).values([
        { barterOfferId: created.id, kind: 'request', fishId: needFishId, quantity: qty, remainingQuantity: qty },
        { barterOfferId: created.id, kind: 'offer', fishId: surplus.fishId, quantity: qty, remainingQuantity: qty },
      ]);
    });
    return true;
  } catch {
    return false;
  }
}

/** 挂求购单：没有便宜卖单时按略低于常见挂价的价格求购（托管金币，镜像 buy 单规则）。 */
async function postBuyOrder(playerId: string, gold: number, fishId: string, rarity: string, need: number, rng: () => number): Promise<boolean> {
  const activeCount = (await db.select({ id: schema.marketOrders.id }).from(schema.marketOrders).where(and(
    eq(schema.marketOrders.ownerId, playerId), eq(schema.marketOrders.side, 'buy'), eq(schema.marketOrders.status, 'active'),
  ))).length;
  if (activeCount >= BOT_MAX_BUY_ORDERS) return false;
  const fishRow = (await db.select().from(schema.fish).where(eq(schema.fish.id, fishId)))[0];
  if (!fishRow) return false;
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'market:fish:' + fishId})::bigint)`);

      // 盘口不变量（买侧）：持锁复核现存最低人机卖价，人机求购价必须严格低于它（否则反向交叉）。
      // 真人卖价不是约束。若最低人机卖价 ≤1 无处可压则放弃本次挂求购。
      const botAsks = await tx
        .select({ price: schema.marketOrders.limitUnitPrice })
        .from(schema.marketOrders)
        .where(and(
          eq(schema.marketOrders.assetType, 'fish'),
          eq(schema.marketOrders.fishId, fishId),
          eq(schema.marketOrders.side, 'sell'),
          eq(schema.marketOrders.status, 'active'),
          sql`${schema.marketOrders.remainingQuantity} > 0`,
          sql`EXISTS (SELECT 1 FROM players p JOIN accounts a ON p.account_id = a.id WHERE p.id = ${schema.marketOrders.ownerId} AND LOWER(a.email) LIKE '%@bot.reelax.local')`,
        ))
        .orderBy(asc(schema.marketOrders.limitUnitPrice))
        .limit(1);
      const basePrice = Math.max(1, Math.round(fishRow.sellPrice * getBotFishListingMultiplier(rarity) * (0.85 + rng() * 0.25)));
      const unitPrice = clampBotBuyPriceBelowBotAsks(basePrice, botAsks.length ? Number(botAsks[0].price) : null);
      if (unitPrice === null) throw new Error('BOT_BUY_PRICE_CLAMPED');
      const qty = Math.min(need, chunkCap(rarity), Math.floor((gold * 0.15) / unitPrice));
      if (qty <= 0) throw new Error('QTY_TOO_SMALL');
      const escrow = unitPrice * qty;
      const [debited] = await tx.update(schema.players)
        .set({ gold: sql`${schema.players.gold} - ${escrow}` })
        .where(and(eq(schema.players.id, playerId), sql`${schema.players.gold} >= ${escrow}`))
        .returning({ id: schema.players.id });
      if (!debited) throw new Error('INSUFFICIENT_GOLD');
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
  } catch {
    return false;
  }
}

/**
 * 每 tick 入口：随机挑至多 PURSUIT_BOTS_PER_TICK 个人机执行一轮专精追求。
 * 顺序：先贡献库存 → 仍缺则按权重尝试 买鱼/接交换单/挂交换单/挂求购单（失败顺延）。
 */
export async function runBotMasteryPursuit(botPlayerIds: string[], rng: () => number = Math.random): Promise<{ acted: number; contributed: number }> {
  let acted = 0, contributed = 0;
  if (!botPlayerIds.length) return { acted, contributed };
  const picked: string[] = [];
  const pool = botPlayerIds.filter((id) => !isPursuitCoolingDown(id));
  for (let i = 0; i < PURSUIT_BOTS_PER_TICK && pool.length; i++) {
    const id = pool.splice(Math.floor(rng() * pool.length), 1)[0]!;
    // 仿真人犹豫：被抽中也可能「看了没买」
    if (rng() < PURSUIT_SKIP_PROBABILITY) continue;
    picked.push(id);
  }
  const needs = await loadBotMasteryNeeds(picked);
  for (const playerId of picked) {
    const needMap = needs.get(playerId);
    if (!needMap?.size) continue;
    const player = (await db.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
    if (!player) continue;
    const biomeTargets = await db.select().from(schema.masteryTargets).where(eq(schema.masteryTargets.biomeId, player.currentBiomeId));
    for (const [fishId, remaining] of needMap) {
      const target = biomeTargets.find((t) => t.fishId === fishId && t.biomeId === player.currentBiomeId);
      if (!target) continue;
      let need = remaining;
      const inv = (await db.select().from(schema.playerInventoryFish).where(and(
        eq(schema.playerInventoryFish.playerId, playerId), eq(schema.playerInventoryFish.fishId, fishId),
      )))[0];
      const held = Number(inv?.quantity ?? 0);
      if (held > 0) {
        try {
          const res = await contributeMastery(playerId, target.id, Math.min(held, need));
          need = Math.max(0, need - Number(res?.contributed ?? 0));
          contributed += Number(res?.contributed ?? 0);
        } catch {
          // 目标已完成 / 领先 3 级等待 / 库存不足等：跳过贡献，继续尝试获取
        }
      }
      if (need <= 0) { acted++; startPursuitCooldown(playerId, rng); continue; }
      const rarity = target.rarity;
      const gold = Number(player.gold ?? 0);
      const roll = rng();
      const actions: Array<() => Promise<boolean>> = [
        () => buyNeededFishFromMarket(playerId, gold, fishId, rarity, need, rng),
        () => fillBarterForNeed(playerId, fishId, rarity, need),
        () => postBarterOrder(playerId, fishId, rarity, need),
        () => postBuyOrder(playerId, gold, fishId, rarity, need, rng),
      ];
      const order = roll < 0.45 ? [0, 1, 2, 3] : roll < 0.7 ? [1, 0, 2, 3] : roll < 0.85 ? [2, 1, 0, 3] : [3, 0, 1, 2];
      for (const idx of order) {
        if (await actions[idx]()) { acted++; startPursuitCooldown(playerId, rng); break; }
      }
    }
  }
  return { acted, contributed };
}
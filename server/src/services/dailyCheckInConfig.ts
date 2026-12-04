import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { AppError } from '../util/errors.js';
import { INVENTORY_ITEMS } from '../constants.js';
import { isTitanRarity, reconcileTitanTiers, TITAN_MULTIPLIER_SCALE } from './titanFish.js';

export const CHECKIN_CYCLE_DAYS = 7;
const SETTINGS_KEY = 'dailyCheckIn.rewards';

/** 单日签到奖励配置：货币与属性点直接入账，宝箱/材料/鱼按 ID 发放，神器等级随机 +1 */
export interface CheckInRewardConfig {
  gold: number;
  relics: number;
  fragments: number;
  statPoints: number;
  /** 随机神器 +1 次数：每次从未满级神器中随机一件等级 +1（未拥有则直接获得），0 = 不发放 */
  artifactLevels: number;
  chest: { definitionId: string; quantity: number } | null;
  item: { itemId: string; quantity: number } | null;
  fish: { fishId: string; quantity: number } | null;
}

/** 展示用奖励：附带名称，内容已被删除时对应组件为 null */
export interface ResolvedCheckInReward {
  dayIndex: number;
  gold: number;
  relics: number;
  fragments: number;
  statPoints: number;
  artifactLevels: number;
  chest: { definitionId: string; name: string; quantity: number } | null;
  item: { itemId: string; name: string; quantity: number } | null;
  fish: { fishId: string; name: string; quantity: number } | null;
}

export const DEFAULT_CHECKIN_REWARDS: CheckInRewardConfig[] = [
  { gold: 100000, relics: 50, fragments: 0, statPoints: 0, artifactLevels: 0, chest: null, item: null, fish: null },
  { gold: 100000, relics: 0, fragments: 10, statPoints: 0, artifactLevels: 0, chest: null, item: null, fish: null },
  { gold: 0, relics: 0, fragments: 0, statPoints: 0, artifactLevels: 0, chest: { definitionId: 'magic_gear_chest', quantity: 1 }, item: null, fish: null },
  { gold: 0, relics: 200, fragments: 0, statPoints: 0, artifactLevels: 0, chest: null, item: null, fish: null },
  { gold: 0, relics: 0, fragments: 0, statPoints: 0, artifactLevels: 0, chest: { definitionId: 'mysterious_gear_chest', quantity: 1 }, item: null, fish: null },
  { gold: 0, relics: 0, fragments: 25, statPoints: 0, artifactLevels: 0, chest: null, item: null, fish: null },
  { gold: 0, relics: 0, fragments: 0, statPoints: 0, artifactLevels: 0, chest: { definitionId: 'arcane_gear_chest', quantity: 1 }, item: null, fish: null },
];

export const CHECKIN_REWARD_LIMITS = {
  gold: { min: 0, max: 100_000_000 },
  relics: { min: 0, max: 100_000_000 },
  fragments: { min: 0, max: 100_000_000 },
  statPoints: { min: 0, max: 10_000 },
  artifactLevels: { min: 0, max: 100 },
  chestQuantity: { min: 1, max: 10_000 },
  itemQuantity: { min: 1, max: 100_000 },
  fishQuantity: { min: 1, max: 100_000 },
} as const;

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function sanitizeRef(raw: unknown, key: 'definitionId' | 'itemId' | 'fishId', limits: { min: number; max: number }): Record<string, any> | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id = String(obj[key] ?? '').trim().slice(0, 64);
  if (!id) return null;
  return { [key]: id, quantity: clampInt(obj.quantity, limits.min, limits.max, limits.min) };
}

function sanitizeReward(raw: unknown): CheckInRewardConfig {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    gold: clampInt(obj.gold, CHECKIN_REWARD_LIMITS.gold.min, CHECKIN_REWARD_LIMITS.gold.max, 0),
    relics: clampInt(obj.relics, CHECKIN_REWARD_LIMITS.relics.min, CHECKIN_REWARD_LIMITS.relics.max, 0),
    fragments: clampInt(obj.fragments, CHECKIN_REWARD_LIMITS.fragments.min, CHECKIN_REWARD_LIMITS.fragments.max, 0),
    statPoints: clampInt(obj.statPoints, CHECKIN_REWARD_LIMITS.statPoints.min, CHECKIN_REWARD_LIMITS.statPoints.max, 0),
    artifactLevels: clampInt(obj.artifactLevels, CHECKIN_REWARD_LIMITS.artifactLevels.min, CHECKIN_REWARD_LIMITS.artifactLevels.max, 0),
    chest: sanitizeRef(obj.chest, 'definitionId', CHECKIN_REWARD_LIMITS.chestQuantity) as CheckInRewardConfig['chest'],
    item: sanitizeRef(obj.item, 'itemId', CHECKIN_REWARD_LIMITS.itemQuantity) as CheckInRewardConfig['item'],
    fish: sanitizeRef(obj.fish, 'fishId', CHECKIN_REWARD_LIMITS.fishQuantity) as CheckInRewardConfig['fish'],
  };
}

/** 纯结构清洗：必须恰好 7 天，否则整体回退默认值 */
export function sanitizeCheckInRewards(raw: unknown): CheckInRewardConfig[] {
  if (!Array.isArray(raw) || raw.length !== CHECKIN_CYCLE_DAYS) {
    return DEFAULT_CHECKIN_REWARDS.map((reward) => ({
      ...reward,
      chest: reward.chest ? { ...reward.chest } : null,
      item: reward.item ? { ...reward.item } : null,
      fish: reward.fish ? { ...reward.fish } : null,
    }));
  }
  return raw.map(sanitizeReward);
}

/** 读取配置并解析名称；引用的宝箱/鱼若已被删除则对应组件置 null（货币照常发放） */
export async function loadCheckInRewards(conn: any = db): Promise<ResolvedCheckInReward[]> {
  const row = (await conn.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, SETTINGS_KEY)))[0];
  const config = sanitizeCheckInRewards((row?.value as any)?.rewards);
  const [chests, fishRows] = await Promise.all([
    conn.select({ id: schema.chests.id, name: schema.chests.name }).from(schema.chests),
    conn.select({ id: schema.fish.id, name: schema.fish.name }).from(schema.fish),
  ]);
  const chestMap = new Map<string, string>(chests.map((c: any) => [c.id, c.name]));
  const fishMap = new Map<string, string>(fishRows.map((f: any) => [f.id, f.name]));
  const itemMap = new Map<string, string>(INVENTORY_ITEMS.map((item) => [item.itemId, item.name]));
  return config.map((reward, index) => {
    const chestName = reward.chest ? chestMap.get(reward.chest.definitionId) : undefined;
    const itemName = reward.item ? itemMap.get(reward.item.itemId) : undefined;
    const fishName = reward.fish ? fishMap.get(reward.fish.fishId) : undefined;
    return {
      dayIndex: index + 1,
      gold: reward.gold,
      relics: reward.relics,
      fragments: reward.fragments,
      statPoints: reward.statPoints,
      artifactLevels: reward.artifactLevels,
      chest: reward.chest && chestName !== undefined ? { ...reward.chest, name: chestName } : null,
      item: reward.item && itemName !== undefined ? { ...reward.item, name: itemName } : null,
      fish: reward.fish && fishName !== undefined ? { ...reward.fish, name: fishName } : null,
    };
  });
}

/** 校验并保存配置：引用的宝箱/材料/鱼必须存在 */
export async function updateCheckInRewards(raw: unknown): Promise<CheckInRewardConfig[]> {
  const config = sanitizeCheckInRewards(raw);
  const [chests, fishRows] = await Promise.all([
    db.select({ id: schema.chests.id }).from(schema.chests),
    db.select({ id: schema.fish.id }).from(schema.fish),
  ]);
  const chestIds = new Set(chests.map((c: any) => c.id));
  const fishIds = new Set(fishRows.map((f: any) => f.id));
  const itemIds = new Set(INVENTORY_ITEMS.map((item) => item.itemId));
  config.forEach((reward, index) => {
    const day = index + 1;
    if (reward.chest && !chestIds.has(reward.chest.definitionId)) {
      throw new AppError('INVALID_CHECKIN_REWARD', `第 ${day} 天宝箱不存在：${reward.chest.definitionId}`, 400);
    }
    if (reward.item && !itemIds.has(reward.item.itemId)) {
      throw new AppError('INVALID_CHECKIN_REWARD', `第 ${day} 天材料不存在：${reward.item.itemId}`, 400);
    }
    if (reward.fish && !fishIds.has(reward.fish.fishId)) {
      throw new AppError('INVALID_CHECKIN_REWARD', `第 ${day} 天鱼种不存在：${reward.fish.fishId}`, 400);
    }
  });
  const value = { rewards: config, updatedAt: new Date().toISOString() };
  await db.insert(schema.globalSettings).values({ key: SETTINGS_KEY, value })
    .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value, updatedAt: new Date() } });
  return config;
}

/** 签到判重与周期计算（纯函数，便于守护测试）。
 * rows 需按 claimedAt 倒序。判重必须按 date 精确匹配，不能只看 rows[0]：
 * 测试时钟会让 date（偏移时间）与 claimedAt（真实时间）desync，
 * 快进后签到的「未来日期」那条 claimedAt 最新，复位后若只看 rows[0]
 * 会漏判今天已存在记录，导致 insert 触发 (player_id,date) 主键冲突而永久 500。 */
export function resolveCheckInClaim(
  rows: Array<{ date: string; cycleIndex: number }>,
  today: string,
): { alreadyClaimed: boolean; cycleIndex: number } {
  if (rows.some((row) => row.date === today)) return { alreadyClaimed: true, cycleIndex: 0 };
  const last = rows[0];
  let cycleIndex = 1;
  if (last) {
    const diff = Math.round(
      (Date.parse(`${today}T00:00:00+08:00`) - Date.parse(`${last.date}T00:00:00+08:00`)) / 86_400_000,
    );
    cycleIndex = diff === 1 ? (last.cycleIndex % CHECKIN_CYCLE_DAYS) + 1 : 1;
  }
  return { alreadyClaimed: false, cycleIndex };
}

/** 在玩家锁事务内发放单日奖励，返回宝箱余额（无宝箱时为 null） */
export async function grantCheckInReward(tx: any, playerId: string, reward: CheckInRewardConfig): Promise<{ chestId: string; quantity: number } | null> {
  let chestBalance: { chestId: string; quantity: number } | null = null;
  if (reward.chest) {
    const { definitionId, quantity } = reward.chest;
    await tx.insert(schema.playerChests).values({ playerId, chestId: definitionId, quantity })
      .onConflictDoUpdate({ target: [schema.playerChests.playerId, schema.playerChests.chestId], set: { quantity: sql`${schema.playerChests.quantity} + ${quantity}` } });
    const row = (await tx.select().from(schema.playerChests).where(and(eq(schema.playerChests.playerId, playerId), eq(schema.playerChests.chestId, definitionId))))[0];
    chestBalance = row ? { chestId: row.chestId, quantity: row.quantity } : null;
  }

  if (reward.item) {
    const key = `player-items:${playerId}`;
    const row = (await tx.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, key)))[0];
    const counts = row?.value && typeof row.value === 'object' ? { ...(row.value as Record<string, number>) } : {};
    counts[reward.item.itemId] = Number(counts[reward.item.itemId] ?? 0) + reward.item.quantity;
    await tx.insert(schema.globalSettings).values({ key, value: counts })
      .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: counts, updatedAt: new Date() } });
  }

  if (reward.fish) {
    const fish = (await tx.select({ id: schema.fish.id, rarity: schema.fish.rarity, sellPrice: schema.fish.sellPrice }).from(schema.fish)
      .where(eq(schema.fish.id, reward.fish.fishId)))[0];
    if (!fish) throw new AppError('FISH_NOT_FOUND', '签到奖励鱼种不存在，请刷新后台配置。', 404);
    // 与管理员发鱼一致：泰坦鱼先按发放前数量校准倍率层级，避免复活已消耗的层级
    if (isTitanRarity(fish.rarity)) {
      const existing = (await tx.select({ quantity: schema.playerInventoryFish.quantity }).from(schema.playerInventoryFish)
        .where(and(eq(schema.playerInventoryFish.playerId, playerId), eq(schema.playerInventoryFish.fishId, fish.id))).for('update'))[0];
      const tiers = await tx.select().from(schema.playerInventoryFishTitanValues).where(and(
        eq(schema.playerInventoryFishTitanValues.playerId, playerId), eq(schema.playerInventoryFishTitanValues.fishId, fish.id),
      ));
      const { tiers: normalized } = reconcileTitanTiers(fish.rarity, existing?.quantity ?? 0, tiers, fish.sellPrice);
      await tx.delete(schema.playerInventoryFishTitanValues).where(and(
        eq(schema.playerInventoryFishTitanValues.playerId, playerId), eq(schema.playerInventoryFishTitanValues.fishId, fish.id),
      ));
      const boosted = normalized.filter((tier) => tier.titanMultiplierUnits > TITAN_MULTIPLIER_SCALE);
      if (boosted.length) {
        await tx.insert(schema.playerInventoryFishTitanValues).values(boosted.map((tier) => ({
          playerId, fishId: fish.id, titanMultiplierUnits: tier.titanMultiplierUnits, quantity: tier.quantity,
        })));
      }
    }
    // 发放是背包转移而非钓获：不计钓获次数、图鉴与比赛进度
    const [inventory] = await tx.insert(schema.playerInventoryFish)
      .values({ playerId, fishId: fish.id, quantity: reward.fish.quantity, totalCaught: 0 })
      .onConflictDoUpdate({
        target: [schema.playerInventoryFish.playerId, schema.playerInventoryFish.fishId],
        set: { quantity: sql`${schema.playerInventoryFish.quantity} + ${reward.fish.quantity}` },
      }).returning({ quantity: schema.playerInventoryFish.quantity });
    if (!inventory || !Number.isSafeInteger(inventory.quantity)) {
      throw new AppError('INVENTORY_LIMIT', '该鱼种背包数量已超过安全上限。');
    }
  }

  // 与钓鱼神器掉落同语义：每次从未满级神器中随机一件 +1，未拥有则直接获得（1 级）
  if (reward.artifactLevels > 0) {
    const [defs, owned] = await Promise.all([
      tx.select().from(schema.lighthouseArtifacts).where(eq(schema.lighthouseArtifacts.isActive, true)),
      tx.select().from(schema.playerArtifacts).where(eq(schema.playerArtifacts.playerId, playerId)),
    ]);
    const levelMap = new Map<string, number>(owned.map((a: any) => [a.artifactId, Number(a.level)]));
    const changed = new Map<string, number>();
    for (let i = 0; i < reward.artifactLevels; i++) {
      const unmaxed = defs.filter((def: any) => (levelMap.get(def.id) ?? 0) < Number(def.maxLevel));
      if (!unmaxed.length) break;
      const picked = unmaxed[Math.floor(Math.random() * unmaxed.length)];
      const nextLevel = (levelMap.get(picked.id) ?? 0) + 1;
      levelMap.set(picked.id, nextLevel);
      changed.set(picked.id, nextLevel);
    }
    for (const [artifactId, level] of changed) {
      await tx.insert(schema.playerArtifacts).values({ playerId, artifactId, level })
        .onConflictDoUpdate({ target: [schema.playerArtifacts.playerId, schema.playerArtifacts.artifactId], set: { level } });
    }
  }

  await tx.update(schema.players).set({
    gold: sql`${schema.players.gold} + ${reward.gold}`,
    relics: sql`${schema.players.relics} + ${reward.relics}`,
    fragments: sql`${schema.players.fragments} + ${reward.fragments}`,
    unspentStatPoints: sql`${schema.players.unspentStatPoints} + ${reward.statPoints}`,
  }).where(eq(schema.players.id, playerId));
  return chestBalance;
}
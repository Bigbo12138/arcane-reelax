import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { AppError } from '../util/errors.js';
import { INVENTORY_ITEMS, RARITIES } from '../constants.js';
import { addFishVouchers } from './fishVouchers.js';

const RARITY_NAME_MAP: Record<string, string> = Object.fromEntries(RARITIES.map((r) => [r.id, r.name]));
const VALID_RARITIES = new Set<string>(RARITIES.map((r) => r.id));

export const CHECKIN_CYCLE_DAYS = 7;
const SETTINGS_KEY = 'dailyCheckIn.rewards';

export interface CheckInChestRef { definitionId: string; quantity: number }
export interface CheckInItemRef { itemId: string; quantity: number }
export interface CheckInVoucherRef { rarity: string; quantity: number }

/** 单日签到奖励配置：货币与属性点直接入账；宝箱/材料/兑换券支持同类型多项（如普通券+罕见券） */
export interface CheckInRewardConfig {
  gold: number;
  relics: number;
  fragments: number;
  statPoints: number;
  /** 随机神器 +1 次数：每次从未满级神器中随机一件等级 +1（未拥有则直接获得），0 = 不发放 */
  artifactLevels: number;
  chests: CheckInChestRef[];
  items: CheckInItemRef[];
  /** 稀有度鱼兑换券：发放后永久保留，可在周赛专精商店免积分、不扣次数兑换该稀有度专精进度 */
  fishVouchers: CheckInVoucherRef[];
}

/** 展示用奖励：附带名称，内容已被删除的条目被剔除。
 * 单数字段（chest/item/fish）= 对应数组首项，仅供旧版前端缓存兼容，新代码一律读数组。 */
export interface ResolvedCheckInReward {
  dayIndex: number;
  gold: number;
  relics: number;
  fragments: number;
  statPoints: number;
  artifactLevels: number;
  chests: Array<CheckInChestRef & { name: string }>;
  items: Array<CheckInItemRef & { name: string }>;
  fishVouchers: Array<CheckInVoucherRef & { name: string }>;
  chest: (CheckInChestRef & { name: string }) | null;
  item: (CheckInItemRef & { name: string }) | null;
  fish: (CheckInVoucherRef & { name: string }) | null;
}

export const DEFAULT_CHECKIN_REWARDS: CheckInRewardConfig[] = [
  { gold: 100000, relics: 50, fragments: 0, statPoints: 0, artifactLevels: 0, chests: [], items: [], fishVouchers: [] },
  { gold: 100000, relics: 0, fragments: 10, statPoints: 0, artifactLevels: 0, chests: [], items: [], fishVouchers: [] },
  { gold: 0, relics: 0, fragments: 0, statPoints: 0, artifactLevels: 0, chests: [{ definitionId: 'magic_gear_chest', quantity: 1 }], items: [], fishVouchers: [] },
  { gold: 0, relics: 200, fragments: 0, statPoints: 0, artifactLevels: 0, chests: [], items: [], fishVouchers: [] },
  { gold: 0, relics: 0, fragments: 0, statPoints: 0, artifactLevels: 0, chests: [{ definitionId: 'mysterious_gear_chest', quantity: 1 }], items: [], fishVouchers: [] },
  { gold: 0, relics: 0, fragments: 25, statPoints: 0, artifactLevels: 0, chests: [], items: [], fishVouchers: [] },
  { gold: 0, relics: 0, fragments: 0, statPoints: 0, artifactLevels: 0, chests: [{ definitionId: 'arcane_gear_chest', quantity: 1 }], items: [], fishVouchers: [] },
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
  /** 同类型条目上限：宝箱/材料各 20 项，兑换券按稀有度去重后最多 9 项 */
  chestEntries: { max: 20 },
  itemEntries: { max: 20 },
} as const;

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** 清洗引用列表：接受数组（新格式）或单个对象（旧格式 chest/item/fish）。
 * 同 ID 条目合并数量；空 ID 丢弃；数量按 limits 夹取；条目数截断到 maxEntries。 */
function sanitizeRefList(
  rawList: unknown,
  legacySingle: unknown,
  key: 'definitionId' | 'itemId',
  limits: { min: number; max: number },
  maxEntries: number,
): Array<Record<string, any>> {
  const raws: unknown[] = Array.isArray(rawList) ? rawList : (rawList || legacySingle ? [legacySingle ?? rawList] : []);
  const merged = new Map<string, number>();
  for (const raw of raws) {
    if (!raw || typeof raw !== 'object') continue;
    const obj = raw as Record<string, unknown>;
    const id = String(obj[key] ?? '').trim().slice(0, 64);
    if (!id) continue;
    const qty = clampInt(obj.quantity, limits.min, limits.max, limits.min);
    merged.set(id, clampInt(Number(merged.get(id) ?? 0) + qty, limits.min, limits.max, limits.min));
    if (merged.size >= maxEntries) break;
  }
  return [...merged.entries()].map(([id, quantity]) => ({ [key]: id, quantity }));
}

/** 清洗兑换券列表：接受数组或旧格式单个对象；稀有度必须合法；同稀有度合并数量 */
function sanitizeVoucherList(rawList: unknown, legacySingle: unknown): CheckInVoucherRef[] {
  const raws: unknown[] = Array.isArray(rawList) ? rawList : (rawList || legacySingle ? [legacySingle ?? rawList] : []);
  const merged = new Map<string, number>();
  for (const raw of raws) {
    if (!raw || typeof raw !== 'object') continue;
    const obj = raw as Record<string, unknown>;
    const rarity = String(obj.rarity ?? '').trim();
    if (!VALID_RARITIES.has(rarity)) continue;
    const qty = clampInt(obj.quantity, CHECKIN_REWARD_LIMITS.fishQuantity.min, CHECKIN_REWARD_LIMITS.fishQuantity.max, CHECKIN_REWARD_LIMITS.fishQuantity.min);
    merged.set(rarity, clampInt(Number(merged.get(rarity) ?? 0) + qty, CHECKIN_REWARD_LIMITS.fishQuantity.min, CHECKIN_REWARD_LIMITS.fishQuantity.max, CHECKIN_REWARD_LIMITS.fishQuantity.min));
  }
  return [...merged.entries()].map(([rarity, quantity]) => ({ rarity, quantity }));
}

function sanitizeReward(raw: unknown): CheckInRewardConfig {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    gold: clampInt(obj.gold, CHECKIN_REWARD_LIMITS.gold.min, CHECKIN_REWARD_LIMITS.gold.max, 0),
    relics: clampInt(obj.relics, CHECKIN_REWARD_LIMITS.relics.min, CHECKIN_REWARD_LIMITS.relics.max, 0),
    fragments: clampInt(obj.fragments, CHECKIN_REWARD_LIMITS.fragments.min, CHECKIN_REWARD_LIMITS.fragments.max, 0),
    statPoints: clampInt(obj.statPoints, CHECKIN_REWARD_LIMITS.statPoints.min, CHECKIN_REWARD_LIMITS.statPoints.max, 0),
    artifactLevels: clampInt(obj.artifactLevels, CHECKIN_REWARD_LIMITS.artifactLevels.min, CHECKIN_REWARD_LIMITS.artifactLevels.max, 0),
    chests: sanitizeRefList(obj.chests, obj.chest, 'definitionId', CHECKIN_REWARD_LIMITS.chestQuantity, CHECKIN_REWARD_LIMITS.chestEntries.max) as CheckInChestRef[],
    items: sanitizeRefList(obj.items, obj.item, 'itemId', CHECKIN_REWARD_LIMITS.itemQuantity, CHECKIN_REWARD_LIMITS.itemEntries.max) as CheckInItemRef[],
    fishVouchers: sanitizeVoucherList(obj.fishVouchers, obj.fish),
  };
}

/** 纯结构清洗：必须恰好 7 天，否则整体回退默认值 */
export function sanitizeCheckInRewards(raw: unknown): CheckInRewardConfig[] {
  if (!Array.isArray(raw) || raw.length !== CHECKIN_CYCLE_DAYS) {
    return DEFAULT_CHECKIN_REWARDS.map((reward) => ({
      ...reward,
      chests: reward.chests.map((c) => ({ ...c })),
      items: reward.items.map((i) => ({ ...i })),
      fishVouchers: reward.fishVouchers.map((f) => ({ ...f })),
    }));
  }
  return raw.map(sanitizeReward);
}

/** 读取配置并解析名称；引用的宝箱/材料若已被删除则剔除该条目（货币照常发放） */
export async function loadCheckInRewards(conn: any = db): Promise<ResolvedCheckInReward[]> {
  const row = (await conn.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, SETTINGS_KEY)))[0];
  const config = sanitizeCheckInRewards((row?.value as any)?.rewards);
  const chests = await conn.select({ id: schema.chests.id, name: schema.chests.name }).from(schema.chests);
  const chestMap = new Map<string, string>(chests.map((c: any) => [c.id, c.name]));
  const itemMap = new Map<string, string>(INVENTORY_ITEMS.map((item) => [item.itemId, item.name]));
  return config.map((reward, index) => {
    const resolvedChests = reward.chests
      .filter((c) => chestMap.has(c.definitionId))
      .map((c) => ({ ...c, name: chestMap.get(c.definitionId)! }));
    const resolvedItems = reward.items
      .filter((i) => itemMap.has(i.itemId))
      .map((i) => ({ ...i, name: itemMap.get(i.itemId)! }));
    const resolvedVouchers = reward.fishVouchers
      .filter((f) => RARITY_NAME_MAP[f.rarity] !== undefined)
      .map((f) => ({ ...f, name: `${RARITY_NAME_MAP[f.rarity]}鱼兑换券` }));
    return {
      dayIndex: index + 1,
      gold: reward.gold,
      relics: reward.relics,
      fragments: reward.fragments,
      statPoints: reward.statPoints,
      artifactLevels: reward.artifactLevels,
      chests: resolvedChests,
      items: resolvedItems,
      fishVouchers: resolvedVouchers,
      chest: resolvedChests[0] ?? null,
      item: resolvedItems[0] ?? null,
      fish: resolvedVouchers[0] ?? null,
    };
  });
}

/** 校验并保存配置：引用的宝箱/材料必须存在，兑换券稀有度必须合法 */
export async function updateCheckInRewards(raw: unknown): Promise<CheckInRewardConfig[]> {
  const config = sanitizeCheckInRewards(raw);
  const chests = await db.select({ id: schema.chests.id }).from(schema.chests);
  const chestIds = new Set(chests.map((c: any) => c.id));
  const itemIds = new Set(INVENTORY_ITEMS.map((item) => item.itemId));
  config.forEach((reward, index) => {
    const day = index + 1;
    for (const chest of reward.chests) {
      if (!chestIds.has(chest.definitionId)) {
        throw new AppError('INVALID_CHECKIN_REWARD', `第 ${day} 天宝箱不存在：${chest.definitionId}`, 400);
      }
    }
    for (const item of reward.items) {
      if (!itemIds.has(item.itemId)) {
        throw new AppError('INVALID_CHECKIN_REWARD', `第 ${day} 天材料不存在：${item.itemId}`, 400);
      }
    }
    for (const voucher of reward.fishVouchers) {
      if (!VALID_RARITIES.has(voucher.rarity)) {
        throw new AppError('INVALID_CHECKIN_REWARD', `第 ${day} 天兑换券稀有度无效：${voucher.rarity}`, 400);
      }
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

/** 在玩家锁事务内发放单日奖励（宝箱/材料/兑换券逐条发放），返回最后一个宝箱的余额（无宝箱时为 null） */
export async function grantCheckInReward(tx: any, playerId: string, reward: CheckInRewardConfig): Promise<{ chestId: string; quantity: number } | null> {
  let chestBalance: { chestId: string; quantity: number } | null = null;
  for (const chest of reward.chests) {
    const { definitionId, quantity } = chest;
    await tx.insert(schema.playerChests).values({ playerId, chestId: definitionId, quantity })
      .onConflictDoUpdate({ target: [schema.playerChests.playerId, schema.playerChests.chestId], set: { quantity: sql`${schema.playerChests.quantity} + ${quantity}` } });
    const row = (await tx.select().from(schema.playerChests).where(and(eq(schema.playerChests.playerId, playerId), eq(schema.playerChests.chestId, definitionId))))[0];
    chestBalance = row ? { chestId: row.chestId, quantity: row.quantity } : null;
  }

  if (reward.items.length) {
    const key = `player-items:${playerId}`;
    const row = (await tx.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, key)))[0];
    const counts = row?.value && typeof row.value === 'object' ? { ...(row.value as Record<string, number>) } : {};
    for (const item of reward.items) {
      counts[item.itemId] = Number(counts[item.itemId] ?? 0) + item.quantity;
    }
    await tx.insert(schema.globalSettings).values({ key, value: counts })
      .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: counts, updatedAt: new Date() } });
  }

  for (const voucher of reward.fishVouchers) {
    // 发放稀有度鱼兑换券（永久保留），玩家可在周赛专精商店免积分、不扣次数兑换该稀有度专精进度
    if (!VALID_RARITIES.has(voucher.rarity)) {
      throw new AppError('INVALID_CHECKIN_REWARD', '签到兑换券稀有度无效，请刷新后台配置。', 400);
    }
    await addFishVouchers(tx, playerId, voucher.rarity, voucher.quantity);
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
import { eq } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { INVENTORY_ITEMS } from '../constants.js';
import { ALL_WORLD_BOSS_COLLECTIBLES } from '../routes/worldBoss.js';

// 可编辑市场税率（basis points，1% = 100bp）。
// 存储在 schema.globalSettings（key = MARKET_FEE_SETTINGS_KEY），只在下单时读取一次，
// 按"订单快照"语义写入 market_orders.feeBasisPoints——改税率只影响新订单，存量单不变。
// 道具税率按"组"管理（用户定的口径）：世界首领收藏品一组、结晶一组、遗物碎片礼盒单品，
// 其余道具跟随道具市场通用税率——不做逐件覆盖表。
export const MARKET_FEE_SETTINGS_KEY = 'market-fee-settings';

export const MIN_FEE_BASIS_POINTS = 0;
export const MAX_FEE_BASIS_POINTS = 5000; // 上限 50%，防后台误填

// 结晶组：分解装备获得的 *_gear_crystal（传说/神话/奇异，未来新增同名后缀物品自动纳入）。
export const CRYSTAL_ITEM_IDS: ReadonlySet<string> = new Set(
  INVENTORY_ITEMS.map((item) => item.itemId).filter((itemId) => itemId.endsWith('_gear_crystal')),
);

export const RELIC_GIFT_BOX_ITEM_ID = 'relic_fragment_gift_box';

export interface MarketFeeSettings {
  fishBasisPoints: number;
  itemBasisPoints: number;
  gearBasisPoints: number;
  worldBossCollectibleBasisPoints: number; // 世界首领收藏品（全部 32 件一组）
  crystalBasisPoints: number; // 结晶（传说/神话/奇异一组）
  relicGiftBoxBasisPoints: number; // 遗物碎片礼盒（单品）
}

// 注意 Number(null) === 0、Number('') === 0：null/undefined/空串必须视为无效（回退默认），
// 否则后台误提交 null 会把税率静默变成 0（免费卖）。
function clampBasisPoints(value: unknown, fallback: number): number {
  const num = typeof value === 'number'
    ? value
    : (value === null || value === undefined || value === '' ? Number.NaN : Number(value));
  if (!Number.isFinite(num)) return fallback;
  return Math.min(MAX_FEE_BASIS_POINTS, Math.max(MIN_FEE_BASIS_POINTS, Math.round(num)));
}

// 出厂默认：鱼 5% / 道具 15% / 装备 15%；世界首领收藏品组 10%、结晶组 15%、遗物碎片礼盒 18%。
// （收藏品此前实际扣的是通用鱼税率 5%，与展示的 10% 不一致，此处一并统一。）
export function defaultMarketFeeSettings(): MarketFeeSettings {
  return {
    fishBasisPoints: 500,
    itemBasisPoints: 1500,
    gearBasisPoints: 1500,
    worldBossCollectibleBasisPoints: 1000,
    crystalBasisPoints: 1500,
    relicGiftBoxBasisPoints: 1800,
  };
}

// 把任意输入（后台 PUT / 数据库旧值）归一化成合法设置：逐字段钳制，缺失/非法字段回退默认。
// 这是全量替换接口：输入不是合法对象 → 整体回退出厂默认。
// 兼容旧结构：数据库里若还存着旧版 itemOverrides 字段，这里直接忽略（新字段缺失回退默认，
// 后台重新保存一次即写入新结构），无需数据迁移。
export function normalizeMarketFeeSettings(input: unknown): MarketFeeSettings {
  const fallback = defaultMarketFeeSettings();
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return fallback;
  }
  const raw = input as Record<string, unknown>;
  return {
    fishBasisPoints: clampBasisPoints(raw.fishBasisPoints, fallback.fishBasisPoints),
    itemBasisPoints: clampBasisPoints(raw.itemBasisPoints, fallback.itemBasisPoints),
    gearBasisPoints: clampBasisPoints(raw.gearBasisPoints, fallback.gearBasisPoints),
    worldBossCollectibleBasisPoints: clampBasisPoints(raw.worldBossCollectibleBasisPoints, fallback.worldBossCollectibleBasisPoints),
    crystalBasisPoints: clampBasisPoints(raw.crystalBasisPoints, fallback.crystalBasisPoints),
    relicGiftBoxBasisPoints: clampBasisPoints(raw.relicGiftBoxBasisPoints, fallback.relicGiftBoxBasisPoints),
  };
}

export async function loadMarketFeeSettings(conn: any = db): Promise<MarketFeeSettings> {
  const row = (await conn.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, MARKET_FEE_SETTINGS_KEY)))[0];
  if (!row || !row.value || typeof row.value !== 'object') {
    return defaultMarketFeeSettings();
  }
  return normalizeMarketFeeSettings(row.value);
}

export async function saveMarketFeeSettings(value: unknown, conn: any = db): Promise<MarketFeeSettings> {
  const normalized = normalizeMarketFeeSettings(value);
  await conn.insert(schema.globalSettings).values({ key: MARKET_FEE_SETTINGS_KEY, value: normalized }).onConflictDoUpdate({
    target: schema.globalSettings.key,
    set: { value: normalized, updatedAt: new Date() },
  });
  return normalized;
}

// 下单时解析某道具的实际税率：特殊单品（遗物礼盒）> 组（世界首领收藏品/结晶）> 道具市场通用。
export function resolveItemFeeBasisPoints(feeSettings: MarketFeeSettings, itemId: string): number {
  if (itemId === RELIC_GIFT_BOX_ITEM_ID) return feeSettings.relicGiftBoxBasisPoints;
  if (ALL_WORLD_BOSS_COLLECTIBLES.has(itemId)) return feeSettings.worldBossCollectibleBasisPoints;
  if (CRYSTAL_ITEM_IDS.has(itemId)) return feeSettings.crystalBasisPoints;
  return feeSettings.itemBasisPoints;
}

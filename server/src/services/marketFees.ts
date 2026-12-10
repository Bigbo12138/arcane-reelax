import { eq } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { ALL_WORLD_BOSS_COLLECTIBLES } from '../routes/worldBoss.js';

// 可编辑市场税率（basis points，1% = 100bp）。
// 存储在 schema.globalSettings（key = MARKET_FEE_SETTINGS_KEY），只在下单时读取一次，
// 按"订单快照"语义写入 market_orders.feeBasisPoints——改税率只影响新订单，存量单不变。
export const MARKET_FEE_SETTINGS_KEY = 'market-fee-settings';

export const MIN_FEE_BASIS_POINTS = 0;
export const MAX_FEE_BASIS_POINTS = 5000; // 上限 50%，防后台误填

export interface MarketFeeSettings {
  fishBasisPoints: number;
  itemBasisPoints: number;
  gearBasisPoints: number;
  itemOverrides: Record<string, number>;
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

// 出厂默认：鱼 5% / 道具 15% / 装备 15%；单品沿用既有特殊税率
// （relic_fragment_gift_box 18%，世界首领收藏品 10%——此前实际扣的是通用鱼税率 5%，与展示不一致，此处一并统一）。
export function defaultMarketFeeSettings(): MarketFeeSettings {
  const itemOverrides: Record<string, number> = { relic_fragment_gift_box: 1800 };
  for (const id of ALL_WORLD_BOSS_COLLECTIBLES.keys()) {
    itemOverrides[id] = 1000;
  }
  return {
    fishBasisPoints: 500,
    itemBasisPoints: 1500,
    gearBasisPoints: 1500,
    itemOverrides,
  };
}

// 把任意输入（后台 PUT / 数据库旧值）归一化成合法设置；itemOverrides 丢弃非法条目。
// 这是全量替换接口：输入不是合法对象 → 整体回退出厂默认；itemOverrides 字段缺失（调用方忘传）
// → 沿用默认覆盖表，避免特殊税率被静默清空；显式传 {}（含对象）才表示"清空全部单品覆盖"。
export function normalizeMarketFeeSettings(input: unknown): MarketFeeSettings {
  const fallback = defaultMarketFeeSettings();
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return fallback;
  }
  const raw = input as Record<string, unknown>;
  const itemOverrides: Record<string, number> = {};
  let overridesProvided = false;
  const rawOverrides = raw.itemOverrides;
  if (rawOverrides && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides)) {
    overridesProvided = true;
    for (const [key, value] of Object.entries(rawOverrides as Record<string, unknown>)) {
      if (!key) continue;
      // null / undefined / 空串 / 非数字 → 丢弃（语义 = 跟随道具市场默认），绝不落成 0。
      if (value === null || value === undefined || value === '') continue;
      const num = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(num)) continue;
      itemOverrides[key] = clampBasisPoints(num, fallback.itemBasisPoints);
    }
  }
  return {
    fishBasisPoints: clampBasisPoints(raw.fishBasisPoints, fallback.fishBasisPoints),
    itemBasisPoints: clampBasisPoints(raw.itemBasisPoints, fallback.itemBasisPoints),
    gearBasisPoints: clampBasisPoints(raw.gearBasisPoints, fallback.gearBasisPoints),
    itemOverrides: overridesProvided ? itemOverrides : fallback.itemOverrides,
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

// 下单时解析某道具的实际税率：单品覆盖优先，否则用道具市场通用税率。
export function resolveItemFeeBasisPoints(feeSettings: MarketFeeSettings, itemId: string): number {
  const override = feeSettings.itemOverrides[itemId];
  return typeof override === 'number' && Number.isFinite(override)
    ? clampBasisPoints(override, feeSettings.itemBasisPoints)
    : feeSettings.itemBasisPoints;
}

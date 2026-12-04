import { eq } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';

export interface BotConfig {
  enabled: boolean;
  /** 难度倍率：缩放人机目标等级与成长上限（相对真人主流水平），1 = 原有行为 */
  difficulty: number;
  /** 市场售卖倍率范围：人机每次挂单在 [min, max] 内随机取倍率；挂单价 = 鱼基础售价 × 稀有度倍率 × 该倍率 */
  marketSellMultiplierMin: number;
  marketSellMultiplierMax: number;
  /** 捐赠倍率（百分比）：基数为奥术献祭全服本轮目标，人机捐出目标的该百分比；资产不足最低额则不捐 */
  donationRatePercent: number;
}

export const DEFAULT_BOT_CONFIG: BotConfig = {
  enabled: true,
  difficulty: 1,
  marketSellMultiplierMin: 1,
  marketSellMultiplierMax: 1,
  donationRatePercent: 1,
};

export const BOT_CONFIG_LIMITS = {
  difficulty: { min: 0.1, max: 5 },
  marketSellMultiplier: { min: 0.1, max: 10 },
  donationRatePercent: { min: 0, max: 100 },
} as const;

function clampNumber(raw: unknown, min: number, max: number, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function sanitizeBotConfig(raw: unknown): BotConfig {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  // 兼容旧配置：单一 marketSellMultiplier 视为 min = max
  const legacy = obj.marketSellMultiplier;
  const { min, max } = BOT_CONFIG_LIMITS.marketSellMultiplier;
  let lo = clampNumber(obj.marketSellMultiplierMin ?? legacy, min, max, DEFAULT_BOT_CONFIG.marketSellMultiplierMin);
  let hi = clampNumber(obj.marketSellMultiplierMax ?? legacy, min, max, DEFAULT_BOT_CONFIG.marketSellMultiplierMax);
  if (lo > hi) [lo, hi] = [hi, lo];
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_BOT_CONFIG.enabled,
    difficulty: clampNumber(obj.difficulty, BOT_CONFIG_LIMITS.difficulty.min, BOT_CONFIG_LIMITS.difficulty.max, DEFAULT_BOT_CONFIG.difficulty),
    marketSellMultiplierMin: lo,
    marketSellMultiplierMax: hi,
    donationRatePercent: clampNumber(obj.donationRatePercent, BOT_CONFIG_LIMITS.donationRatePercent.min, BOT_CONFIG_LIMITS.donationRatePercent.max, DEFAULT_BOT_CONFIG.donationRatePercent),
  };
}

/** 在配置的售卖倍率范围内随机取一个倍率（每次挂单独立随机） */
export function pickMarketSellMultiplier(cfg: Pick<BotConfig, 'marketSellMultiplierMin' | 'marketSellMultiplierMax'>, rng: () => number = Math.random): number {
  const lo = Math.min(cfg.marketSellMultiplierMin, cfg.marketSellMultiplierMax);
  const hi = Math.max(cfg.marketSellMultiplierMin, cfg.marketSellMultiplierMax);
  return lo + Math.min(1, Math.max(0, rng())) * (hi - lo);
}

export async function loadBotConfig(): Promise<BotConfig> {
  const row = (await db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, 'bot.config')))[0];
  return sanitizeBotConfig(row?.value);
}

export async function updateBotConfig(patch: Partial<BotConfig>): Promise<BotConfig> {
  const current = await loadBotConfig();
  const next = sanitizeBotConfig({ ...current, ...patch });
  const value = { ...next, updatedAt: new Date().toISOString() };
  await db.insert(schema.globalSettings).values({ key: 'bot.config', value })
    .onConflictDoUpdate({
      target: schema.globalSettings.key,
      set: { value, updatedAt: new Date() },
    });
  return next;
}
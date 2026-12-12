import { eq } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
export const DEFAULT_BOT_CONFIG = {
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
};
function clampNumber(raw, min, max, fallback) {
    const n = Number(raw);
    if (!Number.isFinite(n))
        return fallback;
    return Math.min(max, Math.max(min, n));
}
export function sanitizeBotConfig(raw) {
    const obj = (raw && typeof raw === 'object' ? raw : {});
    // 兼容旧配置：单一 marketSellMultiplier 视为 min = max
    const legacy = obj.marketSellMultiplier;
    const { min, max } = BOT_CONFIG_LIMITS.marketSellMultiplier;
    let lo = clampNumber(obj.marketSellMultiplierMin ?? legacy, min, max, DEFAULT_BOT_CONFIG.marketSellMultiplierMin);
    let hi = clampNumber(obj.marketSellMultiplierMax ?? legacy, min, max, DEFAULT_BOT_CONFIG.marketSellMultiplierMax);
    if (lo > hi)
        [lo, hi] = [hi, lo];
    return {
        enabled: typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_BOT_CONFIG.enabled,
        difficulty: clampNumber(obj.difficulty, BOT_CONFIG_LIMITS.difficulty.min, BOT_CONFIG_LIMITS.difficulty.max, DEFAULT_BOT_CONFIG.difficulty),
        marketSellMultiplierMin: lo,
        marketSellMultiplierMax: hi,
        donationRatePercent: clampNumber(obj.donationRatePercent, BOT_CONFIG_LIMITS.donationRatePercent.min, BOT_CONFIG_LIMITS.donationRatePercent.max, DEFAULT_BOT_CONFIG.donationRatePercent),
    };
}
/** 在配置的售卖倍率范围内随机取一个倍率（每次挂单独立随机） */
export function pickMarketSellMultiplier(cfg, rng = Math.random) {
    const lo = Math.min(cfg.marketSellMultiplierMin, cfg.marketSellMultiplierMax);
    const hi = Math.max(cfg.marketSellMultiplierMin, cfg.marketSellMultiplierMax);
    return lo + Math.min(1, Math.max(0, rng())) * (hi - lo);
}
export async function loadBotConfig() {
    const row = (await db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, 'bot.config')))[0];
    return sanitizeBotConfig(row?.value);
}
export async function updateBotConfig(patch) {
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

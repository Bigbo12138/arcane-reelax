// 应用版本唯一来源：/api/health 与 /api/meta/frontend-release 共用。
// 发版只改这里 + package.json（三处）+ bundle NS 首条 + index.html ?v=，
// verify-current-frontend.mjs 与 appVersion.test.ts 守护一致性。
export const APP_VERSION = '0.30.11';
export const RARITIES = [
    { id: 'common', name: '普通', colors: ['#9CA3AF'], order: 0 },
    { id: 'uncommon', name: '罕见', colors: ['#84CC16'], order: 1 },
    { id: 'fine', name: '精良', colors: ['#3B82F6'], order: 2 },
    { id: 'rare', name: '稀有', colors: ['#A855F7'], order: 3 },
    { id: 'epic', name: '史诗', colors: ['#EC4899'], order: 4 },
    { id: 'legendary', name: '传说', colors: ['#F59E0B'], order: 5 },
    { id: 'mythic', name: '神话', colors: ['#EF4444'], order: 6 },
    { id: 'exotic', name: '奇异', colors: ['#06B6D4', '#8B5CF6'], order: 7 },
    { id: 'arcane', name: '奥秘', colors: ['#A855F7', '#EC4899', '#F59E0B'], order: 8 },
];
export const RARITY_ORDER = RARITIES.map((r) => r.id);
export const RARITY_XP_MULTIPLIERS = {
    common: 1.05, uncommon: 1.15, fine: 1.3, rare: 1.5, epic: 1.8,
    legendary: 2.2, mythic: 2.8, exotic: 3.6, arcane: 5.0,
};
export const BASE_XP_OPTIONS = [6.5, 6.6, 6.7, 6.8, 6.9, 7.0];
export const GEAR_SLOTS = ['head', 'chest', 'legs', 'boots', 'gloves', 'ring', 'amulet', 'charm'];
export const EQUIPPED_GEAR_SLOTS = ['head', 'chest', 'legs', 'boots', 'gloves', 'ring_1', 'ring_2', 'amulet', 'charm'];
export const RING_SLOTS = ['ring_1', 'ring_2'];
// 道具目录（背包 / 道具市场 / 签到奖励等发放入口共用）
export const INVENTORY_ITEMS = [
    { itemId: 'furnace_carbon', name: '炉岩碳', description: '用于魔法石升阶与单槽重随。永烬炉海与回环岁海的神器掉落事件分别产出 10 / 12 份，可在道具市场交易。', definitionVersion: 'v2', imagePath: '/items/furnace-carbon.webp', category: 'material', marketSellerFeeBasisPoints: 1500, openReward: null },
    { itemId: 'legendary_gear_crystal', name: '传说结晶', description: '分解同档装备获得，用于装备破限与魔法石培养，可在道具市场交易。', definitionVersion: 'v1', imagePath: '/items/legendary-gear-crystal.webp', category: 'material', marketSellerFeeBasisPoints: 1500, openReward: null },
    { itemId: 'mythic_gear_crystal', name: '神话结晶', description: '分解同档装备获得，用于装备破限与魔法石培养，可在道具市场交易。', definitionVersion: 'v1', imagePath: '/items/mythic-gear-crystal.webp', category: 'material', marketSellerFeeBasisPoints: 1500, openReward: null },
    { itemId: 'exotic_gear_crystal', name: '奇异结晶', description: '分解同档装备获得，用于装备破限与魔法石培养，可在道具市场交易。', definitionVersion: 'v1', imagePath: '/items/exotic-gear-crystal.webp', category: 'material', marketSellerFeeBasisPoints: 1500, openReward: null },
    { itemId: 'relic_fragment_gift_box', name: '遗物碎片礼盒', description: '开启后固定获得 800 遗物和 80 奥秘碎片。', definitionVersion: 'v2', imagePath: '/items/relic-fragment-gift-box.webp', category: 'consumable', marketSellerFeeBasisPoints: 1800, openReward: { relics: 800, fragments: 80 } },
];
export const MARKET_CONFIG = {
    maxActiveOrdersPerPlayer: 50,
    // 人机专用：单个鱼种最多几条活跃卖单（防止 ±8% 价格抖动把同一鱼种拆成数百条单）
    maxActiveOrdersPerFishPerBot: 3,
    maxFishOrderQuantity: 100000,
    orderDurationSeconds: 604800,
    sellerFeeBasisPoints: 500,
    version: 1,
};
export const ARCANE_CHEST_HARD_PITY = 1500;
export const LEVEL_EXP_FORMULA = (level) => Math.floor(100 + 29.0908424 * Math.pow(level, 1.5614014));
export const STAT_COST_PER_POINT = 10000; // gold per stat point
export const STAT_RESET_COST = 10000;
// 升级获得的属性点：未转生每级 3 点，转生后（round ≥ 1）每级 2 点
export const STAT_POINTS_PER_LEVEL = 3;
export const STAT_POINTS_PER_LEVEL_REINCARNATED = 2;
export function statPointsPerLevel(reincarnationRound) {
    return Number(reincarnationRound) > 0 ? STAT_POINTS_PER_LEVEL_REINCARNATED : STAT_POINTS_PER_LEVEL;
}
export const MASTERY_XP_PER_LEVEL = 1000;
export const QUEST_REROLL_COST = 100000;
export const WEATHER_CYCLE_MS = 2 * 60 * 60 * 1000; // 2h
export const OFFLINE_SWITCH_DELAY_MS = 60 * 1000; // 1 min
export const OFFLINE_GRACE_MS = 60 * 1000;
export const FISH_PRICE_SELL_NPC_RATIO = 1; // sellPrice is what NPC pays per fish
export const GUILD_CONFIG = {
    creationCost: 100000,
    baseMemberCapacity: 15,
    publicDescriptionMaxLength: 120,
    announcementMaxLength: 120,
    taxRateMaxPercent: 50,
    identityChangeCost: 5000000,
    nameStyleSolidCost: 5000000,
    nameStyleGradientBaseCost: 10000000,
    nameStyleGradientAdditionalColorCost: 3000000,
    boostDurationMinutes: 30,
    boostUnitCost: 500000,
    boostMaxUnits: 48,
    boostMaxDurationHours: 24,
};
export const GUILD_TOTEM_TYPES = ['strength', 'luck', 'experience', 'members', 'treasure'];
/** 由公会 UUID 派生的稳定数字公开 ID（公会主页路由 /guilds/:publicId 使用） */
export function guildNumericId(id) {
    return 10000 + (parseInt(id.replace(/-/g, '').slice(0, 8), 16) % 80000);
}
export const EXCHANGE_LIMITS = {
    goldToRelicDailyMax: 10000,
    goldToRelicInitialPrice: 7467,
    goldToRelicStep: 25, // per unit price increase
    goldToFragmentDailyMax: 1000,
    goldToFragmentInitialPrice: 70150,
    goldToFragmentStep: 150,
};
export const TOURNAMENT_GROUP_CONFIG = {
    rookie: { name: '新星组', maxLevel: 49 },
    wave: { name: '逐浪组', minLevel: 50, maxLevel: 499 },
    tide: { name: '听潮组', minLevel: 500 },
};
export const ACHIEVEMENT_CATEGORIES = [
    { id: 'fishing', label: '垂钓' },
    { id: 'biomes', label: '地图' },
    { id: 'weather', label: '天气' },
    { id: 'bait', label: '鱼饵' },
    { id: 'collection', label: '收藏' },
    { id: 'progression', label: '成长' },
    { id: 'commerce', label: '交易' },
    { id: 'competition', label: '赛事' },
    { id: 'dedication', label: '旅程' },
];
export const ACHIEVEMENT_VERSION = 1;
export const USER_AGREEMENT_VERSION = '2026-08-13';
export const BUFF_CATEGORIES = ['experience', 'gold', 'strength', 'intelligence', 'luck', 'endurance'];

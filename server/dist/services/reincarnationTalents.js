import { REINCARNATION_TALENTS } from '../config/reincarnationTalents.js';
import { AppError } from '../util/errors.js';
const nodes = REINCARNATION_TALENTS.nodes;
const nodeMap = new Map(nodes.map((node) => [node.id, node]));
export function normalizeReincarnationRanks(input) {
    const ranks = { origin: 1 };
    for (const node of nodes) {
        const value = Number(input[node.id] ?? 0);
        const rank = Number.isFinite(value) ? Math.max(0, Math.min(node.maxLevel, Math.floor(value))) : 0;
        if (rank > 0)
            ranks[node.id] = rank;
    }
    ranks.origin = 1;
    return ranks;
}
export function validateReincarnationRanks(input, existing = {}) {
    const baseRanks = normalizeReincarnationRanks(existing);
    const mergedInput = { ...baseRanks };
    for (const [id, raw] of Object.entries(input)) {
        const node = nodeMap.get(id);
        const value = Number(raw);
        if (!node || !Number.isSafeInteger(value) || value < 0 || value > node.maxLevel) {
            throw new AppError('REINCARNATION_TALENT_INVALID', `${node?.name ?? id}等级无效。`);
        }
        if (id !== 'origin' && value < (baseRanks[id] ?? 0)) {
            throw new AppError('REINCARNATION_TALENT_INVALID', '已学习等级只能通过整树重置退回。');
        }
        mergedInput[id] = value;
    }
    const ranks = normalizeReincarnationRanks(mergedInput);
    for (const node of nodes) {
        const rank = ranks[node.id] ?? 0;
        if (rank > node.maxLevel)
            throw new AppError('REINCARNATION_TALENT_INVALID', `${node.name}等级超出上限。`);
        if (rank <= 0)
            continue;
        if (!node.available)
            throw new AppError('REINCARNATION_TALENT_INVALID', `${node.name}暂未开放。`);
        for (const prerequisite of node.prerequisites) {
            if ((ranks[prerequisite.id] ?? 0) < prerequisite.level) {
                throw new AppError('REINCARNATION_PREREQUISITE_REQUIRED', `需要先满足${node.name}的前置天赋。`);
            }
        }
    }
    return ranks;
}
export function reincarnationTalentCost(input) {
    const ranks = normalizeReincarnationRanks(input);
    let total = 0;
    for (const node of nodes) {
        const rank = ranks[node.id] ?? 0;
        for (let index = 0; index < Math.min(rank, node.levels.length); index += 1) {
            total += Number(node.levels[index].cost ?? 0);
        }
    }
    return total;
}
const DECREASING_STEP_KEYS = new Set([
    'mythic_strength_step',
    'strange_strength_step',
    'mystery_extra_strength_step',
    'best_roll_luck_step',
    'contest_intelligence_step',
]);
const MIN_DECREASING_STEP = 1000;
export function reincarnationTalentEffects(input, equipmentRanks = {}) {
    const ranks = normalizeReincarnationRanks(input);
    const effects = {};
    for (const node of nodes) {
        const learned = ranks[node.id] ?? 0;
        const equip = Math.max(0, Math.floor(Number(equipmentRanks[node.id] ?? 0)));
        const totalRank = learned + equip;
        if (!node.available || totalRank <= 0)
            continue;
        const capped = node.levels[Math.min(totalRank, node.levels.length) - 1];
        const prev = node.levels[Math.max(0, node.levels.length - 2)];
        if (!capped)
            continue;
        for (const [key, value] of Object.entries(capped.effects)) {
            if (typeof value !== 'number')
                continue;
            const prevVal = typeof prev?.effects?.[key] === 'number'
                ? Number(prev.effects[key])
                : value;
            const rawScaled = value + Math.max(0, totalRank - node.maxLevel) * (value - prevVal);
            if (DECREASING_STEP_KEYS.has(key)) {
                const scaled = Math.max(MIN_DECREASING_STEP, rawScaled);
                effects[key] = effects[key] ? Math.min(effects[key], scaled) : scaled;
                continue;
            }
            const combine = REINCARNATION_TALENTS.effects[key]?.combine;
            effects[key] = combine === 'max' ? Math.max(effects[key] ?? 0, rawScaled) : (effects[key] ?? 0) + rawScaled;
        }
    }
    return effects;
}
export function reincarnationEffectiveLevel(level) {
    const parameters = REINCARNATION_TALENTS.parameters;
    const actual = Math.min(parameters.baseLevelCap, Math.max(0, Math.floor(level)));
    const bands = parameters.levelRewardBands;
    let effective = Math.min(actual, bands[0]?.startLevel ?? actual);
    for (let index = 0; index < bands.length; index += 1) {
        const band = bands[index];
        const nextStart = bands[index + 1]?.startLevel ?? parameters.baseLevelCap;
        if (actual <= band.startLevel)
            break;
        effective += (Math.min(actual, nextStart) - band.startLevel) * band.multiplier;
    }
    return effective;
}
export function reincarnationLevelPoints(level) {
    const parameters = REINCARNATION_TALENTS.parameters;
    if (level < parameters.bonusStartLevel)
        return 0;
    const effectiveLevel = reincarnationEffectiveLevel(level);
    return Math.max(0, Math.floor((effectiveLevel - parameters.bonusStartLevel) / parameters.levelsPerPoint));
}
export function reincarnationConfigVersion() {
    return REINCARNATION_TALENTS.version;
}

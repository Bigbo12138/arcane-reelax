import { gearCumulativeUpgradeCost, gearSellValue } from './gearGeneration.js';
const AFFIX_STATS = ['strength', 'intelligence', 'luck', 'endurance'];
function publicTradeAffixes(raw) {
    if (!Array.isArray(raw))
        return [];
    const result = [];
    for (const affix of raw) {
        if (!affix || typeof affix !== 'object' || typeof affix.value !== 'number'
            || !Number.isFinite(affix.value) || affix.value < 0)
            continue;
        if ((affix.kind === 'flat' || affix.kind === 'percent') && AFFIX_STATS.includes(affix.stat)) {
            result.push({ kind: affix.kind, stat: affix.stat, value: affix.value });
        }
        else if (affix.kind === 'talent' && typeof affix.nodeId === 'string' && affix.nodeId) {
            result.push({ kind: 'talent', nodeId: affix.nodeId, value: affix.value });
        }
    }
    return result;
}
export function createGearTradeSnapshot(gear, capturedAt = new Date()) {
    const baseValue = Math.max(1000, gearSellValue(gear.rarity));
    const upgradeValue = Math.floor(gearCumulativeUpgradeCost(gear.rarity, gear.upgradeLevel) * 0.5);
    const specialAffixes = publicTradeAffixes(gear.specialAffixes);
    return {
        type: 'gear',
        gear: {
            id: gear.id, name: gear.name, rarity: gear.rarity, quality: gear.quality,
            upgradeLevel: gear.upgradeLevel, slot: gear.slot,
            refUnitValue: Math.max(1000, baseValue + upgradeValue),
            specialAffixes,
        },
        snapshotSource: 'trade',
        capturedAt: capturedAt.toISOString(),
    };
}
// Select only historical display fields. In particular, never spread persisted
// JSON into the public response, because restored snapshots can contain extras.
export function tradeSnapshotGearPublic(snapshot) {
    if (snapshot?.type !== 'gear' || !snapshot.gear)
        return null;
    const gear = snapshot.gear;
    return {
        id: gear.id, name: gear.name, rarity: gear.rarity, slot: gear.slot,
        quality: gear.quality, upgradeLevel: gear.upgradeLevel, specialAffixes: publicTradeAffixes(gear.specialAffixes),
    };
}

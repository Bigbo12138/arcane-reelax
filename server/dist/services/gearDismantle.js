export const DISMANTLABLE_GEAR_RARITIES = ['legendary', 'mythic', 'exotic'];
export function isDismantlableGearRarity(rarity) {
    return DISMANTLABLE_GEAR_RARITIES.includes(rarity);
}
export function canDismantleGear(gear) {
    return (gear.slot !== 'magic_stone'
        && !gear.isEquipped
        && !gear.isLocked
        && !gear.isMarketListed
        && isDismantlableGearRarity(gear.rarity));
}
export function dismantleGearReward(rarity) {
    if (!isDismantlableGearRarity(rarity)) {
        return { relics: 0, crystalItemId: null };
    }
    return {
        relics: 0,
        crystalItemId: `${rarity}_gear_crystal`,
    };
}

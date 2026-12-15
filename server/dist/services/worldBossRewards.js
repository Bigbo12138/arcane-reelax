export function computeTrimmedMean(values) {
    if (!values.length)
        return 0;
    const sorted = [...values].sort((a, b) => a - b);
    if (sorted.length < 3)
        return sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
    let trim = Math.max(1, Math.floor(sorted.length * 0.1));
    if (trim * 2 >= sorted.length)
        trim = Math.floor((sorted.length - 1) / 2);
    const middle = sorted.slice(trim, sorted.length - trim);
    return middle.reduce((sum, value) => sum + value, 0) / middle.length;
}
export function createWorldBossRewardPlan(participants, createdAt = new Date().toISOString()) {
    const entries = Object.entries(participants);
    for (const [playerId, participant] of entries) {
        if (!Number.isSafeInteger(participant.damage) || participant.damage < 0) {
            throw new Error('Invalid world boss damage for player ' + playerId);
        }
    }
    const eligible = entries.filter(([, participant]) => participant.damage > 0);
    const basisDamage = Math.max(1, computeTrimmedMean(eligible.map(([, participant]) => participant.damage)));
    const rewards = {};
    for (const [playerId, participant] of eligible) {
        const ratio = Math.min(2, Math.max(0.5, participant.damage / basisDamage));
        rewards[playerId] = {
            goldReward: Math.min(500_000, Math.round(250_000 * ratio)),
            fragmentReward: Math.min(30, Math.round(15 * ratio)),
        };
    }
    return { version: 1, createdAt, basisDamage, rewards };
}

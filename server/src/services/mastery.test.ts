import { describe, expect, it } from 'vitest';
import {
  MASTERY_RARITIES,
  MAX_RARITY_LEAD,
  computeMasteryRequiredQuantity,
  computeCurrentStageMasteryFishIds,
  biomeMasteryCounts,
  selectShopMasteryTargets,
  type MasteryLockTargetInput,
} from './mastery.js';

describe('computeMasteryRequiredQuantity', () => {
  it('aligns arcane mastery quantities with official Math.round(1.2^lv) capped at 7', () => {
    const actual = Array.from({ length: 15 }, (_, lv) => computeMasteryRequiredQuantity('arcane', lv));
    expect(actual).toEqual([
      1, 1, 1, // Lv1-3
      2, 2, 2, // Lv4-6
      3,       // Lv7
      4, 4,    // Lv8-9
      5,       // Lv10
      6,       // Lv11
      7, 7, 7, 7, // Lv12+
    ]);
  });

  it('keeps non-arcane 1.2x ceiling progression intact', () => {
    expect(computeMasteryRequiredQuantity('common', 0)).toBe(2500);
    expect(computeMasteryRequiredQuantity('common', 1)).toBe(3000);
    expect(computeMasteryRequiredQuantity('exotic', 0)).toBe(2);
    expect(computeMasteryRequiredQuantity('exotic', 1)).toBe(3);
  });
});

describe('computeCurrentStageMasteryFishIds', () => {
  function makeBiomeTargets(biomeId: string, levels = 3): MasteryLockTargetInput[] {
    const out: MasteryLockTargetInput[] = [];
    for (let lv = 0; lv < levels; lv++) {
      for (const rarity of MASTERY_RARITIES) {
        out.push({
          id: `${biomeId}_${rarity}_lv${lv}`,
          biomeId,
          rarity,
          levelIndex: lv,
          fishId: `${biomeId}_${rarity}_fish_${lv % 2}`,
        });
      }
    }
    return out;
  }

  it('locks only unlocked biomes and only rarities strictly at current biomeLevel', () => {
    const targets = [
      ...makeBiomeTargets('b_001', 3),
      ...makeBiomeTargets('b_002', 3), // locked biome
    ];
    // In b_001: common and arcane finished lv0, others still at lv0 -> biomeLevel = 0
    const completedTargetIds = new Set([
      'b_001_common_lv0',
      'b_001_arcane_lv0',
    ]);
    const locked = computeCurrentStageMasteryFishIds({
      unlockedBiomeIds: new Set(['b_001']),
      targets,
      completedTargetIds,
    });

    // Leading rarities (common, arcane) must NOT lock their lv1 targets
    expect(locked.has('b_001_common_fish_1')).toBe(false);
    expect(locked.has('b_001_arcane_fish_1')).toBe(false);
    // Rarities at biomeLevel (uncommon..exotic at lv0) ARE locked
    expect(locked.has('b_001_uncommon_fish_0')).toBe(true);
    expect(locked.has('b_001_exotic_fish_0')).toBe(true);
    // Locked biome b_002 must NOT be locked
    expect(locked.has('b_002_common_fish_0')).toBe(false);
    expect(locked.has('b_002_arcane_fish_0')).toBe(false);
  });

  it('advances lock to next stage once all 9 rarities finish current stage', () => {
    const targets = makeBiomeTargets('b_001', 3);
    const completedTargetIds = new Set(MASTERY_RARITIES.map((r) => `b_001_${r}_lv0`));
    const locked = computeCurrentStageMasteryFishIds({
      unlockedBiomeIds: new Set(['b_001']),
      targets,
      completedTargetIds,
    });
    expect(locked.size).toBe(MASTERY_RARITIES.length);
    for (const r of MASTERY_RARITIES) {
      expect(locked.has(`b_001_${r}_fish_1`)).toBe(true);
    }
  });
});

describe('biomeMasteryCounts', () => {
  const row = (biomeId: string, rarity: string, levelIndex: number) => ({
    id: `${biomeId}_${rarity}_lv${levelIndex}`, biomeId, rarity, levelIndex,
  });

  it('biomeLevel is the min completed count across all 9 rarities (missing rarity counts as 0)', () => {
    const targets = [row('b_001', 'common', 0), row('b_001', 'common', 1), row('b_001', 'uncommon', 0)];
    const completed = new Map([['b_001_common_lv0', 1], ['b_001_common_lv1', 1], ['b_001_uncommon_lv0', 1]]);
    const { biomeLevel, completedByRarity } = biomeMasteryCounts(targets, completed);
    expect(biomeLevel).toBe(0); // 其余 7 个稀有度没有目标行 → 0
    expect(completedByRarity.get('common')).toBe(2);
    expect(completedByRarity.get('uncommon')).toBe(1);
    expect(completedByRarity.get('arcane')).toBe(0);
  });
});

describe('selectShopMasteryTargets', () => {
  const row = (biomeId: string, rarity: string, levelIndex: number) => ({
    id: `${biomeId}_${rarity}_lv${levelIndex}`, biomeId, rarity, levelIndex,
  });
  const ids = (entries: Array<{ target: { id: string }; isWaiting: boolean }>) => entries.map((e) => e.target.id);

  it('advances past a completed target even when its maxLevel is 5 (周赛商店「还需0条」回归)', () => {
    // 种子行 maxLevel 默认 5，但每行只代表 1 级；completedLevel=1 即完成，必须跳到 lv1
    const targets = [row('b_001', 'common', 0), row('b_001', 'common', 1), row('b_001', 'common', 2)];
    const completed = new Map([['b_001_common_lv0', 1]]);
    const entries = selectShopMasteryTargets(targets, completed);
    expect(ids(entries)).toEqual(['b_001_common_lv1']);
    expect(entries[0].isWaiting).toBe(false);
  });

  it('keeps the first incomplete target when nothing is completed', () => {
    const targets = [row('b_001', 'common', 0), row('b_001', 'common', 1)];
    expect(ids(selectShopMasteryTargets(targets, new Map()))).toEqual(['b_001_common_lv0']);
  });

  it('selects one target per biome × rarity and sorts unsorted input', () => {
    const targets = [
      row('b_002', 'rare', 1), row('b_001', 'common', 1),
      row('b_001', 'common', 0), row('b_002', 'rare', 0),
    ];
    const completed = new Map([['b_001_common_lv0', 1], ['b_002_rare_lv0', 1]]);
    expect(ids(selectShopMasteryTargets(targets, completed))).toEqual(['b_001_common_lv1', 'b_002_rare_lv1']);
  });

  it('drops a biome × rarity whose every target is completed (below the lead cap)', () => {
    const targets = [row('b_001', 'common', 0), row('b_001', 'common', 1)];
    const completed = new Map([['b_001_common_lv0', 1], ['b_001_common_lv1', 1]]);
    expect(selectShopMasteryTargets(targets, completed)).toEqual([]);
  });

  it('lead of 2 still shows the next incomplete target (not waiting)', () => {
    const targets = [0, 1, 2, 3].map((lv) => row('b_001', 'common', lv));
    const completed = new Map([['b_001_common_lv0', 1], ['b_001_common_lv1', 1]]);
    const entries = selectShopMasteryTargets(targets, completed);
    expect(ids(entries)).toEqual(['b_001_common_lv2']);
    expect(entries[0].isWaiting).toBe(false);
  });

  it('lead of exactly 3 enters waiting: shows the LAST completed fish, not the next target', () => {
    // 地图最低等级 0（其余稀有度未完成），common 完成 lv0..lv2 → 领先 3 级 → 等待
    const targets = [0, 1, 2, 3].map((lv) => row('b_001', 'common', lv));
    const completed = new Map([['b_001_common_lv0', 1], ['b_001_common_lv1', 1], ['b_001_common_lv2', 1]]);
    const entries = selectShopMasteryTargets(targets, completed);
    expect(ids(entries)).toEqual(['b_001_common_lv2']); // 最后一次兑换的鱼（还需0）
    expect(entries[0].isWaiting).toBe(true);
  });

  it('waiting resolves once the lowest tier advances (biomeLevel rises)', () => {
    // 9 个稀有度都完成 lv0 → biomeLevel=1；common 完成 lv0..lv2（3 级）→ 3 < 1+3 → 恢复可兑换 lv3
    const targets = [
      ...[0, 1, 2, 3].map((lv) => row('b_001', 'common', lv)),
      ...MASTERY_RARITIES.filter((r) => r !== 'common').flatMap((r) => [row('b_001', r, 0), row('b_001', r, 1)]),
    ];
    const completed = new Map<string, number>([
      ['b_001_common_lv0', 1], ['b_001_common_lv1', 1], ['b_001_common_lv2', 1],
      ...MASTERY_RARITIES.filter((r) => r !== 'common').map((r) => [`b_001_${r}_lv0`, 1] as [string, number]),
    ]);
    const entries = selectShopMasteryTargets(targets, completed);
    const common = entries.find((e) => e.target.rarity === 'common')!;
    expect(common.target.id).toBe('b_001_common_lv3');
    expect(common.isWaiting).toBe(false);
    // 其余稀有度各完成 1 级 = biomeLevel，显示 lv1 活跃目标
    const uncommon = entries.find((e) => e.target.rarity === 'uncommon')!;
    expect(uncommon.target.id).toBe('b_001_uncommon_lv1');
    expect(uncommon.isWaiting).toBe(false);
  });

  it('lead cap constant matches the mastery page rule (3)', () => {
    expect(MAX_RARITY_LEAD).toBe(3);
  });
});

import { describe, it, expect } from 'vitest';
import { statPointsPerLevel, STAT_POINTS_PER_LEVEL, STAT_POINTS_PER_LEVEL_REINCARNATED, guildNumericId } from './constants.js';

describe('statPointsPerLevel', () => {
  it('未转生（round 0）每级 3 点', () => {
    expect(statPointsPerLevel(0)).toBe(3);
    expect(STAT_POINTS_PER_LEVEL).toBe(3);
  });

  it('转生后（round ≥ 1）每级 2 点', () => {
    expect(statPointsPerLevel(1)).toBe(2);
    expect(statPointsPerLevel(5)).toBe(2);
    expect(statPointsPerLevel(100)).toBe(2);
    expect(STAT_POINTS_PER_LEVEL_REINCARNATED).toBe(2);
  });

  it('缺失/非法转生轮数按未转生处理', () => {
    expect(statPointsPerLevel(Number(undefined))).toBe(3);
    expect(statPointsPerLevel(NaN)).toBe(3);
    expect(statPointsPerLevel(-1)).toBe(3);
  });

  it('升级总点数 = 升级数 × 每级点数', () => {
    const levelUps = 10;
    expect(levelUps * statPointsPerLevel(0)).toBe(30);
    expect(levelUps * statPointsPerLevel(1)).toBe(20);
  });
});

describe('guildNumericId', () => {
  it('is deterministic for the same guild UUID', () => {
    const id = '3f2a9c1e-7b4d-4e8a-9f01-2c6d5e4b3a21';
    expect(guildNumericId(id)).toBe(guildNumericId(id));
  });

  it('stays within the public guild id range [10000, 89999]', () => {
    const ids = [
      '00000000-0000-0000-0000-000000000000',
      'ffffffff-ffff-ffff-ffff-ffffffffffff',
      '3f2a9c1e-7b4d-4e8a-9f01-2c6d5e4b3a21',
      'abcdef12-3456-7890-abcd-ef1234567890',
    ];
    for (const id of ids) {
      const n = guildNumericId(id);
      expect(Number.isInteger(n)).toBe(true);
      expect(n).toBeGreaterThanOrEqual(10000);
      expect(n).toBeLessThanOrEqual(89999);
    }
  });

  it('matches the first-8-hex modulo formula (locks the /guilds/:publicId derivation)', () => {
    const id = 'abcdef12-3456-7890-abcd-ef1234567890';
    const expected = 10000 + (parseInt('abcdef12', 16) % 80000);
    expect(guildNumericId(id)).toBe(expected);
    expect(guildNumericId('00000000-0000-0000-0000-000000000000')).toBe(10000);
  });
});
import { describe, it, expect } from 'vitest';
import { statPointsPerLevel, STAT_POINTS_PER_LEVEL, STAT_POINTS_PER_LEVEL_REINCARNATED } from './constants.js';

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
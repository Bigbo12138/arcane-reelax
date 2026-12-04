import { describe, it, expect } from 'vitest';
import { planRookiePromotions, PERSONAL_UPPER_GROUP_IDS } from './tournamentScoring.js';

const entry = (regId: string, groupId: string | null, level: number, reincarnationRound = 0) => ({
  regId, playerId: `p_${regId}`, groupId, level, reincarnationRound,
});

describe('planRookiePromotions（新星组超龄晋升，比赛地图与显示一致）', () => {
  it('新星组等级 ≥ 2000 → 晋升到上级组（bug 场景：不再卡在新星组 b3）', () => {
    const updates = planRookiePromotions([entry('r1', 'rookie', 2500)]);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.regId).toBe('r1');
    expect(PERSONAL_UPPER_GROUP_IDS).toContain(updates[0]!.groupId);
    expect(updates[0]!.groupId).not.toBe('rookie');
  });

  it('新星组恰好 2000 级 → 晋升', () => {
    expect(planRookiePromotions([entry('r1', 'rookie', 2000)])).toHaveLength(1);
  });

  it('新星组 1999 级且未转生 → 仍合格，不晋升', () => {
    expect(planRookiePromotions([entry('r1', 'rookie', 1999)])).toHaveLength(0);
  });

  it('新星组已转生（即使等级低）→ 晋升', () => {
    const updates = planRookiePromotions([entry('r1', 'rookie', 50, 1)]);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.groupId).not.toBe('rookie');
  });

  it('已在上级组的玩家不受影响（不打乱排名）', () => {
    const updates = planRookiePromotions([
      entry('u1', 'wave', 5000),
      entry('u2', 'tide', 8000),
      entry('u3', 'gale', 300),
    ]);
    expect(updates).toHaveLength(0);
  });

  it('多个超龄新星按上级组人数均衡晋升', () => {
    const entries = [
      entry('w1', 'wave', 9000), entry('w2', 'wave', 9000), // wave 已 2 人
      entry('t1', 'tide', 9000),                            // tide 1 人
      entry('r1', 'rookie', 3000), entry('r2', 'rookie', 4000), entry('r3', 'rookie', 5000),
    ];
    const updates = planRookiePromotions(entries, ['wave', 'tide']);
    expect(updates).toHaveLength(3);
    const counts: Record<string, number> = { wave: 2, tide: 1 };
    for (const u of updates) {
      expect(['wave', 'tide']).toContain(u.groupId);
      counts[u.groupId] = (counts[u.groupId] ?? 0) + 1;
    }
    // 均衡后两组人数差 ≤ 1
    expect(Math.abs(counts.wave! - counts.tide!)).toBeLessThanOrEqual(1);
  });

  it('空报名 → 无晋升', () => {
    expect(planRookiePromotions([])).toHaveLength(0);
  });

  it('未分组（groupId null）不处理', () => {
    expect(planRookiePromotions([entry('r1', null, 5000)])).toHaveLength(0);
  });
});
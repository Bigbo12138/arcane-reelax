import { describe, it, expect } from 'vitest';
import { competitionDisplayBiomeId } from './tournamentScoring.js';

const personalT = {
  type: 'personal',
  biomeId: 'b_005', // 主地图 = 上级组地图
  targets: [],
  groupConfigs: {
    rookie: { id: 'rookie', biomeId: 'b_003', targets: [] },
    wave: { id: 'wave', biomeId: 'b_005', targets: [] },
    tide: { id: 'tide', biomeId: 'b_007', targets: [] },
  },
};

const guildT = {
  type: 'guild',
  biomeId: 'b_005', // 主地图 = 图一
  targets: [],
  groupConfigs: {
    'map-1-a': { id: 'map-1-a', biomeSlot: 1, groupSlot: 1, biomeId: 'b_005', targets: [] },
    'map-1-b': { id: 'map-1-b', biomeSlot: 1, groupSlot: 2, biomeId: 'b_005', targets: [] },
    'map-2-a': { id: 'map-2-a', biomeSlot: 2, groupSlot: 1, biomeId: 'b_003', targets: [] },
    'map-2-b': { id: 'map-2-b', biomeSlot: 2, groupSlot: 2, biomeId: 'b_003', targets: [] },
  },
};

const base = { reincarnationRound: 0, playerLevel: 100 };

describe('competitionDisplayBiomeId（地图页比赛标记必须落在玩家实际分组地图）', () => {
  it('个人赛已报名新星组 → 显示新星组地图 b3，而不是主地图 b5（bug 场景）', () => {
    expect(competitionDisplayBiomeId(personalT as any, {
      ...base,
      personalRegistration: { groupId: 'rookie' },
    })).toBe('b_003');
  });

  it('个人赛未报名的低级玩家默认新星组 → b3', () => {
    expect(competitionDisplayBiomeId(personalT as any, { ...base, personalRegistration: null })).toBe('b_003');
  });

  it('个人赛未报名的 2000 级以上玩家默认逐浪组 → b5', () => {
    expect(competitionDisplayBiomeId(personalT as any, { ...base, playerLevel: 3000, personalRegistration: null })).toBe('b_005');
  });

  it('个人赛已报名听潮组 → 跟随该组地图 b7', () => {
    expect(competitionDisplayBiomeId(personalT as any, {
      ...base,
      personalRegistration: { groupId: 'tide' },
    })).toBe('b_007');
  });

  it('个人赛已转生玩家即使等级低也不进新星组', () => {
    expect(competitionDisplayBiomeId(personalT as any, {
      ...base, reincarnationRound: 1, personalRegistration: null,
    })).toBe('b_005');
  });

  it('无分组配置时回退主地图', () => {
    expect(competitionDisplayBiomeId({ type: 'personal', biomeId: 'b_005', targets: [] } as any, {
      ...base, personalRegistration: null,
    })).toBe('b_005');
  });

  it('公会赛被分到图二 → 显示图二地图 b3，而不是主地图 b5', () => {
    expect(competitionDisplayBiomeId(guildT as any, {
      ...base,
      guildRegistrations: [{ groupId: 'map-2-a' }, { groupId: 'map-2-b' }],
    })).toBe('b_003');
  });

  it('公会赛优先取 -a 组确定地图', () => {
    expect(competitionDisplayBiomeId(guildT as any, {
      ...base,
      guildRegistrations: [{ groupId: 'map-1-b' }, { groupId: 'map-2-a' }],
    })).toBe('b_003');
  });

  it('公会赛未报名 → 回退主地图', () => {
    expect(competitionDisplayBiomeId(guildT as any, { ...base, guildRegistrations: [] })).toBe('b_005');
  });
});
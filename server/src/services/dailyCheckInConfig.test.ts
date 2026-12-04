import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as schema from '../db/schema.js';

// 脚本化假 DB：覆盖签到奖励配置的读取/保存与单日发放流程
const h = vi.hoisted(() => ({
  state: {
    settingsRows: [] as Array<{ key: string; value: unknown }>,
    chests: [] as Array<{ id: string; name: string }>,
    fish: [] as Array<{ id: string; name: string; rarity: string; sellPrice: number }>,
    playerChests: [] as Array<{ chestId: string; quantity: number }>,
    inventory: [] as Array<{ quantity: number }>,
    titanTiers: [] as any[],
    artifactDefs: [] as Array<{ id: string; name: string; maxLevel: number; isActive: boolean }>,
    playerArtifacts: [] as Array<{ playerId: string; artifactId: string; level: number }>,
    inventoryAfter: 1,
    inserts: [] as Array<{ table: any; values: any }>,
    updates: [] as Array<{ table: any; setValues: any }>,
    deletes: [] as Array<{ table: any }>,
  },
}));

vi.mock('../db/client.js', () => {
  // 递归提取 drizzle SQL 表达式中绑定的 Param 值（eq / and 均适用）
  const paramsOf = (expr: any): any[] => {
    const out: any[] = [];
    const walk = (node: any) => {
      if (!node || typeof node !== 'object') return;
      if (node.constructor?.name === 'Param') { out.push(node.value); return; }
      if (Array.isArray(node.queryChunks)) node.queryChunks.forEach(walk);
    };
    walk(expr);
    return out;
  };
  const resolve = (c: any): any => {
    const s = h.state;
    if (c.op === 'select') {
      const params = paramsOf(c.whereExpr);
      if (c.table === schema.globalSettings) return s.settingsRows.filter((row) => !params.length || row.key === params[0]);
      if (c.table === schema.chests) return s.chests;
      if (c.table === schema.fish) return s.fish.filter((row) => !params.length || row.id === params[0]);
      if (c.table === schema.playerChests) return s.playerChests.filter((row) => params.length < 2 || row.chestId === params[1]);
      if (c.table === schema.playerInventoryFish) return s.inventory;
      if (c.table === schema.playerInventoryFishTitanValues) return s.titanTiers;
      if (c.table === schema.lighthouseArtifacts) return s.artifactDefs.filter((row) => !params.length || row.isActive === params[0]);
      if (c.table === schema.playerArtifacts) return s.playerArtifacts.filter((row) => !params.length || row.playerId === params[0]);
      return [];
    }
    if (c.op === 'insert') {
      s.inserts.push({ table: c.table, values: c.insertValues });
      if (c.table === schema.playerInventoryFish && c.returningFields) return [{ quantity: s.inventoryAfter }];
      return undefined;
    }
    if (c.op === 'update') {
      s.updates.push({ table: c.table, setValues: c.setValues });
      return undefined;
    }
    if (c.op === 'delete') {
      s.deletes.push({ table: c.table });
      return undefined;
    }
    return undefined;
  };
  const makeChain = (op: string, table?: any) => {
    const c: any = { op, table };
    c.from = (t: any) => { c.table = t; return c; };
    c.where = (expr: any) => { c.whereExpr = expr; return c; };
    c.orderBy = () => c;
    c.limit = () => c;
    c.for = () => c;
    c.set = (v: any) => { c.setValues = v; return c; };
    c.values = (v: any) => { c.insertValues = v; return c; };
    c.returning = (f: any) => { c.returningFields = f ?? {}; return c; };
    c.onConflictDoNothing = () => c;
    c.onConflictDoUpdate = () => c;
    c.then = (onFulfilled: any) => Promise.resolve(resolve(c)).then(onFulfilled);
    return c;
  };
  const db: any = {
    select: () => makeChain('select'),
    insert: (t: any) => makeChain('insert', t),
    update: (t: any) => makeChain('update', t),
    delete: (t: any) => makeChain('delete', t),
  };
  return { db, pool: {} };
});

import {
  sanitizeCheckInRewards, loadCheckInRewards, updateCheckInRewards, grantCheckInReward,
  resolveCheckInClaim,
  DEFAULT_CHECKIN_REWARDS, CHECKIN_REWARD_LIMITS, type CheckInRewardConfig,
} from './dailyCheckInConfig.js';
import { db as fakeDb } from '../db/client.js';

const CHESTS = [
  { id: 'magic_gear_chest', name: '魔法宝箱' },
  { id: 'mysterious_gear_chest', name: '神话宝箱' },
  { id: 'arcane_gear_chest', name: '奥术宝箱' },
];
const FISH = [
  { id: 'moon_koi', name: '月光锦鲤', rarity: 'common', sellPrice: 100 },
  { id: 'titan_bass', name: '泰坦鲈鱼', rarity: 'legendary', sellPrice: 5000 },
];

function day(overrides: Partial<CheckInRewardConfig> = {}): CheckInRewardConfig {
  return { gold: 0, relics: 0, fragments: 0, statPoints: 0, artifactLevels: 0, chest: null, item: null, fish: null, ...overrides };
}

/** 提取 sql`${column} + ${amount}` 中绑定的增量数值（drizzle 将数值包装为 boxed Number） */
function plusAmount(expr: any): unknown {
  const chunks = expr?.queryChunks ?? [];
  const boxed = chunks.find((chunk: any) => chunk?.constructor?.name === 'Number');
  return boxed === undefined ? undefined : Number(boxed);
}

beforeEach(() => {
  h.state.settingsRows = [];
  h.state.chests = CHESTS;
  h.state.fish = FISH;
  h.state.playerChests = [];
  h.state.inventory = [];
  h.state.titanTiers = [];
  h.state.artifactDefs = [];
  h.state.playerArtifacts = [];
  h.state.inventoryAfter = 1;
  h.state.inserts = [];
  h.state.updates = [];
  h.state.deletes = [];
});

describe('sanitizeCheckInRewards', () => {
  it('falls back to defaults for non-array or wrong day count', () => {
    expect(sanitizeCheckInRewards(null)).toEqual(DEFAULT_CHECKIN_REWARDS);
    expect(sanitizeCheckInRewards([day()])).toEqual(DEFAULT_CHECKIN_REWARDS);
    expect(sanitizeCheckInRewards(Array.from({ length: 8 }, () => day()))).toEqual(DEFAULT_CHECKIN_REWARDS);
  });

  it('fallback is a deep copy: mutating it does not pollute defaults', () => {
    const result = sanitizeCheckInRewards(undefined);
    result[2].chest!.quantity = 999;
    expect(DEFAULT_CHECKIN_REWARDS[2].chest!.quantity).toBe(1);
  });

  it('clamps currencies and stat points to limits, floors fractions', () => {
    const raw = Array.from({ length: 7 }, () => ({
      gold: 200_000_000, relics: -5, fragments: 10.9, statPoints: 99_999, artifactLevels: 999,
    }));
    const result = sanitizeCheckInRewards(raw);
    expect(result[0]).toMatchObject({
      gold: CHECKIN_REWARD_LIMITS.gold.max, relics: 0, fragments: 10, statPoints: CHECKIN_REWARD_LIMITS.statPoints.max,
      artifactLevels: CHECKIN_REWARD_LIMITS.artifactLevels.max,
    });
  });

  it('normalizes chest/item refs and rarity voucher: empty id → null, quantity clamped with min 1', () => {
    const raw = Array.from({ length: 7 }, () => ({
      chest: { definitionId: '  magic_gear_chest  ', quantity: 0 },
      item: { itemId: '', quantity: 5 },
      fish: { rarity: 'arcane', quantity: 999_999 },
    }));
    const result = sanitizeCheckInRewards(raw);
    expect(result[0].chest).toEqual({ definitionId: 'magic_gear_chest', quantity: 1 });
    expect(result[0].item).toBeNull();
    expect(result[0].fish).toEqual({ rarity: 'arcane', quantity: CHECKIN_REWARD_LIMITS.fishQuantity.max });
  });

  it('invalid voucher rarity is dropped to null', () => {
    const raw = Array.from({ length: 7 }, () => ({ fish: { rarity: 'nope', quantity: 3 } }));
    expect(sanitizeCheckInRewards(raw)[0].fish).toBeNull();
  });
});

describe('loadCheckInRewards', () => {
  it('no saved config → defaults with resolved chest names', async () => {
    const rewards = await loadCheckInRewards();
    expect(rewards).toHaveLength(7);
    expect(rewards[0]).toMatchObject({ dayIndex: 1, gold: 100000, relics: 50 });
    expect(rewards[2].chest).toEqual({ definitionId: 'magic_gear_chest', name: '魔法宝箱', quantity: 1 });
    expect(rewards[6].chest?.name).toBe('奥术宝箱');
  });

  it('saved config drives rewards: voucher/item/statPoints resolved with names', async () => {
    const config = Array.from({ length: 7 }, () => day());
    config[0] = day({ gold: 5, statPoints: 2, item: { itemId: 'furnace_carbon', quantity: 3 }, fish: { rarity: 'common', quantity: 4 } });
    h.state.settingsRows = [{ key: 'dailyCheckIn.rewards', value: { rewards: config } }];
    const rewards = await loadCheckInRewards();
    expect(rewards[0]).toMatchObject({
      gold: 5, statPoints: 2,
      item: { itemId: 'furnace_carbon', name: '炉岩碳', quantity: 3 },
      fish: { rarity: 'common', name: '普通鱼兑换券', quantity: 4 },
    });
    expect(rewards[1].gold).toBe(0);
  });

  it('deleted chest content is nulled while currencies survive; invalid voucher rarity nulled', async () => {
    const config = Array.from({ length: 7 }, () => day());
    config[0] = day({ gold: 7, chest: { definitionId: 'removed_chest', quantity: 1 }, fish: { rarity: 'removed_rarity', quantity: 2 } });
    h.state.settingsRows = [{ key: 'dailyCheckIn.rewards', value: { rewards: config } }];
    const rewards = await loadCheckInRewards();
    expect(rewards[0].gold).toBe(7);
    expect(rewards[0].chest).toBeNull();
    expect(rewards[0].fish).toBeNull();
  });
});

describe('updateCheckInRewards', () => {
  it('rejects unknown chest / item ids; invalid voucher rarity is dropped (not rejected)', async () => {
    const badChest = Array.from({ length: 7 }, () => day({ chest: { definitionId: 'nope', quantity: 1 } }));
    await expect(updateCheckInRewards(badChest)).rejects.toMatchObject({ code: 'INVALID_CHECKIN_REWARD' });
    const badItem = Array.from({ length: 7 }, () => day({ item: { itemId: 'nope', quantity: 1 } }));
    await expect(updateCheckInRewards(badItem)).rejects.toMatchObject({ code: 'INVALID_CHECKIN_REWARD' });
    expect(h.state.inserts).toHaveLength(0);
    const badRarity = Array.from({ length: 7 }, () => day({ fish: { rarity: 'nope', quantity: 1 } }));
    const saved = await updateCheckInRewards(badRarity);
    expect(saved[0].fish).toBeNull();
  });

  it('valid config is sanitized and upserted into globalSettings', async () => {
    const config = Array.from({ length: 7 }, () => day({ gold: 1.5 }));
    config[3] = day({ chest: { definitionId: 'arcane_gear_chest', quantity: 2 }, fish: { rarity: 'arcane', quantity: 1 } });
    const saved = await updateCheckInRewards(config);
    expect(saved[0].gold).toBe(1);
    const upsert = h.state.inserts.find((entry) => entry.table === schema.globalSettings);
    expect(upsert?.values.key).toBe('dailyCheckIn.rewards');
    expect(upsert?.values.value.rewards[3].chest).toEqual({ definitionId: 'arcane_gear_chest', quantity: 2 });
    expect(upsert?.values.value.rewards[3].fish).toEqual({ rarity: 'arcane', quantity: 1 });
    expect(typeof upsert?.values.value.updatedAt).toBe('string');
  });
});

describe('grantCheckInReward', () => {
  it('credits gold/relics/fragments/statPoints to the player', async () => {
    await grantCheckInReward(fakeDb as any, 'p1', day({ gold: 100, relics: 5, fragments: 2, statPoints: 3 }));
    const update = h.state.updates.find((entry) => entry.table === schema.players);
    expect(plusAmount(update?.setValues.gold)).toBe(100);
    expect(plusAmount(update?.setValues.relics)).toBe(5);
    expect(plusAmount(update?.setValues.fragments)).toBe(2);
    expect(plusAmount(update?.setValues.unspentStatPoints)).toBe(3);
  });

  it('chest grant upserts playerChests and returns the balance', async () => {
    h.state.playerChests = [{ chestId: 'magic_gear_chest', quantity: 4 }];
    const balance = await grantCheckInReward(fakeDb as any, 'p1', day({ chest: { definitionId: 'magic_gear_chest', quantity: 2 } }));
    const insert = h.state.inserts.find((entry) => entry.table === schema.playerChests);
    expect(insert?.values).toMatchObject({ playerId: 'p1', chestId: 'magic_gear_chest', quantity: 2 });
    expect(balance).toEqual({ chestId: 'magic_gear_chest', quantity: 4 });
  });

  it('item grant merges into the existing player-items map', async () => {
    h.state.settingsRows = [{ key: 'player-items:p1', value: { furnace_carbon: 10, legendary_gear_crystal: 1 } }];
    await grantCheckInReward(fakeDb as any, 'p1', day({ item: { itemId: 'furnace_carbon', quantity: 5 } }));
    const upsert = h.state.inserts.find((entry) => entry.table === schema.globalSettings);
    expect(upsert?.values.key).toBe('player-items:p1');
    expect(upsert?.values.value).toEqual({ furnace_carbon: 15, legendary_gear_crystal: 1 });
  });

  it('fish voucher grant stores a permanent rarity voucher (no inventory transfer)', async () => {
    await grantCheckInReward(fakeDb as any, 'p1', day({ fish: { rarity: 'arcane', quantity: 2 } }));
    const upsert = h.state.inserts.find((entry) => entry.table === schema.globalSettings && entry.values.key === 'fish-vouchers:p1');
    expect(upsert?.values.value).toEqual({ arcane: 2 });
    expect(h.state.inserts.some((entry) => entry.table === schema.playerInventoryFish)).toBe(false);
  });

  it('fish voucher grant merges into existing vouchers of other rarities', async () => {
    h.state.settingsRows = [{ key: 'fish-vouchers:p1', value: { common: 3, arcane: 1 } }];
    await grantCheckInReward(fakeDb as any, 'p1', day({ fish: { rarity: 'arcane', quantity: 2 } }));
    const upsert = h.state.inserts.find((entry) => entry.table === schema.globalSettings && entry.values.key === 'fish-vouchers:p1');
    expect(upsert?.values.value).toEqual({ common: 3, arcane: 3 });
  });

  it('rejects an invalid voucher rarity at grant time', async () => {
    await expect(grantCheckInReward(fakeDb as any, 'p1', day({ fish: { rarity: 'ghost', quantity: 1 } })))
      .rejects.toMatchObject({ code: 'INVALID_CHECKIN_REWARD' });
  });

  it('artifactLevels 1: owned artifact gets +1 via upsert', async () => {
    h.state.artifactDefs = [{ id: 'a1', name: '神器甲', maxLevel: 20, isActive: true }];
    h.state.playerArtifacts = [{ playerId: 'p1', artifactId: 'a1', level: 3 }];
    await grantCheckInReward(fakeDb as any, 'p1', day({ artifactLevels: 1 }));
    const inserts = h.state.inserts.filter((entry) => entry.table === schema.playerArtifacts);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].values).toMatchObject({ playerId: 'p1', artifactId: 'a1', level: 4 });
  });

  it('artifactLevels 1: unowned artifact is acquired at level 1', async () => {
    h.state.artifactDefs = [{ id: 'a1', name: '神器甲', maxLevel: 20, isActive: true }];
    await grantCheckInReward(fakeDb as any, 'p1', day({ artifactLevels: 1 }));
    const inserts = h.state.inserts.filter((entry) => entry.table === schema.playerArtifacts);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].values).toMatchObject({ artifactId: 'a1', level: 1 });
  });

  it('artifactLevels N: each point is one random +1 draw (same artifact can stack)', async () => {
    h.state.artifactDefs = [
      { id: 'a1', name: '神器甲', maxLevel: 20, isActive: true },
      { id: 'a2', name: '神器乙', maxLevel: 20, isActive: true },
    ];
    const random = vi.spyOn(Math, 'random').mockReturnValue(0); // 恒选第一件
    try {
      await grantCheckInReward(fakeDb as any, 'p1', day({ artifactLevels: 3 }));
    } finally { random.mockRestore(); }
    const inserts = h.state.inserts.filter((entry) => entry.table === schema.playerArtifacts);
    expect(inserts).toHaveLength(1); // 3 次抽中同一件，合并为一次写入
    expect(inserts[0].values).toMatchObject({ artifactId: 'a1', level: 3 });
  });

  it('artifactLevels: maxed artifacts are excluded; all maxed → no grant', async () => {
    h.state.artifactDefs = [
      { id: 'a1', name: '神器甲', maxLevel: 5, isActive: true },
      { id: 'a2', name: '神器乙', maxLevel: 20, isActive: true },
    ];
    h.state.playerArtifacts = [{ playerId: 'p1', artifactId: 'a1', level: 5 }];
    await grantCheckInReward(fakeDb as any, 'p1', day({ artifactLevels: 1 }));
    let inserts = h.state.inserts.filter((entry) => entry.table === schema.playerArtifacts);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].values.artifactId).toBe('a2'); // 满级的 a1 不参与随机

    h.state.inserts = [];
    h.state.playerArtifacts.push({ playerId: 'p1', artifactId: 'a2', level: 20 });
    await grantCheckInReward(fakeDb as any, 'p1', day({ artifactLevels: 5 }));
    inserts = h.state.inserts.filter((entry) => entry.table === schema.playerArtifacts);
    expect(inserts).toHaveLength(0);
  });

  it('artifactLevels: inactive artifacts are not in the pool', async () => {
    h.state.artifactDefs = [{ id: 'a1', name: '神器甲', maxLevel: 20, isActive: false }];
    await grantCheckInReward(fakeDb as any, 'p1', day({ artifactLevels: 1 }));
    expect(h.state.inserts.filter((entry) => entry.table === schema.playerArtifacts)).toHaveLength(0);
  });

  it('artifactLevels 0: no artifact writes at all', async () => {
    h.state.artifactDefs = [{ id: 'a1', name: '神器甲', maxLevel: 20, isActive: true }];
    await grantCheckInReward(fakeDb as any, 'p1', day());
    expect(h.state.inserts.filter((entry) => entry.table === schema.playerArtifacts)).toHaveLength(0);
  });
});

describe('resolveCheckInClaim（测试时钟 desync 判重守护）', () => {
  // rows 按 claimedAt 倒序：快进签到的「未来日期」那条 claimedAt 最新，排在前面
  const desyncRows = [
    { date: '2026-12-05', cycleIndex: 2 }, // 快进一天签到，claimedAt 最新
    { date: '2026-12-04', cycleIndex: 1 }, // 复位前真实今天已签到，claimedAt 较早
  ];

  it('复位后今天记录虽不是 claimedAt 最新一条，仍精确判重（修复主键冲突永久 500）', () => {
    const result = resolveCheckInClaim(desyncRows, '2026-12-04');
    expect(result.alreadyClaimed).toBe(true);
  });

  it('负向对照：旧逻辑只看 rows[0].date 会漏判今天已签到，进而触发 insert 主键冲突', () => {
    const oldLogicAlreadyClaimed = desyncRows[0]?.date === '2026-12-04';
    expect(oldLogicAlreadyClaimed).toBe(false); // 旧逻辑误判为未签到 → 旧代码会 insert 冲突
    expect(resolveCheckInClaim(desyncRows, '2026-12-04').alreadyClaimed).toBe(true); // 新逻辑正确拦截
  });

  it('连续一天：周期 +1', () => {
    const result = resolveCheckInClaim([{ date: '2026-12-04', cycleIndex: 3 }], '2026-12-05');
    expect(result).toEqual({ alreadyClaimed: false, cycleIndex: 4 });
  });

  it('第 7 天后回到第 1 天', () => {
    expect(resolveCheckInClaim([{ date: '2026-12-04', cycleIndex: 7 }], '2026-12-05').cycleIndex).toBe(1);
  });

  it('断签（间隔 >1 天）周期重置为 1', () => {
    expect(resolveCheckInClaim([{ date: '2026-12-01', cycleIndex: 5 }], '2026-12-04').cycleIndex).toBe(1);
  });

  it('无历史记录：第 1 天且未签到', () => {
    expect(resolveCheckInClaim([], '2026-12-04')).toEqual({ alreadyClaimed: false, cycleIndex: 1 });
  });
});
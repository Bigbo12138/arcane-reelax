import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  assignWeeklyTournamentGroupTx,
  pickWeeklyGroupForPlayer,
  planWeeklyRealEviction,
} from './tournamentScoring.js';
import type { WeeklyGroupMemberInfo } from './tournamentScoring.js';
import * as schema from '../db/schema.js';

const g = (groupPublicId: number, cnt: number, realCnt: number) => ({ groupPublicId, cnt, realCnt });

describe('pickWeeklyGroupForPlayer', () => {
  it('first player ever gets group 1', () => {
    expect(pickWeeklyGroupForPlayer(false, [])).toBe(1);
    expect(pickWeeklyGroupForPlayer(true, [])).toBe(1);
  });

  it('real player joins the open group with the most real players', () => {
    const counts = [g(1, 10, 0), g(2, 3, 1), g(3, 5, 4)];
    expect(pickWeeklyGroupForPlayer(false, counts)).toBe(3);
  });

  it('real player prefers a real group over an earlier bot-only group with room', () => {
    const counts = [g(1, 2, 0), g(2, 9, 2)];
    expect(pickWeeklyGroupForPlayer(false, counts)).toBe(2);
  });

  it('real player opens a fresh group instead of joining bot-only groups (旧机制会误入 1 组)', () => {
    const counts = [g(1, 4, 0), g(2, 10, 0)];
    expect(pickWeeklyGroupForPlayer(false, counts)).toBe(3);
  });

  it('real player skips full groups even if they contain real players', () => {
    const counts = [g(1, 10, 10), g(2, 3, 1)];
    expect(pickWeeklyGroupForPlayer(false, counts)).toBe(2);
  });

  it('bot fills the real-player group with room first (真人不足就塞人机)', () => {
    const counts = [g(1, 10, 0), g(2, 3, 0), g(3, 1, 1)];
    expect(pickWeeklyGroupForPlayer(true, counts)).toBe(3);
  });

  it('bot fills a real-player group instead of opening a fresh one (真人不足补位)', () => {
    const counts = [g(1, 10, 0), g(2, 2, 2)];
    expect(pickWeeklyGroupForPlayer(true, counts)).toBe(2);
  });

  it('bot prefers the real-player group with the most real players', () => {
    const counts = [g(1, 2, 1), g(2, 5, 4)];
    expect(pickWeeklyGroupForPlayer(true, counts)).toBe(2);
  });

  it('bot joins a pure-bot group when no real-player group has room', () => {
    const counts = [g(1, 10, 10), g(2, 3, 0)];
    expect(pickWeeklyGroupForPlayer(true, counts)).toBe(2);
  });

  it('all groups full → new group after the last', () => {
    const counts = [g(1, 10, 10), g(2, 10, 0)];
    expect(pickWeeklyGroupForPlayer(false, counts)).toBe(3);
    expect(pickWeeklyGroupForPlayer(true, counts)).toBe(3);
  });

  it('tie on real count prefers the smaller group id', () => {
    const counts = [g(5, 2, 2), g(2, 2, 2)];
    expect(pickWeeklyGroupForPlayer(false, counts)).toBe(2);
  });

  it('existing assignments are never recomputed by this helper (caller returns early)', () => {
    // 已有分组的玩家由 assignWeeklyTournamentGroupTx 的 existing 检查直接返回，
    // 这里验证 helper 对同一输入是纯函数、无副作用。
    const counts = [g(1, 5, 3)];
    const before = JSON.stringify(counts);
    pickWeeklyGroupForPlayer(false, counts);
    pickWeeklyGroupForPlayer(true, counts);
    expect(JSON.stringify(counts)).toBe(before);
  });
});

// ─── 真人让位：planWeeklyRealEviction 纯函数单测 ───

const mb = (playerId: string, groupPublicId: number, isBot: boolean, joinedAtMs: number): WeeklyGroupMemberInfo => ({
  playerId,
  groupPublicId,
  isBot,
  joinedAtMs,
});

describe('planWeeklyRealEviction (real-player eviction plan)', () => {
  it('evicts the newest bot from the only full real group into the open pure-bot group', () => {
    const counts = [g(1, 10, 2), g(2, 4, 0)];
    const members = [
      mb('r1', 1, false, 100),
      mb('r2', 1, false, 200),
      mb('b_old', 1, true, 1000),
      mb('b_new', 1, true, 9000),
      mb('b3', 2, true, 500),
    ];
    expect(planWeeklyRealEviction(counts, members)).toEqual({
      evictPlayerId: 'b_new',
      fromGroupId: 1,
      toGroupId: 2,
    });
  });

  it('picks the full real group with the most real players as the eviction source', () => {
    const counts = [g(1, 10, 1), g(2, 10, 5)];
    const members = [
      mb('r1', 1, false, 100),
      mb('b1', 1, true, 100),
      mb('r2', 2, false, 100),
      mb('b2', 2, true, 500),
    ];
    expect(planWeeklyRealEviction(counts, members)).toMatchObject({ evictPlayerId: 'b2', fromGroupId: 2 });
  });

  it('breaks real-count ties by the smaller group id', () => {
    const counts = [g(2, 10, 3), g(1, 10, 3)];
    const members = [
      mb('b1', 1, true, 100),
      mb('b2', 2, true, 900),
    ];
    expect(planWeeklyRealEviction(counts, members)).toMatchObject({ evictPlayerId: 'b1', fromGroupId: 1 });
  });

  it('evictee is the most recently joined bot inside the chosen group', () => {
    const counts = [g(1, 10, 2), g(2, 3, 0)];
    const members = [
      mb('r1', 1, false, 1),
      mb('r2', 1, false, 2),
      mb('b1', 1, true, 100),
      mb('b2', 1, true, 500),
      mb('b3', 1, true, 300),
    ];
    expect(planWeeklyRealEviction(counts, members)).toMatchObject({ evictPlayerId: 'b2' });
  });

  it('destination is the lowest-id open pure-bot group (full pure-bot groups are skipped)', () => {
    const counts = [g(1, 10, 2), g(2, 10, 0), g(3, 5, 0)];
    const members = [
      mb('r1', 1, false, 1),
      mb('r2', 1, false, 2),
      mb('b1', 1, true, 100),
      mb('b2', 2, true, 100),
      mb('b3', 3, true, 100),
    ];
    expect(planWeeklyRealEviction(counts, members)).toEqual({
      evictPlayerId: 'b1',
      fromGroupId: 1,
      toGroupId: 3,
    });
  });

  it('falls back to a brand-new group (max id + 1) when no pure-bot group has room', () => {
    const counts = [g(1, 10, 2), g(2, 10, 0)];
    const members = [
      mb('r1', 1, false, 1),
      mb('r2', 1, false, 2),
      mb('b1', 1, true, 100),
      mb('b2', 2, true, 100),
    ];
    expect(planWeeklyRealEviction(counts, members)).toEqual({
      evictPlayerId: 'b1',
      fromGroupId: 1,
      toGroupId: 3,
    });
  });

  it('skips full real groups that contain no bots and moves on to the next candidate', () => {
    const counts = [g(1, 10, 3), g(2, 10, 1)];
    const members = [
      mb('r1', 1, false, 1),
      mb('r2', 1, false, 2),
      mb('r3', 1, false, 3),
      mb('r4', 2, false, 4),
      mb('b1', 2, true, 100),
    ];
    // 组 1 真人最多但无人机 → 跳过，落到组 2；无未满纯人机组 → 新组 3
    expect(planWeeklyRealEviction(counts, members)).toEqual({
      evictPlayerId: 'b1',
      fromGroupId: 2,
      toGroupId: 3,
    });
  });

  it('returns null for empty inputs or when no candidate group has a bot', () => {
    expect(planWeeklyRealEviction([], [])).toBeNull();
    expect(planWeeklyRealEviction([g(1, 10, 3)], [mb('r1', 1, false, 1)])).toBeNull();
    // 只有未满的真人组不算候选（本来就不需要让位）
    expect(planWeeklyRealEviction([g(1, 5, 2)], [mb('r1', 1, false, 1), mb('b1', 1, true, 2)])).toBeNull();
  });
});

// ─── assignWeeklyTournamentGroupTx 接线：脚本化假 tx 走真实函数 ───

interface FakeGroupRow { cycleSequence: number; groupPublicId: number; playerId: string; createdAt: Date }
interface FakeCatchRow { cycleSequence: number; groupPublicId: number; playerId: string }
interface FakeState {
  players: Record<string, string>;
  rows: FakeGroupRow[];
  catchRows: FakeCatchRow[];
}

const WCYCLE = 100;
const BOT_EMAIL = (n: string) => `${n}@bot.reelax.local`;
const REAL_EMAIL = (n: string) => `${n}@example.com`;

function baseState(): FakeState {
  return { players: {}, rows: [], catchRows: [] };
}

function seedGroup(state: FakeState, groupId: number, reals: string[], bots: Array<[string, number]>) {
  for (const pid of reals) {
    state.players[pid] = REAL_EMAIL(pid);
    state.rows.push({ cycleSequence: WCYCLE, groupPublicId: groupId, playerId: pid, createdAt: new Date(1000) });
  }
  for (const [pid, joinedAt] of bots) {
    state.players[pid] = BOT_EMAIL(pid);
    state.rows.push({ cycleSequence: WCYCLE, groupPublicId: groupId, playerId: pid, createdAt: new Date(joinedAt) });
  }
}

/**
 * 行为级假 tx：内存态 = players 邮箱表 + 周赛分组行 + 周赛计分行。
 * select 链按「字段键 + groupBy/limit 标志」分派；where 一律用真实 PgDialect
 * 渲染出 params 来过滤/断言，保证 UPDATE 的作用域校验与库行为同构。
 */
function makeFakeTx(state: FakeState): any {
  const selectLog: string[][] = [];
  const updates: Array<{ table: unknown; set: Record<string, unknown>; whereParams: unknown[] }> = [];
  const inserts: Array<{ table: unknown; values: Record<string, unknown> }> = [];
  const executes: unknown[] = [];

  const whereParams = (where: unknown): unknown[] =>
    (new PgDialect().sqlToQuery(where as any) as { params: unknown[] }).params;

  function makeBuilder(fields?: Record<string, unknown>) {
    const flags = { where: undefined as unknown, groupBy: false, limit: false };
    const b: Record<string, any> = {
      from: () => b,
      innerJoin: () => b,
      where: (w: unknown) => { flags.where = w; return b; },
      groupBy: () => { flags.groupBy = true; return b; },
      orderBy: () => b,
      limit: () => { flags.limit = true; return b; },
      then: (onFulfilled: any, onRejected: any) =>
        Promise.resolve(resolveSelect()).then(onFulfilled, onRejected),
    };
    function resolveSelect(): unknown[] {
      const keys = fields ? Object.keys(fields) : [];
      selectLog.push(keys);
      if (!fields && flags.limit) {
        // existing 检查 / 最终回读：where = (cycleSequence, playerId)
        const [cyc, pid] = whereParams(flags.where) as [number, string];
        return state.rows.filter((r) => r.cycleSequence === cyc && r.playerId === pid);
      }
      if (keys.includes('cnt') && flags.groupBy) {
        // groupCounts 聚合：按组统计 cnt / realCnt（真人判定与源 SQL 同口径）
        const [cyc] = whereParams(flags.where) as [number];
        const acc = new Map<number, { cnt: number; realCnt: number }>();
        for (const r of state.rows) {
          if (r.cycleSequence !== cyc) continue;
          const cur = acc.get(r.groupPublicId) ?? { cnt: 0, realCnt: 0 };
          cur.cnt += 1;
          const email = (state.players[r.playerId] ?? '').toLowerCase();
          if (!email.endsWith('@bot.reelax.local') && !email.endsWith('@system.reelax.local')) cur.realCnt += 1;
          acc.set(r.groupPublicId, cur);
        }
        return [...acc.entries()].sort((x, y) => x[0] - y[0]).map(([groupPublicId, v]) => ({ groupPublicId, ...v }));
      }
      if (keys.includes('playerId')) {
        // memberRows 明细（只有让位分支才会查询到）
        const [cyc] = whereParams(flags.where) as [number];
        return state.rows
          .filter((r) => r.cycleSequence === cyc)
          .map((r) => ({
            playerId: r.playerId,
            groupPublicId: r.groupPublicId,
            createdAt: r.createdAt,
            email: state.players[r.playerId] ?? '',
          }));
      }
      if (keys.includes('email') && flags.limit) {
        // accountRow 查询：players→accounts 取邮箱
        const [pid] = whereParams(flags.where) as [string];
        return [{ email: state.players[pid] ?? '' }];
      }
      throw new Error(`fake tx: unexpected select shape ${JSON.stringify(keys)} (limit=${flags.limit}, groupBy=${flags.groupBy})`);
    }
    return b;
  }

  return {
    select: (fields?: Record<string, unknown>) => makeBuilder(fields),
    update: (table: unknown) => ({
      set: (s: Record<string, unknown>) => ({
        where: (w: unknown) => {
          const params = whereParams(w);
          updates.push({ table, set: s, whereParams: params });
          // 同步落地内存态，供最终回读与状态断言
          const [cyc, pid] = params as [number, string];
          const target: Array<{ cycleSequence: number; groupPublicId: number; playerId: string }> =
            table === schema.weeklyTournamentGroups ? state.rows : state.catchRows;
          for (const r of target) {
            if (r.cycleSequence === cyc && r.playerId === pid) r.groupPublicId = Number(s.groupPublicId);
          }
          return Promise.resolve();
        },
      }),
    }),
    insert: (table: unknown) => ({
      values: (v: Record<string, unknown>) => ({
        onConflictDoNothing: async () => {
          inserts.push({ table, values: v });
          state.rows.push({
            cycleSequence: Number(v.cycleSequence),
            groupPublicId: Number(v.groupPublicId),
            playerId: String(v.playerId),
            createdAt: new Date(),
          });
        },
      }),
    }),
    execute: (q: unknown) => {
      executes.push(q);
      return Promise.resolve();
    },
    __calls: { selectLog, updates, inserts, executes },
  };
}

describe('assignWeeklyTournamentGroupTx (fake-tx wiring)', () => {
  it('real player + all real groups full: newest bot moves (groups + catch events), real takes the slot', async () => {
    const state = baseState();
    // 组 1 满员（2 真人 + 8 人机，g1bot8 最近加入）；组 2 未满纯人机组
    seedGroup(state, 1, ['r1', 'r2'], [
      ['g1bot1', 3000], ['g1bot2', 3100], ['g1bot3', 3200], ['g1bot4', 3300],
      ['g1bot5', 3400], ['g1bot6', 3500], ['g1bot7', 3600], ['g1bot8', 3800],
    ]);
    seedGroup(state, 2, [], [['g2bot1', 100], ['g2bot2', 200], ['g2bot3', 300], ['g2bot4', 400]]);
    state.players['r_new'] = REAL_EMAIL('r_new');
    state.catchRows.push({ cycleSequence: WCYCLE, groupPublicId: 1, playerId: 'g1bot8' });
    state.catchRows.push({ cycleSequence: WCYCLE, groupPublicId: 1, playerId: 'r1' });

    const tx = makeFakeTx(state);
    const assigned = await assignWeeklyTournamentGroupTx(tx, WCYCLE, 'r_new');

    const { updates, inserts, executes, selectLog } = tx.__calls;
    expect(executes).toHaveLength(1); // 事务级 advisory lock
    expect(updates).toHaveLength(2);
    expect(updates[0].table).toBe(schema.weeklyTournamentGroups);
    expect(updates[0].set).toEqual({ groupPublicId: 2 });
    expect(updates[0].whereParams).toEqual([WCYCLE, 'g1bot8']);
    expect(updates[1].table).toBe(schema.weeklyTournamentCatchEvents);
    expect(updates[1].set).toEqual({ groupPublicId: 2 });
    expect(updates[1].whereParams).toEqual([WCYCLE, 'g1bot8']);
    // 计分记录随人机一起挪组，其他人的记录不动
    expect(state.catchRows.find((r) => r.playerId === 'g1bot8')!.groupPublicId).toBe(2);
    expect(state.catchRows.find((r) => r.playerId === 'r1')!.groupPublicId).toBe(1);
    // 真人落进让出的组 1
    expect(state.rows.find((r) => r.playerId === 'r_new')!.groupPublicId).toBe(1);
    expect(assigned).toMatchObject({ cycleSequence: WCYCLE, groupPublicId: 1, playerId: 'r_new' });
    expect(inserts).toHaveLength(1);
  });

  it('real player + even pure-bot groups full: bot moves to a brand-new group (max id + 1)', async () => {
    const state = baseState();
    seedGroup(state, 1, ['r1', 'r2'], [
      ['g1bot1', 3000], ['g1bot2', 3100], ['g1bot3', 3200], ['g1bot4', 3300],
      ['g1bot5', 3400], ['g1bot6', 3500], ['g1bot7', 3600], ['g1bot8', 3800],
    ]);
    seedGroup(state, 2, [], Array.from({ length: 10 }, (_, i) => [`g2bot${i + 1}`, 100 + i] as [string, number]));
    state.players['r_new'] = REAL_EMAIL('r_new');

    const tx = makeFakeTx(state);
    await assignWeeklyTournamentGroupTx(tx, WCYCLE, 'r_new');

    const { updates } = tx.__calls;
    expect(updates).toHaveLength(2);
    expect(updates[0].set).toEqual({ groupPublicId: 3 }); // 新组 = 最大组号 + 1
    expect(updates[0].whereParams).toEqual([WCYCLE, 'g1bot8']);
    expect(updates[1].table).toBe(schema.weeklyTournamentCatchEvents);
    expect(state.rows.find((r) => r.playerId === 'g1bot8')!.groupPublicId).toBe(3);
    expect(state.rows.find((r) => r.playerId === 'r_new')!.groupPublicId).toBe(1);
  });

  it('real player with an open real group: no eviction, joins that group directly', async () => {
    const state = baseState();
    // 组 1 未满（2 真人 + 3 人机）
    seedGroup(state, 1, ['r1', 'r2'], [['g1bot1', 3000], ['g1bot2', 3100], ['g1bot3', 3200]]);
    state.players['r_new'] = REAL_EMAIL('r_new');

    const tx = makeFakeTx(state);
    const assigned = await assignWeeklyTournamentGroupTx(tx, WCYCLE, 'r_new');

    expect(tx.__calls.updates).toHaveLength(0);
    // memberRows 明细查询不应发生（selectLog 里没有含 playerId 字段键的查询）
    expect(tx.__calls.selectLog.some((keys: string[]) => keys.includes('playerId'))).toBe(false);
    expect(state.rows.find((r) => r.playerId === 'r_new')!.groupPublicId).toBe(1);
    expect(assigned).toMatchObject({ groupPublicId: 1 });
  });

  it('bot never triggers eviction: fills the open pure-bot group instead', async () => {
    const state = baseState();
    seedGroup(state, 1, ['r1', 'r2'], [
      ['g1bot1', 3000], ['g1bot2', 3100], ['g1bot3', 3200], ['g1bot4', 3300],
      ['g1bot5', 3400], ['g1bot6', 3500], ['g1bot7', 3600], ['g1bot8', 3800],
    ]);
    seedGroup(state, 2, [], [['g2bot1', 100], ['g2bot2', 200], ['g2bot3', 300], ['g2bot4', 400]]);
    state.players['b_in'] = BOT_EMAIL('b_in');

    const tx = makeFakeTx(state);
    const assigned = await assignWeeklyTournamentGroupTx(tx, WCYCLE, 'b_in');

    expect(tx.__calls.updates).toHaveLength(0);
    expect(tx.__calls.selectLog.some((keys: string[]) => keys.includes('playerId'))).toBe(false);
    expect(state.rows.find((r) => r.playerId === 'b_in')!.groupPublicId).toBe(2);
    expect(assigned).toMatchObject({ groupPublicId: 2 });
  });

  it('already-assigned player returns early: no lock, no insert, no update', async () => {
    const state = baseState();
    seedGroup(state, 1, ['r1'], []);

    const tx = makeFakeTx(state);
    const assigned = await assignWeeklyTournamentGroupTx(tx, WCYCLE, 'r1');

    expect(assigned).toMatchObject({ groupPublicId: 1, playerId: 'r1' });
    expect(tx.__calls.executes).toHaveLength(0);
    expect(tx.__calls.inserts).toHaveLength(0);
    expect(tx.__calls.updates).toHaveLength(0);
  });
});

describe('tournamentScoring.ts source guard (eviction wiring)', () => {
  const SRC = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'tournamentScoring.ts'), 'utf8');

  it('assignWeeklyTournamentGroupTx takes a transaction-scoped advisory lock on the cycle key', () => {
    expect(SRC).toContain("pg_advisory_xact_lock(hashtext(${'weekly-tournament-group:' + cycleSequence})");
  });

  it('eviction calls planWeeklyRealEviction and moves both the bot row and its catch-event scores', () => {
    expect(SRC).toContain('planWeeklyRealEviction(groupCounts, memberRows)');
    expect(SRC).toContain('tx.update(schema.weeklyTournamentGroups)');
    expect(SRC).toContain('tx.update(schema.weeklyTournamentCatchEvents)');
  });

  it('eviction branch only runs for real players when no real-containing group has room', () => {
    expect(SRC).toContain('!isBot && !groupCounts.some((g) => g.realCnt > 0 && g.cnt < WEEKLY_GROUP_MAX_SIZE)');
  });
});
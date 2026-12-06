import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as schema from '../db/schema.js';

// ---- 事务性假 DB：buffer 仅在 cb 成功时合并进 persisted，抛错则整体丢弃（模拟回滚）----
const h = vi.hoisted(() => ({
  persisted: {
    settings: new Map<string, any>(),
    trophies: [] as Array<{ playerId: string; trophyId: string }>,
    rounds: [] as any[],
    contribs: [] as any[],
  },
  failTrophyInsert: false,
}));

vi.mock('../db/client.js', () => {
  const clone = (s: any) => ({
    settings: new Map(s.settings),
    trophies: s.trophies.map((x: any) => ({ ...x })),
    rounds: s.rounds.map((x: any) => ({ ...x })),
    contribs: s.contribs.map((x: any) => ({ ...x })),
  });
  // 收集 drizzle where 条件里的字符串（Param.value 与 StringChunk.value），用于 eq / LIKE 过滤
  const collect = (cond: any, out: string[] = []): string[] => {
    if (!cond) return out;
    if (typeof cond === 'string') { out.push(cond); return out; }
    if (Array.isArray(cond)) { cond.forEach((x) => collect(x, out)); return out; }
    if (cond.queryChunks) { collect(cond.queryChunks, out); return out; }
    if (cond.value !== undefined) {
      if (Array.isArray(cond.value)) cond.value.forEach((v: any) => { if (typeof v === 'string') out.push(v); });
      else if (typeof cond.value === 'string') out.push(cond.value);
    }
    return out;
  };
  const resolveSelect = (c: any, state: any): any[] => {
    const strings = collect(c.cond);
    if (c.table === schema.globalSettings) {
      const like = strings.find((s) => s.includes('LIKE'));
      if (like) {
        const m = like.match(/'([^']*)'/);
        const prefix = (m?.[1] ?? '').replace(/%/g, '');
        return [...state.settings.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value }));
      }
      const exact = strings.find((s) => state.settings.has(s));
      return exact ? [{ key: exact, value: state.settings.get(exact) }] : [];
    }
    if (c.table === schema.playerTrophies) {
      const ids = new Set(strings);
      return state.trophies.filter((t: any) => ids.has(t.playerId));
    }
    if (c.table === schema.arcaneSacrificeRounds) {
      const id = strings.find((s) => state.rounds.some((r: any) => r.id === s));
      return id ? state.rounds.filter((r: any) => r.id === id) : state.rounds;
    }
    if (c.table === schema.arcaneSacrificeContributions) {
      const rid = strings.find((s) => state.contribs.some((x: any) => x.roundId === s));
      return rid ? state.contribs.filter((x: any) => x.roundId === rid) : state.contribs;
    }
    return [];
  };
  const makeApi = (getState: () => any) => {
    const select = () => {
      const c: any = { op: 'select' };
      c.from = (t: any) => { c.table = t; return c; };
      c.where = (cond: any) => { c.cond = cond; return c; };
      c.orderBy = () => c; c.limit = () => c;
      c.then = (res: any, rej: any) => Promise.resolve(resolveSelect(c, getState())).then(res, rej);
      return c;
    };
    const insert = (t: any) => {
      const c: any = { op: 'insert', table: t };
      c.values = (v: any) => { c.vals = v; return c; };
      c.onConflictDoUpdate = () => c; c.onConflictDoNothing = () => c;
      c.then = (res: any, rej: any) => {
        const state = getState();
        if (c.table === schema.globalSettings) {
          const rows = Array.isArray(c.vals) ? c.vals : [c.vals];
          for (const r of rows) state.settings.set(r.key, r.value);
        } else if (c.table === schema.playerTrophies) {
          if (h.failTrophyInsert) return Promise.reject(new Error('insert or update on table "player_trophies" violates foreign key constraint')).then(res, rej);
          const rows = Array.isArray(c.vals) ? c.vals : [c.vals];
          for (const r of rows) {
            if (!state.trophies.some((x: any) => x.playerId === r.playerId && x.trophyId === r.trophyId)) state.trophies.push({ ...r });
          }
        }
        return Promise.resolve(undefined).then(res, rej);
      };
      return c;
    };
    const update = (t: any) => {
      const c: any = { op: 'update', table: t };
      c.set = (v: any) => { c.setVals = v; return c; };
      c.where = (cond: any) => { c.cond = cond; return c; };
      c.returning = () => c;
      c.then = (res: any, rej: any) => {
        const state = getState();
        if (c.table === schema.arcaneSacrificeRounds) {
          const strings = collect(c.cond);
          const id = strings.find((s) => state.rounds.some((r: any) => r.id === s));
          for (const r of state.rounds) if (!id || r.id === id) Object.assign(r, c.setVals);
        }
        return Promise.resolve(undefined).then(res, rej);
      };
      return c;
    };
    return { select, insert, update, execute: async () => ({ rows: [] }) };
  };
  const db: any = makeApi(() => h.persisted);
  db.transaction = async (cb: any) => {
    const buffer = clone(h.persisted);
    const tx = makeApi(() => buffer);
    const r = await cb(tx); // 抛错则 buffer 丢弃，persisted 不变（回滚）
    h.persisted = buffer;
    return r;
  };
  return { db, pool: {} };
});

import { planArcaneTrophyAwards, settleArcaneRound, repairArcaneTrophiesOnce } from './competition.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '../../..');

describe('planArcaneTrophyAwards (pure)', () => {
  const winner = { leaderWinnerId: 'p1', randomWinnerIds: ['p2'], participationWinnerIds: ['p1', 'p2', 'p3'] };

  it('leader gets chaser + researcher (always a participant)', () => {
    const a = planArcaneTrophyAwards(winner).get('p1')!;
    expect(a.counts).toEqual({ arcane_chaser: 1, arcane_chased: 0, arcane_researcher: 1 });
    expect(a.trophyIds).toEqual(['arcane_chaser', 'arcane_researcher']);
  });

  it('random winner who also participates gets chased + researcher', () => {
    const a = planArcaneTrophyAwards(winner).get('p2')!;
    expect(a.counts).toEqual({ arcane_chaser: 0, arcane_chased: 1, arcane_researcher: 1 });
    expect(a.trophyIds).toEqual(['arcane_chased', 'arcane_researcher']);
  });

  it('participation-only player gets researcher', () => {
    const a = planArcaneTrophyAwards(winner).get('p3')!;
    expect(a.counts).toEqual({ arcane_chaser: 0, arcane_chased: 0, arcane_researcher: 1 });
    expect(a.trophyIds).toEqual(['arcane_researcher']);
  });

  it('repair mode: leader rows restored but counts NOT re-incremented', () => {
    const a = planArcaneTrophyAwards(winner, { leaderAlreadyCounted: true }).get('p1')!;
    expect(a.counts).toEqual({ arcane_chaser: 0, arcane_chased: 0, arcane_researcher: 0 });
    expect(a.trophyIds).toEqual(['arcane_chaser', 'arcane_researcher']);
    // 其他获得者不受补发模式影响
    expect(planArcaneTrophyAwards(winner, { leaderAlreadyCounted: true }).get('p2')!.counts)
      .toEqual({ arcane_chaser: 0, arcane_chased: 1, arcane_researcher: 1 });
  });

  it('negative control: without leaderAlreadyCounted the leader would be double-counted (the old repair bug)', () => {
    const wrong = planArcaneTrophyAwards(winner, { leaderAlreadyCounted: false }).get('p1')!;
    expect(wrong.counts.arcane_chaser).toBe(1); // 补发时若用此结果会把榜首计数再加一次
    const right = planArcaneTrophyAwards(winner, { leaderAlreadyCounted: true }).get('p1')!;
    expect(right.counts.arcane_chaser).toBe(0);
  });

  it('empty settlement yields no awards', () => {
    expect(planArcaneTrophyAwards({ leaderWinnerId: null, randomWinnerIds: [], participationWinnerIds: [] }).size).toBe(0);
  });
});

describe('arcane_researcher definition guard (root cause)', () => {
  it('seed TROPHIES includes arcane_researcher', () => {
    const seed = fs.readFileSync(path.join(REPO, 'server/src/seed/run.ts'), 'utf8');
    expect(seed).toContain("id: 'arcane_researcher'");
  });
  it('migration 0023 idempotently inserts arcane_researcher', () => {
    const sql = fs.readFileSync(path.join(REPO, 'server/drizzle/0023_arcane_researcher_trophy.sql'), 'utf8');
    expect(sql).toContain('arcane_researcher');
    expect(sql.toUpperCase()).toContain('ON CONFLICT');
  });
});

describe('settleArcaneRound atomicity', () => {
  const completedAt = new Date('2026-12-05T02:30:00Z');
  beforeEach(() => {
    h.persisted.settings = new Map();
    h.persisted.trophies = [];
    h.persisted.rounds = [{
      id: 'r1', target: 1000, progress: 1500, status: 'completed',
      completedAt, effectEndsAt: new Date(completedAt.getTime() + 4 * 3600_000),
    }];
    h.persisted.contribs = [
      { playerId: 'p1', roundId: 'r1', amount: 1500, createdAt: completedAt },
      { playerId: 'p2', roundId: 'r1', amount: 10, createdAt: completedAt },
      { playerId: 'p3', roundId: 'r1', amount: 5, createdAt: completedAt },
    ];
    h.failTrophyInsert = false;
  });

  it('FK failure rolls back everything: no settlement record, no counts, no rows, no surge extension; retryable', async () => {
    h.failTrophyInsert = true;
    await expect(settleArcaneRound('r1')).rejects.toThrow(/foreign key/);
    expect(h.persisted.settings.has('arcane-sacrifice-settlement:r1')).toBe(false);
    expect(h.persisted.settings.has('arcane-trophies:p1')).toBe(false);
    expect(h.persisted.trophies).toHaveLength(0);
    expect(h.persisted.rounds[0].effectEndsAt.getTime()).toBe(completedAt.getTime() + 4 * 3600_000);

    // 定义补齐后重试成功（证明失败可重试，而非永久丢失）
    h.failTrophyInsert = false;
    const s = await settleArcaneRound('r1');
    expect(s.trophiesAwarded).toBe(true);
    expect(h.persisted.settings.get('arcane-trophies:p1')).toEqual({ arcane_chaser: 1, arcane_chased: 0, arcane_researcher: 1 });
    expect(h.persisted.settings.get('arcane-trophies:p2')).toEqual({ arcane_chaser: 0, arcane_chased: 1, arcane_researcher: 1 });
    expect(h.persisted.settings.get('arcane-trophies:p3')).toEqual({ arcane_chaser: 0, arcane_chased: 0, arcane_researcher: 1 });
    expect(h.persisted.trophies.some((t) => t.playerId === 'p1' && t.trophyId === 'arcane_researcher')).toBe(true);
    // 溢出 50% → 结算追加 2h（4h→6h）
    expect(h.persisted.rounds[0].effectEndsAt.getTime()).toBe(completedAt.getTime() + 6 * 3600_000);
  });

  it('is idempotent: a second settle does not double-award', async () => {
    await settleArcaneRound('r1');
    const before = JSON.stringify([...h.persisted.settings.entries()]);
    const rowsBefore = h.persisted.trophies.length;
    await settleArcaneRound('r1');
    expect(JSON.stringify([...h.persisted.settings.entries()])).toBe(before);
    expect(h.persisted.trophies.length).toBe(rowsBefore);
  });
});

describe('repairArcaneTrophiesOnce (historical backfill)', () => {
  beforeEach(() => {
    h.persisted.settings = new Map([
      ['arcane-sacrifice-settlement:r1', {
        roundId: 'r1', settledAt: '2026-12-05T03:00:00.000Z',
        leaderWinnerId: 'p1', randomWinnerIds: ['p2'], participationWinnerIds: ['p1', 'p2', 'p3'],
      }],
      // 失败结算遗留的榜首幽灵计数（行未插入）
      ['arcane-trophies:p1', { arcane_chaser: 1, arcane_chased: 0, arcane_researcher: 1 }],
    ]);
    h.persisted.trophies = [];
    h.persisted.rounds = [];
    h.persisted.contribs = [];
    h.failTrophyInsert = false;
  });

  it('backfills rows for leader without re-incrementing, and rows+counts for others', async () => {
    const res = await repairArcaneTrophiesOnce();
    expect(res.repaired).toBe(1);
    // 榜首计数保持幽灵值（不重复累加），但补齐行
    expect(h.persisted.settings.get('arcane-trophies:p1')).toEqual({ arcane_chaser: 1, arcane_chased: 0, arcane_researcher: 1 });
    expect(h.persisted.trophies.filter((t) => t.playerId === 'p1').map((t) => t.trophyId).sort())
      .toEqual(['arcane_chaser', 'arcane_researcher']);
    // 其他获得者补行+计数
    expect(h.persisted.settings.get('arcane-trophies:p2')).toEqual({ arcane_chaser: 0, arcane_chased: 1, arcane_researcher: 1 });
    expect(h.persisted.settings.get('arcane-trophies:p3')).toEqual({ arcane_chaser: 0, arcane_chased: 0, arcane_researcher: 1 });
    // 结算记录标记已发放
    expect(h.persisted.settings.get('arcane-sacrifice-settlement:r1').trophiesAwarded).toBe(true);
  });

  it('is guarded by a global flag: second run is a no-op', async () => {
    await repairArcaneTrophiesOnce();
    const res = await repairArcaneTrophiesOnce();
    expect(res).toEqual({ repaired: 0, skipped: 0 });
  });
});
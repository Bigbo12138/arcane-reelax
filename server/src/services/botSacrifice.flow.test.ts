import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as schema from '../db/schema.js';

// 脚本化假 DB：真实执行 runBotSacrificeDonations 的完整流程
//（窗口判定→资产扣减→贡献入账→达标立即 +4h 涌流（可叠加）；溢出延长与奖励结算均在窗口结束的定时任务）
const h = vi.hoisted(() => ({
  state: {
    settings: { enabled: true, donationRatePercent: 1, windowHours: 1 } as Record<string, unknown>,
    round: null as null | { id: string; resource_type: string; target: number; progress: number; round_number: number; completed_at: Date | null },
    todayRounds: [] as Array<{ id?: string; completedAt: Date | null; effectEndsAt: Date | null }>,
    roundCompletedAt: null as Date | null,
    assets: 0,
    deductOk: true,
    newProgress: 0,
    orders: [] as Array<{ orderId: string; fishId: string; rarity: string; remaining: number; createdAt: Date }>,
    orderRemainingAfter: 0,
    existingContribs: [] as Array<{ id: string }>,
    inserts: [] as any[],
    surgeUpdates: [] as any[],
    cancellations: [] as any[],
    overrideRow: null as any,
    deletes: [] as any[],
    gsSelects: 0,
  },
}));

vi.mock('../db/client.js', () => {
  const resolve = (c: any): any => {
    const s = h.state;
    if (c.op === 'select') {
      if (c.table === schema.globalSettings) {
        // 前两次读取是 bot.config / sacrifice.config；之后是天气覆盖查询
        s.gsSelects += 1;
        if (s.gsSelects <= 2) return [{ key: 'bot.config', value: s.settings }];
        return s.overrideRow ? [s.overrideRow] : [];
      }
      if (c.table === schema.players) return [{ assets: s.assets }];
      if (c.table === schema.marketOrders) return s.orders;
      if (c.table === schema.arcaneSacrificeRounds) return s.todayRounds;
      if (c.table === schema.arcaneSacrificeContributions) return s.existingContribs;
      return [];
    }
    if (c.op === 'update') {
      if (c.table === schema.players) return c.returningFields ? (s.deductOk ? [{ id: 'p1' }] : []) : undefined;
      if (c.table === schema.marketOrders) {
        if (c.returningFields) return [{ remaining: s.orderRemainingAfter }];
        if (c.setValues?.status === 'cancelled') s.cancellations.push(c.setValues);
        return undefined;
      }
      if (c.table === schema.arcaneSacrificeRounds) {
        if (c.returningFields) return [{ progress: s.newProgress, target: s.round?.target ?? 0, completedAt: s.roundCompletedAt }];
        s.surgeUpdates.push(c.setValues);
        return undefined;
      }
      return undefined;
    }
    if (c.op === 'insert') {
      if (c.table === schema.arcaneSacrificeContributions) s.inserts.push(c.insertValues);
      return undefined;
    }
    if (c.op === 'delete') {
      s.deletes.push(c.table);
      return undefined;
    }
    return undefined;
  };
  const makeChain = (op: string, table?: any) => {
    const c: any = { op, table };
    c.from = (t: any) => { c.table = t; return c; };
    c.innerJoin = () => c;
    c.where = () => c;
    c.groupBy = () => c;
    c.orderBy = () => c;
    c.limit = () => c;
    c.set = (v: any) => { c.setValues = v; return c; };
    c.values = (v: any) => { c.insertValues = v; return c; };
    c.returning = (f: any) => { c.returningFields = f ?? {}; return c; };
    c.onConflictDoNothing = () => c;
    c.onConflictDoUpdate = () => c;
    c.then = (onFulfilled: any) => Promise.resolve(resolve(c)).then(onFulfilled);
    return c;
  };
  const tx: any = {
    select: (f?: any) => makeChain('select', undefined),
    insert: (t: any) => makeChain('insert', t),
    update: (t: any) => makeChain('update', t),
    delete: (t: any) => makeChain('delete', t),
    execute: async () => ({ rows: h.state.round ? [h.state.round] : [] }),
  };
  const db: any = {
    select: (f?: any) => makeChain('select', undefined),
    insert: (t: any) => makeChain('insert', t),
    update: (t: any) => makeChain('update', t),
    delete: (t: any) => makeChain('delete', t),
    execute: async () => ({ rows: h.state.round ? [h.state.round] : [] }),
    transaction: async (cb: any) => cb(tx),
  };
  return { db, pool: {} };
});

import { runBotSacrificeDonations } from './botSacrifice.js';
import { SURGE_BASE_DURATION_MS } from './sacrificeWindow.js';

// 2026-12-04 10:55 北京时间 = 02:55Z（第一轮窗口 10:00–11:00 内）
const WITHIN_WINDOW = new Date('2026-12-04T02:55:00Z');
const AFTER_WINDOW = new Date('2026-12-04T03:30:00Z');

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(WITHIN_WINDOW);
  // 固定随机源：Math.random=0.5 → 偏移第一次抽样 0.5<0.8 → 偏移 0，捐赠恰好为设定倍率（1%）
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  h.state.settings = { enabled: true, donationRatePercent: 1, windowHours: 1 };
  h.state.round = { id: 'r1', resource_type: 'gold', target: 100_000, progress: 50_000, round_number: 1, completed_at: null };
  h.state.todayRounds = [{ completedAt: null, effectEndsAt: null }];
  h.state.roundCompletedAt = null;
  h.state.assets = 1_000_000;
  h.state.deductOk = true;
  h.state.newProgress = 50_000;
  h.state.orders = [];
  h.state.orderRemainingAfter = 0;
  h.state.existingContribs = [];
  h.state.inserts = [];
  h.state.surgeUpdates = [];
  h.state.cancellations = [];
  h.state.overrideRow = null;
  h.state.deletes = [];
  h.state.gsSelects = 0;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('runBotSacrificeDonations flow', () => {
  it('gold round: reaching target triggers 4h surge immediately, round stays open (no settlement here)', async () => {
    h.state.newProgress = 100_000;
    const res = await runBotSacrificeDonations(['p1']);
    expect(res.donatedBots).toBe(1);
    expect(res.roundCompleted).toBe(true);
    expect(h.state.inserts).toHaveLength(1);
    expect(h.state.inserts[0]).toMatchObject({ roundId: 'r1', playerId: 'p1', resourceType: 'gold' });
    // 基数是全服目标：100_000 × 1%（此随机源偏移为 0）= 1_000，而非资产的 1%
    expect(h.state.inserts[0].amount).toBe(1_000);
    expect(h.state.inserts[0].inputQuantity).toBe(h.state.inserts[0].amount);
    expect(h.state.surgeUpdates).toHaveLength(1);
    expect(h.state.surgeUpdates[0].completedAt.toISOString()).toBe(WITHIN_WINDOW.toISOString());
    expect(h.state.surgeUpdates[0].effectEndsAt.getTime()).toBe(WITHIN_WINDOW.getTime() + SURGE_BASE_DURATION_MS);
    expect(h.state.surgeUpdates[0].status).toBeUndefined(); // 不再标记 completed，窗口内可溢出
  });

  it('gold round: partial donation keeps round open without surge', async () => {
    h.state.assets = 10_000; // 资产够最低额（目标 100_000 × 1% = 1_000）→ 捐目标的 1%
    h.state.newProgress = 60_000;
    const res = await runBotSacrificeDonations(['p1']);
    expect(res.roundCompleted).toBe(false);
    expect(h.state.inserts[0].amount).toBe(1_000);
    expect(h.state.surgeUpdates).toHaveLength(0);
  });

  it('overflow: after target reached bots keep donating the minimum rate; surge end untouched (extension happens at settlement)', async () => {
    const completedAt = new Date('2026-12-04T02:10:00Z');
    h.state.round = { id: 'r1', resource_type: 'gold', target: 100_000, progress: 100_000, round_number: 1, completed_at: completedAt };
    h.state.roundCompletedAt = completedAt;
    h.state.newProgress = 110_000; // 溢出 10%
    const res = await runBotSacrificeDonations(['p1']);
    expect(res.donatedBots).toBe(1);
    expect(h.state.inserts[0].amount).toBe(1_000); // 全服目标 100_000 × 1%（此随机源偏移为 0）
    // 溢出不再即时改变涌流时间（旧行为会立刻 +24min），延长留到窗口结束结算时一次性追加
    expect(h.state.surgeUpdates).toHaveLength(0);
  });

  it('first completion with overshoot grants exactly +4h — overflow part deferred to settlement', async () => {
    h.state.newProgress = 110_000; // 一笔跨过目标且溢出 10%
    const res = await runBotSacrificeDonations(['p1']);
    expect(res.roundCompleted).toBe(true);
    expect(h.state.surgeUpdates).toHaveLength(1);
    expect(h.state.surgeUpdates[0].effectEndsAt.getTime()).toBe(WITHIN_WINDOW.getTime() + SURGE_BASE_DURATION_MS);
  });

  it('overflow: loop continues to the next bot after target reached (no early break)', async () => {
    h.state.newProgress = 100_000;
    const res = await runBotSacrificeDonations(['p1', 'p2']);
    expect(res.donatedBots).toBe(2);
    expect(h.state.inserts).toHaveLength(2);
  });

  it('overflow: even huge overflow does not touch the surge before settlement (cap applies at settlement)', async () => {
    const completedAt = new Date('2026-12-04T02:10:00Z');
    h.state.round = { id: 'r1', resource_type: 'gold', target: 100_000, progress: 100_000, round_number: 1, completed_at: completedAt };
    h.state.roundCompletedAt = completedAt;
    h.state.newProgress = 1_000_000; // 溢出 900%
    const res = await runBotSacrificeDonations(['p1']);
    expect(res.donatedBots).toBe(1);
    expect(h.state.surgeUpdates).toHaveLength(0);
  });

  it('negative: outside window → no donation at all', async () => {
    vi.setSystemTime(AFTER_WINDOW);
    const res = await runBotSacrificeDonations(['p1']);
    expect(res.donatedBots).toBe(0);
    expect(h.state.inserts).toHaveLength(0);
  });

  it('negative: assets below minimum (99 gold < 目标 100_000 × 1% = 1_000) → skip', async () => {
    h.state.assets = 99;
    const res = await runBotSacrificeDonations(['p1']);
    expect(res.donatedBots).toBe(0);
    expect(h.state.inserts).toHaveLength(0);
  });

  it('negative: donation rate 0 → skip', async () => {
    h.state.settings = { enabled: true, donationRatePercent: 0, windowHours: 1 };
    const res = await runBotSacrificeDonations(['p1']);
    expect(h.state.inserts).toHaveLength(0);
  });

  it('negative: bots disabled → skip', async () => {
    h.state.settings = { enabled: false, donationRatePercent: 1, windowHours: 1 };
    const res = await runBotSacrificeDonations(['p1']);
    expect(h.state.inserts).toHaveLength(0);
  });

  it('negative: no open round → skip', async () => {
    h.state.round = null;
    const res = await runBotSacrificeDonations(['p1']);
    expect(res.donatedBots).toBe(0);
    expect(h.state.inserts).toHaveLength(0);
  });

  it('fish round: consumes market sell orders and scores by rarity', async () => {
    h.state.round = { id: 'r2', resource_type: 'fish', target: 100_000, progress: 0, round_number: 1, completed_at: null };
    h.state.orders = [
      { orderId: 'o1', fishId: 'f1', rarity: 'common', remaining: 1_000, createdAt: new Date() },
    ];
    h.state.orderRemainingAfter = 0;
    h.state.newProgress = 1_000;
    const res = await runBotSacrificeDonations(['p1']);
    expect(res.donatedBots).toBe(1);
    expect(h.state.inserts[0]).toMatchObject({ roundId: 'r2', resourceType: 'fish' });
    // 全服目标 100_000 点 × 1%（此随机源偏移为 0）= 1_000 点 = 1_000 条普通鱼
    expect(h.state.inserts[0].amount).toBe(1_000);
    expect(h.state.inserts[0].inputQuantity).toBe(1_000);
    expect(h.state.cancellations).toHaveLength(1); // 挂单扣空后取消
  });

  it('negative fish round: asset points below target-based minimum (500 < 1000) → skip', async () => {
    h.state.round = { id: 'r2', resource_type: 'fish', target: 100_000, progress: 0, round_number: 1, completed_at: null };
    h.state.orders = [
      { orderId: 'o1', fishId: 'f1', rarity: 'common', remaining: 500, createdAt: new Date() },
    ];
    const res = await runBotSacrificeDonations(['p1']);
    expect(res.donatedBots).toBe(0);
    expect(h.state.inserts).toHaveLength(0);
  });

  it('negative fish round: no market orders (资产不够) → skip', async () => {
    h.state.round = { id: 'r2', resource_type: 'fish', target: 100_000, progress: 0, round_number: 1, completed_at: null };
    h.state.orders = [];
    const res = await runBotSacrificeDonations(['p1']);
    expect(h.state.inserts).toHaveLength(0);
  });

  it('round 2: window starts at max(14:00, surge end) — surge ends 14:34 → window 14:34–15:34', async () => {
    const completedAt = new Date('2026-12-04T02:10:00Z');
    h.state.round = { id: 'r2', resource_type: 'gold', target: 100_000, progress: 0, round_number: 2, completed_at: null };
    h.state.todayRounds = [{ completedAt, effectEndsAt: new Date(completedAt.getTime() + SURGE_BASE_DURATION_MS * 1.1) }];
    h.state.newProgress = 50_000;

    vi.setSystemTime(new Date('2026-12-04T06:10:00Z')); // 14:10 → 涌流尚未结束，第二轮窗口未开始
    // 窗口结束判定只看 end；开始由 jobs 控制。这里验证结束边界：
    vi.setSystemTime(new Date('2026-12-04T07:20:00Z')); // 15:20 → 无顺延本应结束，顺延后仍在窗口内
    const res = await runBotSacrificeDonations(['p1']);
    expect(res.donatedBots).toBe(1);

    h.state.inserts = [];
    vi.setSystemTime(new Date('2026-12-04T07:40:00Z')); // 15:40 → 顺延窗口（15:34 结束）也已结束
    const res2 = await runBotSacrificeDonations(['p1']);
    expect(res2.donatedBots).toBe(0);
    expect(h.state.inserts).toHaveLength(0);
  });

  it('once per round: a bot that already contributed this round never donates again', async () => {
    h.state.existingContribs = [{ id: 'c1' }];
    const res = await runBotSacrificeDonations(['p1']);
    expect(res.donatedBots).toBe(0);
    expect(h.state.inserts).toHaveLength(0);
  });

  it('once per round: second tick after a successful donation does not double-donate', async () => {
    const first = await runBotSacrificeDonations(['p1']);
    expect(first.donatedBots).toBe(1);
    // 模拟首笔贡献已入账（真实 DB 由插入产生）
    h.state.existingContribs = [{ id: 'c1' }];
    const second = await runBotSacrificeDonations(['p1']);
    expect(second.donatedBots).toBe(0);
    expect(h.state.inserts).toHaveLength(1); // 仍只有第一笔
  });

  it('donates immediately at window start — no dispersed slot timing (允许瞬间捐满)', async () => {
    vi.setSystemTime(new Date('2026-12-04T02:00:00Z')); // 窗口起点 10:00，首个 tick 立即捐赠
    const res = await runBotSacrificeDonations(['p1', 'p2']);
    expect(res.donatedBots).toBe(2);
    expect(h.state.inserts).toHaveLength(2);
  });

  it('stacking: completing while another round surge is active adds 4h on top of that surge end', async () => {
    // 另一轮涌流生效至 15:00 北京；本轮 10:55 达标 → 涌流应到 19:00（15:00+4h），
    // 而不是 14:55（10:55+4h，早于现有涌流结束 → 天气毫无反应）
    h.state.todayRounds = [
      { id: 'r0', completedAt: new Date('2026-12-04T02:00:00Z'), effectEndsAt: new Date('2026-12-04T07:00:00Z') },
      { id: 'r1', completedAt: null, effectEndsAt: null },
    ];
    h.state.newProgress = 100_000; // 达标
    const res = await runBotSacrificeDonations(['p1']);
    expect(res.roundCompleted).toBe(true);
    expect(h.state.surgeUpdates[0].effectEndsAt.toISOString()).toBe('2026-12-04T11:00:00.000Z'); // 19:00 北京
    // 负向对照：不叠加（旧行为）会早于现有涌流结束时间
    const unstacked = new Date(WITHIN_WINDOW.getTime() + SURGE_BASE_DURATION_MS);
    expect(unstacked.getTime()).toBeLessThan(new Date('2026-12-04T07:00:00Z').getTime());
  });

  it('stacking: absorbs the admin weather-override surge — +4h on top of override end, override removed', async () => {
    // 后台天气覆盖 09:00 北京开启奥秘涌流（24h 有效 → 次日 09:00 结束）；本轮 10:55 达标
    h.state.overrideRow = { key: 'weatherOverride:all', value: { weatherId: 'arcane_surge', setAt: '2026-12-04T01:00:00.000Z' } };
    h.state.newProgress = 100_000;
    const res = await runBotSacrificeDonations(['p1']);
    expect(res.roundCompleted).toBe(true);
    // 叠加基准 = 覆盖结束 2026-12-05T01:00Z → +4h = 05:00Z（次日北京 13:00）
    expect(h.state.surgeUpdates[0].effectEndsAt.toISOString()).toBe('2026-12-05T05:00:00.000Z');
    // 覆盖被吸收删除，由本轮涌流接管天气与显示
    expect(h.state.deletes).toContain(schema.globalSettings);
    // 负向对照：不吸收覆盖（旧行为）= 10:55+4h = 14:55，早于覆盖结束 → 被覆盖盖住，毫无反应
    const unstacked = WITHIN_WINDOW.getTime() + SURGE_BASE_DURATION_MS;
    expect(unstacked).toBeLessThan(Date.parse('2026-12-05T01:00:00.000Z'));
  });

  it('stacking: override end later than another round surge end → override wins as base', async () => {
    h.state.todayRounds = [
      { id: 'r0', completedAt: new Date('2026-12-04T02:00:00Z'), effectEndsAt: new Date('2026-12-04T07:00:00Z') }, // 15:00 北京
      { id: 'r1', completedAt: null, effectEndsAt: null },
    ];
    h.state.overrideRow = { key: 'weatherOverride:all', value: { weatherId: 'arcane_surge', setAt: '2026-12-04T01:00:00.000Z' } }; // 次日 09:00 结束，更晚
    h.state.newProgress = 100_000;
    await runBotSacrificeDonations(['p1']);
    expect(h.state.surgeUpdates[0].effectEndsAt.toISOString()).toBe('2026-12-05T05:00:00.000Z');
  });

  it('non-surge weather override is not absorbed and does not affect stacking', async () => {
    h.state.overrideRow = { key: 'weatherOverride:all', value: { weatherId: 'rain', setAt: '2026-12-04T01:00:00.000Z' } };
    h.state.newProgress = 100_000;
    await runBotSacrificeDonations(['p1']);
    expect(h.state.surgeUpdates[0].effectEndsAt.getTime()).toBe(WITHIN_WINDOW.getTime() + SURGE_BASE_DURATION_MS);
    expect(h.state.deletes).toHaveLength(0);
  });
});
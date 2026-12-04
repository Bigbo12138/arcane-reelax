import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as schema from '../db/schema.js';

// 脚本化假 DB：真实执行 runBotFragmentShopPurchases 的完整流程
//（概率触发→选品选人→碎片扣款→队列保护→grantGlobalBuff 排队入账）
const h = vi.hoisted(() => ({
  state: {
    products: [] as any[],
    deductOk: true,
    queueRows: [] as Array<{ endsAt: Date }>,
    inserts: [] as any[],
    playerUpdates: [] as any[],
    deletes: [] as any[],
  },
}));

vi.mock('../db/client.js', () => {
  const resolve = (c: any): any => {
    const s = h.state;
    if (c.op === 'select') {
      if (c.table === schema.shopBuffs) return s.products;
      if (c.table === schema.globalBuffs) return s.queueRows;
      return [];
    }
    if (c.op === 'update') {
      if (c.table === schema.players) {
        if (c.returningFields) return s.deductOk ? [{ id: 'p1' }] : [];
        s.playerUpdates.push(c.setValues); // 退款
        return undefined;
      }
      return undefined;
    }
    if (c.op === 'insert') {
      if (c.table === schema.globalBuffs) {
        s.inserts.push(c.insertValues);
        if (c.returningFields) return [{ id: 'gb1', ...c.insertValues }];
      }
      return undefined;
    }
    if (c.op === 'delete') {
      if (c.table === schema.globalBuffs) s.deletes.push(c);
      return undefined;
    }
    return undefined;
  };
  const makeChain = (op: string, table?: any) => {
    const c: any = { op, table };
    c.from = (t: any) => { c.table = t; return c; };
    c.where = () => c;
    c.orderBy = () => c;
    c.set = (v: any) => { c.setValues = v; return c; };
    c.values = (v: any) => { c.insertValues = v; return c; };
    c.returning = (f: any) => { c.returningFields = f ?? {}; return c; };
    c.then = (onFulfilled: any) => Promise.resolve(resolve(c)).then(onFulfilled);
    return c;
  };
  const tx: any = {
    select: () => makeChain('select'),
    insert: (t: any) => makeChain('insert', t),
    update: (t: any) => makeChain('update', t),
    delete: (t: any) => makeChain('delete', t),
  };
  const db: any = {
    select: () => makeChain('select'),
    transaction: async (cb: any) => cb(tx),
  };
  return { db, pool: {} };
});

import {
  runBotFragmentShopPurchases,
  BOT_FRAGMENT_SHOP_MAX_QUEUE_MS,
} from './botFragmentShop.js';

const NOW = new Date('2026-12-04T02:30:00Z');
const XP = { id: 'fragment-xp', name: '万流共鸣', buffCategory: 'experience', bonusBasisPoints: 5000, durationSeconds: 7200, price: 50 };
const GOLD = { id: 'fragment-gold', name: '淘金热潮', buffCategory: 'gold', bonusBasisPoints: 5000, durationSeconds: 7200, price: 100 };
// 第一次抽样 0 < 0.05 触发购买；后续抽样 0 → 选第一款商品、第一名人机
const buyRng = () => 0;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  h.state.products = [XP, GOLD];
  h.state.deductOk = true;
  h.state.queueRows = [];
  h.state.inserts = [];
  h.state.playerUpdates = [];
  h.state.deletes = [];
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('runBotFragmentShopPurchases', () => {
  it('buys fragment-xp for a bot: deducts fragments and queues the global buff', async () => {
    const res = await runBotFragmentShopPurchases(['p1', 'p2'], buyRng);
    expect(res).toEqual({ purchased: 1, productId: 'fragment-xp' });
    expect(h.state.inserts).toHaveLength(1);
    const buff = h.state.inserts[0];
    expect(buff.purchaserId).toBe('p1');
    expect(buff.buffType).toBe('experience');
    expect(buff.bonusBasisPoints).toBe(5000);
    expect(buff.endsAt.getTime()).toBe(NOW.getTime() + 7200_000);
    expect(h.state.playerUpdates).toHaveLength(0); // 无退款
  });

  it('stacks onto an existing queue (2h remaining + 2h purchased = 4h)', async () => {
    h.state.queueRows = [{ endsAt: new Date(NOW.getTime() + 2 * 3600_000) }];
    const res = await runBotFragmentShopPurchases(['p1'], buyRng);
    expect(res.purchased).toBe(1);
    expect(h.state.inserts[0].endsAt.getTime()).toBe(NOW.getTime() + 4 * 3600_000);
    expect(h.state.deletes).toHaveLength(1); // 合并替换旧队列记录
  });

  it('does nothing when the probability draw fails (大多数 tick 不购买)', async () => {
    const res = await runBotFragmentShopPurchases(['p1'], () => 0.99);
    expect(res).toEqual({ purchased: 0 });
    expect(h.state.inserts).toHaveLength(0);
  });

  it('skips bots without enough fragments (碎片不足不购买)', async () => {
    h.state.deductOk = false;
    const res = await runBotFragmentShopPurchases(['p1'], buyRng);
    expect(res).toEqual({ purchased: 0 });
    expect(h.state.inserts).toHaveLength(0);
  });

  it('refunds and skips when the same-type queue already exceeds 24h', async () => {
    h.state.queueRows = [{ endsAt: new Date(NOW.getTime() + BOT_FRAGMENT_SHOP_MAX_QUEUE_MS + 3600_000) }];
    const res = await runBotFragmentShopPurchases(['p1'], buyRng);
    expect(res).toEqual({ purchased: 0 });
    expect(h.state.inserts).toHaveLength(0);
    expect(h.state.playerUpdates).toHaveLength(1); // 退款
  });

  it('still buys at exactly the 24h queue boundary', async () => {
    h.state.queueRows = [{ endsAt: new Date(NOW.getTime() + BOT_FRAGMENT_SHOP_MAX_QUEUE_MS) }];
    const res = await runBotFragmentShopPurchases(['p1'], buyRng);
    expect(res.purchased).toBe(1);
  });

  it('does nothing with an empty bot list or missing products', async () => {
    expect(await runBotFragmentShopPurchases([], buyRng)).toEqual({ purchased: 0 });
    h.state.products = [];
    expect(await runBotFragmentShopPurchases(['p1'], buyRng)).toEqual({ purchased: 0 });
    expect(h.state.inserts).toHaveLength(0);
  });
});
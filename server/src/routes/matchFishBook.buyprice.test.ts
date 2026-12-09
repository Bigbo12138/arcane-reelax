import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import * as schema from '../db/schema.js';

/**
 * 集成守护：验证"出售价低于求购价"时卖单能正常成交、且按【求购价】成交。
 *
 * 历史 bug：resolveFishOrderExecutionPrice 用 maker 时间优先，当卖单先挂、买单后挂时
 * 按卖价成交，买单托管金币(=求购价×数量)不足以覆盖卖家 → 玩家"不能正常购买出售的鱼"。
 * 修复：成交价恒为求购价，并从买方【可用余额】扣款(带余额守卫)后退还买单剩余托管额。
 *
 * 本测试用脚本化假 DB 真实执行 matchFishBook 的撮合流程（而非只看源码）：
 * 假 DB 是只读的（每次返回初始挂单的浅拷贝），matchFishBook 的 for 循环在其
 * 50 次上限处自然终止，trades[0] 即真实首笔成交。断言成交价=求购价、数量正确，
 * 以及撮合确实对买方做了扣款更新、对卖方做了入账更新（而非旧的"手续费返还"逻辑）。
 */
const h = vi.hoisted(() => ({
  state: {
    fishRow: { id: 'f1', rarity: 'rare', sellPrice: 10_000 } as any,
    buys: [] as any[],
    sells: [] as any[],
    // 玩家金币更新：{ player, kind } kind ∈ debit(扣款)/credit(入账)
    goldOps: [] as Array<{ player: string | null; kind: 'debit' | 'credit' }>,
    updates: [] as Array<{ table: any; set: any; where: any }>,
    trades: [] as any[],
    inventory: [] as any[],
  },
}));

// 从 drizzle 条件里提取 id 参数值：处理裸 eq()（顶层 queryChunks 末段）
// 以及 and(...)（id 条件作为内嵌 chunk，递归查找）
function paramId(w: any): string | null {
  if (!w || !Array.isArray(w.queryChunks)) return null;
  for (let i = w.queryChunks.length - 1; i >= 0; i--) {
    const ch = w.queryChunks[i];
    if (!ch || typeof ch !== 'object') continue;
    if (ch.value !== undefined && typeof ch.value === 'string' && ch.value.length > 0) return ch.value;
    if (Array.isArray(ch.queryChunks)) {
      const inner = paramId(ch);
      if (inner) return inner;
    }
  }
  return null;
}
// 判定某玩家金币 update 是扣款还是入账：sql 模板的 queryChunks 数组里含运算符文本
function opSign(v: any): 'debit' | 'credit' {
  try {
    let s: string;
    if (Array.isArray(v?.queryChunks)) s = v.queryChunks.map((x: any) => String(x?.value ?? x)).join('');
    else s = String(v);
    const minus = s.indexOf('-');
    const plus = s.lastIndexOf('+');
    if (minus !== -1 && (plus === -1 || minus < plus)) return 'debit';
    return 'credit';
  } catch {
    return 'credit';
  }
}

vi.mock('../db/client.js', () => {
  let bookSelect = 0; // matchFishBook 内每轮按 [buys, sells] 顺序查询 marketOrders
  const resolve = (c: any): any => {
    const s = h.state;
    if (c.op === 'select') {
      if (c.table === schema.fish) return s.fishRow ? [s.fishRow] : [];
      if (c.table === schema.marketOrders) {
        bookSelect += 1;
        const rows = bookSelect % 2 === 1 ? s.buys : s.sells;
        return rows.map((o: any) => ({ ...o }));
      }
      return [];
    }
    if (c.op === 'update') {
      s.updates.push({ table: c.table, set: c.setValues, where: c.where });
      if (c.table === schema.players && c.setValues?.gold !== undefined) {
        const id = paramId(c.where);
        s.goldOps.push({ player: id, kind: opSign(c.setValues.gold) });
      }
      if (c.table === schema.players && c.returningFields) return [{ id: 'ok' }];
      return undefined;
    }
    if (c.op === 'insert') {
      if (c.table === schema.marketTrades) {
        const row = { ...(c.insertValues ?? {}), id: `t${s.trades.length + 1}` };
        s.trades.push(row);
        return [row];
      }
      if (c.table === schema.playerInventoryFish) {
        s.inventory.push(c.insertValues);
        return [c.insertValues];
      }
      return undefined;
    }
    return undefined;
  };
  const makeChain = (op: string) => {
    const c: any = { op };
    c.from = (t: any) => { c.table = t; return c; };
    c.where = (w: any) => { c.where = w; return c; };
    c.innerJoin = () => c;
    c.orderBy = () => c;
    c.limit = () => c;
    c.set = (v: any) => { c.setValues = v; return c; };
    c.values = (v: any) => { c.insertValues = v; return c; };
    c.returning = (f: any) => { c.returningFields = f ?? {}; return c; };
    c.onConflictDoUpdate = () => c;
    c.then = (onFulfilled: any) => Promise.resolve(resolve(c)).then(onFulfilled);
    return c;
  };
  const tx: any = {
    select: () => makeChain('select'),
    insert: (t: any) => { const c: any = makeChain('insert'); c.table = t; return c; },
    update: (t: any) => { const c: any = makeChain('update'); c.table = t; return c; },
    execute: async () => ({ rows: [] }),
  };
  const db: any = {
    select: () => makeChain('select'),
    insert: (t: any) => { const c: any = makeChain('insert'); c.table = t; return c; },
    update: (t: any) => { const c: any = makeChain('update'); c.table = t; return c; },
    execute: async () => ({ rows: [] }),
    transaction: async (cb: any) => cb(tx),
  };
  return { db, pool: {} };
});

import { matchFishBook } from '../routes/market.js';

beforeEach(() => {
  h.state.fishRow = { id: 'f1', rarity: 'rare', sellPrice: 10_000 };
  h.state.buys = [];
  h.state.sells = [];
  h.state.goldOps = [];
  h.state.updates = [];
  h.state.trades = [];
  h.state.inventory = [];
});

describe('matchFishBook executes a low sell at the buy (ask) price', () => {
  it('sell below ask -> trade executes at the buy price, buyer debited, seller credited', async () => {
    // 求购价 3,500,000 × 2 条（买方余额充足）；出售价 3,000,000 × 2 条（低于求购价）
    h.state.buys = [{
      id: 'buy1', ownerId: 'buyer', side: 'buy', limitUnitPrice: 3_500_000,
      initialQuantity: 2, remainingQuantity: 2, escrowGold: 7_000_000,
      grossFilled: 0, createdAt: new Date('2026-12-01T00:00:00Z'),
    }];
    h.state.sells = [{
      id: 'sell1', ownerId: 'seller', side: 'sell', limitUnitPrice: 3_000_000,
      initialQuantity: 2, remainingQuantity: 2, feeBasisPoints: 500,
      grossFilled: 0, feeCharged: 0, createdAt: new Date('2026-12-02T00:00:00Z'),
    }];

    const trades = await matchFishBook('f1');

    expect(trades.length).toBeGreaterThanOrEqual(1);
    expect(trades[0].unitPrice).toBe(3_500_000); // 按求购价成交，而非卖价 3,000,000
    expect(trades[0].quantity).toBe(2);

    // 买方被扣款（成交价 3.5M×2），卖方被入账（净得）
    expect(h.state.goldOps.some((o) => o.player === 'buyer' && o.kind === 'debit')).toBe(true);
    expect(h.state.goldOps.some((o) => o.player === 'seller' && o.kind === 'credit')).toBe(true);
    // 鱼转移到买方背包
    expect(h.state.inventory.some((inv) => inv.playerId === 'buyer' && inv.fishId === 'f1')).toBe(true);
  });

  it('partial fill still executes at the buy price', async () => {
    // 求购价 3,500,000 × 4 条（托管 14,000,000），卖单只有 2 条
    h.state.buys = [{
      id: 'buy1', ownerId: 'buyer', side: 'buy', limitUnitPrice: 3_500_000,
      initialQuantity: 4, remainingQuantity: 4, escrowGold: 14_000_000,
      grossFilled: 0, createdAt: new Date('2026-12-01T00:00:00Z'),
    }];
    h.state.sells = [{
      id: 'sell1', ownerId: 'seller', side: 'sell', limitUnitPrice: 3_000_000,
      initialQuantity: 2, remainingQuantity: 2, feeBasisPoints: 500,
      grossFilled: 0, feeCharged: 0, createdAt: new Date('2026-12-02T00:00:00Z'),
    }];

    const trades = await matchFishBook('f1');

    expect(trades.length).toBeGreaterThanOrEqual(1);
    expect(trades[0].unitPrice).toBe(3_500_000);
    expect(trades[0].quantity).toBe(2); // 部分成交
    expect(h.state.goldOps.some((o) => o.player === 'buyer' && o.kind === 'debit')).toBe(true);
    expect(h.state.goldOps.some((o) => o.player === 'seller' && o.kind === 'credit')).toBe(true);
  });

  it('negative control: reverting pricing to sell price would change the execution price — guard catches regression', async () => {
    const { resolveFishOrderExecutionPrice } = await import('../services/officialFishBuyback.js');
    const earlySell = new Date('2026-12-01T00:00:00Z');
    const lateBuy = new Date('2026-12-02T00:00:00Z');
    // 旧逻辑（sell 早于 buy → 卖价 3.0M）已被替换为恒按求购价 3.5M
    expect(resolveFishOrderExecutionPrice({
      buyPrice: 3_500_000, sellPrice: 3_000_000,
      buyCreatedAt: lateBuy, sellCreatedAt: earlySell,
    })).toBe(3_500_000);
  });
});

// 守护：确保 matchFishBook 走"从买方余额扣款 + 退还剩余托管"，而非旧的"手续费返还"逻辑
describe('matchFishBook wiring (source guard)', () => {
  it('debits the buyer from available balance with a balance guard, not the old buyRefund path', () => {
    const src = readFileSync(fileURLToPath(new URL('./market.ts', import.meta.url)), 'utf8');
    const start = src.indexOf('export async function matchFishBook');
    const end = src.indexOf('export async function sweepOfficialFishBuyback');
    const section = src.slice(start, end);
    expect(section).toContain('returning({ id: schema.players.id })');
    expect(section).toContain('if (!debitBuyer) break;');
    expect(section).toContain('escrowRefund');
    // 旧的"按委托价-成交价返还"逻辑必须已移除
    expect(section).not.toContain('buyRefund');
  });
});


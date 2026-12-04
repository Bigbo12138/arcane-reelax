import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as schema from '../db/schema.js';

const h = vi.hoisted(() => ({
  state: {
    rows: [] as Array<{ key: string; value: unknown }>,
    inserts: [] as Array<{ key: string; value: any }>,
  },
}));

vi.mock('../db/client.js', () => {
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
    if (c.op === 'select') {
      const params = paramsOf(c.whereExpr);
      return h.state.rows.filter((row) => !params.length || row.key === params[0]);
    }
    if (c.op === 'insert') {
      h.state.inserts.push({ key: c.insertValues.key, value: c.insertValues.value });
      // 模拟 upsert：写回 rows 供后续读取
      const existing = h.state.rows.find((r) => r.key === c.insertValues.key);
      if (existing) existing.value = c.insertValues.value;
      else h.state.rows.push({ key: c.insertValues.key, value: c.insertValues.value });
      return undefined;
    }
    return undefined;
  };
  const makeChain = (op: string) => {
    const c: any = { op };
    c.from = () => c;
    c.where = (expr: any) => { c.whereExpr = expr; return c; };
    c.values = (v: any) => { c.insertValues = v; return c; };
    c.onConflictDoUpdate = () => c;
    c.then = (onFulfilled: any) => Promise.resolve(resolve(c)).then(onFulfilled);
    return c;
  };
  const db: any = { select: () => makeChain('select'), insert: () => makeChain('insert') };
  return { db, pool: {} };
});

import { sanitizeVoucherCounts, loadFishVouchers, addFishVouchers, consumeFishVoucher, fishVouchersKey } from './fishVouchers.js';
import { db as fakeDb } from '../db/client.js';

beforeEach(() => {
  h.state.rows = [];
  h.state.inserts = [];
});

describe('sanitizeVoucherCounts', () => {
  it('keeps only positive integer counts', () => {
    expect(sanitizeVoucherCounts({ arcane: 2, common: 0, fine: -3, rare: 1.9, bogus: 'x' })).toEqual({ arcane: 2, rare: 1 });
  });
  it('non-object → empty', () => {
    expect(sanitizeVoucherCounts(null)).toEqual({});
    expect(sanitizeVoucherCounts(undefined)).toEqual({});
  });
});

describe('voucher storage', () => {
  it('key is permanent (not week-scoped)', () => {
    expect(fishVouchersKey('p1')).toBe('fish-vouchers:p1');
  });

  it('add accumulates across rarities', async () => {
    await addFishVouchers(fakeDb, 'p1', 'arcane', 1);
    await addFishVouchers(fakeDb, 'p1', 'arcane', 2);
    await addFishVouchers(fakeDb, 'p1', 'common', 5);
    expect(await loadFishVouchers(fakeDb, 'p1')).toEqual({ arcane: 3, common: 5 });
  });

  it('consume decrements one voucher and removes the rarity at zero', async () => {
    await addFishVouchers(fakeDb, 'p1', 'arcane', 1);
    expect(await consumeFishVoucher(fakeDb, 'p1', 'arcane')).toBe(true);
    expect(await loadFishVouchers(fakeDb, 'p1')).toEqual({});
  });

  it('consume fails when no voucher of that rarity (不扣次数前提：券不足)', async () => {
    await addFishVouchers(fakeDb, 'p1', 'common', 3);
    expect(await consumeFishVoucher(fakeDb, 'p1', 'arcane')).toBe(false);
    expect(await loadFishVouchers(fakeDb, 'p1')).toEqual({ common: 3 });
  });
});
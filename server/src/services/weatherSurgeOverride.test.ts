import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as schema from '../db/schema.js';

// 测试时钟偏移可控：验证覆盖结束时间换算到测试时钟口径（setAt + 24h + offset）
const h = vi.hoisted(() => ({ offsetMs: 0 }));
vi.mock('./testClock.js', () => ({
  serverNow: () => new Date(Date.now() + h.offsetMs),
  getTestClockOffsetMs: () => h.offsetMs,
}));

import { consumeArcaneSurgeOverride } from './weather.js';

// 假 conn：select 返回脚本化行，delete 记录被删的表
function makeConn(rows: any[]) {
  const deletes: any[] = [];
  const conn = {
    select: () => ({ from: () => ({ where: () => Promise.resolve(rows) }) }),
    delete: (t: any) => ({ where: () => { deletes.push(t); return Promise.resolve(); } }),
  };
  return { conn, deletes };
}

const NOW = new Date('2026-12-04T02:55:00Z'); // 北京 10:55
const overrideRow = (value: any) => ({ key: 'weatherOverride:all', value });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  h.offsetMs = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

describe('consumeArcaneSurgeOverride', () => {
  it('active arcane-surge override: returns setAt+24h and deletes the override (absorbed)', async () => {
    const setAt = '2026-12-04T01:00:00.000Z'; // 北京 09:00 开启
    const { conn, deletes } = makeConn([overrideRow({ weatherId: 'arcane_surge', setAt })]);
    const end = await consumeArcaneSurgeOverride(conn);
    expect(end?.toISOString()).toBe('2026-12-05T01:00:00.000Z'); // 次日北京 09:00
    expect(deletes).toEqual([schema.globalSettings]);
  });

  it('converts the override end to the test-clock basis (+offset)', async () => {
    h.offsetMs = 2 * 3600_000; // 测试时间领先真实 2h
    const setAt = '2026-12-04T01:00:00.000Z';
    const { conn } = makeConn([overrideRow({ weatherId: 'arcane_surge', setAt })]);
    const end = await consumeArcaneSurgeOverride(conn);
    expect(end?.toISOString()).toBe('2026-12-05T03:00:00.000Z'); // setAt+24h+2h
  });

  it('non-surge override (e.g. rain) is left alone', async () => {
    const { conn, deletes } = makeConn([overrideRow({ weatherId: 'rain', setAt: NOW.toISOString() })]);
    expect(await consumeArcaneSurgeOverride(conn)).toBeNull();
    expect(deletes).toHaveLength(0);
  });

  it('expired override (>24h) is not absorbed', async () => {
    const setAt = new Date(NOW.getTime() - 25 * 3600_000).toISOString();
    const { conn, deletes } = makeConn([overrideRow({ weatherId: 'arcane_surge', setAt })]);
    expect(await consumeArcaneSurgeOverride(conn)).toBeNull();
    expect(deletes).toHaveLength(0);
  });

  it('no override row → null', async () => {
    const { conn, deletes } = makeConn([]);
    expect(await consumeArcaneSurgeOverride(conn)).toBeNull();
    expect(deletes).toHaveLength(0);
  });

  it('missing setAt falls back to now (end ≈ now+24h) and still absorbs', async () => {
    const { conn, deletes } = makeConn([overrideRow({ weatherId: 'arcane_surge' })]);
    const end = await consumeArcaneSurgeOverride(conn);
    expect(end?.getTime()).toBe(NOW.getTime() + 24 * 3600_000);
    expect(deletes).toEqual([schema.globalSettings]);
  });
});
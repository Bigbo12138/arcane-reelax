import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import * as schema from '../db/schema.js';
import { broadcastRareCatchTx } from './rareCatchBroadcast.js';

// 假 tx：捕获 globalNotifications 插入，验证真人/人机共用的珍稀播报逻辑
function makeTx() {
  const inserts: any[] = [];
  const tx: any = {
    insert: (table: any) => ({
      values: (v: any) => {
        if (table === schema.globalNotifications) inserts.push(v);
        return Promise.resolve();
      },
    }),
  };
  return { tx, inserts };
}

const CAUGHT_AT = '2026-12-05T02:00:00.000Z';

describe('broadcastRareCatchTx (真人结算与人机 tick 共用)', () => {
  it('arcane catch broadcasts rare_catch for 60s', async () => {
    const { tx, inserts } = makeTx();
    await broadcastRareCatchTx(tx, 'bot-1', [
      { kind: 'fish', fishId: 'f_arcane', rarity: 'arcane', quantity: 2, caughtAt: CAUGHT_AT },
    ]);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({ kind: 'rare_catch', playerId: 'bot-1', fishId: 'f_arcane', quantity: 2 });
    expect(inserts[0].startsAt.toISOString()).toBe(CAUGHT_AT);
    expect(inserts[0].endsAt.getTime() - inserts[0].startsAt.getTime()).toBe(60_000);
  });

  it('exotic catch broadcasts rare_catch for 30s', async () => {
    const { tx, inserts } = makeTx();
    await broadcastRareCatchTx(tx, 'bot-1', [
      { kind: 'fish', fishId: 'f_exotic', rarity: 'exotic', quantity: 1, caughtAt: CAUGHT_AT },
    ]);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].kind).toBe('rare_catch');
    expect(inserts[0].endsAt.getTime() - inserts[0].startsAt.getTime()).toBe(30_000);
  });

  it('bot-style results (caughtAt ISO string, quantity from roll) broadcast identically to player results', async () => {
    const { tx, inserts } = makeTx();
    // 人机 tick 的 results 形状：caughtAt 为 ISO 字符串
    await broadcastRareCatchTx(tx, 'bot-7', [
      { kind: 'fish', fishId: 'f_common', rarity: 'common', quantity: 30, caughtAt: CAUGHT_AT },
      { kind: 'fish', fishId: 'f_arcane', rarity: 'arcane', quantity: 5, caughtAt: CAUGHT_AT },
    ]);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({ playerId: 'bot-7', fishId: 'f_arcane', quantity: 5 });
  });

  it('broadcasts only the first rare catch per settlement batch', async () => {
    const { tx, inserts } = makeTx();
    await broadcastRareCatchTx(tx, 'p1', [
      { kind: 'fish', fishId: 'f_exotic_1', rarity: 'exotic', quantity: 1, caughtAt: CAUGHT_AT },
      { kind: 'fish', fishId: 'f_arcane_2', rarity: 'arcane', quantity: 1, caughtAt: CAUGHT_AT },
    ]);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].fishId).toBe('f_exotic_1');
  });

  it('no rare catch → no notification (common/relic only)', async () => {
    const { tx, inserts } = makeTx();
    await broadcastRareCatchTx(tx, 'bot-1', [
      { kind: 'fish', fishId: 'f_common', rarity: 'common', quantity: 10, caughtAt: CAUGHT_AT },
      { kind: 'relic', fishId: null, rarity: 'common', quantity: 0, relics: 8, caughtAt: CAUGHT_AT },
    ]);
    expect(inserts).toHaveLength(0);
  });

  it('non-fish kind with exotic rarity is ignored', async () => {
    const { tx, inserts } = makeTx();
    await broadcastRareCatchTx(tx, 'bot-1', [
      { kind: 'relic', fishId: 'f_arcane', rarity: 'arcane', quantity: 1, caughtAt: CAUGHT_AT },
    ]);
    expect(inserts).toHaveLength(0);
  });

  it('gift boxes aggregate into one arcane_surge_gift_box notification', async () => {
    const { tx, inserts } = makeTx();
    await broadcastRareCatchTx(tx, 'p1', [
      { kind: 'fish', fishId: 'f1', rarity: 'common', giftBoxCount: 2, caughtAt: CAUGHT_AT },
      { kind: 'fish', fishId: 'f2', rarity: 'rare', giftBoxCount: 3, caughtAt: CAUGHT_AT },
    ]);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({ kind: 'arcane_surge_gift_box', fishId: null, quantity: 5 });
    expect(inserts[0].endsAt.getTime() - inserts[0].startsAt.getTime()).toBe(60_000);
  });

  it('接线守护：人机钓鱼 tick 的事务内必须调用共享播报（无本地 DB，静态断言防误删）', () => {
    const src = readFileSync(new URL('./botSimulation.ts', import.meta.url), 'utf8');
    expect(src).toContain("import { broadcastRareCatchTx } from './rareCatchBroadcast.js';");
    expect(src).toContain('await broadcastRareCatchTx(tx, info.playerId, results);');
    // 真人结算路径同样复用该服务
    const fishingSrc = readFileSync(new URL('../routes/fishing.ts', import.meta.url), 'utf8');
    expect(fishingSrc).toContain("import { broadcastRareCatchTx } from '../services/rareCatchBroadcast.js';");
    expect(fishingSrc).toContain('await broadcastRareCatchTx(tx, playerId, results);');
  });
});
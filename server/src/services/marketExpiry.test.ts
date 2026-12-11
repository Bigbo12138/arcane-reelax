import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as expiry from './marketExpiry.js';

// 市场/交换超时下架守护（源码级接线 + 导出面），防「定义了没调用」与「回到只在列表接口里全表扫」。
// 资产退还需要真实 DB，这里只守护接线与筛选口径；真实退款由 closeMarketOrder / 交换单退仓事务保证。

describe('到期清扫导出面', () => {
  it('鱼单 / 交换单 / 三类合并清扫都已导出', () => {
    expect(typeof (expiry as any).settleExpiredFishOrders).toBe('function');
    expect(typeof (expiry as any).settleExpiredBarterOffers).toBe('function');
    expect(typeof (expiry as any).sweepExpiredMarketOrders).toBe('function');
  });
});

describe('到期清扫接线（源码级）', () => {
  const expirySrc = readFileSync(new URL('./marketExpiry.ts', import.meta.url), 'utf8');
  const jobs = readFileSync(new URL('./jobs.ts', import.meta.url), 'utf8');
  const marketRoute = readFileSync(new URL('../routes/market.ts', import.meta.url), 'utf8');
  const lifecycle = readFileSync(new URL('./marketOrderLifecycle.ts', import.meta.url), 'utf8');

  it('三类到期都复用了既有资产处理：鱼单走 closeMarketOrder，装备走 settleExpiredGearOrders', () => {
    expect(expirySrc).toContain("import { closeMarketOrder, settleExpiredGearOrders } from './marketOrderLifecycle.js'");
    expect(expirySrc).toContain('await closeMarketOrder(row.id, { status: \'expired\' })');
    expect(expirySrc).toContain('result.gear = await settleExpiredGearOrders()');
    // 鱼卖单退鱼是 closeMarketOrder 既有逻辑，这里不能另写一份扣减
    expect(lifecycle).toContain('schema.playerInventoryFish.quantity} + ${order.remainingQuantity}');
  });

  it('鱼单只筛 7 天到期且仍有剩余的活跃单，单轮限量（不全表扫）', () => {
    expect(expirySrc).toContain('eq(schema.marketOrders.assetType, \'fish\')');
    expect(expirySrc).toContain('lte(schema.marketOrders.expiresAt, new Date())');
    expect(expirySrc).toContain('sql`${schema.marketOrders.remainingQuantity} > 0`');
    expect(expirySrc).toContain('.limit(limit)');
  });

  it('交换单到期：行级 FOR UPDATE 复核后把未成交付出鱼退回挂单人', () => {
    expect(expirySrc).toContain('.for(\'update\')');
    expect(expirySrc).toContain("if (item.kind !== 'offer' || left <= 0) continue");
    expect(expirySrc).toContain('playerId: order.ownerId, fishId: item.fishId, quantity: left');
    expect(expirySrc).toContain("set({ status: 'expired', updatedAt: new Date() })");
  });

  it('tick 已接线：既有的 30 秒定时任务里调用合并清扫（不新增定时器）', () => {
    expect(jobs).toContain("import { sweepExpiredMarketOrders } from './marketExpiry.js'");
    expect(jobs).toContain('const marketExpiryTick = async () => {');
    // 必须是真实调用（不在注释里）：整行以 try { 开头，且不能是被注释掉的代码
    expect(jobs).toMatch(/^\s*try \{ await sweepExpiredMarketOrders\(\); \} catch/m);
    expect(jobs).not.toMatch(/^\s*\/\/.*sweepExpiredMarketOrders/m);
    // 原有 30s 周期不变
    expect((jobs.match(/setInterval\(/g) ?? []).length).toBeGreaterThan(0);
    expect(jobs).toContain('setInterval(marketExpiryTick, 30 * 1000)');
  });

  it('列表接口不再做全表到期结算（改由 tick 清扫），盘口查询只结算该鱼', () => {
    expect(marketRoute).not.toContain('async function settleExpiredBarterOrders');
    expect(marketRoute).toContain('await settleExpiredFishOrders({ fishId })');
    expect(marketRoute).toContain("import { settleExpiredFishOrders } from '../services/marketExpiry.js'");
  });
});

import { eq } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';

/**
 * 稀有度鱼兑换券：签到发放，永久保留直到用完（不随周赛商店每周清零）。
 * 在周赛专精商店勾选「使用兑换券」后，免周赛积分、不扣每周兑换次数，消耗 1 张券换取对应稀有度的专精进度。
 * 存储于 globalSettings('fish-vouchers:<playerId>') = { [rarity]: count }。
 */
export function fishVouchersKey(playerId: string): string {
  return `fish-vouchers:${playerId}`;
}

export function sanitizeVoucherCounts(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [rarity, count] of Object.entries(raw as Record<string, unknown>)) {
    const n = Math.floor(Number(count));
    if (Number.isFinite(n) && n > 0) out[rarity] = n;
  }
  return out;
}

export async function loadFishVouchers(conn: any, playerId: string): Promise<Record<string, number>> {
  const row = (await conn.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, fishVouchersKey(playerId))))[0];
  return sanitizeVoucherCounts(row?.value);
}

export async function addFishVouchers(conn: any, playerId: string, rarity: string, quantity: number): Promise<Record<string, number>> {
  const qty = Math.max(0, Math.floor(Number(quantity) || 0));
  const current = await loadFishVouchers(conn, playerId);
  if (qty > 0) current[rarity] = (current[rarity] ?? 0) + qty;
  await conn.insert(schema.globalSettings).values({ key: fishVouchersKey(playerId), value: current })
    .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: current, updatedAt: new Date() } });
  return current;
}

/** 消耗 1 张指定稀有度券；不足返回 false。调用方应在玩家锁事务内执行。 */
export async function consumeFishVoucher(conn: any, playerId: string, rarity: string): Promise<boolean> {
  const current = await loadFishVouchers(conn, playerId);
  if ((current[rarity] ?? 0) <= 0) return false;
  current[rarity] -= 1;
  if (current[rarity] <= 0) delete current[rarity];
  await conn.insert(schema.globalSettings).values({ key: fishVouchersKey(playerId), value: current })
    .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: current, updatedAt: new Date() } });
  return true;
}
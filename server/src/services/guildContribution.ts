import { and, eq, sql } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import { serverNow } from './testClock.js';

/**
 * 公会贡献（税收 + 捐赠 + 钓鱼）。
 * 历史 bug：公会税从未征收（fishing 结算 guildTax 恒 0）、totalTaxContributed 无任何累加来源、
 * weeklyContribution 硬编码 0 → 公会页「本周贡献 / 累计贡献」全员显示 0。
 * 本服务统一：税额计算、周界（中国时区周一，与周赛商店同口径）、金库/成员入账、显示口径。
 * 周统计采用写入时惰性滚动（week_key 比对），不新增任何定时任务。
 * 钓鱼贡献与公会经验同口径（+1/竿，公会加成生态 +2），无条件入账——税率未开启也累计。
 */

/** 钓鱼直接金币应纳税额：税率钳制 0~50（与会长设置上限一致），向下取整。 */
export function computeGuildTax(gold: number, taxRatePercent: number): number {
  const g = Math.floor(Number(gold));
  if (!Number.isFinite(g) || g <= 0) return 0;
  const rate = Math.min(50, Math.max(0, Math.floor(Number(taxRatePercent ?? 0))));
  if (!Number.isFinite(rate) || rate <= 0) return 0;
  return Math.floor((g * rate) / 100);
}

/** 当前贡献周键：中国时区周一的 YYYY-MM-DD（与 weeklyShopWindow 的周界一致）。 */
export function contributionWeekKey(now: Date = serverNow()): string {
  const china = new Date(now.getTime() + 8 * 3600_000);
  const day = (china.getUTCDay() + 6) % 7;
  const monday = new Date(Date.UTC(china.getUTCFullYear(), china.getUTCMonth(), china.getUTCDate() - day));
  return monday.toISOString().slice(0, 10);
}

/**
 * 税收入账（须在结算事务内调用）：公会金库 +tax，成员累计税收 +tax，周税收按 week_key 惰性滚动。
 * 不写 guild_activities：结算频率高（每次同步一笔），逐笔流水会撑爆动态表；金库余额实时可见。
 */
export async function creditGuildTaxTx(
  tx: any,
  playerId: string,
  guildId: string,
  tax: number,
  now: Date = serverNow(),
): Promise<void> {
  const amount = Math.floor(Number(tax));
  if (!Number.isFinite(amount) || amount <= 0) return;
  const wk = contributionWeekKey(now);
  await tx.update(schema.guilds)
    .set({ treasuryGold: sql`${schema.guilds.treasuryGold} + ${amount}` })
    .where(eq(schema.guilds.id, guildId));
  await tx.update(schema.guildMembers)
    .set({
      totalTaxContributed: sql`${schema.guildMembers.totalTaxContributed} + ${amount}`,
      weekKey: wk,
      weeklyTaxContributed: sql`CASE WHEN ${schema.guildMembers.weekKey} = ${wk} THEN ${schema.guildMembers.weeklyTaxContributed} + ${amount} ELSE ${amount} END`,
      weeklyDonatedGold: sql`CASE WHEN ${schema.guildMembers.weekKey} = ${wk} THEN ${schema.guildMembers.weeklyDonatedGold} ELSE 0 END`,
      weeklyFishingContributed: sql`CASE WHEN ${schema.guildMembers.weekKey} = ${wk} THEN ${schema.guildMembers.weeklyFishingContributed} ELSE 0 END`,
    })
    .where(and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.playerId, playerId)));
}

/** 捐赠周累加（须在捐赠事务内调用，与 totalDonatedGold 累加同事务）：周捐赠按 week_key 惰性滚动。 */
export async function addWeeklyDonationTx(
  tx: any,
  playerId: string,
  gold: number,
  now: Date = serverNow(),
): Promise<void> {
  const amount = Math.floor(Number(gold));
  if (!Number.isFinite(amount) || amount <= 0) return;
  const wk = contributionWeekKey(now);
  await tx.update(schema.guildMembers)
    .set({
      weekKey: wk,
      weeklyDonatedGold: sql`CASE WHEN ${schema.guildMembers.weekKey} = ${wk} THEN ${schema.guildMembers.weeklyDonatedGold} + ${amount} ELSE ${amount} END`,
      weeklyTaxContributed: sql`CASE WHEN ${schema.guildMembers.weekKey} = ${wk} THEN ${schema.guildMembers.weeklyTaxContributed} ELSE 0 END`,
      weeklyFishingContributed: sql`CASE WHEN ${schema.guildMembers.weekKey} = ${wk} THEN ${schema.guildMembers.weeklyFishingContributed} ELSE 0 END`,
    })
    .where(eq(schema.guildMembers.playerId, playerId));
}

/**
 * 钓鱼贡献入账（须在结算事务内调用）：与公会经验同口径（+1/竿，加成生态 +2），无条件累计——税率未开启也入账。
 * 不动金库（钓鱼贡献不是钱）、不写 guild_activities（结算频率高）。
 */
export async function addFishingContributionTx(
  tx: any,
  playerId: string,
  guildId: string,
  contribution: number,
  now: Date = serverNow(),
): Promise<void> {
  const amount = Math.floor(Number(contribution));
  if (!Number.isFinite(amount) || amount <= 0) return;
  const wk = contributionWeekKey(now);
  await tx.update(schema.guildMembers)
    .set({
      totalFishingContributed: sql`${schema.guildMembers.totalFishingContributed} + ${amount}`,
      weekKey: wk,
      weeklyFishingContributed: sql`CASE WHEN ${schema.guildMembers.weekKey} = ${wk} THEN ${schema.guildMembers.weeklyFishingContributed} + ${amount} ELSE ${amount} END`,
      weeklyTaxContributed: sql`CASE WHEN ${schema.guildMembers.weekKey} = ${wk} THEN ${schema.guildMembers.weeklyTaxContributed} ELSE 0 END`,
      weeklyDonatedGold: sql`CASE WHEN ${schema.guildMembers.weekKey} = ${wk} THEN ${schema.guildMembers.weeklyDonatedGold} ELSE 0 END`,
    })
    .where(and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.playerId, playerId)));
}

export interface ContributionMemberRow {
  totalDonatedGold?: number | string | null;
  totalTaxContributed?: number | string | null;
  totalFishingContributed?: number | string | null;
  weeklyTaxContributed?: number | string | null;
  weeklyDonatedGold?: number | string | null;
  weeklyFishingContributed?: number | string | null;
  weekKey?: string | null;
}

/** 显示口径：累计贡献 = 累计税收 + 累计存入 + 累计钓鱼；本周贡献 = 本周税收 + 本周存入 + 本周钓鱼（跨周未写入则视为 0）。 */
export function memberContributionView(m: ContributionMemberRow, weekKey: string = contributionWeekKey()): {
  weeklyContribution: number;
  lifetimeContribution: number;
} {
  const donated = Number(m.totalDonatedGold ?? 0);
  const tax = Number(m.totalTaxContributed ?? 0);
  const fishing = Number(m.totalFishingContributed ?? 0);
  const inWeek = (m.weekKey ?? '') === weekKey;
  const weekly = inWeek
    ? Number(m.weeklyTaxContributed ?? 0) + Number(m.weeklyDonatedGold ?? 0) + Number(m.weeklyFishingContributed ?? 0)
    : 0;
  return { weeklyContribution: weekly, lifetimeContribution: donated + tax + fishing };
}
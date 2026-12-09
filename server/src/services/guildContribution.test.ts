import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  computeGuildTax,
  contributionWeekKey,
  memberContributionView,
  creditGuildTaxTx,
  addWeeklyDonationTx,
  addFishingContributionTx,
} from './guildContribution.js';

// 历史 bug（公会贡献全员显示 0）：公会税从未征收（结算 guildTax 恒 0）、
// totalTaxContributed 无累加来源、weeklyContribution 硬编码 0。
// 本测试守护：税额计算 / 周界 / 入账 / 显示口径 / 三条征税路径接线。

describe('computeGuildTax（仅钓鱼直接金币，税率 0~50 钳制，向下取整）', () => {
  it('税率为 0 或未设置时不征税', () => {
    expect(computeGuildTax(100000, 0)).toBe(0);
    expect(computeGuildTax(100000, NaN)).toBe(0);
    expect(computeGuildTax(100000, undefined as any)).toBe(0);
  });
  it('按百分比向下取整', () => {
    expect(computeGuildTax(1000, 5)).toBe(50);
    expect(computeGuildTax(999, 5)).toBe(49);
    expect(computeGuildTax(1, 50)).toBe(0);
  });
  it('税率钳制到 50，负数金币不征', () => {
    expect(computeGuildTax(1000, 99)).toBe(500);
    expect(computeGuildTax(1000, -5)).toBe(0);
    expect(computeGuildTax(-1000, 10)).toBe(0);
    expect(computeGuildTax(0, 10)).toBe(0);
  });
});

describe('contributionWeekKey（中国时区周一，与周赛商店同口径）', () => {
  it('周日深夜与周一凌晨分属不同周', () => {
    // 2026-12-06 是周日；北京 23:59 = UTC 15:59
    const sunday = new Date('2026-12-06T15:59:00Z');
    // 北京 2026-12-07 周一 00:01 = UTC 2026-12-06 16:01
    const monday = new Date('2026-12-06T16:01:00Z');
    expect(contributionWeekKey(sunday)).toBe('2026-11-30');
    expect(contributionWeekKey(monday)).toBe('2026-12-07');
  });
  it('同一周内任意一天键相同', () => {
    expect(contributionWeekKey(new Date('2026-12-07T02:00:00Z'))).toBe('2026-12-07');
    expect(contributionWeekKey(new Date('2026-12-12T18:00:00Z'))).toBe('2026-12-07');
  });
});

describe('memberContributionView（累计=税+存入；本周=本周税+本周存入，跨周归零）', () => {
  const wk = '2026-12-07';
  it('本周内有税收与捐赠', () => {
    const v = memberContributionView({
      totalDonatedGold: 5000, totalTaxContributed: 300,
      weeklyTaxContributed: 120, weeklyDonatedGold: 2000, weekKey: wk,
    }, wk);
    expect(v).toEqual({ weeklyContribution: 2120, lifetimeContribution: 5300 });
  });
  it('week_key 是旧周 → 本周贡献为 0，累计不受影响', () => {
    const v = memberContributionView({
      totalDonatedGold: 5000, totalTaxContributed: 300,
      weeklyTaxContributed: 120, weeklyDonatedGold: 2000, weekKey: '2026-11-30',
    }, wk);
    expect(v).toEqual({ weeklyContribution: 0, lifetimeContribution: 5300 });
  });
  it('空字段安全（旧数据/未写入）', () => {
    expect(memberContributionView({}, wk)).toEqual({ weeklyContribution: 0, lifetimeContribution: 0 });
  });
  it('钓鱼贡献纳入本周与累计口径', () => {
    const v = memberContributionView({
      totalDonatedGold: 5000, totalTaxContributed: 300, totalFishingContributed: 42,
      weeklyTaxContributed: 120, weeklyDonatedGold: 2000, weeklyFishingContributed: 15, weekKey: wk,
    }, wk);
    expect(v).toEqual({ weeklyContribution: 2135, lifetimeContribution: 5342 });
  });
  it('week_key 是旧周 → 钓鱼本周贡献同样归零', () => {
    const v = memberContributionView({
      totalFishingContributed: 42,
      weeklyFishingContributed: 15, weekKey: '2026-11-30',
    }, wk);
    expect(v).toEqual({ weeklyContribution: 0, lifetimeContribution: 42 });
  });
});

function fakeTx() {
  const calls: Array<{ table: any; set: any; where: any }> = [];
  const tx = {
    update(table: any) {
      const rec: any = { table, set: null, where: null };
      calls.push(rec);
      return {
        set(set: any) { rec.set = set; return this; },
        where(where: any) { rec.where = where; return Promise.resolve([]); },
      };
    },
    insert() { throw new Error('税收/捐赠入账不得写 guild_activities（结算频率高会撑爆动态表）'); },
  };
  return { tx, calls };
}

describe('creditGuildTaxTx / addWeeklyDonationTx（事务内入账）', () => {
  const now = new Date('2026-12-08T02:00:00Z'); // 北京周二，周键 2026-12-07
  it('税收：金库 +tax，成员累计税收 +tax，周字段惰性滚动', async () => {
    const { tx, calls } = fakeTx();
    await creditGuildTaxTx(tx, 'p1', 'g1', 50, now);
    expect(calls.length).toBe(2);
    expect(calls[0].set.treasuryGold).toBeTruthy();
    const memberSet = calls[1].set;
    expect(memberSet.weekKey).toBe('2026-12-07');
    expect(memberSet.totalTaxContributed).toBeTruthy();
    expect(memberSet.weeklyTaxContributed).toBeTruthy();
    expect(memberSet.weeklyDonatedGold).toBeTruthy();
  });
  it('税额 <= 0 时不产生任何写入', async () => {
    const { tx, calls } = fakeTx();
    await creditGuildTaxTx(tx, 'p1', 'g1', 0, now);
    await addWeeklyDonationTx(tx, 'p1', -5, now);
    expect(calls.length).toBe(0);
  });
  it('捐赠：周捐赠累加且周键滚动', async () => {
    const { tx, calls } = fakeTx();
    await addWeeklyDonationTx(tx, 'p1', 8000, now);
    expect(calls.length).toBe(1);
    expect(calls[0].set.weekKey).toBe('2026-12-07');
    expect(calls[0].set.weeklyDonatedGold).toBeTruthy();
  });
});

describe('addFishingContributionTx（钓鱼贡献无条件入账，与公会经验同口径）', () => {
  const now = new Date('2026-12-08T02:00:00Z'); // 北京周二，周键 2026-12-07
  it('成员累计/本周钓鱼贡献入账，周键滚动，不动金库', async () => {
    const { tx, calls } = fakeTx();
    await addFishingContributionTx(tx, 'p1', 'g1', 7, now);
    expect(calls.length).toBe(1); // 只写 guild_members，不写 guilds（钓鱼贡献不是钱）
    expect(calls[0].table).toBeTruthy();
    expect(calls[0].set.weekKey).toBe('2026-12-07');
    expect(calls[0].set.totalFishingContributed).toBeTruthy();
    expect(calls[0].set.weeklyFishingContributed).toBeTruthy();
    expect(calls[0].set.weeklyTaxContributed).toBeTruthy(); // 滚动时 companion 归零
    expect(calls[0].set.weeklyDonatedGold).toBeTruthy();
    expect(calls[0].set.treasuryGold).toBeUndefined();
  });
  it('贡献 <= 0 时不产生任何写入', async () => {
    const { tx, calls } = fakeTx();
    await addFishingContributionTx(tx, 'p1', 'g1', 0, now);
    await addFishingContributionTx(tx, 'p1', 'g1', -3, now);
    await addFishingContributionTx(tx, 'p1', 'g1', NaN, now);
    expect(calls.length).toBe(0);
  });
});

describe('接线守护（三条征税路径 + 显示口径，源码级）', () => {
  const fishing = readFileSync(new URL('../routes/fishing.ts', import.meta.url), 'utf8');
  const bots = readFileSync(new URL('./botSimulation.ts', import.meta.url), 'utf8');
  const social = readFileSync(new URL('../routes/social.ts', import.meta.url), 'utf8');
  const service = readFileSync(new URL('./guildContribution.ts', import.meta.url), 'utf8');

  it('钓鱼在线与离线结算都计算并上缴公会税', () => {
    expect((fishing.match(/guildTax = computeGuildTax\(gold, Number\(liveCtx\.guild\?\.taxRatePercent \?\? 0\)\)/g) ?? []).length).toBe(2);
    expect((fishing.match(/creditGuildTaxTx\(tx, playerId, liveCtx\.guild\.id, guildTax\)/g) ?? []).length).toBe(2);
    expect((fishing.match(/applyCastRewardsTx\(tx, playerId, results, guildTax\)/g) ?? []).length).toBe(2);
  });
  it('玩家金币入账扣除税额，净收益口径含税', () => {
    expect(fishing).toContain('gold: sql`${schema.players.gold} + ${gold - taxGold}`');
    expect(fishing).toContain('netGold: gold - baitCost - taxGold');
  });
  it('人机钓鱼与真人同口径征税', () => {
    expect(bots).toContain('computeGuildTax(totalGold, guildTaxRateById.get(info.guildId) ?? 0)');
    expect(bots).toContain('gold: sql`${schema.players.gold} + ${totalGold - botTax}`');
    expect(bots).toContain('creditGuildTaxTx(tx, info.playerId, info.guildId, botTax)');
  });
  it('公会成员列表不再硬编码本周贡献 0，累计贡献走统一口径', () => {
    expect(social).not.toContain('weeklyContribution: 0,');
    expect(social).toContain('weeklyContribution: memberContributionView(m).weeklyContribution');
    expect(social).toContain('lifetimeContribution: memberContributionView(m).lifetimeContribution');
  });
  it('两处捐赠（图腾/金库）都累加周捐赠', () => {
    expect((social.match(/addWeeklyDonationTx\(tx, player\.id, gold\)/g) ?? []).length).toBe(2);
  });
  it('税率设置权限：会长与副会长（不能仅会长）', () => {
    expect(social).toContain("canSetTaxRate: membership.role === 'leader' || membership.role === 'co_leader'");
    expect((social.match(/taxRate !== undefined && \(membership\.role === 'leader' \|\| membership\.role === 'co_leader'\)/g) ?? []).length).toBe(2);
  });
  it('周滚动用 CASE WHEN 比对 week_key（惰性重置，无定时任务）', () => {
    expect((service.match(/CASE WHEN/g) ?? []).length).toBe(9);
  });
  it('钓鱼贡献无条件入账：真人走 grantGuildFishingExpTx（在线+离线共用），人机按 castsToRoll', () => {
    // 真人：与公会经验同口径（expGain），写在经验入账前、无条件调用（不受税率影响）
    expect(fishing).toContain('addFishingContributionTx(tx, playerId, membership.guildId, expGain)');
    expect(fishing).toContain("import { computeGuildTax, creditGuildTaxTx, addFishingContributionTx } from '../services/guildContribution.js';");
    // 调用点在 grantGuildFishingExpTx 内（该函数被在线/离线结算共用），且在 expGain 计算之后
    const grantIdx = fishing.indexOf('async function grantGuildFishingExpTx');
    const callIdx = fishing.indexOf('addFishingContributionTx(tx, playerId, membership.guildId, expGain)');
    expect(grantIdx).toBeGreaterThan(0);
    expect(callIdx).toBeGreaterThan(grantIdx);
    // 人机：与公会经验同口径（castsToRoll），在公会经验入账同一守卫块内
    expect(bots).toContain('addFishingContributionTx(tx, info.playerId, info.guildId, castsToRoll)');
    const botGuardIdx = bots.indexOf('if (info.guildId && castsToRoll > 0) {');
    const botCallIdx = bots.indexOf('addFishingContributionTx(tx, info.playerId, info.guildId, castsToRoll)');
    expect(botGuardIdx).toBeGreaterThan(0);
    expect(botCallIdx).toBeGreaterThan(botGuardIdx);
    // 服务函数存在且不带金库入账
    expect(service).toContain('export async function addFishingContributionTx');
    expect(service).toContain('totalFishingContributed: sql`${schema.guildMembers.totalFishingContributed} + ${amount}`');
  });
});
import { isLeaderboardExcluded } from './leaderboardExclusion.js';
import { and, asc, eq, sql } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import { RARITY_ORDER } from '../constants.js';
import { serverNow } from './testClock.js';

export const TOURNAMENT_RARITY_POINTS: Record<string, number> = {
  common: 1,
  uncommon: 2,
  fine: 5,
  rare: 10,
  epic: 25,
  legendary: 50,
  mythic: 100,
  exotic: 250,
  arcane: 500,
};

export const PERSONAL_MIN_SCORE = 10;
export const PERSONAL_RELIC_REWARD_CAP = 1000;
export const PERSONAL_MEDAL_STAT_CAP = 1000;
export const PERSONAL_MEDAL_BONUS: Record<string, number> = {
  diamond: 5,
  platinum: 4,
  gold: 3,
  silver: 2,
  bronze: 2,
  participation: 2,
};

export const GUILD_MIN_SCORE = 10;
export const GUILD_FULL_BASE_SCORE = 100;
export const GUILD_TOP_MEMBERS_CAP = 30;
export const GUILD_TROPHY_BONUS: Record<string, number> = {
  diamond: 20,
  platinum: 16,
  gold: 12,
  silver: 8,
  bronze: 4,
  participation: 0,
};

export type TournamentTarget = {
  fishId: string;
  rarity: string;
  pointsPerFish: number;
};

export type TournamentGroupConfig = {
  id: string;
  name?: string;
  biomeId: string;
  biomeSlot?: number;
  groupSlot?: number;
  targets: TournamentTarget[];
};

export const PERSONAL_UPPER_GROUP_IDS = ['wave', 'tide', 'gale', 'dawn'] as const;
export const PERSONAL_GROUP_IDS = ['rookie', 'wave', 'tide', 'gale', 'dawn'] as const;
export const PERSONAL_GROUP_NAMES: Record<string, string> = {
  rookie: '新星组',
  wave: '逐浪组',
  tide: '听潮组',
  gale: '乘风组',
  dawn: '破晓组',
};

export function resolveGroupConfigs(t: {
  type?: string;
  biomeId: string;
  targets: TournamentTarget[];
  groupConfigs?: Record<string, TournamentGroupConfig> | null;
}): Record<string, TournamentGroupConfig> {
  if (t.groupConfigs && typeof t.groupConfigs === 'object' && Object.keys(t.groupConfigs).length > 0) {
    return t.groupConfigs;
  }
  const fallbackTargets = Array.isArray(t.targets) ? t.targets : [];
  if (t.type === 'guild') {
    return {
      'map-1-a': {
        id: 'map-1-a',
        biomeSlot: 1,
        groupSlot: 1,
        biomeId: t.biomeId,
        targets: fallbackTargets,
      },
    };
  }
  return {
    rookie: { id: 'rookie', name: '新星组', biomeId: t.biomeId, targets: fallbackTargets },
    wave: { id: 'wave', name: '逐浪组', biomeId: t.biomeId, targets: fallbackTargets },
    tide: { id: 'tide', name: '听潮组', biomeId: t.biomeId, targets: fallbackTargets },
    gale: { id: 'gale', name: '乘风组', biomeId: t.biomeId, targets: fallbackTargets },
    dawn: { id: 'dawn', name: '破晓组', biomeId: t.biomeId, targets: fallbackTargets },
  };
}

/**
 * 玩家视角的比赛地图：t.biomeId 只是主地图（个人赛上级组 / 公会赛图一），
 * 实际参赛地图取决于玩家所在分组（个人赛新星组、公会赛图二等）。
 * 地图页比赛标记、航线助手等展示必须用这里的返回值，而不是 t.biomeId。
 */
export function competitionDisplayBiomeId(
  t: { type?: string; biomeId: string; targets?: TournamentTarget[]; groupConfigs?: Record<string, TournamentGroupConfig> | null },
  input: {
    personalRegistration?: { groupId?: string | null } | null;
    reincarnationRound: number;
    playerLevel: number;
    guildRegistrations?: Array<{ groupId?: string | null }>;
  },
): string {
  const configs = resolveGroupConfigs(t as any);
  if (t.type === 'personal') {
    const groupId = input.personalRegistration?.groupId
      ?? (input.reincarnationRound === 0 && input.playerLevel < 2000 ? 'rookie' : 'wave');
    return configs[groupId]?.biomeId ?? t.biomeId;
  }
  if (t.type === 'guild') {
    const regs = input.guildRegistrations ?? [];
    const primaryReg = regs.find((r) => r.groupId?.endsWith('-a')) ?? regs[0];
    if (primaryReg?.groupId) return configs[primaryReg.groupId]?.biomeId ?? t.biomeId;
  }
  return t.biomeId;
}

export function pickRandomTargetsForBiome(
  biomeFish: Array<{ id: string; rarity: string }>,
  excludeFishIds?: Set<string>,
): TournamentTarget[] {
  const targets: TournamentTarget[] = [];
  for (const rarity of RARITY_ORDER) {
    const allOfRarity = biomeFish.filter((f) => f.rarity === rarity);
    if (!allOfRarity.length) continue;
    const filtered = excludeFishIds
      ? allOfRarity.filter((f) => !excludeFishIds.has(f.id))
      : allOfRarity;
    const pool = filtered.length > 0 ? filtered : allOfRarity;
    const picked = pool[Math.floor(Math.random() * pool.length)]!;
    targets.push({
      fishId: picked.id,
      rarity,
      pointsPerFish: TOURNAMENT_RARITY_POINTS[rarity] ?? 1,
    });
  }
  return targets;
}

export function personalGroupForPlayer(
  level: number,
  reincarnationRound: number,
  groupCounts?: Record<string, number>,
  upperGroups: readonly string[] = PERSONAL_UPPER_GROUP_IDS,
): string {
  if (reincarnationRound === 0 && level < 2000) return 'rookie';
  const pool = upperGroups.length > 0 ? upperGroups : PERSONAL_UPPER_GROUP_IDS;
  let minCount = Infinity;
  for (const g of pool) {
    const c = Number(groupCounts?.[g] ?? 0);
    if (c < minCount) minCount = c;
  }
  const tied = pool.filter((g) => Number(groupCounts?.[g] ?? 0) === minCount);
  const candidates = tied.length > 0 ? tied : pool;
  return candidates[Math.floor(Math.random() * candidates.length)]!;
}

export function personalMedalForRank(rank: number): string {
  if (rank === 1) return 'diamond';
  if (rank <= 3) return 'platinum';
  if (rank <= 5) return 'gold';
  if (rank <= 7) return 'silver';
  if (rank <= 10) return 'bronze';
  return 'participation';
}

export function guildTrophyForRank(rank: number): string {
  if (rank === 1) return 'diamond';
  if (rank <= 2) return 'platinum';
  if (rank <= 3) return 'gold';
  if (rank <= 5) return 'silver';
  if (rank <= 10) return 'bronze';
  return 'participation';
}

export function computePersonalTournamentReward(rank: number, score: number): {
  qualified: boolean;
  bonusScore: number;
  goldReward: number;
  relicReward: number;
  medalType: string | null;
  medalBonus: number;
} {
  if (!Number.isFinite(score) || score < PERSONAL_MIN_SCORE) {
    return {
      qualified: false,
      bonusScore: 0,
      goldReward: 0,
      relicReward: 0,
      medalType: null,
      medalBonus: 0,
    };
  }
  const bonusScore = Math.max(0, Math.floor(score) - PERSONAL_MIN_SCORE);
  const rankMult = rank === 1 ? 1.5 : rank <= 3 ? 1.3 : rank <= 5 ? 1.2 : rank <= 10 ? 1.1 : 1.0;
  const goldReward = 20_000 + Math.floor(bonusScore * 1_500 * rankMult);
  const relicReward = Math.min(PERSONAL_RELIC_REWARD_CAP, 10 + Math.floor(bonusScore * 0.75 * rankMult));
  const medalType = personalMedalForRank(rank);
  const medalBonus = PERSONAL_MEDAL_BONUS[medalType] ?? 0;
  return {
    qualified: true,
    bonusScore,
    goldReward,
    relicReward,
    medalType,
    medalBonus,
  };
}

export function computeGuildTournamentReward(
  rank: number,
  guildScore: number,
  memberContributions: Array<{ playerId: string; contributionScore: number }>,
): {
  qualified: boolean;
  treasuryGoldReward: number;
  trophyType: string | null;
  trophyBonus: number;
  memberRewards: Map<string, number>;
} {
  const memberRewards = new Map<string, number>();
  if (!Number.isFinite(guildScore) || guildScore < GUILD_MIN_SCORE) {
    return {
      qualified: false,
      treasuryGoldReward: 0,
      trophyType: null,
      trophyBonus: 0,
      memberRewards,
    };
  }
  const baseTreasury = rank === 1
    ? 2_000_000
    : rank === 2
      ? 1_200_000
      : rank === 3
        ? 800_000
        : rank <= 5
          ? 500_000
          : rank <= 10
            ? 300_000
            : 150_000;

  let treasuryGoldReward: number;
  if (guildScore < GUILD_FULL_BASE_SCORE) {
    treasuryGoldReward = Math.floor((baseTreasury * guildScore) / GUILD_FULL_BASE_SCORE);
  } else {
    const excess = guildScore - GUILD_FULL_BASE_SCORE;
    const tier1 = Math.min(excess, 900);
    const tier2 = Math.min(Math.max(0, excess - 900), 4_000);
    const tier3 = Math.max(0, excess - 4_900);
    const excessGold = tier1 * 1_500 + tier2 * 1_200 + tier3 * 900;
    treasuryGoldReward = baseTreasury + excessGold;
  }

  const trophyType = guildTrophyForRank(rank);
  const trophyBonus = GUILD_TROPHY_BONUS[trophyType] ?? 0;
  const scale = Math.min(1, guildScore / GUILD_FULL_BASE_SCORE);
  const rankMult = rank === 1 ? 1.5 : rank === 2 ? 1.3 : rank === 3 ? 1.15 : 1.0;

  for (const m of memberContributions) {
    const contrib = Math.max(0, Math.floor(Number(m.contributionScore ?? 0)));
    if (contrib <= 0) {
      memberRewards.set(m.playerId, 0);
      continue;
    }
    const reward = Math.floor((20_000 * scale + contrib * 1_500) * rankMult);
    memberRewards.set(m.playerId, reward);
  }

  return {
    qualified: true,
    treasuryGoldReward,
    trophyType,
    trophyBonus,
    memberRewards,
  };
}

export const WEEKLY_GROUP_MAX_SIZE = 10;

export interface WeeklyGroupCount {
  groupPublicId: number;
  cnt: number;
  realCnt: number;
}

/**
 * 周赛分组选择（只影响新加入的玩家；已有分组一律不动，真人组绝不被拆散）：
 * - 真人：优先进入「已有真人且未满」的组（真人越多越优先），让真人极易同组；
 *   若所有「有真人的组」都已满，由 assignWeeklyTournamentGroupTx 触发让位逻辑
 *   （见 planWeeklyRealEviction）：从真人最多的满组挪走最近加入的人机腾位；
 *   实在无可挪的人机时才新开一组（哪怕存在未满的纯人机组）。
 * - 人机：真人不足时补位——优先填满「有真人且未满」的组（真人越多越优先）；
 *   其次进入未满的纯人机组；都没有时新开一组。
 */
export function pickWeeklyGroupForPlayer(isBot: boolean, groupCounts: WeeklyGroupCount[]): number {
  const sorted = [...groupCounts].sort((a, b) => a.groupPublicId - b.groupPublicId);
  const open = sorted.filter((g) => g.cnt < WEEKLY_GROUP_MAX_SIZE);
  const nextGroupId = sorted.length > 0 ? sorted[sorted.length - 1]!.groupPublicId + 1 : 1;
  const realGroups = open
    .filter((g) => g.realCnt > 0)
    .sort((a, b) => b.realCnt - a.realCnt || a.groupPublicId - b.groupPublicId);
  if (isBot) {
    if (realGroups.length > 0) return realGroups[0]!.groupPublicId;
    const pureBotGroup = open.find((g) => g.realCnt === 0);
    return pureBotGroup ? pureBotGroup.groupPublicId : nextGroupId;
  }
  return realGroups.length > 0 ? realGroups[0]!.groupPublicId : nextGroupId;
}

export interface WeeklyGroupMemberInfo {
  playerId: string;
  groupPublicId: number;
  isBot: boolean;
  joinedAtMs: number;
}

export interface WeeklyEvictionPlan {
  evictPlayerId: string;
  fromGroupId: number;
  toGroupId: number;
}

/**
 * 真人让位决策（纯函数）：真人面前所有「有真人的组」都已满时，
 * 从「真人最多」的满组开始找可挪的人机（同组最近加入者优先，真人满组无人机则看下一个候选）；
 * 人机去处 = 未满的纯人机组（组号小者优先），没有则新开一组（最大组号 + 1）。
 * 挪走人机后空出的原组号即真人落组位。找不到可挪的人机时返回 null（真人退回新开一组）。
 */
export function planWeeklyRealEviction(groupCounts: WeeklyGroupCount[], members: WeeklyGroupMemberInfo[]): WeeklyEvictionPlan | null {
  const sorted = [...groupCounts].sort((a, b) => a.groupPublicId - b.groupPublicId);
  const nextGroupId = sorted.length > 0 ? sorted[sorted.length - 1]!.groupPublicId + 1 : 1;
  const candidates = sorted
    .filter((g) => g.cnt >= WEEKLY_GROUP_MAX_SIZE && g.realCnt > 0)
    .sort((a, b) => b.realCnt - a.realCnt || a.groupPublicId - b.groupPublicId);
  for (const cand of candidates) {
    const evictee = members
      .filter((m) => m.groupPublicId === cand.groupPublicId && m.isBot)
      .sort((a, b) => b.joinedAtMs - a.joinedAtMs)[0];
    if (!evictee) continue;
    const pureBotOpen = sorted
      .filter((x) => x.realCnt === 0 && x.cnt < WEEKLY_GROUP_MAX_SIZE)
      .sort((a, b) => a.groupPublicId - b.groupPublicId)[0];
    return {
      evictPlayerId: evictee.playerId,
      fromGroupId: cand.groupPublicId,
      toGroupId: pureBotOpen ? pureBotOpen.groupPublicId : nextGroupId,
    };
  }
  return null;
}

export async function assignWeeklyTournamentGroupTx(tx: any, cycleSequence: number, playerId: string) {
  const existing = (await tx.select().from(schema.weeklyTournamentGroups).where(and(
    eq(schema.weeklyTournamentGroups.cycleSequence, cycleSequence),
    eq(schema.weeklyTournamentGroups.playerId, playerId),
  )).limit(1))[0];
  if (existing) return existing;

  const accountRow = (await tx
    .select({ email: schema.accounts.email })
    .from(schema.players)
    .innerJoin(schema.accounts, eq(schema.accounts.id, schema.players.accountId))
    .where(eq(schema.players.id, playerId))
    .limit(1))[0];
  const email = String(accountRow?.email ?? '').toLowerCase();
  const isBot = email.endsWith('@bot.reelax.local') || email.endsWith('@system.reelax.local');

  // 首次落组有两个并发入口（赛事面板首看、钓鱼计分），用事务级 advisory lock
  // 把「读分组计数 → 选组/让位 → 写入」整体串行化，防止并发下重复让位或超员。
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'weekly-tournament-group:' + cycleSequence})::bigint)`);

  const groupCounts: WeeklyGroupCount[] = (await tx
    .select({
      groupPublicId: schema.weeklyTournamentGroups.groupPublicId,
      cnt: sql<number>`count(*)::int`,
      realCnt: sql<number>`count(*) FILTER (WHERE LOWER(${schema.accounts.email}) NOT LIKE '%@bot.reelax.local' AND LOWER(${schema.accounts.email}) NOT LIKE '%@system.reelax.local')::int`,
    })
    .from(schema.weeklyTournamentGroups)
    .innerJoin(schema.players, eq(schema.players.id, schema.weeklyTournamentGroups.playerId))
    .innerJoin(schema.accounts, eq(schema.accounts.id, schema.players.accountId))
    .where(eq(schema.weeklyTournamentGroups.cycleSequence, cycleSequence))
    .groupBy(schema.weeklyTournamentGroups.groupPublicId)
    .orderBy(asc(schema.weeklyTournamentGroups.groupPublicId)))
    .map((g: any) => ({ groupPublicId: Number(g.groupPublicId), cnt: Number(g.cnt), realCnt: Number(g.realCnt) }));

  let targetGroupId = pickWeeklyGroupForPlayer(isBot, groupCounts);

  // 真人落组：若所有「有真人的组」都满了，从真人最多的满组把最近加入的人机
  // 挪去纯人机组或新组（连带挪其本周计分记录，保持按组分榜口径一致），把位置让给真人。
  if (!isBot && !groupCounts.some((g) => g.realCnt > 0 && g.cnt < WEEKLY_GROUP_MAX_SIZE)) {
    const memberRows: WeeklyGroupMemberInfo[] = (await tx
      .select({
        playerId: schema.weeklyTournamentGroups.playerId,
        groupPublicId: schema.weeklyTournamentGroups.groupPublicId,
        createdAt: schema.weeklyTournamentGroups.createdAt,
        email: schema.accounts.email,
      })
      .from(schema.weeklyTournamentGroups)
      .innerJoin(schema.players, eq(schema.players.id, schema.weeklyTournamentGroups.playerId))
      .innerJoin(schema.accounts, eq(schema.accounts.id, schema.players.accountId))
      .where(eq(schema.weeklyTournamentGroups.cycleSequence, cycleSequence)))
      .map((m: any) => {
        const e = String(m.email ?? '').toLowerCase();
        const t = m.createdAt instanceof Date ? m.createdAt.getTime() : new Date(m.createdAt).getTime();
        return {
          playerId: String(m.playerId),
          groupPublicId: Number(m.groupPublicId),
          isBot: e.endsWith('@bot.reelax.local') || e.endsWith('@system.reelax.local'),
          joinedAtMs: Number.isFinite(t) ? t : 0,
        };
      });
    const plan = planWeeklyRealEviction(groupCounts, memberRows);
    if (plan) {
      await tx.update(schema.weeklyTournamentGroups)
        .set({ groupPublicId: plan.toGroupId })
        .where(and(
          eq(schema.weeklyTournamentGroups.cycleSequence, cycleSequence),
          eq(schema.weeklyTournamentGroups.playerId, plan.evictPlayerId),
        ));
      await tx.update(schema.weeklyTournamentCatchEvents)
        .set({ groupPublicId: plan.toGroupId })
        .where(and(
          eq(schema.weeklyTournamentCatchEvents.cycleSequence, cycleSequence),
          eq(schema.weeklyTournamentCatchEvents.playerId, plan.evictPlayerId),
        ));
      targetGroupId = plan.fromGroupId;
    }
  }

  await tx.insert(schema.weeklyTournamentGroups).values({
    cycleSequence,
    groupPublicId: targetGroupId,
    playerId,
  }).onConflictDoNothing();

  const assigned = (await tx.select().from(schema.weeklyTournamentGroups).where(and(
    eq(schema.weeklyTournamentGroups.cycleSequence, cycleSequence),
    eq(schema.weeklyTournamentGroups.playerId, playerId),
  )).limit(1))[0];
  return assigned;
}

const CHINA_OFFSET_MS = 8 * 3600_000;
const WEEK_MS = 7 * 86400_000;
// 1970-01-05 00:00:00 UTC+8 was a Monday
const MONDAY_EPOCH_OFFSET_MS = 4 * 86400_000;

export function currentWeeklyCycleSequence(now = serverNow()): number {
  return Math.floor((now.getTime() + CHINA_OFFSET_MS - MONDAY_EPOCH_OFFSET_MS) / WEEK_MS);
}

export function weeklyCycleWindow(cycleSequence: number): { startAt: Date; endAt: Date } {
  const startMs = cycleSequence * WEEK_MS + MONDAY_EPOCH_OFFSET_MS - CHINA_OFFSET_MS;
  return {
    startAt: new Date(startMs),
    endAt: new Date(startMs + WEEK_MS),
  };
}

// 周赛计分：只有稀有贡献鱼（传说/神话/奇异/奥秘）有额外加分，数值对齐 reelax.cn 官服；
// 其余渔获每杆固定 1 分。
export const WEEKLY_RARITY_POINTS: Record<string, number> = {
  legendary: 1200,
  mythic: 3000,
  exotic: 10000,
  arcane: 30000,
};

export async function recordWeeklyTournamentScoresTx(tx: any, playerId: string, results: any[]): Promise<void> {
  const fishCatches = results.filter((r) => r.kind === 'fish' && r.fishId && Number(r.quantity ?? 0) > 0);
  if (!fishCatches.length) return;
  if (await isLeaderboardExcluded(playerId)) return;

  const now = serverNow();
  const cycleSequence = currentWeeklyCycleSequence(now);
  const groupRow = await assignWeeklyTournamentGroupTx(tx, cycleSequence, playerId);

  // Per reelax.cn rules: weekly tournament scores per fish cast (not multiplied by fish quantity or personal/guild competition buffs).
  // Only rarity-contribution fish (legendary+) earn extra points; everything else scores 1 point per cast.
  const events = fishCatches.map((c) => {
    const pts = WEEKLY_RARITY_POINTS[String(c.rarity ?? 'common')] ?? 1;
    const caughtAt = c.caughtAt ? new Date(c.caughtAt) : now;
    return {
      cycleSequence,
      groupPublicId: groupRow.groupPublicId,
      playerId,
      fishId: c.fishId,
      points: pts,
      caughtAt: Number.isFinite(caughtAt.getTime()) ? caughtAt : now,
    };
  });
  for (let i = 0; i < events.length; i += 1000) {
    await tx.insert(schema.weeklyTournamentCatchEvents).values(events.slice(i, i + 1000));
  }
}

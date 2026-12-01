import { and, asc, eq, sql } from 'drizzle-orm';
import * as schema from '../db/schema.js';

export const WEEKLY_GROUP_MAX_SIZE = 10;

export async function assignWeeklyTournamentGroupTx(tx: any, cycleSequence: number, playerId: string) {
  const existing = (await tx.select().from(schema.weeklyTournamentGroups).where(and(
    eq(schema.weeklyTournamentGroups.cycleSequence, cycleSequence),
    eq(schema.weeklyTournamentGroups.playerId, playerId),
  )).limit(1))[0];
  if (existing) return existing;

  const groupCounts = await tx
    .select({
      groupPublicId: schema.weeklyTournamentGroups.groupPublicId,
      cnt: sql<number>`count(*)::int`,
    })
    .from(schema.weeklyTournamentGroups)
    .where(eq(schema.weeklyTournamentGroups.cycleSequence, cycleSequence))
    .groupBy(schema.weeklyTournamentGroups.groupPublicId)
    .orderBy(asc(schema.weeklyTournamentGroups.groupPublicId));

  let targetGroupId = 1;
  if (groupCounts.length > 0) {
    const open = groupCounts.find((g: any) => Number(g.cnt) < WEEKLY_GROUP_MAX_SIZE);
    targetGroupId = open
      ? Number(open.groupPublicId)
      : Number(groupCounts[groupCounts.length - 1].groupPublicId) + 1;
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

export function currentWeeklyCycleSequence(now = new Date()): number {
  return Math.floor((now.getTime() + CHINA_OFFSET_MS - MONDAY_EPOCH_OFFSET_MS) / WEEK_MS);
}

export function weeklyCycleWindow(cycleSequence: number): { startAt: Date; endAt: Date } {
  const startMs = cycleSequence * WEEK_MS + MONDAY_EPOCH_OFFSET_MS - CHINA_OFFSET_MS;
  return {
    startAt: new Date(startMs),
    endAt: new Date(startMs + WEEK_MS),
  };
}

export const WEEKLY_RARITY_POINTS: Record<string, number> = {
  common: 10,
  uncommon: 25,
  fine: 60,
  rare: 150,
  epic: 400,
  legendary: 1200,
  mythic: 3000,
  exotic: 10000,
  arcane: 30000,
};

export async function recordWeeklyTournamentScoresTx(tx: any, playerId: string, results: any[]): Promise<void> {
  const fishCatches = results.filter((r) => r.kind === 'fish' && r.fishId && Number(r.quantity ?? 0) > 0);
  if (!fishCatches.length) return;

  const now = new Date();
  const cycleSequence = currentWeeklyCycleSequence(now);
  const groupRow = await assignWeeklyTournamentGroupTx(tx, cycleSequence, playerId);

  // Per reelax.cn rules: weekly tournament scores per fish cast by rarity (not multiplied by fish quantity or personal/guild competition buffs).
  const events = fishCatches.map((c) => {
    const pts = WEEKLY_RARITY_POINTS[String(c.rarity ?? 'common')] ?? 10;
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
  if (events.length > 0) {
    await tx.insert(schema.weeklyTournamentCatchEvents).values(events);
  }
}

import { FastifyInstance } from 'fastify';
import crypto from 'node:crypto';
import { z } from 'zod';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { eq, and, sql, desc, asc } from 'drizzle-orm';
import { requireAuth } from '../services/auth.js';
import { AppError } from '../util/errors.js';
import { parseOffsetCursor, paginateSlice, finalizePage } from '../util/pagination.js';
import { chinaDate } from './auth.js';
import { withPlayerLock } from '../services/playerLock.js';
import { assignWeeklyTournamentGroupTx, currentWeeklyCycleSequence, weeklyCycleWindow } from '../services/tournamentScoring.js';

export async function registerCompetitionRoutes(app: FastifyInstance) {
  app.get('/api/tournaments/overview', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const now = new Date();
    const [current, upcoming, registrations, biomes, fish, playerBiomes] = await Promise.all([
      db.select().from(schema.tournaments).where(sql`${schema.tournaments.type} = 'personal' AND ${schema.tournaments.status} = 'active'`).orderBy(desc(schema.tournaments.startAt)).limit(1),
      db.select().from(schema.tournaments).where(sql`${schema.tournaments.type} = 'personal' AND ${schema.tournaments.status} = 'scheduled' AND ${schema.tournaments.startAt} > now()`).orderBy(asc(schema.tournaments.startAt)).limit(8),
      db.select().from(schema.tournamentRegistrations).where(eq(schema.tournamentRegistrations.playerId, player.id)),
      db.select().from(schema.biomes),
      db.select().from(schema.fish),
      db.select().from(schema.playerBiomes).where(eq(schema.playerBiomes.playerId, player.id)),
    ]);
    const unlockedBiomes = new Set(['b_001', ...playerBiomes.filter((item) => item.isUnlocked).map((item) => item.biomeId)]);
    const biomeMap = new Map(biomes.map((b) => [b.id, b]));
    const fishMap = new Map(fish.map((f) => [f.id, f]));

    const currentOut = current[0]
      ? await tournamentPublic(current[0], registrations.filter((r) => r.tournamentId === current[0].id), biomeMap, fishMap, unlockedBiomes.has(current[0].biomeId), player.level)
      : null;
    const upcomingOut = [];
    for (const t of upcoming) {
      upcomingOut.push(await tournamentPublic(t, registrations.filter((r) => r.tournamentId === t.id), biomeMap, fishMap, unlockedBiomes.has(t.biomeId), player.level));
    }
    return { current: currentOut, upcoming: upcomingOut, recentResult: null, serverTime: now.toISOString() };
  });

  app.post('/api/tournaments/register-all', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const [candidates, biomes, allBiomes, allFish] = await Promise.all([
      db.select().from(schema.tournaments).where(sql`${schema.tournaments.type} = 'personal' AND (${schema.tournaments.status} = 'active' OR (${schema.tournaments.status} = 'scheduled' AND ${schema.tournaments.startAt} > now()))`).orderBy(asc(schema.tournaments.startAt)).limit(10),
      db.select().from(schema.playerBiomes).where(eq(schema.playerBiomes.playerId, player.id)),
      db.select().from(schema.biomes),
      db.select().from(schema.fish),
    ]);
    const unlocked = new Set(['b_001', ...biomes.filter((b) => b.isUnlocked).map((b) => b.biomeId)]);
    const biomeMap = new Map(allBiomes.map((b) => [b.id, b]));
    const fishMap = new Map(allFish.map((f) => [f.id, f]));
    const items: Array<{ tournament: any }> = [];
    for (const t of candidates) {
      if (!unlocked.has(t.biomeId)) continue;
      let reg = (await db.select().from(schema.tournamentRegistrations).where(and(
        eq(schema.tournamentRegistrations.tournamentId, t.id), eq(schema.tournamentRegistrations.playerId, player.id),
      )))[0];
      if (!reg) {
        const groupId = groupForLevel(player.level);
        const [inserted] = await db.insert(schema.tournamentRegistrations).values({
          tournamentId: t.id, playerId: player.id, groupId, score: 0,
        }).returning();
        reg = inserted;
        const pub = await tournamentPublic(t, reg ? [reg] : [], biomeMap, fishMap, true, player.level);
        items.push({ tournament: pub });
      }
    }
    return { success: true, registeredCount: items.length, items, serverTime: new Date().toISOString() };
  });

  app.get('/api/guild-tournaments/overview', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const [current, upcoming, guilds, allBiomes, allFish] = await Promise.all([
      db.select().from(schema.tournaments).where(sql`${schema.tournaments.type} = 'guild' AND ${schema.tournaments.status} = 'active'`).orderBy(desc(schema.tournaments.startAt)).limit(1),
      db.select().from(schema.tournaments).where(sql`${schema.tournaments.type} = 'guild' AND ${schema.tournaments.status} = 'scheduled' AND ${schema.tournaments.startAt} > now()`).orderBy(asc(schema.tournaments.startAt)).limit(8),
      db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)),
      db.select().from(schema.biomes),
      db.select().from(schema.fish),
    ]);
    const myGuild = guilds[0];
    const biomeMap = new Map(allBiomes.map((b) => [b.id, b]));
    const fishMap = new Map(allFish.map((f) => [f.id, f]));

    const currentOut = current[0] ? await guildTournamentPublic(current[0], myGuild, biomeMap, fishMap) : null;
    const upcomingOut = [];
    for (const t of upcoming) {
      upcomingOut.push(await guildTournamentPublic(t, myGuild, biomeMap, fishMap));
    }
    return { current: currentOut, upcoming: upcomingOut, recentResult: null, serverTime: new Date().toISOString() };
  });

  app.post('/api/tournaments/:tournamentId/register', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const tournamentId = String((req.params as any).tournamentId);
    const t = (await db.select().from(schema.tournaments).where(eq(schema.tournaments.id, tournamentId)))[0];
    if (!t) throw new AppError('TOURNAMENT_NOT_FOUND', '赛事不存在。');
    if (t.status !== 'scheduled' && t.status !== 'active') {
      throw new AppError('TOURNAMENT_CLOSED', '该赛事已结束报名。');
    }
    if (t.biomeId !== 'b_001') {
      const pb = (await db.select().from(schema.playerBiomes).where(and(
        eq(schema.playerBiomes.playerId, player.id), eq(schema.playerBiomes.biomeId, t.biomeId),
      )))[0];
      if (!pb?.isUnlocked) throw new AppError('BIOME_LOCKED', '比赛地图未解锁。');
    }
    let reg = (await db.select().from(schema.tournamentRegistrations).where(and(
      eq(schema.tournamentRegistrations.tournamentId, tournamentId), eq(schema.tournamentRegistrations.playerId, player.id),
    )))[0];
    if (!reg) {
      const [inserted] = await db.insert(schema.tournamentRegistrations).values({
        tournamentId, playerId: player.id, groupId: groupForLevel(player.level), score: 0,
      }).returning();
      reg = inserted;
    }
    const [allBiomes, allFish] = await Promise.all([db.select().from(schema.biomes), db.select().from(schema.fish)]);
    const biomeMap = new Map(allBiomes.map((b) => [b.id, b]));
    const fishMap = new Map(allFish.map((f) => [f.id, f]));
    const tournament = await tournamentPublic(t, reg ? [reg] : [], biomeMap, fishMap, true, player.level);
    return { success: true, tournament, serverTime: new Date().toISOString() };
  });

  app.post('/api/tournaments/:tournamentId/unregister', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const tournamentId = String((req.params as any).tournamentId);
    await db.delete(schema.tournamentRegistrations).where(and(
      eq(schema.tournamentRegistrations.tournamentId, tournamentId), eq(schema.tournamentRegistrations.playerId, player.id),
    ));
    return { success: true };
  });

  app.get('/api/tournaments/:tournamentId/leaderboard', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const tournamentId = String((req.params as any).tournamentId);
    const requestedGroup = typeof (req.query as any)?.group === 'string' ? String((req.query as any).group) : null;
    const t = (await db.select().from(schema.tournaments).where(eq(schema.tournaments.id, tournamentId)))[0];
    if (!t) throw new AppError('TOURNAMENT_NOT_FOUND', '赛事不存在。');
    const [regs, players, allFish] = await Promise.all([
      db.select().from(schema.tournamentRegistrations).where(eq(schema.tournamentRegistrations.tournamentId, tournamentId)),
      db.select().from(schema.players),
      db.select().from(schema.fish),
    ]);
    const pMap = new Map(players.map((p) => [p.id, p]));
    const fishMap = new Map(allFish.map((f) => [f.id, f]));
    const groupId = requestedGroup || groupForLevel(player.level);
    const groupRegs = requestedGroup ? regs.filter((r) => r.groupId === requestedGroup) : regs;
    const sorted = [...groupRegs].sort((a, b) => Number(b.score) - Number(a.score));
    const baseTargets = ((t.targets as Array<{ fishId: string; rarity: string; pointsPerFish: number }>) ?? []).map((tg) => ({
      fishId: tg.fishId,
      rarity: tg.rarity,
      pointsPerFish: tg.pointsPerFish,
      caughtQuantity: 0,
      score: 0,
      name: fishMap.get(tg.fishId)?.name ?? '',
    }));
    const q = (req.query ?? {}) as any;
    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 50)));
    const allRows = sorted.map((r, i) => {
      const p = pMap.get(r.playerId);
      return {
        rank: i + 1,
        isMe: r.playerId === player.id,
        isCurrentPlayer: r.playerId === player.id,
        playerId: r.playerId,
        publicId: p?.publicId ?? 0,
        nickname: p?.nickname ?? '未知',
        guildTag: null,
        equippedTitle: null,
        level: p?.level ?? 0,
        reincarnationRound: 0,
        nameStyle: { mode: p?.nameStyleMode ?? 'default', colors: p?.nameStyleColors ?? [], angle: p?.nameStyleAngle ?? undefined },
        groupId: r.groupId,
        score: Number(r.score ?? 0),
        targets: baseTargets,
      };
    });
    const me = allRows.find((r) => r.isMe) ?? null;
    const paged = paginateSlice(allRows, q.cursor, limit);
    return {
      tournamentId: t.id,
      groupId,
      status: t.status,
      topFive: allRows.slice(0, 5),
      items: paged.items,
      entries: paged.items,
      me,
      currentPlayer: me ? { rank: me.rank, score: me.score } : null,
      nextCursor: paged.nextCursor,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/tournaments/history', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const q = (req.query ?? {}) as any;
    const limit = Math.min(50, Math.max(1, Number(q.limit ?? 20)));
    const offset = parseOffsetCursor(q.cursor);
    const [rawRows, tournaments, allBiomes, allFish] = await Promise.all([
      db.select().from(schema.tournamentRegistrations).where(eq(schema.tournamentRegistrations.playerId, player.id)).orderBy(desc(schema.tournamentRegistrations.registeredAt), asc(schema.tournamentRegistrations.id)).limit(limit + 1).offset(offset),
      db.select().from(schema.tournaments),
      db.select().from(schema.biomes),
      db.select().from(schema.fish),
    ]);
    const { items: rows, nextCursor } = finalizePage(rawRows, offset, limit);
    const tMap = new Map(tournaments.map((t) => [t.id, t]));
    const biomeMap = new Map(allBiomes.map((b) => [b.id, b]));
    const fishMap = new Map(allFish.map((f) => [f.id, f]));
    const groupNames: Record<string, string> = { rookie: '新星组', wave: '逐浪组', tide: '听潮组' };
    const nowIso = new Date().toISOString();
    return {
      items: rows.map((r) => {
        const t = tMap.get(r.tournamentId);
        const targets = ((t?.targets as Array<{ fishId: string; rarity: string; pointsPerFish: number }>) ?? []).map((tg) => ({
          fishId: tg.fishId,
          rarity: tg.rarity,
          pointsPerFish: tg.pointsPerFish,
          caughtQuantity: 0,
          score: 0,
          name: fishMap.get(tg.fishId)?.name ?? '',
        }));
        const outcome = t?.status === 'completed' ? (Number(r.score ?? 0) >= 10 ? 'awarded' : 'not_qualified') : t?.status === 'canceled' ? 'canceled' : 'finalizing';
        return {
          id: r.id,
          tournamentId: r.tournamentId,
          type: t?.type ?? 'personal',
          sequence: t?.sequence ?? 0,
          biomeId: t?.biomeId ?? 'b_001',
          biomeName: t ? biomeMap.get(t.biomeId)?.name ?? '' : '',
          groupId: r.groupId ?? 'rookie',
          groupName: groupNames[r.groupId ?? 'rookie'] ?? r.groupId ?? '新星组',
          startAt: (t?.startAt ?? r.registeredAt).toISOString(),
          endAt: (t?.endAt ?? r.registeredAt).toISOString(),
          score: Number(r.score ?? 0),
          bonusScore: 0,
          goldReward: 0,
          relicReward: 0,
          medalType: null,
          medalBonus: 0,
          outcome,
          rank: r.rank ?? null,
          targets,
          registeredAt: r.registeredAt.toISOString(),
        };
      }),
      nextCursor,
      viewedAt: nowIso,
      serverTime: nowIso,
    };
  });

  app.get('/api/tournaments/archive', async (req, reply) => {
    const q = (req.query ?? {}) as any;
    const limit = Math.min(30, Math.max(1, Number(q.limit ?? 20)));
    const offset = q.cursor ? parseOffsetCursor(q.cursor) : (Math.max(1, Number(q.page ?? 1)) - 1) * limit;
    const [rawRows, allBiomes, allRegs, allPlayers, allFish] = await Promise.all([
      db.select().from(schema.tournaments).where(and(eq(schema.tournaments.type, 'personal'), eq(schema.tournaments.status, 'completed'))).orderBy(desc(schema.tournaments.startAt), asc(schema.tournaments.id)).limit(limit + 1).offset(offset),
      db.select().from(schema.biomes),
      db.select().from(schema.tournamentRegistrations),
      db.select().from(schema.players),
      db.select().from(schema.fish),
    ]);
    const { items: rows, nextCursor } = finalizePage(rawRows, offset, limit);
    const biomeMap = new Map(allBiomes.map((b) => [b.id, b]));
    const pMap = new Map(allPlayers.map((p) => [p.id, p]));
    const fishMap = new Map(allFish.map((f) => [f.id, f]));
    const groupDefs = [
      { id: 'rookie', name: '新星组' },
      { id: 'wave', name: '逐浪组' },
      { id: 'tide', name: '听潮组' },
    ];
    return {
      items: rows.map((t) => {
        const tRegs = allRegs.filter((r) => r.tournamentId === t.id);
        const baseTargets = ((t.targets as Array<{ fishId: string; rarity: string; pointsPerFish: number }>) ?? []).map((tg) => ({
          fishId: tg.fishId,
          rarity: tg.rarity,
          pointsPerFish: tg.pointsPerFish,
          caughtQuantity: 0,
          score: 0,
          name: fishMap.get(tg.fishId)?.name ?? '',
        }));
        const toRow = (r: typeof schema.tournamentRegistrations.$inferSelect, idx: number) => {
          const p = pMap.get(r.playerId);
          return {
            rank: r.rank ?? idx + 1,
            isMe: false,
            playerId: r.playerId,
            publicId: p?.publicId ?? 0,
            nickname: p?.nickname ?? '未知',
            guildTag: null,
            equippedTitle: null,
            level: p?.level ?? 0,
            reincarnationRound: 0,
            nameStyle: { mode: p?.nameStyleMode ?? 'default', colors: p?.nameStyleColors ?? [], angle: p?.nameStyleAngle ?? undefined },
            score: Number(r.score ?? 0),
            targets: baseTargets,
          };
        };
        const groups = groupDefs.map((gd) => {
          const gRegs = tRegs.filter((r) => r.groupId === gd.id).sort((a, b) => Number(b.score) - Number(a.score));
          return {
            id: gd.id,
            name: gd.name,
            biomeId: t.biomeId,
            participantCount: gRegs.length,
            topThree: gRegs.slice(0, 3).map(toRow),
          };
        });
        const sortedAll = [...tRegs].sort((a, b) => Number(b.score) - Number(a.score));
        return {
          id: t.id,
          tournamentId: t.id,
          type: t.type,
          sequence: t.sequence,
          biomeId: t.biomeId,
          biomeName: biomeMap.get(t.biomeId)?.name ?? '',
          startAt: t.startAt.toISOString(),
          endAt: t.endAt.toISOString(),
          participantCount: tRegs.length,
          topThree: sortedAll.slice(0, 3).map(toRow),
          groups,
        };
      }),
      nextCursor,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/tournaments/medals', async (req, reply) => {
    await requireAuth(req, reply);
    const definitions = [
      { type: 'diamond', bonusPerMedal: 10 },
      { type: 'platinum', bonusPerMedal: 8 },
      { type: 'gold', bonusPerMedal: 6 },
      { type: 'silver', bonusPerMedal: 4 },
      { type: 'bronze', bonusPerMedal: 2 },
      { type: 'participation', bonusPerMedal: 1 },
    ];
    return {
      totalStatBonus: 0,
      medals: definitions.map((d) => ({ ...d, count: 0 })),
      counts: Object.fromEntries(definitions.map((d) => [d.type, 0])),
      recent: [],
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/weekly-tournaments/overview', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const now = new Date();
    const cycleSequence = currentWeeklyCycleSequence(now);
    const { startAt: weekStart, endAt: weekEnd } = weeklyCycleWindow(cycleSequence);
    const group = await assignWeeklyTournamentGroupTx(db, cycleSequence, player.id);
    const [events, allPlayers, fishRows, guildMemberRows, guildRows, titleRows] = await Promise.all([
      db.select().from(schema.weeklyTournamentCatchEvents).where(and(
        eq(schema.weeklyTournamentCatchEvents.cycleSequence, cycleSequence),
        eq(schema.weeklyTournamentCatchEvents.groupPublicId, group.groupPublicId),
      )),
      db.select().from(schema.players),
      db.select().from(schema.fish),
      db.select().from(schema.guildMembers),
      db.select().from(schema.guilds),
      db.select().from(schema.titles),
    ]);
    const fishRarityMap = new Map(fishRows.map((f) => [f.id, f.rarity]));
    const guildTagById = new Map(guildRows.map((g) => [g.id, g.tag]));
    const guildTagByPlayer = new Map(guildMemberRows.map((gm) => [gm.playerId, guildTagById.get(gm.guildId) ?? null]));
    const titleMap = new Map(titleRows.map((t) => [t.id, t]));

    type WeeklyAgg = { score: number; fishHitCount: number; legendaryHitCount: number; mythicHitCount: number; exoticHitCount: number; arcaneHitCount: number; reachedScoreAt: string };
    const aggByPlayer = new Map<string, WeeklyAgg>();
    for (const ev of events) {
      const prev = aggByPlayer.get(ev.playerId) ?? {
        score: 0, fishHitCount: 0, legendaryHitCount: 0, mythicHitCount: 0, exoticHitCount: 0, arcaneHitCount: 0,
        reachedScoreAt: ev.caughtAt.toISOString(),
      };
      prev.score += Number(ev.points ?? 0);
      prev.fishHitCount += 1;
      const rarity = fishRarityMap.get(ev.fishId);
      if (rarity === 'legendary') prev.legendaryHitCount += 1;
      else if (rarity === 'mythic') prev.mythicHitCount += 1;
      else if (rarity === 'exotic') prev.exoticHitCount += 1;
      else if (rarity === 'arcane') prev.arcaneHitCount += 1;
      if (ev.caughtAt.toISOString() > prev.reachedScoreAt) prev.reachedScoreAt = ev.caughtAt.toISOString();
      aggByPlayer.set(ev.playerId, prev);
    }
    if (!aggByPlayer.has(player.id)) {
      aggByPlayer.set(player.id, {
        score: 0, fishHitCount: 0, legendaryHitCount: 0, mythicHitCount: 0, exoticHitCount: 0, arcaneHitCount: 0,
        reachedScoreAt: weekStart.toISOString(),
      });
    }
    const playerMap = new Map(allPlayers.map((p) => [p.id, p]));
    const sorted = [...aggByPlayer.entries()].sort((a, b) => b[1].score - a[1].score || Date.parse(a[1].reachedScoreAt) - Date.parse(b[1].reachedScoreAt));
    const formatRow = (pid: string, agg: WeeklyAgg, rank: number) => {
      const p = playerMap.get(pid);
      const title = p?.equippedTitleId ? titleMap.get(p.equippedTitleId) : null;
      return {
        rank,
        playerId: pid,
        publicId: p?.publicId ?? 0,
        nickname: p?.nickname ?? '匿名钓手',
        guildTag: guildTagByPlayer.get(pid) ?? null,
        equippedTitle: title ? {
          id: title.id,
          name: title.name,
          description: title.description,
          imagePath: title.imagePath,
          style: title.textColor ? { textColor: title.textColor, backgroundColor: title.backgroundColor, borderColor: title.borderColor, borderEffect: title.borderEffect } : undefined,
        } : null,
        nameStyle: { mode: p?.nameStyleMode ?? 'default', colors: p?.nameStyleColors ?? [], angle: p?.nameStyleAngle ?? undefined },
        score: agg.score,
        fishHitCount: agg.fishHitCount,
        legendaryHitCount: agg.legendaryHitCount,
        mythicHitCount: agg.mythicHitCount,
        exoticHitCount: agg.exoticHitCount,
        arcaneHitCount: agg.arcaneHitCount,
        reachedScoreAt: agg.reachedScoreAt,
        isRewardEligible: agg.score > 0 && rank <= 10,
        isMe: pid === player.id,
      };
    };
    const ranking = sorted.slice(0, 50).map(([pid, agg], idx) => formatRow(pid, agg, idx + 1));
    const myIdx = sorted.findIndex(([pid]) => pid === player.id);
    const myAgg = aggByPlayer.get(player.id)!;
    const myRank = myIdx >= 0 ? myIdx + 1 : ranking.length + 1;
    const projectedReward = (() => {
      if (myAgg.score <= 0 || myRank > 10) return null;
      const medalType = myRank === 1 ? 'champion' : myRank === 2 ? 'runner_up' : myRank === 3 ? 'third' : myRank === 4 ? 'fourth' : myRank === 5 ? 'fifth' : 'participation';
      const bonusMap: Record<string, number> = { champion: 20, runner_up: 18, third: 16, fourth: 14, fifth: 12, participation: 10 };
      const [arcaneChestQuantity, mythicChestQuantity, fragments] = myRank === 1 ? [5, 0, 75] : myRank === 2 ? [3, 2, 60] : myRank === 3 ? [2, 1, 50] : myRank === 4 ? [0, 3, 40] : myRank === 5 ? [0, 2, 30] : [0, 1, 20];
      return { arcaneChestQuantity, mythicChestQuantity, fragments, medalType, medalStatBonus: bonusMap[medalType] };
    })();
    return {
      state: 'active',
      launchAt: weekStart.toISOString(),
      current: {
        id: `weekly-${cycleSequence}`,
        sequence: cycleSequence,
        status: 'active',
        startAt: weekStart.toISOString(),
        endAt: weekEnd.toISOString(),
        groupPublicId: group.groupPublicId,
        ranking,
        me: formatRow(player.id, myAgg, myRank),
        projectedReward,
      },
      serverTime: now.toISOString(),
    };
  });

  app.get('/api/weekly-tournaments/medals', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const medals = await db.select().from(schema.playerWeeklyMedals).where(eq(schema.playerWeeklyMedals.playerId, player.id));
    const definitions = [
      { type: 'champion', bonusPerMedal: 15 },
      { type: 'runner_up', bonusPerMedal: 10 },
      { type: 'third', bonusPerMedal: 6 },
      { type: 'top_five', bonusPerMedal: 3 },
      { type: 'participation', bonusPerMedal: 1 },
    ];
    const counts = new Map<string, number>();
    for (const m of medals) {
      const t = m.rank === 1 ? 'champion' : m.rank === 2 ? 'runner_up' : m.rank === 3 ? 'third' : m.rank <= 5 ? 'top_five' : 'participation';
      counts.set(t, (counts.get(t) ?? 0) + 1);
    }
    const medalRows = definitions.map((d) => {
      const count = counts.get(d.type) ?? 0;
      return { type: d.type, count, bonusPerMedal: d.bonusPerMedal, rawBonus: count * d.bonusPerMedal };
    });
    const rawStatBonus = medalRows.reduce((s, r) => s + r.rawBonus, 0);
    const statBonusCap = 1000;
    return {
      medals: medalRows,
      rawStatBonus,
      effectiveStatBonus: Math.min(statBonusCap, rawStatBonus),
      statBonusCap,
      recent: [],
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/weekly-tournaments/shop', async (req, reply) => {
    const player = await requireAuth(req, reply);
    return weeklyShopState(player.id);
  });

  app.post('/api/weekly-tournaments/shop/purchases', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const body = z.object({ productId: z.string(), biomeId: z.string().optional() }).parse(req.body as any);
    const state = await weeklyShopState(player.id);
    const product = state.products.find((item) => item.id === body.productId);
    if (!product) throw new AppError('PRODUCT_NOT_FOUND', '周赛商店商品不存在。');
    if (product.availability === 'owned') throw new AppError('ALREADY_OWNED', '已经拥有该商品。');
    if (product.remainingLimit <= 0) throw new AppError('WEEKLY_LIMIT', '本周兑换次数已用完。');
    if (product.price > state.source.availablePoints) throw new AppError('INSUFFICIENT_POINTS', '可用周赛积分不足。');

    const stored = await loadWeeklyShopPurchaseState(player.id);
    let masteryResult: Record<string, unknown> | null = null;
    let rewardQuantity: number | null = null;
    let unlockedAvatarId: string | null = null;
    let unlockedTitleId: string | null = null;

    if (product.productType === 'avatar' && product.avatar) {
      await ensureWeeklyAvatars();
      const owned = await db.select().from(schema.playerAvatars).where(and(eq(schema.playerAvatars.playerId, player.id), eq(schema.playerAvatars.avatarId, product.avatar.id)));
      if (!owned.length) await db.insert(schema.playerAvatars).values({ playerId: player.id, avatarId: product.avatar.id });
      unlockedAvatarId = product.avatar.id;
    } else if (product.productType === 'title' && product.title) {
      await ensureWeeklyTitles();
      const row = (await db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `player-lighthouse-titles:${player.id}`)))[0];
      const ids = Array.isArray(row?.value) ? row.value.filter((item): item is string => typeof item === 'string') : [];
      const next = [...new Set([...ids, product.title.id])];
      await db.insert(schema.globalSettings).values({ key: `player-lighthouse-titles:${player.id}`, value: next })
        .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: next, updatedAt: new Date() } });
      unlockedTitleId = product.title.id;
    } else if (product.productType === 'relics') {
      rewardQuantity = Number(product.rewardQuantity ?? 0);
      await db.update(schema.players).set({ relics: sql`${schema.players.relics} + ${rewardQuantity}` }).where(eq(schema.players.id, player.id));
    } else if (product.productType === 'fragments') {
      rewardQuantity = Number(product.rewardQuantity ?? 0);
      await db.update(schema.players).set({ fragments: sql`${schema.players.fragments} + ${rewardQuantity}` }).where(eq(schema.players.id, player.id));
    } else if (product.productType === 'mastery') {
      const biomeId = body.biomeId ?? player.currentBiomeId;
      const targets = await db.select().from(schema.masteryTargets).where(and(eq(schema.masteryTargets.biomeId, biomeId), eq(schema.masteryTargets.rarity, String(product.rarity ?? 'common')))).orderBy(asc(schema.masteryTargets.levelIndex));
      const progressRows = await db.select().from(schema.playerMasteryProgress).where(eq(schema.playerMasteryProgress.playerId, player.id));
      const progressMap = new Map(progressRows.map((row) => [row.targetId, row]));
      const target = targets.find((item) => (progressMap.get(item.id)?.completedLevel ?? 0) < 1);
      if (!target) throw new AppError('MASTERY_COMPLETE', '该地图此稀有度专精已经全部完成。');
      const current = progressMap.get(target.id);
      const required = Number(target.requiredQuantity);
      const gain = Number(product.progressQuantity ?? 0);
      const newContributed = Math.min(required, Number(current?.contributedQuantity ?? 0) + gain);
      const completedLevel = newContributed >= required ? 1 : 0;
      await db.insert(schema.playerMasteryProgress).values({ playerId: player.id, targetId: target.id, completedLevel, contributedQuantity: newContributed })
        .onConflictDoUpdate({ target: [schema.playerMasteryProgress.playerId, schema.playerMasteryProgress.targetId], set: { completedLevel, contributedQuantity: newContributed } });
      masteryResult = { biomeId, rarity: target.rarity, targetId: target.id, progressQuantity: gain, contributedQuantity: newContributed, requiredQuantity: required, completedLevel };
    }

    stored.spentPoints += product.price;
    stored.purchased[product.id] = (stored.purchased[product.id] ?? 0) + 1;
    await saveWeeklyShopPurchaseState(player.id, stored);
    const shop = await weeklyShopState(player.id);
    return { shop, pointsSpent: product.price, mastery: masteryResult, rewardQuantity, unlockedAvatarId, unlockedTitleId, balances: { gold: player.gold, relics: player.relics, fragments: player.fragments }, serverTime: new Date().toISOString() };
  });

  app.get('/api/weekly-tournaments/history', async (req, reply) => {
    await requireAuth(req, reply);
    return { items: [], nextCursor: null, serverTime: new Date().toISOString() };
  });

  app.get('/api/guild-tournaments/history', async (req, reply) => {
    await requireAuth(req, reply);
    return { items: [], nextCursor: null, serverTime: new Date().toISOString() };
  });

  app.get('/api/guild-tournaments/trophies', async (req, reply) => {
    await requireAuth(req, reply);
    const definitions = [
      { type: 'diamond', bonusPerTrophy: 20 },
      { type: 'platinum', bonusPerTrophy: 16 },
      { type: 'gold', bonusPerTrophy: 12 },
      { type: 'silver', bonusPerTrophy: 8 },
      { type: 'bronze', bonusPerTrophy: 4 },
    ];
    return {
      trophies: definitions.map((definition) => ({ ...definition, count: 0, totalBonus: 0 })),
      items: [],
      counts: Object.fromEntries(definitions.map((definition) => [definition.type, 0])),
      totalStatBonus: 0,
      serverTime: new Date().toISOString(),
    };
  });

  app.post('/api/guild-tournaments/:tournamentId/register', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const tournamentId = String((req.params as any).tournamentId);
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!membership) throw new AppError('NOT_IN_GUILD', '你不在公会中。');
    if (membership.role === 'member') throw new AppError('PERMISSION_DENIED', '只有会长、副会长或官员可以报名公会赛。');
    const t = (await db.select().from(schema.tournaments).where(and(eq(schema.tournaments.id, tournamentId), eq(schema.tournaments.type, 'guild'))))[0];
    if (!t) throw new AppError('TOURNAMENT_NOT_FOUND', '公会赛不存在。');
    if (t.status !== 'scheduled' && t.status !== 'active') throw new AppError('TOURNAMENT_CLOSED', '该公会赛已结束报名。');
    const existing = (await db.select().from(schema.tournamentRegistrations).where(and(
      eq(schema.tournamentRegistrations.tournamentId, t.id),
      eq(schema.tournamentRegistrations.guildId, membership.guildId),
    )))[0];
    if (!existing) {
      await db.insert(schema.tournamentRegistrations).values({
        tournamentId: t.id,
        playerId: player.id,
        guildId: membership.guildId,
        groupId: 'map-1-a',
        score: 0,
      });
    }
    const [allBiomes, allFish] = await Promise.all([db.select().from(schema.biomes), db.select().from(schema.fish)]);
    const biomeMap = new Map(allBiomes.map((b) => [b.id, b]));
    const fishMap = new Map(allFish.map((f) => [f.id, f]));
    const tournament = await guildTournamentPublic(t, membership, biomeMap, fishMap);
    return { success: true, tournament, serverTime: new Date().toISOString() };
  });

  app.get('/api/guild-tournaments/:tournamentId/leaderboard', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const tournamentId = String((req.params as any).tournamentId);
    const [regs, guilds, myMembership] = await Promise.all([
      db.select().from(schema.tournamentRegistrations).where(eq(schema.tournamentRegistrations.tournamentId, tournamentId)),
      db.select().from(schema.guilds),
      db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)),
    ]);
    const gMap = new Map(guilds.map((g) => [g.id, g]));
    const myGuildId = myMembership[0]?.guildId ?? null;
    const sorted = regs.filter((r) => !!r.guildId).sort((a, b) => Number(b.score) - Number(a.score));
    const q = (req.query ?? {}) as any;
    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 30)));
    const allItems = sorted.map((r, idx) => {
      const g = gMap.get(r.guildId!);
      return {
        rank: idx + 1,
        guildId: r.guildId,
        name: g?.name ?? '未知公会',
        tag: g?.tag ?? '??',
        level: g?.level ?? 1,
        score: Number(r.score ?? 0),
        isMyGuild: r.guildId === myGuildId,
        nameStyle: { mode: g?.nameStyleMode ?? 'default', colors: g?.nameStyleColors ?? [], angle: g?.nameStyleAngle ?? undefined },
      };
    });
    const myGuild = allItems.find((item) => item.isMyGuild) ?? null;
    const paged = paginateSlice(allItems, q.cursor, limit);
    return { items: paged.items, myGuild, nextCursor: paged.nextCursor, serverTime: new Date().toISOString() };
  });

  app.get('/api/guild-tournaments/:tournamentId/contributions', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const myMembership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    const g = myMembership ? (await db.select().from(schema.guilds).where(eq(schema.guilds.id, myMembership.guildId)))[0] : null;
    return { items: [], guildTag: g?.tag ?? null, nextCursor: null, serverTime: new Date().toISOString() };
  });

  app.get('/api/events/arcane-sacrifice/current-leaderboard', async (req, reply) => {
    await requireAuth(req, reply);
    return { items: [], nextCursor: null, serverTime: new Date().toISOString() };
  });

  app.get('/api/events/arcane-sacrifice/rewards/:rewardId/participants', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const roundId = String((req.params as any).rewardId);
    const round = (await db.select().from(schema.arcaneSacrificeRounds).where(eq(schema.arcaneSacrificeRounds.id, roundId)))[0];
    if (!round) return { items: [], nextCursor: null, serverTime: new Date().toISOString() };
    const [contribs, players] = await Promise.all([
      db.select().from(schema.arcaneSacrificeContributions).where(eq(schema.arcaneSacrificeContributions.roundId, roundId)),
      db.select().from(schema.players),
    ]);
    const pMap = new Map(players.map((p) => [p.id, p]));
    const totals = new Map<string, number>();
    for (const c of contribs) totals.set(c.playerId, (totals.get(c.playerId) ?? 0) + Number(c.amount ?? 0));
    const sorted = [...totals.entries()].sort((a, b) => b[1] - a[1]);
    const q = (req.query ?? {}) as any;
    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 20)));
    const paged = paginateSlice(sorted, q.cursor, limit);
    return {
      items: paged.items.map(([pid, amount], idx) => {
        const rankIdx = paged.offset + idx;
        const p = pMap.get(pid);
        return {
          rank: rankIdx + 1,
          isCurrentPlayer: pid === player.id,
          identity: {
            publicId: p?.publicId ?? 0,
            nickname: p?.nickname ?? '匿名钓手',
            guildTag: null,
            level: p?.level ?? 1,
            avatar: { id: p?.avatarId ?? 'default', name: p?.avatarId ?? 'default', imagePath: `/api/avatars/${p?.avatarId ?? 'default'}/image`, isActive: true },
            equippedTitle: null,
            nameStyle: { mode: p?.nameStyleMode ?? 'default', colors: p?.nameStyleColors ?? [], angle: p?.nameStyleAngle ?? undefined },
          },
          contribution: amount,
          shareBasisPoints: Math.min(10000, Math.round((amount / Math.max(1, Number(round.target))) * 10000)),
          trophy: rankIdx === 0 ? { type: 'arcane_chaser', name: '奥术追逐者', allStatBonus: 5 } : null,
          participationMedal: null,
        };
      }),
      nextCursor: paged.nextCursor,
      serverTime: new Date().toISOString(),
    };
  });

  // ============ EVENTS: ARCANE SACRIFICE ============
  app.get('/api/events/arcane-sacrifice', async (req, reply) => {
    const player = await requireAuth(req, reply);
    return buildSacrificeOverview(player.id);
  });

  app.post('/api/events/arcane-sacrifice/contributions', async (req, reply) => {
    const authPlayer = await requireAuth(req, reply);
    const rawBody = (req.body ?? {}) as any;

    const zSacrificeInput = z.object({
      resourceType: z.enum(['fish', 'gold', 'relic']),
      amount: z.number().int().min(1).optional(),
      quantity: z.number().int().min(1).optional(),
      fishRarity: z.string().optional(),
      rarity: z.string().optional(),
    });
    const parsedEnvelope = z.object({
      input: zSacrificeInput.optional(),
      resourceType: z.enum(['fish', 'gold', 'relic']).optional(),
      amount: z.number().int().min(1).optional(),
      quantity: z.number().int().min(1).optional(),
      fishRarity: z.string().optional(),
      rarity: z.string().optional(),
      idempotencyKey: z.string().trim().min(1).max(128).optional(),
      expectedContribution: z.number().int().min(0).optional(),
      playerLimitPercentage: z.number().optional(),
    }).parse(rawBody);

    const effectiveInput = parsedEnvelope.input ?? zSacrificeInput.parse(rawBody);
    const resourceType = effectiveInput.resourceType;
    const inputQuantity = effectiveInput.quantity ?? effectiveInput.amount ?? 1;
    const fishRarity = effectiveInput.rarity ?? effectiveInput.fishRarity ?? 'common';
    const headerIdemp = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].trim() : '';
    const idempotencyKey = (parsedEnvelope.idempotencyKey || headerIdemp || '').slice(0, 128) || null;

    if (resourceType === 'fish' && !['common', 'uncommon', 'fine', 'rare', 'epic'].includes(fishRarity)) {
      throw new AppError('INVALID_FISH_RARITY', '该稀有度不可用于奥术献祭。');
    }

    const today = chinaDate();
    const fishPointsMap: Record<string, number> = { common: 1, uncommon: 3, fine: 5, rare: 15, epic: 30 };

    const txOutcome = await withPlayerLock(authPlayer.id, async (tx) => {
      if (idempotencyKey) {
        const existing = (await tx.select().from(schema.arcaneSacrificeContributions).where(and(
          eq(schema.arcaneSacrificeContributions.playerId, authPlayer.id),
          eq(schema.arcaneSacrificeContributions.idempotencyKey, idempotencyKey),
        )))[0];
        if (existing) {
          const roundRow = (await tx.select().from(schema.arcaneSacrificeRounds).where(eq(schema.arcaneSacrificeRounds.id, existing.roundId)))[0];
          return {
            resourceType: existing.resourceType as 'fish' | 'gold' | 'relic',
            inputQuantity: Number(existing.inputQuantity || inputQuantity),
            contributionValue: Number(existing.amount),
            roundCompleted: Boolean(roundRow && (roundRow.status === 'completed' || Number(roundRow.progress) >= Number(roundRow.target))),
          };
        }
      }

      const lockedRoundRes = await tx.execute(sql`
        SELECT id, day_date, round_number, cycle_ordinal, resource_type, target, progress, status
        FROM "arcane_sacrifice_rounds"
        WHERE day_date = ${today} AND status = 'open'
        ORDER BY round_number ASC
        LIMIT 1
        FOR UPDATE
      `);
      const roundRow: any = (lockedRoundRes as any).rows?.[0] ?? (Array.isArray(lockedRoundRes) ? lockedRoundRes[0] : null);
      if (!roundRow) throw new AppError('ROUND_CLOSED', '当前没有可贡献的轮次。');
      if (roundRow.resource_type !== resourceType) {
        throw new AppError('WRONG_RESOURCE', `本轮需要献祭 ${roundRow.resource_type}。`);
      }

      let contributionValue = inputQuantity;
      if (resourceType === 'fish') {
        const fishDefs = await tx.select().from(schema.fish).where(eq(schema.fish.rarity, fishRarity));
        if (!fishDefs.length) throw new AppError('FISH_NOT_FOUND', '鱼种不存在。');
        const fishIdSet = new Set(fishDefs.map((f: any) => f.id));
        const invRows = await tx.select().from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.playerId, authPlayer.id));
        const matching = invRows
          .filter((i: any) => fishIdSet.has(i.fishId) && Number(i.quantity) > 0)
          .sort((a: any, b: any) => Number(Boolean(a.isLocked)) - Number(Boolean(b.isLocked)) || Number(b.quantity) - Number(a.quantity));
        const totalFish = matching.reduce((sum: number, i: any) => sum + Number(i.quantity), 0);
        if (totalFish < inputQuantity) throw new AppError('INSUFFICIENT_FISH', '鱼获数量不足。');

        let toConsume = inputQuantity;
        for (const item of matching) {
          if (toConsume <= 0) break;
          const take = Math.min(toConsume, Number(item.quantity));
          const updatedInv = await tx.update(schema.playerInventoryFish)
            .set({ quantity: sql`${schema.playerInventoryFish.quantity} - ${take}` })
            .where(and(
              eq(schema.playerInventoryFish.playerId, authPlayer.id),
              eq(schema.playerInventoryFish.fishId, item.fishId),
              sql`${schema.playerInventoryFish.quantity} >= ${take}`,
            ))
            .returning();
          if (!updatedInv.length) throw new AppError('INSUFFICIENT_FISH', '鱼获数量不足。');
          toConsume -= take;
        }
        if (toConsume > 0) throw new AppError('INSUFFICIENT_FISH', '鱼获数量不足。');
        contributionValue = inputQuantity * (fishPointsMap[fishRarity] ?? 1);
      } else if (resourceType === 'gold') {
        const deducted = await tx.update(schema.players)
          .set({ gold: sql`${schema.players.gold} - ${inputQuantity}` })
          .where(and(eq(schema.players.id, authPlayer.id), sql`${schema.players.gold} >= ${inputQuantity}`))
          .returning();
        if (!deducted.length) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
      } else {
        const deducted = await tx.update(schema.players)
          .set({ relics: sql`${schema.players.relics} - ${inputQuantity}` })
          .where(and(eq(schema.players.id, authPlayer.id), sql`${schema.players.relics} >= ${inputQuantity}`))
          .returning();
        if (!deducted.length) throw new AppError('INSUFFICIENT_RELICS', '遗物不足。');
      }

      await tx.insert(schema.arcaneSacrificeContributions).values({
        roundId: roundRow.id,
        playerId: authPlayer.id,
        resourceType,
        amount: contributionValue,
        inputQuantity,
        idempotencyKey,
      });

      const [updatedRound] = await tx.update(schema.arcaneSacrificeRounds)
        .set({ progress: sql`${schema.arcaneSacrificeRounds.progress} + ${contributionValue}` })
        .where(eq(schema.arcaneSacrificeRounds.id, roundRow.id))
        .returning();

      let roundCompleted = false;
      if (updatedRound && Number(updatedRound.progress) >= Number(updatedRound.target)) {
        roundCompleted = true;
        if (updatedRound.status === 'open') {
          const now = new Date();
          await tx.update(schema.arcaneSacrificeRounds).set({
            status: 'completed',
            completedAt: now,
            effectEndsAt: new Date(now.getTime() + 4 * 3600 * 1000),
          }).where(eq(schema.arcaneSacrificeRounds.id, roundRow.id));
        }
      }

      return { resourceType, inputQuantity, contributionValue, roundCompleted };
    });

    const overview = await buildSacrificeOverview(authPlayer.id);
    return {
      overview,
      contribution: {
        resourceType: txOutcome.resourceType,
        inputQuantity: txOutcome.inputQuantity,
        contribution: txOutcome.contributionValue,
        assetBalanceAfter: txOutcome.resourceType === 'gold'
          ? overview.availableAssets.gold
          : txOutcome.resourceType === 'relic'
            ? overview.availableAssets.relics
            : ((overview.availableAssets.fish as Record<string, number>)[fishRarity] ?? 0),
      },
      roundCompleted: txOutcome.roundCompleted,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/events/arcane-sacrifice/leaderboard', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const q = req.query as any;
    const resourceType = String(q.resourceType ?? 'gold');
    const limit = Math.min(50, Number(q.limit ?? 20));
    const today = chinaDate();
    const round = (await db.select().from(schema.arcaneSacrificeRounds).where(and(
      eq(schema.arcaneSacrificeRounds.dayDate, today), eq(schema.arcaneSacrificeRounds.resourceType, resourceType),
    )).orderBy(asc(schema.arcaneSacrificeRounds.roundNumber)).limit(1))[0];
    if (!round) return { resourceType, items: [], currentPlayer: null, nextCursor: null, serverTime: new Date().toISOString() };
    const contribs = await db.select().from(schema.arcaneSacrificeContributions).where(eq(schema.arcaneSacrificeContributions.roundId, round.id));
    const totals = new Map<string, number>();
    for (const c of contribs) totals.set(c.playerId, (totals.get(c.playerId) ?? 0) + c.amount);
    const players = await db.select().from(schema.players);
    const pMap = new Map(players.map((p) => [p.id, p]));
    const sorted = [...totals.entries()].sort((a, b) => b[1] - a[1]);
    const paged = paginateSlice(sorted, q.cursor, limit);
    return {
      resourceType,
      items: paged.items.map(([pid, amount], i) => {
        const p = pMap.get(pid);
        return {
          rank: paged.offset + i + 1,
          contribution: amount,
          reachedContributionAt: null,
          identity: p ? { publicId: p.publicId, nickname: p.nickname, guildTag: null, level: p.level, avatar: { id: 'moonfall-scout', name: '溪谷巡游者', imagePath: '/fish/b_001_common_01.webp', isActive: true }, equippedTitle: null, nameStyle: { mode: 'default' } } : null,
          isCurrentPlayer: pid === player.id,
        };
      }),
      currentPlayer: totals.has(player.id) ? { rank: sorted.findIndex(([pid]) => pid === player.id) + 1, contribution: totals.get(player.id) } : null,
      nextCursor: paged.nextCursor,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/events/arcane-sacrifice/rewards', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const q = (req.query ?? {}) as any;
    const limit = Math.min(30, Math.max(1, Number(q.limit ?? 20)));
    const offset = parseOffsetCursor(q.cursor);
    const [rawRounds, players, contribRows] = await Promise.all([
      db.select().from(schema.arcaneSacrificeRounds).where(eq(schema.arcaneSacrificeRounds.status, 'completed')).orderBy(desc(schema.arcaneSacrificeRounds.completedAt), asc(schema.arcaneSacrificeRounds.id)).limit(limit + 1).offset(offset),
      db.select().from(schema.players),
      db.select().from(schema.arcaneSacrificeContributions),
    ]);
    const { items: rounds, nextCursor } = finalizePage(rawRounds, offset, limit);
    const pMap = new Map(players.map((p) => [p.id, p]));
    const contribsByRound = new Map<string, Map<string, number>>();
    for (const c of contribRows) {
      const m = contribsByRound.get(c.roundId) ?? new Map<string, number>();
      m.set(c.playerId, (m.get(c.playerId) ?? 0) + Number(c.amount ?? 0));
      contribsByRound.set(c.roundId, m);
    }
    return {
      items: rounds.map((r) => {
        const roundContribs = contribsByRound.get(r.id) ?? new Map<string, number>();
        const sorted = [...roundContribs.entries()].sort((a, b) => b[1] - a[1]);
        const winners: any[] = [];
        if (sorted[0]) {
          const [leaderId, amount] = sorted[0];
          const lp = pMap.get(leaderId);
          if (lp) {
            winners.push({
              rank: 1,
              isCurrentPlayer: leaderId === player.id,
              trophy: { type: 'arcane_chaser', name: '奥术追逐者', allStatBonus: 5 },
              participationMedal: null,
              identity: {
                publicId: lp.publicId,
                nickname: lp.nickname,
                guildTag: null,
                level: lp.level,
                avatar: { id: lp.avatarId, name: lp.avatarId, imagePath: `/api/avatars/${lp.avatarId}/image`, isActive: true },
                equippedTitle: null,
                nameStyle: { mode: lp.nameStyleMode, colors: lp.nameStyleColors ?? [], angle: lp.nameStyleAngle ?? undefined },
              },
              contribution: amount,
              shareBasisPoints: Math.min(10000, Math.round((amount / Math.max(1, Number(r.target))) * 10000)),
            });
          }
        }
        return {
          roundId: r.id,
          id: r.id,
          activityDate: r.dayDate,
          dayDate: r.dayDate,
          roundNumber: r.roundNumber,
          resourceType: r.resourceType,
          target: Number(r.target),
          participantCount: sorted.length,
          completedAt: (r.completedAt ?? r.opensAt).toISOString(),
          winners,
          randomWinnerCount: 0,
        };
      }),
      nextCursor,
      serverTime: new Date().toISOString(),
    };
  });

  // ============ GLOBAL NOTIFICATIONS ============
  app.get('/api/fishing/global-notifications/history', async (req, reply) => {
    const q = (req.query ?? {}) as any;
    const limit = Math.min(50, Math.max(1, Number(q.limit ?? 20)));
    const offset = parseOffsetCursor(q.cursor);
    const category = String(q.category ?? 'arcane');
    const [players, fish, biomeRows] = await Promise.all([
      db.select().from(schema.players),
      db.select().from(schema.fish),
      db.select().from(schema.biomes),
    ]);
    const pMap = new Map(players.map((p) => [p.id, p]));
    const fishMap = new Map(fish.map((f) => [f.id, f]));
    const biomeMap = new Map(biomeRows.map((biome) => [biome.id, biome]));
    const fetchedRows = category === 'gift_box'
      ? await db.select().from(schema.globalNotifications)
        .where(eq(schema.globalNotifications.kind, 'arcane_surge_gift_box'))
        .orderBy(desc(schema.globalNotifications.startsAt), asc(schema.globalNotifications.id)).limit(limit + 1).offset(offset)
      : ['exotic', 'arcane'].includes(category)
        ? (await db.select({ notification: schema.globalNotifications })
          .from(schema.globalNotifications)
          .innerJoin(schema.fish, eq(schema.fish.id, schema.globalNotifications.fishId))
          .where(and(eq(schema.globalNotifications.kind, 'rare_catch'), eq(schema.fish.rarity, category)))
          .orderBy(desc(schema.globalNotifications.startsAt), asc(schema.globalNotifications.id)).limit(limit + 1).offset(offset))
          .map((row) => row.notification)
        : [];
    const { items: rawRows, nextCursor } = finalizePage(fetchedRows, offset, limit);
    return {
      items: rawRows.map((n) => {
        const p = pMap.get(n.playerId);
        const f = n.fishId ? fishMap.get(n.fishId) : null;
        return {
          id: n.id, kind: n.kind,
          startsAt: n.startsAt.toISOString(), endsAt: n.endsAt.toISOString(),
          identity: p ? { publicId: p.publicId, nickname: p.nickname, guildTag: null, level: p.level, avatar: { id: 'moonfall-scout', name: '溪谷巡游者', imagePath: '/fish/b_001_common_01.webp', isActive: true }, equippedTitle: null, nameStyle: { mode: 'default' } } : null,
          fish: f ? { id: f.id, name: f.name, biomeId: f.biomeId, biomeName: biomeMap.get(f.biomeId)?.name ?? f.biomeId, rarity: f.rarity } : null,
          item: n.kind === 'arcane_surge_gift_box'
            ? { id: 'relic_fragment_gift_box', name: '遗物碎片礼盒', imagePath: '/items/relic-fragment-gift-box.webp' }
            : undefined,
          quantity: n.quantity,
          caughtAt: n.startsAt.toISOString(),
        };
      }),
      nextCursor,
    };
  });

  // ============ SPONSORSHIP ============
  app.get('/api/sponsorship/me', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const credits = await db.select().from(schema.sponsorshipCredits).where(eq(schema.sponsorshipCredits.playerId, player.id));
    const totalPoints = credits.reduce((sum, r) => sum + Number(r.points ?? 0), 0);
    return {
      points: totalPoints,
      totalPoints,
      redemptionEnabled: true,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/sponsorship/credits', async (req) => {
    const q = (req.query ?? {}) as any;
    const limit = Math.min(50, Math.max(1, Number(q.limit ?? 50)));
    const offset = parseOffsetCursor(q.cursor);
    const rawRows = await db.select().from(schema.sponsorshipCredits).orderBy(desc(schema.sponsorshipCredits.createdAt), asc(schema.sponsorshipCredits.id)).limit(limit + 1).offset(offset);
    const { items: rows, nextCursor } = finalizePage(rawRows, offset, limit);
    const players = await db.select().from(schema.players);
    const pMap = new Map(players.map((p) => [p.id, p]));
    return {
      items: rows.map((r) => {
        const p = pMap.get(r.playerId);
        return { id: r.id, points: r.points, source: r.source, createdAt: r.createdAt.toISOString(), player: p ? { publicId: p.publicId, nickname: p.nickname, level: p.level } : null };
      }),
      nextCursor,
    };
  });

  const redeemCdkBatchHandler = async (req: any, reply: any) => {
    const authPlayer = await requireAuth(req, reply);
    const rawBody = (req.body ?? {}) as any;
    const parsed = z.object({
      codes: z.array(z.string().trim().min(1).max(32)).min(1).max(100),
      idempotencyKey: z.string().trim().min(1).max(128).optional(),
    }).parse({
      codes: rawBody.codes ?? [],
      idempotencyKey: rawBody.idempotencyKey,
    });

    const headerIdemp = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].trim() : '';
    const idempotencyKey = (parsed.idempotencyKey || headerIdemp || '').slice(0, 128) || null;
    const zeroRewards = () => ({
      itemQuantity: 0,
      gold: 0,
      relics: 0,
      fragments: 0,
      chestQuantity: 0,
      dualRodEarlyAccessGranted: false,
    });

    return withPlayerLock(authPlayer.id, async (tx) => {
      const idempCacheKey = idempotencyKey
        ? `cdk-idemp:${crypto.createHash('sha256').update(`${authPlayer.id}:${idempotencyKey}`).digest('hex').slice(0, 48)}`
        : null;
      if (idempCacheKey) {
        const cached = (await tx.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, idempCacheKey)))[0];
        if (cached?.value && typeof cached.value === 'object') {
          return cached.value;
        }
      }

      const redemptions: Array<{
        code: string;
        status: string;
        success: boolean;
        message: string;
        rewards: {
          itemQuantity: number;
          gold: number;
          relics: number;
          fragments: number;
          chestQuantity: number;
          dualRodEarlyAccessGranted: boolean;
        };
        globalBuff?: { queuePosition: number } | null;
      }> = [];
      let redeemedCount = 0;
      let invalidCount = 0;
      const seenInBatch = new Set<string>();
      const now = new Date();

      for (const rawCode of parsed.codes) {
        const code = rawCode.trim();
        if (seenInBatch.has(code)) {
          invalidCount += 1;
          redemptions.push({
            code,
            status: 'duplicate',
            success: false,
            message: '批次内重复兑换码。',
            rewards: zeroRewards(),
          });
          continue;
        }
        seenInBatch.add(code);

        const cdk = (await tx.select().from(schema.cdkCodes).where(eq(schema.cdkCodes.code, code)))[0];
        if (!cdk) {
          invalidCount += 1;
          redemptions.push({ code, status: 'invalid', success: false, message: '兑换码无效。', rewards: zeroRewards() });
          continue;
        }
        if (cdk.expiresAt && cdk.expiresAt <= now) {
          invalidCount += 1;
          redemptions.push({ code, status: 'expired', success: false, message: '兑换码已过期。', rewards: zeroRewards() });
          continue;
        }

        const already = (await tx.select().from(schema.cdkRedemptions).where(and(
          eq(schema.cdkRedemptions.code, code),
          eq(schema.cdkRedemptions.playerId, authPlayer.id),
        )))[0];
        if (already) {
          invalidCount += 1;
          redemptions.push({ code, status: 'already_redeemed', success: false, message: '已兑换过该礼包码。', rewards: zeroRewards() });
          continue;
        }

        const reserved = await tx.update(schema.cdkCodes)
          .set({ redemptions: sql`${schema.cdkCodes.redemptions} + 1` })
          .where(and(
            eq(schema.cdkCodes.code, code),
            sql`${schema.cdkCodes.redemptions} < ${schema.cdkCodes.maxRedemptions}`,
            sql`(${schema.cdkCodes.expiresAt} IS NULL OR ${schema.cdkCodes.expiresAt} > now())`,
          ))
          .returning();
        if (!reserved.length) {
          invalidCount += 1;
          redemptions.push({ code, status: 'exhausted', success: false, message: '兑换码已用完。', rewards: zeroRewards() });
          continue;
        }

        const insertedRedemption = await tx.insert(schema.cdkRedemptions)
          .values({ code, playerId: authPlayer.id })
          .onConflictDoNothing()
          .returning();
        if (!insertedRedemption.length) {
          await tx.update(schema.cdkCodes)
            .set({ redemptions: sql`GREATEST(0, ${schema.cdkCodes.redemptions} - 1)` })
            .where(eq(schema.cdkCodes.code, code));
          invalidCount += 1;
          redemptions.push({ code, status: 'already_redeemed', success: false, message: '已兑换过该礼包码。', rewards: zeroRewards() });
          continue;
        }

        const payload = (cdk.payload ?? {}) as any;
        const gold = Math.max(0, Number(payload.gold ?? 0));
        const relics = Math.max(0, Number(payload.relics ?? 0));
        const fragments = Math.max(0, Number(payload.fragments ?? 0));
        const itemQuantity = Math.max(0, Number(payload.itemQuantity ?? payload.giftBoxQuantity ?? 0));
        const chestId = typeof payload.chestId === 'string' && payload.chestId ? payload.chestId : null;
        const chestQuantity = chestId ? Math.max(1, Number(payload.chestQuantity ?? payload.quantity ?? 1)) : 0;
        const dualRodEarlyAccessGranted = Boolean(payload.dualRodEarlyAccess ?? payload.dualRodEarlyAccessGranted ?? false);

        if (gold > 0 || relics > 0 || fragments > 0) {
          await tx.update(schema.players).set({
            gold: sql`${schema.players.gold} + ${gold}`,
            relics: sql`${schema.players.relics} + ${relics}`,
            fragments: sql`${schema.players.fragments} + ${fragments}`,
          }).where(eq(schema.players.id, authPlayer.id));
        }

        if (chestId && chestQuantity > 0) {
          await tx.insert(schema.playerChests)
            .values({ playerId: authPlayer.id, chestId, quantity: chestQuantity })
            .onConflictDoUpdate({
              target: [schema.playerChests.playerId, schema.playerChests.chestId],
              set: { quantity: sql`${schema.playerChests.quantity} + ${chestQuantity}` },
            });
        }

        if (itemQuantity > 0) {
          const itemKey = `player-items:${authPlayer.id}`;
          const itemRow = (await tx.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, itemKey)))[0];
          const prevItems = (itemRow?.value && typeof itemRow.value === 'object') ? { ...(itemRow.value as Record<string, number>) } : {};
          const itemId = typeof payload.itemId === 'string' && payload.itemId ? payload.itemId : 'relic-fragment-gift-box';
          prevItems[itemId] = Number(prevItems[itemId] ?? 0) + itemQuantity;
          await tx.insert(schema.globalSettings)
            .values({ key: itemKey, value: prevItems })
            .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: prevItems, updatedAt: new Date() } });
        }

        if (dualRodEarlyAccessGranted) {
          const earlyKey = `dualRodEarlyAccess:${authPlayer.id}`;
          const earlyVal = { granted: true, code, grantedAt: new Date().toISOString() };
          await tx.insert(schema.globalSettings)
            .values({ key: earlyKey, value: earlyVal })
            .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: earlyVal, updatedAt: new Date() } });
        }

        redeemedCount += 1;
        redemptions.push({
          code,
          status: 'redeemed',
          success: true,
          message: '兑换成功。',
          rewards: {
            itemQuantity,
            gold,
            relics,
            fragments,
            chestQuantity,
            dualRodEarlyAccessGranted,
          },
          globalBuff: null,
        });
      }

      const responsePayload = {
        redemptions,
        redeemedCount,
        invalidCount,
        results: redemptions,
        serverTime: new Date().toISOString(),
      };

      if (idempCacheKey) {
        await tx.insert(schema.globalSettings)
          .values({ key: idempCacheKey, value: responsePayload })
          .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: responsePayload, updatedAt: new Date() } });
      }

      return responsePayload;
    });
  };

  app.post('/api/sponsorship/cdks/redeem-batch', redeemCdkBatchHandler);
  app.get('/api/sponsorship/cdks/redeem-batch', redeemCdkBatchHandler);

  app.get('/api/fishing/custom-statistics/history', async (req, reply) => {
    return { items: [] };
  });
}

function groupForLevel(level: number): string {
  if (level < 50) return 'rookie';
  if (level < 500) return 'wave';
  return 'tide';
}

async function tournamentPublic(
  t: typeof schema.tournaments.$inferSelect,
  myRegs: any[],
  biomeMap: Map<string, any>,
  fishMap: Map<string, any>,
  eligible = true,
  playerLevel = 1,
) {
  const rawTargets = (t.targets as Array<{ fishId: string; rarity: string; pointsPerFish: number }>) ?? [];
  const allRegs = await db.select().from(schema.tournamentRegistrations).where(eq(schema.tournamentRegistrations.tournamentId, t.id));
  const myReg = myRegs.find((r) => r.tournamentId === t.id);
  const targets = rawTargets.map((tg) => ({
    score: 0,
    fishId: tg.fishId,
    rarity: tg.rarity,
    pointsPerFish: tg.pointsPerFish,
    caughtQuantity: 0,
    name: fishMap.get(tg.fishId)?.name ?? '',
  }));
  const groupDefs = [
    { id: 'rookie', name: '新星组' },
    { id: 'wave', name: '逐浪组' },
    { id: 'tide', name: '听潮组' },
  ];
  const groups = groupDefs.map((gd) => ({
    id: gd.id,
    name: gd.name,
    biomeId: t.biomeId,
    registeredCount: allRegs.filter((r) => r.groupId === gd.id).length,
    targets,
  }));
  const canOpen = t.status === 'scheduled' || t.status === 'active';
  return {
    id: t.id,
    type: t.type,
    sequence: t.sequence,
    status: t.status,
    biomeId: t.biomeId,
    biomeName: biomeMap.get(t.biomeId)?.name ?? '',
    startAt: t.startAt.toISOString(),
    endAt: t.endAt.toISOString(),
    registeredCount: allRegs.length,
    registeredGuildCount: allRegs.length,
    myGroupId: myReg?.groupId ?? null,
    defaultGroupId: myReg?.groupId ?? groupForLevel(playerLevel),
    isRegistered: !!myReg,
    registered: !!myReg,
    entryStatus: myReg ? 'registered' : null,
    canRegister: canOpen && eligible && !myReg,
    targets,
    groups,
  };
}

async function guildTournamentPublic(
  t: typeof schema.tournaments.$inferSelect,
  myGuild: typeof schema.guildMembers.$inferSelect | undefined,
  biomeMap: Map<string, any>,
  fishMap: Map<string, any>,
) {
  const rawTargets = (t.targets as Array<{ fishId: string; rarity: string; pointsPerFish: number }>) ?? [];
  const allRegs = await db.select().from(schema.tournamentRegistrations).where(eq(schema.tournamentRegistrations.tournamentId, t.id));
  const myGuildReg = myGuild ? allRegs.find((r) => r.guildId === myGuild.guildId) : undefined;
  const targets = rawTargets.map((tg) => ({
    score: 0,
    fishId: tg.fishId,
    rarity: tg.rarity,
    pointsPerFish: tg.pointsPerFish,
    caughtQuantity: 0,
    name: fishMap.get(tg.fishId)?.name ?? '',
  }));
  const canOpen = t.status === 'scheduled' || t.status === 'active';
  const guildScore = Number(myGuildReg?.score ?? 0);
  const group = {
    id: 'map-1-a',
    groupSlot: 1,
    biomeSlot: 1,
    biomeId: t.biomeId,
    guildScore,
    memberContribution: 0,
    targets,
  };
  return {
    id: t.id,
    type: t.type,
    sequence: t.sequence,
    status: t.status,
    biomeId: t.biomeId,
    assignedBiomeId: t.biomeId,
    biomeName: biomeMap.get(t.biomeId)?.name ?? '',
    startAt: t.startAt.toISOString(),
    endAt: t.endAt.toISOString(),
    registeredCount: allRegs.length,
    registeredGuildCount: allRegs.filter((r) => !!r.guildId).length,
    entryStatus: myGuildReg ? 'registered' : null,
    canRegister: canOpen && !!myGuild && myGuild.role !== 'member' && !myGuildReg,
    guildScore,
    guildRank: myGuildReg?.rank ?? null,
    memberContribution: 0,
    targets,
    groups: [group],
  };
}

async function buildSacrificeOverview(playerId: string) {
  const today = chinaDate();
  const [rounds, contributions, inv, playerRow, trophies] = await Promise.all([
    db.select().from(schema.arcaneSacrificeRounds).where(eq(schema.arcaneSacrificeRounds.dayDate, today)).orderBy(asc(schema.arcaneSacrificeRounds.roundNumber)),
    db.select().from(schema.arcaneSacrificeContributions).where(eq(schema.arcaneSacrificeContributions.playerId, playerId)),
    db.select().from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.playerId, playerId)),
    db.select().from(schema.players).where(eq(schema.players.id, playerId)),
    db.select().from(schema.playerTrophies).where(eq(schema.playerTrophies.playerId, playerId)),
  ]);
  const trophyCounts = { arcane_chaser: 0, arcane_chased: 0 };
  for (const t of trophies) if (t.trophyId in trophyCounts) trophyCounts[t.trophyId as keyof typeof trophyCounts] += 1;

  const completed = rounds.filter((r) => r.status === 'completed');
  const current = rounds.find((r) => r.status === 'open') ?? null;
  const nextTypes = ['fish', 'gold', 'relic'];
  const resourceType = current?.resourceType ?? null;
  const surge = completed[completed.length - 1];

  const fish = await db.select().from(schema.fish);
  const fishMap = new Map(fish.map((f) => [f.id, f]));
  const fishAssets: Record<string, number> = {};
  for (const i of inv) {
    const def = fishMap.get(i.fishId);
    if (def && ['common', 'uncommon', 'fine', 'rare', 'epic'].includes(def.rarity)) {
      fishAssets[def.rarity] = (fishAssets[def.rarity] ?? 0) + i.quantity;
    }
  }

  const displayRounds = rounds.length > 0 ? rounds : [1, 2].map((roundNumber) => ({
    id: `virtual_${today}_${roundNumber}`,
    dayDate: today,
    roundNumber,
    status: 'scheduled',
    cycleOrdinal: 0,
    resourceType: roundNumber === 1 ? 'fish' : 'gold',
    target: roundNumber === 1 ? 4862900 : 3000000,
    progress: 0,
    opensAt: new Date(Date.now() + (roundNumber - 1) * 4 * 3600000),
    completedAt: null,
    rewardSettlesAt: null,
    settledAt: null,
    effectEndsAt: null,
  }));

  const playerContrib = contributions.filter((c) => c.roundId === current?.id);
  const todayRoundIds = new Set(rounds.map((r) => r.id));
  const todayContrib = { fish: 0, gold: 0, relic: 0 };
  for (const c of contributions) {
    if (!todayRoundIds.has(c.roundId)) continue;
    if (c.resourceType === 'fish') todayContrib.fish += c.amount;
    if (c.resourceType === 'gold') todayContrib.gold += c.amount;
    if (c.resourceType === 'relic') todayContrib.relic += c.amount;
  }

  const nextResourceType = current
    ? nextTypes[(Math.max(0, nextTypes.indexOf(current.resourceType)) + 1) % 3]
    : nextTypes[completed.length % 3];
  const leaderboard = await sacrificeLeaderboard(today, playerId);

  return {
    status: 'ready',
    serverTime: new Date().toISOString(),
    day: { date: today, startsAt: dayStart().toISOString(), endsAt: nextChinaMidnight().toISOString(), completedRounds: completed.length, isCarriedOver: false },
    rounds: displayRounds.map((r) => ({
      roundNumber: r.roundNumber,
      status: r.status,
      cycleOrdinal: r.cycleOrdinal,
      resourceType: r.resourceType,
      target: r.target,
      progress: r.progress,
      remaining: Math.max(0, r.target - r.progress),
      opensAt: r.opensAt.toISOString(),
      completedAt: r.completedAt?.toISOString() ?? null,
      rewardSettlesAt: (r as any).rewardSettlesAt?.toISOString?.() ?? null,
      settledAt: (r as any).settledAt?.toISOString?.() ?? null,
      effectEndsAt: r.effectEndsAt?.toISOString() ?? null,
    })),
    currentRound: current ? {
      roundNumber: current.roundNumber,
      status: current.status,
      cycleOrdinal: current.cycleOrdinal,
      resourceType: current.resourceType,
      target: current.target,
      progress: current.progress,
      remaining: Math.max(0, current.target - current.progress),
      opensAt: current.opensAt.toISOString(),
      completedAt: current.completedAt?.toISOString() ?? null,
      rewardSettlesAt: null,
      settledAt: null,
      effectEndsAt: current.effectEndsAt?.toISOString() ?? null,
    } : null,
    nextResourceType,
    surge: surge && surge.effectEndsAt && surge.effectEndsAt > new Date()
      ? { isActive: true, startedAt: surge.completedAt?.toISOString(), endsAt: surge.effectEndsAt.toISOString(), nextBoundaryAt: surge.effectEndsAt.toISOString() }
      : { isActive: false, startedAt: null, endsAt: null, nextBoundaryAt: null },
    todayContributions: todayContrib,
    currentPlayerRoundContribution: current ? {
      contribution: playerContrib.reduce((s, c) => s + c.amount, 0),
      remaining: Math.max(0, current.target - playerContrib.reduce((s, c) => s + c.amount, 0)),
      limitBasisPoints: 10000,
    } : null,
    availableAssets: {
      gold: playerRow[0].gold,
      relics: playerRow[0].relics,
      fish: { common: fishAssets.common ?? 0, uncommon: fishAssets.uncommon ?? 0, fine: fishAssets.fine ?? 0, rare: fishAssets.rare ?? 0, epic: fishAssets.epic ?? 0 },
    },
    rewards: {
      leaderboardTrophy: { type: 'arcane_chaser', name: '奥术追逐者', allStatBonus: 5 },
      randomTrophy: { type: 'arcane_chased', name: '被奥术追逐者', allStatBonus: 5 },
      participationMedal: { type: 'arcane_researcher', name: '奥术研究员', allStatBonus: 2 },
      randomWinnerLimit: 3,
      randomGroupSize: 15,
      minimumRandomWinnerCount: 3,
      randomShareThresholdBasisPoints: 100,
      participationShareThresholdBasisPoints: 50,
      playerTrophies: { counts: { ...trophyCounts, arcane_researcher: 0 }, totalStatBonus: (trophyCounts.arcane_chaser + trophyCounts.arcane_chased) * 5 },
    },
    rotationVersion: 'arcane-sacrifice-rotation-v1',
    targetFormulaVersion: 'arcane-sacrifice-target-v2',
    fishPoints: { common: 1, uncommon: 3, fine: 5, rare: 15, epic: 30 },
    todayLeaderboard: leaderboard,
    currentPlayerRank: leaderboard.find((e: any) => e.isCurrentPlayer)?.rank ?? null,
  };
}

async function sacrificeLeaderboard(today: string, currentPlayerId: string) {
  const round = (await db.select().from(schema.arcaneSacrificeRounds).where(and(
    eq(schema.arcaneSacrificeRounds.dayDate, today), eq(schema.arcaneSacrificeRounds.status, 'open'),
  )).orderBy(desc(schema.arcaneSacrificeRounds.roundNumber)).limit(1))[0];
  if (!round) return [];
  const contribs = await db.select().from(schema.arcaneSacrificeContributions).where(eq(schema.arcaneSacrificeContributions.roundId, round.id));
  const totals = new Map<string, number>();
  for (const c of contribs) totals.set(c.playerId, (totals.get(c.playerId) ?? 0) + c.amount);
  const players = await db.select().from(schema.players);
  const pMap = new Map(players.map((p) => [p.id, p]));
  const sorted = [...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20);
  return sorted.map(([pid, amount], i) => {
    const p = pMap.get(pid);
    return {
      rank: i + 1,
      contribution: amount,
      reachedContributionAt: null,
      identity: p ? { publicId: p.publicId, nickname: p.nickname, guildTag: null, level: p.level, avatar: { id: 'moonfall-scout', name: '溪谷巡游者', imagePath: '/fish/b_001_common_01.webp', isActive: true }, equippedTitle: null, nameStyle: { mode: 'default' } } : null,
      isCurrentPlayer: pid === currentPlayerId,
    };
  });
}

function dayStart(): Date {
  const now = new Date();
  const china = new Date(now.getTime() + 8 * 3600 * 1000);
  return new Date(Date.UTC(china.getUTCFullYear(), china.getUTCMonth(), china.getUTCDate(), 0, 0, 0) - 8 * 3600 * 1000);
}

function nextChinaMidnight(): Date {
  const now = new Date();
  const china = new Date(now.getTime() + 8 * 3600 * 1000);
  return new Date(Date.UTC(china.getUTCFullYear(), china.getUTCMonth(), china.getUTCDate() + 1, 0, 0, 0) - 8 * 3600 * 1000);
}

const WEEKLY_SHOP_AVATARS = [
  { id: 'weekly_avatar_cloud_tide_courier', name: '云汐旅人', description: '永久解锁的原创头像。', price: 600000, weeklyLimit: 1, avatarId: '14000000-0000-4000-8000-000000000001' },
  { id: 'weekly_avatar_sunlit_reef_herald', name: '晴礁报潮者', description: '永久解锁的原创头像。', price: 600000, weeklyLimit: 1, avatarId: '14000000-0000-4000-8000-000000000004' },
  { id: 'weekly_avatar_reedwind_lantern_artisan', name: '苇风鱼灯师', description: '永久解锁的原创头像。', price: 600000, weeklyLimit: 1, avatarId: '14000000-0000-4000-8000-000000000007' },
  { id: 'weekly_avatar_prism_navigator', name: '棱流领航者', description: '永久解锁的高阶原创头像。', price: 1200000, weeklyLimit: 1, avatarId: '14000000-0000-4000-8000-000000000002' },
  { id: 'weekly_avatar_astral_tide_observer', name: '星汐观测者', description: '永久解锁的高阶原创头像。', price: 1200000, weeklyLimit: 1, avatarId: '14000000-0000-4000-8000-000000000005' },
  { id: 'weekly_avatar_stormtide_ranger', name: '雷潮巡弋者', description: '永久解锁的高阶原创头像。', price: 1200000, weeklyLimit: 1, avatarId: '14000000-0000-4000-8000-000000000008' },
  { id: 'weekly_avatar_celestial_sovereign', name: '星海潮冕', description: '永久解锁的最高阶典藏头像。', price: 2000000, weeklyLimit: 1, avatarId: '14000000-0000-4000-8000-000000000003' },
  { id: 'weekly_avatar_leviathan_oracle', name: '鲲潮神谕', description: '永久解锁的最高阶典藏头像。', price: 2000000, weeklyLimit: 1, avatarId: '14000000-0000-4000-8000-000000000006' },
  { id: 'weekly_avatar_solar_tide_archon', name: '曜潮执政官', description: '永久解锁的最高阶典藏头像。', price: 2000000, weeklyLimit: 1, avatarId: '14000000-0000-4000-8000-000000000009' },
];
const WEEKLY_SHOP_TITLES = [
  { id: 'weekly_title_cloud_tide_roamer', titleId: 'weekly_shop_cloud_tide_roamer', name: '云汐漫游者', description: '愿每一次出发都有潮声相伴。', price: 450000, style: { textColor: '#0B5E68', backgroundColor: '#E1F7F5', borderColor: '#49B4BE', borderEffect: 'tournament-tide' } },
  { id: 'weekly_title_deep_blue_dreamer', titleId: 'weekly_shop_deep_blue_dreamer', name: '深蓝异想家', description: '在无人抵达的水色里继续想象。', price: 900000, style: { textColor: '#DCEEFF', backgroundColor: '#0B2A50', borderColor: '#3D8EDB', borderEffect: 'tournament-abyss' } },
  { id: 'weekly_title_stellar_guide', titleId: 'weekly_shop_stellar_guide', name: '星海引路人', description: '以星光标记远方，以潮汐校准归途。', price: 1400000, style: { textColor: '#F6EEFF', backgroundColor: '#211747', borderColor: '#B48AFF', borderEffect: 'tournament-stellar' } },
  { id: 'weekly_title_all_tides_sovereign', titleId: 'weekly_shop_all_tides_sovereign', name: '万象潮主', description: '万千潮汐在此交汇，唯此名回应星海。', price: 2000000, style: { textColor: '#FFE8A3', backgroundColor: '#2E1D32', borderColor: '#F0BA4D', borderEffect: 'tournament-sovereign' } },
];
const WEEKLY_MASTERY_PRODUCTS = [
  ['common', '普通专精补给', 50000, 5, 1000], ['uncommon', '罕见专精补给', 100000, 3, 600],
  ['fine', '精良专精补给', 120000, 3, 300], ['rare', '稀有专精补给', 150000, 2, 90],
  ['epic', '史诗专精补给', 180000, 2, 24], ['legendary', '传说专精补给', 240000, 2, 8],
  ['mythic', '神话专精补给', 300000, 2, 3], ['exotic', '奇异专精补给', 600000, 2, 1],
  ['arcane', '奥秘专精补给', 1200000, 1, 1],
] as const;
const RARITY_NAMES: Record<string, string> = { common: '普通', uncommon: '罕见', fine: '精良', rare: '稀有', epic: '史诗', legendary: '传说', mythic: '神话', exotic: '奇异', arcane: '奥秘' };

function weeklyShopWindow() {
  const now = new Date();
  const china = new Date(now.getTime() + 8 * 3600_000);
  const day = (china.getUTCDay() + 6) % 7;
  const mondayUtc = Date.UTC(china.getUTCFullYear(), china.getUTCMonth(), china.getUTCDate() - day) - 8 * 3600_000;
  return { weekStart: chinaDate(new Date(mondayUtc)), resetsAt: new Date(mondayUtc + 7 * 86400_000).toISOString() };
}

function weeklyShopSettingKey(playerId: string) {
  return `weekly-shop:${playerId}:${weeklyShopWindow().weekStart}`;
}

async function loadWeeklyShopPurchaseState(playerId: string) {
  const row = (await db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, weeklyShopSettingKey(playerId))))[0];
  const value = row?.value as { spentPoints?: number; purchased?: Record<string, number> } | undefined;
  return { spentPoints: Number(value?.spentPoints ?? 0), purchased: value?.purchased ?? {} };
}

async function saveWeeklyShopPurchaseState(playerId: string, value: { spentPoints: number; purchased: Record<string, number> }) {
  const key = weeklyShopSettingKey(playerId);
  await db.insert(schema.globalSettings).values({ key, value }).onConflictDoUpdate({ target: schema.globalSettings.key, set: { value, updatedAt: new Date() } });
}

async function ensureWeeklyAvatars() {
  for (const item of WEEKLY_SHOP_AVATARS) {
    await db.insert(schema.avatars).values({ id: item.avatarId, name: item.name, imagePath: `/api/avatars/${item.avatarId}/image`, source: 'weekly', isActive: true, orderIndex: 100 })
      .onConflictDoNothing();
  }
}

async function ensureWeeklyTitles() {
  for (const item of WEEKLY_SHOP_TITLES) {
    await db.insert(schema.titles).values({ id: item.titleId, name: item.name, description: item.description, imagePath: '', textColor: item.style.textColor, backgroundColor: item.style.backgroundColor, borderColor: item.style.borderColor, borderEffect: null, isInternal: false })
      .onConflictDoNothing();
  }
}

async function weeklyShopState(playerId: string) {
  const player = (await db.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
  if (!player) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。', 404);
  await Promise.all([ensureWeeklyAvatars(), ensureWeeklyTitles()]);
  const [events, ownedAvatars, purchaseState, ownedTitles, targets, progressRows, fishRows] = await Promise.all([
    db.select().from(schema.weeklyTournamentCatchEvents).where(eq(schema.weeklyTournamentCatchEvents.playerId, playerId)),
    db.select().from(schema.playerAvatars).where(eq(schema.playerAvatars.playerId, playerId)),
    loadWeeklyShopPurchaseState(playerId),
    db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `player-lighthouse-titles:${playerId}`)),
    db.select().from(schema.masteryTargets).orderBy(asc(schema.masteryTargets.biomeId), asc(schema.masteryTargets.levelIndex)),
    db.select().from(schema.playerMasteryProgress).where(eq(schema.playerMasteryProgress.playerId, playerId)),
    db.select().from(schema.fish),
  ]);
  const window = weeklyShopWindow();
  const earnedPoints = events.reduce((sum, event) => sum + Number(event.points), 0);
  const spentPoints = purchaseState.spentPoints;
  const availablePoints = Math.max(0, earnedPoints - spentPoints);
  const ownedAvatarIds = new Set(ownedAvatars.map((row) => row.avatarId));
  const ownedTitleIds = new Set(Array.isArray(ownedTitles[0]?.value) ? ownedTitles[0].value.filter((item): item is string => typeof item === 'string') : []);
  const progressMap = new Map(progressRows.map((row) => [row.targetId, row]));
  const fishMap = new Map(fishRows.map((row) => [row.id, row]));
  const biomeRows = await db.select().from(schema.biomes);
  const biomeMap = new Map(biomeRows.map((row) => [row.id, row]));
  const products: any[] = [];
  for (const item of WEEKLY_SHOP_AVATARS) {
    const isOwned = ownedAvatarIds.has(item.avatarId);
    const purchasedCount = purchaseState.purchased[item.id] ?? 0;
    const remainingLimit = Math.max(0, item.weeklyLimit - purchasedCount);
    products.push({
      id: item.id, name: item.name, description: item.description, price: item.price,
      weeklyLimit: item.weeklyLimit, purchasedCount, remainingLimit,
      availability: isOwned ? 'owned' : remainingLimit <= 0 ? 'sold_out' : availablePoints < item.price ? 'insufficient_points' : 'available',
      productType: 'avatar', avatar: { id: item.avatarId, name: item.name, imagePath: `/api/avatars/${item.avatarId}/image`, isActive: true }, isOwned,
    });
  }
  for (const item of WEEKLY_SHOP_TITLES) {
    const isOwned = ownedTitleIds.has(item.titleId);
    const purchasedCount = purchaseState.purchased[item.id] ?? 0;
    const remainingLimit = Math.max(0, 1 - purchasedCount);
    products.push({
      id: item.id, name: item.name, description: item.description, price: item.price,
      weeklyLimit: 1, purchasedCount, remainingLimit,
      availability: isOwned ? 'owned' : remainingLimit <= 0 ? 'sold_out' : availablePoints < item.price ? 'insufficient_points' : 'available',
      productType: 'title', title: { id: item.titleId, name: item.name, description: item.description, style: item.style }, isOwned,
    });
  }
  products.push({ id: 'weekly_relic_bundle', name: '遗物补给匣', description: '立即获得 300 遗物。', price: 100000, weeklyLimit: 3, purchasedCount: purchaseState.purchased.weekly_relic_bundle ?? 0, remainingLimit: Math.max(0, 3 - (purchaseState.purchased.weekly_relic_bundle ?? 0)), availability: availablePoints >= 100000 ? 'available' : 'insufficient_points', productType: 'relics', rewardQuantity: 300 });
  products.push({ id: 'weekly_fragment_bundle', name: '奥秘碎片匣', description: '立即获得 100 奥秘碎片。', price: 150000, weeklyLimit: 2, purchasedCount: purchaseState.purchased.weekly_fragment_bundle ?? 0, remainingLimit: Math.max(0, 2 - (purchaseState.purchased.weekly_fragment_bundle ?? 0)), availability: availablePoints >= 150000 ? 'available' : 'insufficient_points', productType: 'fragments', rewardQuantity: 100 });
  for (const [rarity, name, price, limit, progressQuantity] of WEEKLY_MASTERY_PRODUCTS) {
    const id = `weekly_mastery_${rarity}`;
    const purchasedCount = purchaseState.purchased[id] ?? 0;
    products.push({
      id, name, description: `为所选地图的当前${RARITY_NAMES[rarity]}专精目标增加进度。`, price,
      weeklyLimit: limit, purchasedCount, remainingLimit: Math.max(0, limit - purchasedCount),
      availability: availablePoints < price ? 'insufficient_points' : 'available', productType: 'mastery',
      rarity, rarityName: RARITY_NAMES[rarity], progressQuantity,
    });
  }
  const seen = new Set<string>();
  const masteryTargets: any[] = [];
  for (const target of targets) {
    const key = `${target.biomeId}:${target.rarity}`;
    if (seen.has(key)) continue;
    const progress = progressMap.get(target.id);
    if ((progress?.completedLevel ?? 0) >= target.maxLevel) continue;
    seen.add(key);
    const fish = fishMap.get(target.fishId);
    if (!fish) continue;
    const contributedQuantity = Number(progress?.contributedQuantity ?? 0);
    masteryTargets.push({
      biomeId: target.biomeId, biomeName: biomeMap.get(target.biomeId)?.name ?? target.biomeId,
      rarity: target.rarity, rarityName: RARITY_NAMES[target.rarity] ?? target.rarity,
      targetLevel: (progress?.completedLevel ?? 0) + 1,
      fish: { id: fish.id, name: fish.name, imagePath: fish.imagePath },
      requiredQuantity: Number(target.requiredQuantity), contributedQuantity, remainingQuantity: Math.max(0, Number(target.requiredQuantity) - contributedQuantity),
    });
  }
  const previousEnd = new Date(Date.parse(window.resetsAt) - 7 * 86400_000).toISOString();
  const previousStart = new Date(Date.parse(previousEnd) - 7 * 86400_000).toISOString();
  return {
    state: 'open',
    source: { tournamentId: `weekly-shop-${window.weekStart}`, sequence: 0, startAt: previousStart, endAt: previousEnd, purchaseEndsAt: window.resetsAt, weeklyLimitResetsAt: window.resetsAt, earnedPoints, spentPoints, availablePoints },
    products,
    masteryTargets,
    hasPendingPoints: false,
    serverTime: new Date().toISOString(),
  };
}

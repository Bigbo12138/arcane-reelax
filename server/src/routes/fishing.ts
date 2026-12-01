import { FastifyInstance } from 'fastify';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { eq, and, desc, gt, sql } from 'drizzle-orm';
import { requireAuth } from '../services/auth.js';
import { AppError } from '../util/errors.js';
import { loadPlayerContext, levelMultiplier, FullPlayerContext } from '../services/playerState.js';
import { getWeatherForBiome } from '../services/weather.js';
import { RARITY_ORDER, LEVEL_EXP_FORMULA } from '../constants.js';
import { chinaDate } from './auth.js';
import { randomUUID } from 'node:crypto';
import { syncAchievementProgress } from '../services/achievements.js';
import { z } from 'zod';
import { qualityStarsFor, rollGearStats } from '../services/gearGeneration.js';
import { maximumFishQuantity, rollFishingCategory, rollFishingRarity, rollFishQuantity } from '../config/fishingProbability.js';
import { collapsePlayerBuffs } from '../services/buffs.js';
import { withPlayerLock } from '../services/playerLock.js';
import {
  computeRareFishHardPity,
  loadPityReductionPercent,
  loadPlayerPityState,
  PlayerPityState,
  savePlayerPityState,
} from '../services/rareFishPity.js';
import { recordWeeklyTournamentScoresTx } from '../services/tournamentScoring.js';
import { reincarnationTalentEffects } from '../services/reincarnationTalents.js';
import { extractMagicStoneBonuses } from '../services/magicStone.js';

// 前端在标签页隐藏时每 60 秒才同步一次，且浏览器会对后台定时器节流（可能延迟到 1~2 分钟），
// 阈值必须明显大于 60 秒，否则切换标签页就会被判定为离线。
const OFFLINE_AFTER_MS = 3 * 60 * 1000;

const zStart = z.object({ mode: z.enum(['online', 'offline']).optional().default('online') });

export async function startFishingRunTx(tx: any, playerId: string, mode: 'online' | 'offline' = 'online') {
  const ctx = await loadPlayerContext(playerId, tx);
  const biome = ctx.currentBiome;
  if (!biome) throw new AppError('BIOME_NOT_FOUND', '当前地图不存在。');

  const totalEndurance = ctx.stats.total.endurance;
  const totalCasts = Math.max(100, totalEndurance * 2);
  const { effectiveBaitId } = await resolveStartingBaitTx(tx, ctx.player);

  const { weather } = await getWeatherForBiome(biome.id);
  const snapshot = buildSnapshot(ctx, biome, weather.id, effectiveBaitId, totalCasts);

  const now = new Date();
  const [created] = await tx.insert(schema.fishingRuns).values({
    playerId,
    status: 'running',
    mode,
    biomeId: biome.id,
    totalCasts,
    remainingCasts: totalCasts,
    cycleDurationMs: 6000,
    startedAt: now,
    nextCastAt: new Date(now.getTime() + 6000),
    lastSyncAt: now,
    snapshot,
    snapshotKey: `A${Math.random().toString(36).slice(2, 10)}`,
    results: [],
  }).returning();

  return created;
}

export async function registerFishingRoutes(app: FastifyInstance) {
  app.post('/api/fishing/start', async (req, reply) => {
    const authPlayer = await requireAuth(req, reply);
    const body = zStart.parse((req.body ?? {}) as any);
    const mode = body.mode === 'offline' ? 'offline' : 'online';

    const { run, settled } = await withPlayerLock(authPlayer.id, async (tx) => {
      const settled = await settleAllRunsTx(tx, authPlayer.id, 'restarted');
      const created = await startFishingRunTx(tx, authPlayer.id, mode);
      return { run: created, settled };
    });

    if (settled.results.length > 0) {
      syncAchievementProgress(authPlayer.id).catch(() => {});
    }

    const settlementOverride = settled.results.length > 0
      ? await summarizeSettlement(settled.results, settled.mode)
      : undefined;
    return buildFishingState(authPlayer.id, run, settlementOverride);
  });

  app.post('/api/fishing/sync', async (req, reply) => {
    const authPlayer = await requireAuth(req, reply);

    const outcome = await withPlayerLock(authPlayer.id, async (tx) => {
      const run = (await tx.select().from(schema.fishingRuns).where(and(
        eq(schema.fishingRuns.playerId, authPlayer.id),
        eq(schema.fishingRuns.status, 'running'),
      )).orderBy(desc(schema.fishingRuns.startedAt)).limit(1))[0];

      if (!run) {
        return {
          run: null,
          settledResults: [] as any[],
          settledMode: 'online' as const,
          useOfflineSummary: false,
        };
      }

      const now = Date.now();
      const lastSync = run.lastSyncAt.getTime();
      const castInterval = run.cycleDurationMs || 6000;

      if (run.mode === 'offline' || now - lastSync > OFFLINE_AFTER_MS) {
        const { updatedRun, newResults } = await settleDueCastsTx(tx, authPlayer.id, run, castInterval);
        const resumed = updatedRun.status === 'running'
          ? (await tx.update(schema.fishingRuns).set({
              mode: 'online',
              lastSyncAt: new Date(),
              nextCastAt: new Date(Date.now() + castInterval),
            }).where(eq(schema.fishingRuns.id, updatedRun.id)).returning())[0]
          : updatedRun;
        return {
          run: resumed,
          settledResults: newResults,
          settledMode: 'offline' as const,
          useOfflineSummary: true,
        };
      }

      const { updatedRun, newResults } = await settleOnlineDueTx(tx, authPlayer.id, run, castInterval, run.mode);
      return {
        run: updatedRun,
        settledResults: newResults,
        settledMode: 'online' as const,
        useOfflineSummary: false,
      };
    });

    if (outcome.settledResults.length > 0) {
      syncAchievementProgress(authPlayer.id).catch(() => {});
    }

    if (outcome.useOfflineSummary) {
      return buildFishingState(authPlayer.id, outcome.run, await summarizeSettlement(outcome.settledResults, 'offline'));
    }
    if (outcome.settledResults.length > 0) {
      return buildFishingState(authPlayer.id, outcome.run, await summarizeSettlement(outcome.settledResults, 'online'));
    }
    return buildFishingState(authPlayer.id, outcome.run);
  });

  app.post('/api/fishing/refill', async (req, reply) => {
    const authPlayer = await requireAuth(req, reply);

    const { run, settled } = await withPlayerLock(authPlayer.id, async (tx) => {
      const existing = (await tx.select().from(schema.fishingRuns).where(and(
        eq(schema.fishingRuns.playerId, authPlayer.id),
        eq(schema.fishingRuns.status, 'running'),
      )).orderBy(desc(schema.fishingRuns.startedAt)).limit(1))[0];
      const targetMode = existing?.mode === 'offline' ? 'offline' : 'online';

      const settled = await settleAllRunsTx(tx, authPlayer.id, 'refilled');
      const ctx = await loadPlayerContext(authPlayer.id, tx);
      const biome = ctx.currentBiome;
      if (!biome) throw new AppError('BIOME_NOT_FOUND', '当前地图不存在。');

      const totalEndurance = ctx.stats.total.endurance;
      const totalCasts = Math.max(100, totalEndurance * 2);
      const { effectiveBaitId } = await resolveStartingBaitTx(tx, ctx.player);

      const { weather } = await getWeatherForBiome(biome.id);
      const snapshot = buildSnapshot(ctx, biome, weather.id, effectiveBaitId, totalCasts);

      const now = new Date();
      const [created] = await tx.insert(schema.fishingRuns).values({
        playerId: authPlayer.id,
        status: 'running',
        mode: targetMode,
        biomeId: biome.id,
        totalCasts,
        remainingCasts: totalCasts,
        cycleDurationMs: 6000,
        startedAt: now,
        nextCastAt: new Date(now.getTime() + 6000),
        lastSyncAt: now,
        snapshot,
        snapshotKey: `A${Math.random().toString(36).slice(2, 10)}`,
        results: [],
      }).returning();

      return { run: created, settled };
    });

    if (settled.results.length > 0) {
      syncAchievementProgress(authPlayer.id).catch(() => {});
    }

    const settlementOverride = settled.results.length > 0
      ? await summarizeSettlement(settled.results, settled.mode)
      : undefined;
    return buildFishingState(authPlayer.id, run, settlementOverride);
  });

  app.post('/api/fishing/stop', async (req, reply) => {
    const authPlayer = await requireAuth(req, reply);

    const settled = await withPlayerLock(authPlayer.id, async (tx) => {
      return settleAllRunsTx(tx, authPlayer.id, 'manual_stop');
    });

    if (settled.results.length > 0) {
      syncAchievementProgress(authPlayer.id).catch(() => {});
    }

    const state = await buildFishingState(
      authPlayer.id,
      null,
      settled.results.length > 0 ? await summarizeSettlement(settled.results, settled.mode) : undefined,
    );
    return { ...state, success: true };
  });

  app.get('/api/fishing/state', async (req, reply) => {
    const authPlayer = await requireAuth(req, reply);

    const outcome = await withPlayerLock(authPlayer.id, async (tx) => {
      const run = (await tx.select().from(schema.fishingRuns).where(and(
        eq(schema.fishingRuns.playerId, authPlayer.id),
        eq(schema.fishingRuns.status, 'running'),
      )).orderBy(desc(schema.fishingRuns.startedAt)).limit(1))[0];

      if (!run) {
        return { run: null, settledResults: [] as any[], settledMode: 'online' as const, wasOffline: false };
      }

      const castInterval = run.cycleDurationMs || 6000;
      if (Date.now() - run.lastSyncAt.getTime() > OFFLINE_AFTER_MS) {
        const { updatedRun, newResults } = await settleDueCastsTx(tx, authPlayer.id, run, castInterval);
        return { run: updatedRun, settledResults: newResults, settledMode: 'offline' as const, wasOffline: true };
      }
      if (run.nextCastAt && Date.now() >= run.nextCastAt.getTime()) {
        const { updatedRun, newResults } = await settleOnlineDueTx(tx, authPlayer.id, run, castInterval, run.mode);
        return { run: updatedRun, settledResults: newResults, settledMode: 'online' as const, wasOffline: false };
      }
      return { run, settledResults: [] as any[], settledMode: (run.mode === 'offline' ? 'offline' : 'online') as 'online' | 'offline', wasOffline: false };
    });

    if (outcome.settledResults.length > 0) {
      syncAchievementProgress(authPlayer.id).catch(() => {});
    }

    const settlementOverride = outcome.wasOffline && outcome.settledResults.length > 0
      ? await summarizeSettlement(outcome.settledResults, 'offline')
      : undefined;
    return buildFishingState(authPlayer.id, outcome.run, settlementOverride);
  });
}

async function resolveStartingBaitTx(
  tx: any,
  player: typeof schema.players.$inferSelect,
): Promise<{ effectiveBaitId: string; baitFallback: { fromBaitId: string; toBaitId: string } | null }> {
  const baitId = player.selectedBaitId || 'bait_basic';
  const bait = (await tx.select().from(schema.baits).where(eq(schema.baits.id, baitId)))[0];
  if (!bait) throw new AppError('BAIT_NOT_FOUND', '鱼饵不存在。');

  if (bait.isUnlimited) {
    return { effectiveBaitId: baitId, baitFallback: null };
  }

  const playerBait = (await tx.select().from(schema.playerBaits).where(and(
    eq(schema.playerBaits.playerId, player.id),
    eq(schema.playerBaits.baitId, baitId),
  )))[0];

  const canAutoRefill = Boolean(
    playerBait?.autoRefill &&
    player.gold >= bait.unitPrice * Math.max(1, playerBait.autoRefillQuantity || 100),
  );

  if ((playerBait?.quantity ?? 0) <= 0 && !canAutoRefill) {
    const effectiveBaitId = 'bait_basic';
    await tx.update(schema.players).set({ selectedBaitId: effectiveBaitId }).where(eq(schema.players.id, player.id));
    return {
      effectiveBaitId,
      baitFallback: baitId !== effectiveBaitId ? { fromBaitId: baitId, toBaitId: effectiveBaitId } : null,
    };
  }

  return { effectiveBaitId: baitId, baitFallback: null };
}

function computeTalentAndArtifactBonuses(
  talents: Record<string, number>,
  artifacts: Array<{ artifactId?: string; level: number; definition?: { statType?: string; baseBonus?: number } }>,
) {
  const seasonedRank = Math.max(0, Number(talents.seasoned_angler ?? 0));
  const steadyMaxRank = Math.max(0, Number(talents.steady_income_i ?? 0));
  const steadyMinRank = Math.max(0, Number(talents.steady_income_ii ?? 0));
  const gildedMaxRank = Math.max(0, Number(talents.gilded_instinct_i ?? 0));
  const gildedMinRank = Math.max(0, Number(talents.gilded_instinct_ii ?? 0));

  let artifactXpBp = 0;
  let artifactGoldMin = 0;
  let artifactGoldMax = 0;
  for (const item of artifacts) {
    const lv = Math.max(0, Number(item.level ?? 0));
    const statType = item.definition?.statType;
    if (statType === 'experience' || item.artifactId === 'experience_gift') {
      artifactXpBp += lv * 20;
    } else if (statType === 'direct_gold_min' || item.artifactId === 'fortune_gift') {
      artifactGoldMin += lv * Number(item.definition?.baseBonus ?? 3);
    } else if (statType === 'direct_gold_max' || item.artifactId === 'sea_king_gift') {
      artifactGoldMax += lv * Number(item.definition?.baseBonus ?? 3);
    }
  }

  return {
    globalXpBonusBasisPoints: seasonedRank * 500 + artifactXpBp,
    directGoldMinBonus: steadyMinRank * 50 + artifactGoldMin,
    directGoldMaxBonus: steadyMaxRank * 100 + artifactGoldMax,
    gildedGoldMinBonus: gildedMinRank * 100,
    gildedGoldMaxBonus: gildedMaxRank * 300,
  };
}

function buildSnapshot(
  ctx: FullPlayerContext,
  biome: typeof schema.biomes.$inferSelect,
  weatherId: string,
  effectiveBaitId: string,
  totalCasts: number,
) {
  const pb = ctx.playerBiomes.find((row) => row.biomeId === biome.id);
  const expTotemLevel = Number(ctx.guildTotems.find((t) => t.type === 'experience')?.level ?? 0);
  const activeGuildBoosts: any[] = Array.isArray((ctx.guild as any)?.guildBoosts) ? (ctx.guild as any).guildBoosts : [];
  const now = new Date();
  const activeBiomeBoost = activeGuildBoosts.find((b: any) => b.type === biome.id && b.isActive && b.endsAt && new Date(b.endsAt) > now) ?? null;
  const bonus = computeTalentAndArtifactBonuses(ctx.talents, ctx.artifacts);
  return {
    biomeId: biome.id,
    totalCasts,
    cycleDurationMs: 6000,
    startedAt: now.toISOString(),
    selectedBaitId: effectiveBaitId,
    equippedRodId: ctx.player.equippedRodId,
    playerLevel: ctx.player.level,
    stats: {
      strength: ctx.stats.total.strength,
      intelligence: ctx.stats.total.intelligence,
      luck: ctx.stats.total.luck,
      endurance: ctx.stats.total.endurance,
    },
    effects: {
      mapMasteryLevel: pb?.masteryLevel ?? 0,
      mapXpBonusBasisPoints: pb?.xpBonusBasisPoints ?? 0,
      mapDirectGoldBonusBasisPoints: pb?.directGoldBonusBasisPoints ?? 0,
      talentRanks: ctx.talents,
      globalXpBonusBasisPoints: bonus.globalXpBonusBasisPoints,
      globalDirectGoldBonusBasisPoints: 0,
      directGoldMinBonus: bonus.directGoldMinBonus,
      directGoldMaxBonus: bonus.directGoldMaxBonus,
      gildedGoldMinBonus: bonus.gildedGoldMinBonus,
      gildedGoldMaxBonus: bonus.gildedGoldMaxBonus,
      guild: ctx.guild ? normalizeGuildEffect({
        id: ctx.guild.id, name: ctx.guild.name, tag: ctx.guild.tag, taxRatePercent: ctx.guild.taxRatePercent,
        experienceBonusBasisPoints: expTotemLevel * 100,
        biomeBoostExperienceBasisPoints: activeBiomeBoost ? 5000 : 0,
        biomeBoostEndsAt: activeBiomeBoost?.endsAt ? new Date(activeBiomeBoost.endsAt).toISOString() : null,
        trophyStatBonus: Number((ctx.stats as any).guildTrophies?.strength ?? 0),
        statBonus: {
          strength: Number((ctx.stats as any).guild?.strength ?? 0) + Number((ctx.stats as any).guildTrophies?.strength ?? 0),
          intelligence: Number((ctx.stats as any).guild?.intelligence ?? 0) + Number((ctx.stats as any).guildTrophies?.intelligence ?? 0),
          luck: Number((ctx.stats as any).guild?.luck ?? 0) + Number((ctx.stats as any).guildTrophies?.luck ?? 0),
          endurance: Number((ctx.stats as any).guild?.endurance ?? 0) + Number((ctx.stats as any).guildTrophies?.endurance ?? 0),
        },
      }) : null,
    },
    weatherId,
  };
}

interface CastStaticCache {
  biomes: Map<string, typeof schema.biomes.$inferSelect>;
  weather: Map<string, typeof schema.weather.$inferSelect>;
  baits: Map<string, typeof schema.baits.$inferSelect>;
  rods: Map<string, typeof schema.rods.$inferSelect>;
  fishByBiomeRarity: Map<string, (typeof schema.fish.$inferSelect)[]>;
  gearTemplates: (typeof schema.gearTemplates.$inferSelect)[];
}

async function loadCastStaticCacheTx(tx: any, biomeId: string): Promise<CastStaticCache> {
  const [biomeRows, weatherRows, baitRows, rodRows, fishRows, gearTemplates] = await Promise.all([
    tx.select().from(schema.biomes).where(eq(schema.biomes.id, biomeId)),
    tx.select().from(schema.weather),
    tx.select().from(schema.baits),
    tx.select().from(schema.rods),
    tx.select().from(schema.fish).where(eq(schema.fish.biomeId, biomeId)),
    tx.select().from(schema.gearTemplates),
  ]);
  const fishByBiomeRarity = new Map<string, (typeof schema.fish.$inferSelect)[]>();
  for (const f of fishRows) {
    const key = `${f.biomeId}:${f.rarity}`;
    const arr = fishByBiomeRarity.get(key) ?? [];
    arr.push(f);
    fishByBiomeRarity.set(key, arr);
  }
  return {
    biomes: new Map(biomeRows.map((x: any) => [x.id, x])),
    weather: new Map(weatherRows.map((x: any) => [x.id, x])),
    baits: new Map(baitRows.map((x: any) => [x.id, x])),
    rods: new Map(rodRows.map((x: any) => [x.id, x])),
    fishByBiomeRarity,
    gearTemplates,
  };
}

async function isUnlimitedOnlineFishingActiveTx(tx: any, playerId: string, now: Date): Promise<boolean> {
  const [entitlements, lighthouseSetting] = await Promise.all([
    tx.select().from(schema.convenienceEntitlements).where(and(
      eq(schema.convenienceEntitlements.playerId, playerId),
      eq(schema.convenienceEntitlements.productId, 'unlimited-online-fishing'),
    )),
    tx.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, 'lighthouse-lottery-state')),
  ]);
  const lightUntilRaw = (lighthouseSetting[0]?.value as any)?.litUntil;
  const lightUntil = typeof lightUntilRaw === 'string' ? new Date(lightUntilRaw) : null;
  if (lightUntil && Number.isFinite(lightUntil.getTime()) && lightUntil > now) {
    return true;
  }
  return entitlements.some((item: any) => item.isActive && !!item.endsAt && new Date(item.endsAt) > now);
}

async function settleOnlineDueTx(
  tx: any,
  playerId: string,
  run: typeof schema.fishingRuns.$inferSelect,
  castInterval: number,
  mode: string,
): Promise<{ updatedRun: typeof schema.fishingRuns.$inferSelect; newResults: any[] }> {
  const now = Date.now();
  const nowDate = new Date(now);
  const baseNext = run.nextCastAt ? run.nextCastAt.getTime() : now;
  let due = Math.floor((now - baseNext) / castInterval) + 1;
  // 后台标签页一次同步可能累积约 1~3 分钟的在线杆数，需要一次结算完，否则 nextCastAt 会越落越远。
  const maxOnlineBatch = Math.ceil(OFFLINE_AFTER_MS / Math.max(1000, castInterval)) + 1;
  const freeOnline = mode === 'online' && await isUnlimitedOnlineFishingActiveTx(tx, playerId, nowDate);
  if (run.remainingCasts <= 0) return { updatedRun: run, newResults: [] };
  due = freeOnline
    ? Math.max(0, Math.min(due, maxOnlineBatch))
    : Math.max(0, Math.min(due, run.remainingCasts, maxOnlineBatch));
  if (due <= 0) return { updatedRun: run, newResults: [] };

  const snapshot: any = { ...(run.snapshot ?? {}) };
  const biomeId = snapshot.biomeId ?? run.biomeId;
  const [{ weather: liveWeather }, livePbRows, liveTalentRows, liveArtifactRows, liveCtx] = await Promise.all([
    getWeatherForBiome(biomeId),
    tx.select().from(schema.playerBiomes).where(and(
      eq(schema.playerBiomes.playerId, playerId),
      eq(schema.playerBiomes.biomeId, biomeId),
    )),
    tx.select().from(schema.playerTalents).where(eq(schema.playerTalents.playerId, playerId)),
    tx.select().from(schema.playerArtifacts).where(eq(schema.playerArtifacts.playerId, playerId)),
    loadPlayerContext(playerId, tx),
  ]);
  snapshot.weatherId = liveWeather.id;
  snapshot.stats = {
    strength: num(liveCtx.stats.total.strength),
    intelligence: num(liveCtx.stats.total.intelligence),
    luck: num(liveCtx.stats.total.luck),
    endurance: num(liveCtx.stats.total.endurance),
  };
  const liveTalentMap: Record<string, number> = {};
  for (const row of liveTalentRows) liveTalentMap[row.talentId] = Number(row.rank ?? 0);
  const liveBonus = computeTalentAndArtifactBonuses(liveTalentMap, liveArtifactRows);
  snapshot.effects = {
    ...(snapshot.effects ?? {}),
    ...(livePbRows[0] ? {
      mapMasteryLevel: Number(livePbRows[0].masteryLevel ?? 0),
      mapXpBonusBasisPoints: Number(livePbRows[0].xpBonusBasisPoints ?? 0),
      mapDirectGoldBonusBasisPoints: Number(livePbRows[0].directGoldBonusBasisPoints ?? 0),
    } : {}),
    talentRanks: liveTalentMap,
    globalXpBonusBasisPoints: liveBonus.globalXpBonusBasisPoints,
    directGoldMinBonus: liveBonus.directGoldMinBonus,
    directGoldMaxBonus: liveBonus.directGoldMaxBonus,
    gildedGoldMinBonus: liveBonus.gildedGoldMinBonus,
    gildedGoldMaxBonus: liveBonus.gildedGoldMaxBonus,
  };
  const cache = await loadCastStaticCacheTx(tx, biomeId);
  const [pityState, pityReductionPercent] = await Promise.all([
    loadPlayerPityState(playerId, tx),
    loadPityReductionPercent(playerId, tx),
  ]);

  const results: any[] = [];
  let gold = 0, exp = 0, fishQty = 0, relics = 0, chests = 0, gearCount = 0, guildTax = 0, partyExp = 0;

  for (let i = 0; i < due; i++) {
    const result = await rollCastTx(tx, playerId, run, snapshot, cache, mode, pityState, pityReductionPercent);
    if (!result) break;
    results.push(result);
    gold += result.gold ?? 0;
    exp += result.experience ?? 0;
    partyExp += result.partyBonusExperience ?? 0;
    fishQty += result.quantity ?? 0;
    relics += result.relics ?? 0;
    chests += result.chests ?? 0;
    gearCount += result.gearCount ?? 0;
  }

  const actualCasts = results.length;
  if (actualCasts <= 0) {
    return { updatedRun: run, newResults: [] };
  }
  await savePlayerPityState(playerId, pityState, tx);

  const existingResults = (run.results as any[]) ?? [];
  const prevBatchCasts = Number(snapshot.batchCasts ?? existingResults.length);
  snapshot.batchCasts = prevBatchCasts + actualCasts;
  const mergedResults = [...existingResults, ...results].slice(-200);

  const remaining = freeOnline ? run.remainingCasts : Math.max(0, run.remainingCasts - actualCasts);
  const ended = remaining <= 0;
  const newNext = ended ? null : new Date(baseNext + actualCasts * castInterval);

  const [updated] = await tx.update(schema.fishingRuns)
    .set({
      remainingCasts: remaining,
      nextCastAt: newNext,
      lastSyncAt: nowDate,
      mode: ended ? run.mode : mode,
      status: ended ? 'completed' : 'running',
      endedAt: ended ? nowDate : undefined,
      endReason: ended ? 'batch_completed' : undefined,
      snapshot,
      results: mergedResults,
      batchGold: Number(run.batchGold) + gold,
      batchExperience: Number(run.batchExperience) + exp,
      batchFishQuantity: Number(run.batchFishQuantity) + fishQty,
      batchRelics: Number(run.batchRelics) + relics,
      batchChests: Number(run.batchChests) + chests,
      batchGearCount: Number(run.batchGearCount) + gearCount,
      guildTaxGold: Number(run.guildTaxGold) + guildTax,
      partyBonusExperience: Number(run.partyBonusExperience) + partyExp,
    })
    .where(eq(schema.fishingRuns.id, run.id))
    .returning();

  await applyCastRewardsTx(tx, playerId, results);
  return { updatedRun: updated, newResults: results };
}

async function settleDueCastsTx(
  tx: any,
  playerId: string,
  run: typeof schema.fishingRuns.$inferSelect,
  castInterval: number,
): Promise<{ updatedRun: typeof schema.fishingRuns.$inferSelect; newResults: any[] }> {
  const now = Date.now();
  const lastSync = run.lastSyncAt.getTime();
  const due = Math.floor((now - lastSync) / castInterval);
  if (due <= 0 || run.remainingCasts <= 0) {
    return { updatedRun: run, newResults: [] };
  }

  const targetCasts = Math.min(due, run.remainingCasts);
  const snapshot: any = { ...(run.snapshot ?? {}) };
  const biomeId = snapshot.biomeId ?? run.biomeId;
  const [cache, pityState, pityReductionPercent, liveCtx, { weather: liveWeather }] = await Promise.all([
    loadCastStaticCacheTx(tx, biomeId),
    loadPlayerPityState(playerId, tx),
    loadPityReductionPercent(playerId, tx),
    loadPlayerContext(playerId, tx),
    getWeatherForBiome(biomeId),
  ]);
  snapshot.weatherId = liveWeather.id;
  snapshot.stats = {
    strength: num(liveCtx.stats.total.strength),
    intelligence: num(liveCtx.stats.total.intelligence),
    luck: num(liveCtx.stats.total.luck),
    endurance: num(liveCtx.stats.total.endurance),
  };

  const results: any[] = [];
  let gold = 0, exp = 0, fishQty = 0, relics = 0, chests = 0, gearCount = 0, partyExp = 0;

  for (let i = 0; i < targetCasts; i++) {
    const result = await rollCastTx(tx, playerId, run, snapshot, cache, 'offline', pityState, pityReductionPercent);
    if (!result) break;
    results.push(result);
    gold += result.gold ?? 0;
    exp += result.experience ?? 0;
    partyExp += result.partyBonusExperience ?? 0;
    fishQty += result.quantity ?? 0;
    relics += result.relics ?? 0;
    chests += result.chests ?? 0;
    gearCount += result.gearCount ?? 0;
  }

  const actualCasts = results.length;
  if (actualCasts <= 0) {
    return { updatedRun: run, newResults: [] };
  }
  await savePlayerPityState(playerId, pityState, tx);

  const remaining = Math.max(0, run.remainingCasts - actualCasts);
  const ended = remaining <= 0;
  const advancedSyncAt = ended
    ? new Date(now)
    : new Date(Math.min(now, lastSync + actualCasts * castInterval));
  const nextCastAt = ended ? null : new Date(advancedSyncAt.getTime() + castInterval);

  const [updated] = await tx.update(schema.fishingRuns)
    .set({
      remainingCasts: remaining,
      lastSyncAt: advancedSyncAt,
      mode: 'offline',
      status: ended ? 'completed' : 'running',
      endedAt: ended ? new Date(now) : undefined,
      endReason: ended ? 'batch_completed' : undefined,
      snapshot,
      results: [...((run.results as any[]) ?? []), ...results],
      batchGold: Number(run.batchGold) + gold,
      batchExperience: Number(run.batchExperience) + exp,
      batchFishQuantity: Number(run.batchFishQuantity) + fishQty,
      batchRelics: Number(run.batchRelics) + relics,
      batchChests: Number(run.batchChests) + chests,
      batchGearCount: Number(run.batchGearCount) + gearCount,
      partyBonusExperience: Number(run.partyBonusExperience) + partyExp,
      nextCastAt,
    })
    .where(eq(schema.fishingRuns.id, run.id))
    .returning();

  await applyCastRewardsTx(tx, playerId, results);
  return { updatedRun: updated, newResults: results };
}

export async function settleAllRunsTx(
  tx: any,
  playerId: string,
  endReason = 'stopped',
): Promise<{ results: any[]; mode: 'online' | 'offline' }> {
  const runs = await tx.select().from(schema.fishingRuns).where(and(
    eq(schema.fishingRuns.playerId, playerId),
    eq(schema.fishingRuns.status, 'running'),
  )).orderBy(desc(schema.fishingRuns.startedAt));

  if (!runs.length) {
    return { results: [], mode: 'online' };
  }

  const primary = runs[0];
  const castInterval = primary.cycleDurationMs || 6000;
  let settledResults: any[] = [];
  let settledMode: 'online' | 'offline' = primary.mode === 'offline' ? 'offline' : 'online';

  if (primary.mode === 'offline' || Date.now() - primary.lastSyncAt.getTime() > OFFLINE_AFTER_MS) {
    settledMode = 'offline';
    const { newResults } = await settleDueCastsTx(tx, playerId, primary, castInterval);
    settledResults = newResults;
  } else if (primary.nextCastAt && Date.now() >= primary.nextCastAt.getTime()) {
    settledMode = 'online';
    const { newResults } = await settleOnlineDueTx(tx, playerId, primary, castInterval, primary.mode);
    settledResults = newResults;
  }

  const now = new Date();
  await tx.update(schema.fishingRuns)
    .set({
      status: 'completed',
      endedAt: now,
      endReason,
      nextCastAt: null,
    })
    .where(and(
      eq(schema.fishingRuns.playerId, playerId),
      eq(schema.fishingRuns.status, 'running'),
    ));

  return { results: settledResults, mode: settledMode };
}

async function rollCastTx(
  tx: any,
  playerId: string,
  run: typeof schema.fishingRuns.$inferSelect,
  snapshot: any,
  cache: CastStaticCache,
  mode: string,
  pityState?: PlayerPityState,
  pityReductionPercent = 0,
): Promise<any | null> {
  const biomeId = snapshot.biomeId ?? run.biomeId;
  const weatherId = snapshot.weatherId ?? 'clear';
  const playerRow = (await tx.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
  if (!playerRow) return null;

  let selectedBaitId: string = playerRow.selectedBaitId || snapshot.selectedBaitId || 'bait_basic';
  snapshot.selectedBaitId = selectedBaitId;
  const equippedRodId: string = playerRow.equippedRodId || snapshot.equippedRodId || 'novice_rod';
  snapshot.equippedRodId = equippedRodId;
  const playerLevel: number = Number(playerRow.level ?? snapshot.playerLevel ?? 1);
  snapshot.playerLevel = playerLevel;

  const b = cache.biomes.get(biomeId);
  if (!b) return null;
  const w = cache.weather.get(weatherId);
  const rod = cache.rods.get(equippedRodId);

  let bait = cache.baits.get(selectedBaitId) ?? cache.baits.get('bait_basic');
  let baitCost = 0;
  let baitAutoRefill: { baitId: string; remainingQuantity: number } | null = null;
  let baitFallback: { fromBaitId: string; toBaitId: string } | null = null;

  if (bait && !bait.isUnlimited) {
    const consumed = await tx.update(schema.playerBaits)
      .set({ quantity: sql`${schema.playerBaits.quantity} - 1` })
      .where(and(
        eq(schema.playerBaits.playerId, playerId),
        eq(schema.playerBaits.baitId, bait.id),
        sql`${schema.playerBaits.quantity} > 0`,
      ))
      .returning();

    if (consumed.length > 0) {
      baitCost = bait.unitPrice;
    } else {
      const pb = (await tx.select().from(schema.playerBaits).where(and(
        eq(schema.playerBaits.playerId, playerId),
        eq(schema.playerBaits.baitId, bait.id),
      )))[0];

      let refilledAndConsumed = false;
      if (pb?.autoRefill) {
        const qty = Math.max(1, pb.autoRefillQuantity || 100);
        const cost = bait.unitPrice * qty;
        const deducted = await tx.update(schema.players)
          .set({ gold: sql`${schema.players.gold} - ${cost}` })
          .where(and(eq(schema.players.id, playerId), sql`${schema.players.gold} >= ${cost}`))
          .returning({ gold: schema.players.gold });

        if (deducted.length > 0) {
          const [refilledRow] = await tx.insert(schema.playerBaits).values({
            playerId,
            baitId: bait.id,
            quantity: qty - 1,
            autoRefill: true,
            autoRefillQuantity: qty,
          }).onConflictDoUpdate({
            target: [schema.playerBaits.playerId, schema.playerBaits.baitId],
            set: { quantity: sql`${schema.playerBaits.quantity} + ${qty - 1}` },
          }).returning();
          baitCost = bait.unitPrice;
          baitAutoRefill = { baitId: bait.id, remainingQuantity: Number(refilledRow?.quantity ?? (qty - 1)) };
          refilledAndConsumed = true;
        }
      }

      if (!refilledAndConsumed) {
        const fromBaitId = selectedBaitId;
        selectedBaitId = 'bait_basic';
        snapshot.selectedBaitId = 'bait_basic';
        bait = cache.baits.get('bait_basic') ?? bait;
        baitFallback = { fromBaitId, toBaitId: 'bait_basic' };
        await tx.update(schema.players).set({ selectedBaitId: 'bait_basic' }).where(eq(schema.players.id, playerId));
      }
    }
  }

  const stats = snapshot.stats ?? {
    strength: playerRow.baseStrength,
    intelligence: playerRow.baseIntelligence,
    luck: playerRow.baseLuck,
    endurance: playerRow.baseEndurance,
  };
  const nowDate = new Date();
  const [activePlayerBuffRows, activeGlobalBuffRows] = await Promise.all([
    tx.select().from(schema.playerBuffs).where(eq(schema.playerBuffs.playerId, playerId)),
    tx.select().from(schema.globalBuffs),
  ]);
  const livePersonalBuffs = collapsePlayerBuffs(
    activePlayerBuffRows.filter((row: any) => !!row.endsAt && new Date(row.endsAt) > nowDate),
  );
  const liveGlobalBuffs = activeGlobalBuffRows.filter((row: any) => !!row.endsAt && new Date(row.endsAt) > nowDate);
  const livePlayerBuffs = [...livePersonalBuffs, ...liveGlobalBuffs];
  const strengthBuffBp = livePlayerBuffs
    .filter((row: any) => row.buffType === 'strength')
    .reduce((sum: number, row: any) => sum + Number(row.bonusBasisPoints ?? 0), 0);
  const luckBuffBp = livePlayerBuffs
    .filter((row: any) => row.buffType === 'luck')
    .reduce((sum: number, row: any) => sum + Number(row.bonusBasisPoints ?? 0), 0);
  const personalGoldBuffBp = livePlayerBuffs
    .filter((row: any) => row.buffType === 'gold')
    .reduce((sum: number, row: any) => sum + Number(row.bonusBasisPoints ?? 0), 0);
  const personalExpBuffBp = livePlayerBuffs
    .filter((row: any) => row.buffType === 'experience')
    .reduce((sum: number, row: any) => sum + Number(row.bonusBasisPoints ?? 0), 0);
  const effectiveStrength = Math.floor(Math.max(0, Number(stats.strength ?? 0)) * (10_000 + Math.max(0, strengthBuffBp)) / 10_000);
  const effectiveLuck = Math.floor(Math.max(0, Number(stats.luck ?? 0)) * (10_000 + Math.max(0, luckBuffBp)) / 10_000);

  const rodEffect = rod?.specialEffect ?? null;
  const gearRodMultiplier = rodEffect?.kind === 'gear_weight' ? 1 + Number(rodEffect.value) / 10_000 : 1;
  const chestRodMultiplier = rodEffect?.kind === 'chest_weight' ? 1 + Number(rodEffect.value) / 10_000 : 1;

  const category = rollFishingCategory({
    allowsRelic: Boolean(bait?.allowsRelic),
    allowsGear: Boolean(bait?.allowsGear),
    allowsChest: Boolean(bait?.allowsChest),
    gearRodMultiplier,
    chestRodMultiplier,
    weatherGearMultiplier: w?.gearCategoryMultiplier ?? 1,
    weatherRelicMultiplier: w?.relicCategoryMultiplier ?? 1,
  });
  const [reincSettingRows, playerGearRows] = await Promise.all([
    tx.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `reincarnation:${playerId}`)),
    tx.select().from(schema.gearItems).where(eq(schema.gearItems.ownerId, playerId)),
  ]);
  const reincSettingRow = reincSettingRows[0];
  const magicStone = extractMagicStoneBonuses(playerGearRows);
  const reincEffects = reincarnationTalentEffects(((reincSettingRow?.value as any)?.ranks) ?? { origin: 1 }, magicStone.equipmentRanks);
  const weatherMultipliers: Record<string, number> = { ...((w?.rarityMultipliers ?? {}) as Record<string, number>) };
  if (weatherId !== 'arcane_surge' && Number(reincEffects.quiet_mystery_weight ?? 0) > 0) {
    weatherMultipliers.arcane = (weatherMultipliers.arcane ?? 1) * (1 + Number(reincEffects.quiet_mystery_weight) / 100);
  }

  let rarity = rollFishingRarity({
    minRarityIndex: bait?.minRarityIndex ?? 0,
    maxRarityIndex: bait?.maxRarityIndex ?? 1,
    selectedLuck: effectiveLuck,
    baitLuck: Number(bait?.luck ?? 0),
    baitMultipliers: bait?.fishRarityMultipliers ?? {},
    weatherMultipliers,
  });

  // Reincarnation talent: 择优重随 (best_roll_luck_step + best_roll_chance_step)
  const bestRollLuckStep = Number(reincEffects.best_roll_luck_step ?? 0);
  if (bestRollLuckStep > 0 && effectiveLuck >= bestRollLuckStep) {
    const chanceStep = Number(reincEffects.best_roll_chance_step ?? 5);
    const bestRollChance = Math.min(1, Math.floor(effectiveLuck / bestRollLuckStep) * (chanceStep / 100));
    if (Math.random() < bestRollChance) {
      const rerolled = rollFishingRarity({
        minRarityIndex: bait?.minRarityIndex ?? 0,
        maxRarityIndex: bait?.maxRarityIndex ?? 1,
        selectedLuck: effectiveLuck,
        baitLuck: Number(bait?.luck ?? 0),
        baitMultipliers: bait?.fishRarityMultipliers ?? {},
        weatherMultipliers,
      });
      if (RARITY_ORDER.indexOf(rerolled as any) > RARITY_ORDER.indexOf(rarity as any)) {
        rarity = rerolled;
      }
    }
  }

  let forcedPityRarity: 'exotic' | 'arcane' | null = null;
  if (pityState) {
    const { exoticHardPityCasts, arcaneHardPityCasts } = computeRareFishHardPity({
      selectedLuck: effectiveLuck,
      bait,
      weather: w,
      pityReductionPercent,
      exoticLuckCap: Number(reincEffects.strange_luck_cap ?? 50_000) || 50_000,
      arcaneLuckCap: Number(reincEffects.mystery_luck_cap ?? 50_000) || 50_000,
    });
    if (arcaneHardPityCasts !== null && pityState.arcaneCurrentDryCasts + 1 >= arcaneHardPityCasts && (cache.fishByBiomeRarity.get(`${biomeId}:arcane`)?.length ?? 0) > 0) {
      forcedPityRarity = 'arcane';
      rarity = 'arcane';
    } else if (exoticHardPityCasts !== null && pityState.exoticCurrentDryCasts + 1 >= exoticHardPityCasts && (cache.fishByBiomeRarity.get(`${biomeId}:exotic`)?.length ?? 0) > 0) {
      forcedPityRarity = 'exotic';
      rarity = 'exotic';
    }
  }
  const rarityIndex = RARITY_ORDER.indexOf(rarity as (typeof RARITY_ORDER)[number]);

  let fishRow: typeof schema.fish.$inferSelect | null = null;
  let quantity = 0;
  let relics = 0;
  let chests = 0;
  let gearCount = 0;
  let gearId: string | null = null;
  let resultKind: string = forcedPityRarity ? 'fish' : category;
  let artifactId: string | null = null;
  let artifactName: string | null = null;
  let artifactLevel = 0;
  let furnaceCarbon = 0;
  let giftBoxCount = 0;

  // Per reelax.cn v0.20.7: during arcane_surge, every completed cast (online or offline) has a 1/30,000 chance
  // to additionally grant 1 tradable relic_fragment_gift_box without replacing the cast's primary reward.
  if (weatherId === 'arcane_surge' && Math.random() < 1 / 30_000) {
    giftBoxCount = 1;
    const itemKey = `player-items:${playerId}`;
    const itemRow = (await tx.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, itemKey)))[0];
    const prevItems = itemRow?.value && typeof itemRow.value === 'object' ? { ...(itemRow.value as Record<string, number>) } : {};
    prevItems.relic_fragment_gift_box = Number(prevItems.relic_fragment_gift_box ?? 0) + 1;
    await tx.insert(schema.globalSettings).values({ key: itemKey, value: prevItems })
      .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: prevItems, updatedAt: new Date() } });
  }

  const effectiveLuckForArtifact = Math.min(90_000, effectiveLuck + Math.max(0, Number(bait?.luck ?? 0)));
  const artifactDropChance = (1 + effectiveLuckForArtifact / 10_000) / 10_000;
  if (!forcedPityRarity && Math.random() < artifactDropChance) {
    const [artifactDefs, ownedArtifacts] = await Promise.all([
      tx.select().from(schema.lighthouseArtifacts).where(eq(schema.lighthouseArtifacts.isActive, true)),
      tx.select().from(schema.playerArtifacts).where(eq(schema.playerArtifacts.playerId, playerId)),
    ]);
    const ownedMap = new Map<string, number>(ownedArtifacts.map((row: any) => [row.artifactId, Number(row.level ?? 0)]));
    const unmaxed = artifactDefs.filter((def: any) => (ownedMap.get(def.id) ?? 0) < Number(def.maxLevel ?? 500));
    const carbonAmount = biomeId === 'b_016' ? 10 : biomeId === 'b_017' ? 12 : 0;

    if (carbonAmount > 0) {
      furnaceCarbon = carbonAmount;
      const itemKey = `player-items:${playerId}`;
      const itemRow = (await tx.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, itemKey)))[0];
      const prevItems = itemRow?.value && typeof itemRow.value === 'object' ? { ...(itemRow.value as Record<string, number>) } : {};
      prevItems.furnace_carbon = Number(prevItems.furnace_carbon ?? 0) + carbonAmount;
      await tx.insert(schema.globalSettings).values({ key: itemKey, value: prevItems })
        .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: prevItems, updatedAt: new Date() } });
    }

    if (unmaxed.length > 0) {
      const picked = unmaxed[Math.floor(Math.random() * unmaxed.length)]!;
      const prevLevel = ownedMap.get(picked.id) ?? 0;
      const nextLevel = prevLevel + 1;
      if (ownedMap.has(picked.id)) {
        await tx.update(schema.playerArtifacts).set({ level: nextLevel }).where(and(eq(schema.playerArtifacts.playerId, playerId), eq(schema.playerArtifacts.artifactId, picked.id)));
      } else {
        await tx.insert(schema.playerArtifacts).values({ playerId, artifactId: picked.id, level: nextLevel });
      }
      resultKind = 'artifact';
      artifactId = picked.id;
      artifactName = picked.name;
      artifactLevel = nextLevel;
      quantity = 1;
    } else if (carbonAmount > 0) {
      resultKind = 'carbon';
      quantity = carbonAmount;
    }
  }

  if (resultKind === 'fish') {
    const fishOfRarity = cache.fishByBiomeRarity.get(`${biomeId}:${rarity}`) ?? [];
    if (!fishOfRarity.length) return null;
    fishRow = fishOfRarity[Math.floor(Math.random() * fishOfRarity.length)];
    let maxQty = maximumFishQuantity(rarity, effectiveStrength);
    const capBonusKey = `${rarity}_fish_cap`;
    const capBonus = Math.max(0, Math.floor(Number((reincEffects as any)[capBonusKey] ?? 0)));
    if (capBonus > 0) maxQty += capBonus;
    if (rarity === 'legendary') {
      const legCap = Math.max(0, Math.floor(Number(reincEffects.legendary_cap ?? 0)));
      if (legCap > 0) maxQty += legCap;
    } else if (rarity === 'mythic' && Number(reincEffects.mythic_strength_step ?? 0) > 0) {
      maxQty += Math.floor(effectiveStrength / Number(reincEffects.mythic_strength_step));
    } else if (rarity === 'exotic' && Number(reincEffects.strange_strength_step ?? 0) > 0) {
      maxQty += Math.floor(effectiveStrength / Number(reincEffects.strange_strength_step));
    }
    quantity = 1 + Math.floor(Math.random() * Math.max(1, maxQty));
    if (['common', 'uncommon', 'fine', 'rare', 'epic'].includes(rarity)) {
      const floorBonus = Math.max(0, Math.floor(Number(reincEffects.low_fish_floor ?? 0)));
      if (floorBonus > 0) quantity = Math.max(quantity, Math.min(maxQty, 1 + floorBonus));
    }
    if (rarity === 'arcane' && Number(reincEffects.mystery_extra ?? 0) > 0 && Number(reincEffects.mystery_extra_strength_step ?? 0) > 0) {
      const step = Number(reincEffects.mystery_extra_strength_step);
      const chanceStep = Number(reincEffects.mystery_extra_chance_step ?? 5);
      const extraChance = Math.min(1, Math.floor(effectiveStrength / step) * (chanceStep / 100));
      if (Math.random() < extraChance) {
        quantity += Math.floor(Number(reincEffects.mystery_extra));
      }
    }
  } else if (resultKind === 'relic') {
    relics = 1;
  } else if (resultKind === 'chest') {
    chests = 1;
    await tx.insert(schema.playerChests).values({ playerId, chestId: 'rusted_gear_chest', quantity: 1 })
      .onConflictDoUpdate({
        target: [schema.playerChests.playerId, schema.playerChests.chestId],
        set: { quantity: sql`${schema.playerChests.quantity} + 1` },
      });
  } else if (resultKind === 'gear') {
    gearCount = 1;
    const gear = await generateDroppedGearTx(tx, playerId, biomeId, rarityIndex, cache.gearTemplates);
    gearId = gear?.id ?? null;
  }

  const effects = snapshot.effects ?? {};
  const isGildedWeather = weatherId === 'gilded_wind' || Boolean(w?.directGoldRangeBonus);
  const enduranceGoldBonus = Math.floor(Math.max(0, Number(stats.endurance ?? 0)) / 150) * 5;
  const intelligenceGoldBonus = Math.floor(Math.max(0, Number(stats.intelligence ?? 0)) / 150) * 5;
  const weatherGoldMin = w?.directGoldRangeBonus ? Number(w.directGoldRangeBonus[0] ?? 0) : 0;
  const weatherGoldMax = w?.directGoldRangeBonus ? Number(w.directGoldRangeBonus[1] ?? 0) : 0;
  const directGoldMin =
    Math.floor(b.directGoldMin * b.valueMultiplier) +
    enduranceGoldBonus +
    Number(effects.directGoldMinBonus ?? 0) +
    Number(reincEffects.gold_floor ?? 0) +
    weatherGoldMin +
    (isGildedWeather ? Number(effects.gildedGoldMinBonus ?? 0) : 0);
  const directGoldMax =
    Math.floor(b.directGoldMax * b.valueMultiplier) +
    intelligenceGoldBonus +
    Number(effects.directGoldMaxBonus ?? 0) +
    Number(reincEffects.gold_ceiling ?? 0) +
    weatherGoldMax +
    (isGildedWeather ? Number(effects.gildedGoldMaxBonus ?? 0) : 0);
  let directGold = Math.floor(Math.random() * (Math.max(directGoldMin, directGoldMax) - directGoldMin + 1)) + directGoldMin;

  const masteryGoldMult = 1 + (
    Number(effects.mapDirectGoldBonusBasisPoints ?? 0) +
    Number(effects.globalDirectGoldBonusBasisPoints ?? 0)
  ) / 10_000;
  const shopGoldMult = 1 + personalGoldBuffBp / 10_000;
  directGold = Math.floor(directGold * masteryGoldMult * shopGoldMult);

  const intelXpEffectBonus = 1 + Math.max(0, Number(reincEffects.intelligence_xp_effect ?? 0)) / 100;
  const intelMult = 1 + Math.min(10, Number(stats.intelligence ?? 0) / 100) * intelXpEffectBonus;
  let effectiveWeatherXpMult = Number(w?.xpMultiplier ?? 1);
  if (effectiveWeatherXpMult < 1) {
    const penalty = 1 - effectiveWeatherXpMult;
    const weatherReverse = Math.max(0, Number(reincEffects.weather_reverse ?? 0));
    const weatherResist = Math.max(0, Number(reincEffects.weather_resist ?? 0));
    if (weatherReverse > 0) {
      effectiveWeatherXpMult = 1 + penalty * (weatherReverse / 100);
    } else if (weatherResist > 0) {
      effectiveWeatherXpMult = 1 - penalty * Math.max(0, 1 - weatherResist / 100);
    }
  }
  let guildTotemXpBp = Number(effects.guild?.experienceBonusBasisPoints ?? 0);
  let guildBiomeXpBp = 0;
  const membershipRow = (await tx.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, playerId)))[0];
  if (membershipRow) {
    const [boostRows, totemRows] = await Promise.all([
      tx.select().from(schema.guildBoosts).where(and(eq(schema.guildBoosts.guildId, membershipRow.guildId), eq(schema.guildBoosts.type, biomeId))),
      tx.select().from(schema.guildTotems).where(and(eq(schema.guildTotems.guildId, membershipRow.guildId), eq(schema.guildTotems.type, 'experience'))),
    ]);
    const activeBoost = boostRows.find((row: any) => row.isActive && !!row.endsAt && new Date(row.endsAt) > nowDate);
    guildBiomeXpBp = activeBoost ? 5000 : 0;
    guildTotemXpBp = Number(totemRows[0]?.level ?? 0) * 100;
  }
  const masteryXpMult = 1 + (
    Number(effects.mapXpBonusBasisPoints ?? 0) +
    Number(effects.globalXpBonusBasisPoints ?? 0)
  ) / 10_000;
  const guildXpMult = 1 + (guildTotemXpBp + guildBiomeXpBp) / 10_000;
  const shopXpMult = 1 + personalExpBuffBp / 10_000;
  const baseExp = Math.floor(
    (6.5 + Math.random() * 0.5) *
    levelMultiplier(playerLevel) *
    rarityMult(rarity) *
    masteryXpMult *
    guildXpMult *
    shopXpMult *
    effectiveWeatherXpMult *
    intelMult,
  );

  // Party boat collaboration XP bonus
  let effectiveCrewCount = 1;
  let partyBonusBasisPoints = 0;
  let partyBonusExperience = 0;
  const partyMemberRow = (await tx.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, playerId)))[0];
  if (partyMemberRow) {
    const boatRow = (await tx.select().from(schema.partyBoats).where(eq(schema.partyBoats.id, partyMemberRow.boatId)))[0];
    const boatActive = !!boatRow && boatRow.status === 'active' && (
      boatRow.isPermanent
        ? (!boatRow.maintenanceDueAt || new Date(boatRow.maintenanceDueAt) > nowDate)
        : (!boatRow.rentalEndsAt || new Date(boatRow.rentalEndsAt) > nowDate)
    );
    if (boatActive && boatRow.biomeId === biomeId) {
      const [crewMembers, boatDefRows] = await Promise.all([
        tx.select({
          playerId: schema.partyBoatMembers.playerId,
          currentBiomeId: schema.players.currentBiomeId,
        })
          .from(schema.partyBoatMembers)
          .innerJoin(schema.players, eq(schema.players.id, schema.partyBoatMembers.playerId))
          .where(eq(schema.partyBoatMembers.boatId, boatRow.id)),
        tx.select().from(schema.boatDefinitions).where(eq(schema.boatDefinitions.id, boatRow.boatDefinitionId)),
      ]);
      effectiveCrewCount = Math.max(1, crewMembers.filter((m: any) => m.currentBiomeId === biomeId).length);
      const boatDef = boatDefRows[0];
      const cap = boatDef?.capacity ?? 3;
      const maxBp = boatDef?.crewExperienceBonusBasisPoints ?? (Math.max(1, cap - 1) * 500);
      if (effectiveCrewCount > 1) {
        partyBonusBasisPoints = Math.round(maxBp * Math.min(cap - 1, effectiveCrewCount - 1) / Math.max(1, cap - 1));
        partyBonusExperience = Math.floor(baseExp * partyBonusBasisPoints / 10_000);
      }
    }
  }
  const exp = baseExp + partyBonusExperience;

  if (pityState) {
    if (resultKind === 'fish' && rarity === 'exotic') {
      pityState.exoticCurrentDryCasts = 0;
    } else {
      pityState.exoticCurrentDryCasts += 1;
      if (pityState.exoticCurrentDryCasts > pityState.exoticMaxDryCasts) {
        pityState.exoticMaxDryCasts = pityState.exoticCurrentDryCasts;
      }
    }
    if (resultKind === 'fish' && rarity === 'arcane') {
      pityState.arcaneCurrentDryCasts = 0;
    } else {
      pityState.arcaneCurrentDryCasts += 1;
      if (pityState.arcaneCurrentDryCasts > pityState.arcaneMaxDryCasts) {
        pityState.arcaneMaxDryCasts = pityState.arcaneCurrentDryCasts;
      }
    }
  }

  return {
    id: randomUUID(),
    kind: resultKind,
    fishId: fishRow?.id ?? null,
    name: fishRow?.name ?? (resultKind === 'artifact' ? (artifactName ?? '神器') : resultKind === 'carbon' ? '炉岩碳' : resultKind === 'relic' ? '遗物' : resultKind === 'chest' ? '锈蚀宝箱' : '装备'),
    gearId,
    artifactId,
    artifactLevel: artifactLevel > 0 ? artifactLevel : undefined,
    furnaceCarbon: furnaceCarbon > 0 ? furnaceCarbon : undefined,
    giftBoxCount: giftBoxCount > 0 ? giftBoxCount : undefined,
    rarity,
    quantity,
    gold: directGold,
    experience: exp,
    partyBonusExperience,
    partyBonusBasisPoints,
    effectiveCrewCount,
    relics,
    chests,
    gearCount,
    baitCost,
    baitId: selectedBaitId,
    baitAutoRefill,
    baitFallback,
    biomeId,
    biomeName: b.name,
    mode,
    weatherId,
    caughtAt: new Date().toISOString(),
  };
}

async function generateDroppedGearTx(
  tx: any,
  playerId: string,
  biomeId: string,
  rarityIndex: number,
  templates: (typeof schema.gearTemplates.$inferSelect)[],
): Promise<{ id: string } | null> {
  const eligible = templates.filter((t) => t.slot !== 'magic_stone');
  const pool = eligible.filter((t) => t.minRarityIndex <= rarityIndex && t.maxRarityIndex >= rarityIndex);
  const list = pool.length ? pool : eligible;
  if (!list.length) return null;
  const template = list[Math.floor(Math.random() * list.length)];
  if (!template) return null;
  const rarity = RARITY_ORDER[Math.max(0, Math.min(RARITY_ORDER.length - 1, rarityIndex))];
  const quality = Math.floor(Math.random() * 101);
  const baseStats = rollGearStats(template.id, quality, rarity);
  const [gear] = await tx.insert(schema.gearItems).values({
    ownerId: playerId,
    templateId: template.id,
    name: template.name,
    slot: template.slot,
    rarity,
    quality,
    qualityStars: qualityStarsFor(quality),
    baseStats,
    upgradeLevel: 0,
    sourceBiomeId: biomeId,
  }).returning();
  await tx.update(schema.players)
    .set({ totalGearDropped: sql`${schema.players.totalGearDropped} + 1` })
    .where(eq(schema.players.id, playerId));
  return gear;
}

function rarityMult(rarity: string): number {
  const map: Record<string, number> = {
    common: 1.05, uncommon: 1.15, fine: 1.3, rare: 1.5, epic: 1.8,
    legendary: 2.2, mythic: 2.8, exotic: 3.6, arcane: 5.0,
  };
  return map[rarity] ?? 1.05;
}

async function applyCastRewardsTx(tx: any, playerId: string, results: any[]) {
  if (!results.length) return;
  const player = (await tx.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
  if (!player) return;

  let gold = 0, exp = 0, fishQty = 0, relics = 0, relicDrops = 0, gearDrops = 0, chestDrops = 0, baitCost = 0, artifactLevelsGained = 0;
  const fishByRarity: Record<string, number> = {};
  const fishAgg = new Map<string, { qty: number; firstAt: Date; lastAt: Date }>();

  for (const r of results) {
    gold += r.gold ?? 0;
    exp += r.experience ?? 0;
    const rel = r.relics ?? 0;
    relics += rel;
    if (rel > 0) relicDrops += 1;
    gearDrops += r.gearCount ?? 0;
    chestDrops += r.chests ?? 0;
    baitCost += r.baitCost ?? 0;
    if (r.kind === 'artifact') artifactLevelsGained += 1;
    if (r.kind === 'fish' && r.fishId) {
      const q = r.quantity ?? 0;
      fishQty += q;
      fishByRarity[r.rarity] = (fishByRarity[r.rarity] ?? 0) + q;
      const caughtDate = new Date(r.caughtAt);
      const prev = fishAgg.get(r.fishId);
      if (prev) {
        prev.qty += q;
        if (caughtDate > prev.lastAt) prev.lastAt = caughtDate;
      } else {
        fishAgg.set(r.fishId, { qty: q, firstAt: caughtDate, lastAt: caughtDate });
      }
    }
  }

  for (const [fishId, info] of fishAgg) {
    await tx.insert(schema.playerInventoryFish).values({
      playerId,
      fishId,
      quantity: info.qty,
      totalCaught: info.qty,
      firstCaughtAt: info.firstAt,
      lastCaughtAt: info.lastAt,
    }).onConflictDoUpdate({
      target: [schema.playerInventoryFish.playerId, schema.playerInventoryFish.fishId],
      set: {
        quantity: sql`${schema.playerInventoryFish.quantity} + ${info.qty}`,
        totalCaught: sql`${schema.playerInventoryFish.totalCaught} + ${info.qty}`,
        lastCaughtAt: info.lastAt,
      },
    });
  }

  const MAX_PLAYER_LEVEL = 20_000;
  let newExp = Number(player.experience) + exp;
  let newLevel = Number(player.level);
  let levelUps = 0;
  while (newLevel < MAX_PLAYER_LEVEL && newExp >= LEVEL_EXP_FORMULA(newLevel)) {
    newExp -= LEVEL_EXP_FORMULA(newLevel);
    newLevel += 1;
    levelUps += 1;
  }
  if (newLevel >= MAX_PLAYER_LEVEL) {
    newExp = 0;
  }
  const unspentDelta = levelUps * 3;

  const today = chinaDate();
  const todayRow = (await tx.select().from(schema.dailyHarvest).where(and(
    eq(schema.dailyHarvest.playerId, playerId),
    eq(schema.dailyHarvest.date, today),
  )))[0];

  if (todayRow) {
    await tx.update(schema.dailyHarvest).set({
      casts: sql`${schema.dailyHarvest.casts} + ${results.length}`,
      fishByRarity: mergeRarity(todayRow.fishByRarity ?? {}, fishByRarity),
      gear: sql`${schema.dailyHarvest.gear} + ${gearDrops}`,
      chests: sql`${schema.dailyHarvest.chests} + ${chestDrops}`,
      relics: sql`${schema.dailyHarvest.relics} + ${relics}`,
      goldIncome: sql`${schema.dailyHarvest.goldIncome} + ${gold}`,
      baitCost: sql`${schema.dailyHarvest.baitCost} + ${baitCost}`,
      netGold: sql`${schema.dailyHarvest.netGold} + ${gold - baitCost}`,
    }).where(and(eq(schema.dailyHarvest.playerId, playerId), eq(schema.dailyHarvest.date, today)));
  } else {
    await tx.insert(schema.dailyHarvest).values({
      playerId,
      date: today,
      casts: results.length,
      fishByRarity,
      gear: gearDrops,
      chests: chestDrops,
      relics,
      goldIncome: gold,
      baitCost,
      netGold: gold - baitCost,
    }).onConflictDoUpdate({
      target: [schema.dailyHarvest.playerId, schema.dailyHarvest.date],
      set: {
        casts: sql`${schema.dailyHarvest.casts} + ${results.length}`,
        gear: sql`${schema.dailyHarvest.gear} + ${gearDrops}`,
        chests: sql`${schema.dailyHarvest.chests} + ${chestDrops}`,
        relics: sql`${schema.dailyHarvest.relics} + ${relics}`,
        goldIncome: sql`${schema.dailyHarvest.goldIncome} + ${gold}`,
        baitCost: sql`${schema.dailyHarvest.baitCost} + ${baitCost}`,
        netGold: sql`${schema.dailyHarvest.netGold} + ${gold - baitCost}`,
      },
    });
  }

  await tx.update(schema.players).set({
    gold: sql`${schema.players.gold} + ${gold}`,
    experience: newExp,
    level: newLevel,
    unspentStatPoints: sql`${schema.players.unspentStatPoints} + ${unspentDelta}`,
    relics: sql`${schema.players.relics} + ${relics}`,
    totalCasts: sql`${schema.players.totalCasts} + ${results.length}`,
    totalFishCaught: sql`${schema.players.totalFishCaught} + ${fishQty}`,
    totalRelicDrops: sql`${schema.players.totalRelicDrops} + ${relicDrops}`,
    totalRelicQuantity: sql`${schema.players.totalRelicQuantity} + ${relics}`,
    totalChestsDropped: sql`${schema.players.totalChestsDropped} + ${chestDrops}`,
  }).where(eq(schema.players.id, playerId));

  // Aggregate per-dimension cast stats accurately across results
  const weatherCounts = new Map<string, number>();
  const baitCounts = new Map<string, number>();
  const biomeCounts = new Map<string, number>();
  let onlineCount = 0;
  let offlineCount = 0;
  for (const r of results) {
    const wId = r.weatherId ?? 'clear';
    const bId = r.baitId ?? player.selectedBaitId ?? 'bait_basic';
    const bmId = r.biomeId ?? 'b_001';
    weatherCounts.set(wId, (weatherCounts.get(wId) ?? 0) + 1);
    baitCounts.set(bId, (baitCounts.get(bId) ?? 0) + 1);
    biomeCounts.set(bmId, (biomeCounts.get(bmId) ?? 0) + 1);
    if (r.mode === 'offline') offlineCount += 1;
    else onlineCount += 1;
  }

  for (const [weatherId, cnt] of weatherCounts) {
    await tx.insert(schema.playerWeatherCasts).values({ playerId, weatherId, casts: cnt })
      .onConflictDoUpdate({
        target: [schema.playerWeatherCasts.playerId, schema.playerWeatherCasts.weatherId],
        set: { casts: sql`${schema.playerWeatherCasts.casts} + ${cnt}` },
      });
  }
  for (const [baitId, cnt] of baitCounts) {
    await tx.insert(schema.playerBaitCasts).values({ playerId, baitId, casts: cnt })
      .onConflictDoUpdate({
        target: [schema.playerBaitCasts.playerId, schema.playerBaitCasts.baitId],
        set: { casts: sql`${schema.playerBaitCasts.casts} + ${cnt}` },
      });
  }
  for (const [biomeId, cnt] of biomeCounts) {
    await tx.insert(schema.playerBiomeCasts).values({ playerId, biomeId, casts: cnt })
      .onConflictDoUpdate({
        target: [schema.playerBiomeCasts.playerId, schema.playerBiomeCasts.biomeId],
        set: { casts: sql`${schema.playerBiomeCasts.casts} + ${cnt}` },
      });
  }
  await tx.insert(schema.playerStats).values({
    playerId,
    onlineCasts: onlineCount,
    offlineCasts: offlineCount,
  }).onConflictDoUpdate({
    target: [schema.playerStats.playerId],
    set: {
      onlineCasts: sql`${schema.playerStats.onlineCasts} + ${onlineCount}`,
      offlineCasts: sql`${schema.playerStats.offlineCasts} + ${offlineCount}`,
    },
  });

  // First-time rarity milestones
  for (const r of results) {
    if (r.kind === 'fish') {
      if (r.rarity === 'legendary') {
        await tx.update(schema.playerStats).set({ firstLegendaryAt: sql`COALESCE(${schema.playerStats.firstLegendaryAt}, ${new Date(r.caughtAt)})` }).where(eq(schema.playerStats.playerId, playerId));
      } else if (r.rarity === 'mythic') {
        await tx.update(schema.playerStats).set({ firstMythicAt: sql`COALESCE(${schema.playerStats.firstMythicAt}, ${new Date(r.caughtAt)})` }).where(eq(schema.playerStats.playerId, playerId));
      } else if (r.rarity === 'exotic') {
        await tx.update(schema.playerStats).set({ firstExoticAt: sql`COALESCE(${schema.playerStats.firstExoticAt}, ${new Date(r.caughtAt)})` }).where(eq(schema.playerStats.playerId, playerId));
      } else if (r.rarity === 'arcane') {
        await tx.update(schema.playerStats).set({ firstArcaneAt: sql`COALESCE(${schema.playerStats.firstArcaneAt}, ${new Date(r.caughtAt)})` }).where(eq(schema.playerStats.playerId, playerId));
      }
    }
  }

  if (artifactLevelsGained > 0) {
    const dailyArtKey = `daily-artifacts:${playerId}`;
    const prevArtRow = (await tx.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, dailyArtKey)))[0];
    const prevVal = prevArtRow?.value as { date?: string; levels?: number } | undefined;
    const nextLevels = (prevVal?.date === today ? Number(prevVal.levels ?? 0) : 0) + artifactLevelsGained;
    await tx.insert(schema.globalSettings)
      .values({ key: dailyArtKey, value: { date: today, levels: nextLevels } })
      .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: { date: today, levels: nextLevels }, updatedAt: new Date() } });
  }

  await broadcastRareCatchTx(tx, playerId, results);
  await scoreTournamentCatchesTx(tx, playerId, results);
  await recordWeeklyTournamentScoresTx(tx, playerId, results);
  await grantGuildFishingExpTx(tx, playerId, results);

  const first = results[0];
  await updateQuestProgressTx(tx, playerId, {
    casts: results.length,
    fishByRarity,
    weatherId: first?.weatherId ?? 'clear',
    mode: first?.mode ?? 'online',
    results,
  });
}

async function grantGuildFishingExpTx(tx: any, playerId: string, results: any[]) {
  if (!results.length) return;
  const membership = (await tx.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, playerId)))[0];
  if (!membership) return;
  const now = new Date();
  const boosts = await tx.select().from(schema.guildBoosts).where(and(
    eq(schema.guildBoosts.guildId, membership.guildId),
    eq(schema.guildBoosts.isActive, true),
  ));
  const boostedBiomes = new Set(
    boosts.filter((b: any) => !!b.endsAt && new Date(b.endsAt) > now).map((b: any) => b.type),
  );
  let expGain = 0;
  for (const r of results) {
    expGain += r.biomeId && boostedBiomes.has(r.biomeId) ? 2 : 1;
  }
  if (expGain <= 0) return;

  const [updated] = await tx.update(schema.guilds)
    .set({ experience: sql`${schema.guilds.experience} + ${expGain}` })
    .where(eq(schema.guilds.id, membership.guildId))
    .returning();
  if (!updated) return;

  let level = Number(updated.level ?? 1);
  let exp = Number(updated.experience ?? 0);
  let leveledUp = false;
  while (level < 200 && exp >= Math.max(1000, level * 1000)) {
    exp -= Math.max(1000, level * 1000);
    level += 1;
    leveledUp = true;
  }
  if (leveledUp) {
    await tx.update(schema.guilds)
      .set({ level, experience: exp })
      .where(eq(schema.guilds.id, membership.guildId));
  }
}

async function scoreTournamentCatchesTx(tx: any, playerId: string, results: any[]) {
  const [activeTournaments, guildMember, compArtifacts, compBuffs] = await Promise.all([
    tx.select().from(schema.tournaments).where(eq(schema.tournaments.status, 'active')),
    tx.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, playerId)),
    tx.select({ level: schema.playerArtifacts.level, baseBonus: schema.lighthouseArtifacts.baseBonus })
      .from(schema.playerArtifacts)
      .innerJoin(schema.lighthouseArtifacts, eq(schema.lighthouseArtifacts.id, schema.playerArtifacts.artifactId))
      .where(and(eq(schema.playerArtifacts.playerId, playerId), eq(schema.lighthouseArtifacts.statType, 'competition'))),
    tx.select().from(schema.playerBuffs).where(and(eq(schema.playerBuffs.playerId, playerId), eq(schema.playerBuffs.buffType, 'competition'))),
  ]);
  if (!activeTournaments.length) return;
  const now = new Date();
  const artifactBp = compArtifacts.reduce((sum: number, r: any) => sum + Number(r.level ?? 0) * Number(r.baseBonus ?? 0), 0);
  const buffBp = compBuffs.filter((b: any) => !!b.endsAt && new Date(b.endsAt) > now).reduce((sum: number, b: any) => sum + Number(b.bonusBasisPoints ?? 0), 0);
  const scoreMult = 1 + (artifactBp + buffBp) / 10_000;

  for (const t of activeTournaments) {
    const targets = (t.targets as Array<{ fishId: string; rarity: string; pointsPerFish: number }>) ?? [];
    const targetMap = new Map(targets.map((tg) => [tg.fishId, tg]));
    const caughtHere = results.filter((r) => r.kind === 'fish' && targetMap.has(r.fishId));
    if (!caughtHere.length) continue;

    let rawPoints = 0;
    for (const r of caughtHere) {
      const tg = targetMap.get(r.fishId)!;
      rawPoints += tg.pointsPerFish * (r.quantity ?? 1);
    }
    const points = Math.max(1, Math.round(rawPoints * scoreMult));

    if (t.type === 'personal') {
      const reg = (await tx.select().from(schema.tournamentRegistrations).where(and(
        eq(schema.tournamentRegistrations.tournamentId, t.id),
        eq(schema.tournamentRegistrations.playerId, playerId),
      )))[0];
      if (reg && reg.groupId) {
        await tx.update(schema.tournamentRegistrations).set({ score: sql`${schema.tournamentRegistrations.score} + ${points}` })
          .where(eq(schema.tournamentRegistrations.id, reg.id));
        await tx.insert(schema.tournamentCatchEvents).values({
          tournamentId: t.id,
          playerId,
          fishId: caughtHere[0].fishId,
          points,
          quantity: caughtHere.reduce((sum, r) => sum + (r.quantity ?? 1), 0),
        });
      }
    } else if (t.type === 'guild' && guildMember[0]) {
      const reg = (await tx.select().from(schema.tournamentRegistrations).where(and(
        eq(schema.tournamentRegistrations.tournamentId, t.id),
        eq(schema.tournamentRegistrations.guildId, guildMember[0].guildId),
      )))[0];
      if (reg) {
        await tx.update(schema.tournamentRegistrations).set({ score: sql`${schema.tournamentRegistrations.score} + ${points}` })
          .where(eq(schema.tournamentRegistrations.id, reg.id));
        await tx.insert(schema.tournamentCatchEvents).values({
          tournamentId: t.id,
          playerId,
          guildId: guildMember[0].guildId,
          fishId: caughtHere[0].fishId,
          points,
          quantity: caughtHere.reduce((sum, r) => sum + (r.quantity ?? 1), 0),
        });
      }
    }
  }
}

async function broadcastRareCatchTx(tx: any, playerId: string, results: any[]) {
  const rare = results.find((r) => r.kind === 'fish' && ['exotic', 'arcane'].includes(r.rarity));
  if (rare) {
    const durationMs = rare.rarity === 'arcane' ? 60 * 1000 : 30 * 1000;
    const startsAt = new Date(rare.caughtAt ?? Date.now());
    await tx.insert(schema.globalNotifications).values({
      kind: 'rare_catch',
      playerId,
      fishId: rare.fishId,
      quantity: rare.quantity ?? 1,
      startsAt,
      endsAt: new Date(startsAt.getTime() + durationMs),
    });
  }
  const giftBoxes = results.filter((r) => Number(r.giftBoxCount ?? 0) > 0);
  if (giftBoxes.length > 0) {
    const totalBoxes = giftBoxes.reduce((sum, r) => sum + Number(r.giftBoxCount ?? 0), 0);
    const startsAt = new Date(giftBoxes[0].caughtAt ?? Date.now());
    await tx.insert(schema.globalNotifications).values({
      kind: 'arcane_surge_gift_box',
      playerId,
      fishId: null,
      quantity: totalBoxes,
      startsAt,
      endsAt: new Date(startsAt.getTime() + 60 * 1000),
    });
  }
}

function mergeRarity(a: Record<string, number>, b: Record<string, number>) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = (out[k] ?? 0) + v;
  return out;
}

async function updateQuestProgressTx(
  tx: any,
  playerId: string,
  args: { casts: number; fishByRarity: Record<string, number>; weatherId: string | null; mode: string | null; results: any[] },
) {
  const quests = await tx.select().from(schema.playerQuests).where(and(
    eq(schema.playerQuests.playerId, playerId),
    eq(schema.playerQuests.status, 'in_progress'),
  ));
  if (!quests.length) return;

  const biomeFish = new Map<string, number>();
  const baitFish = new Map<string, number>();
  const rarityFish = new Map<string, number>();
  const weatherCastCounts = new Map<string, number>();
  const modeCastCounts = new Map<string, number>();

  for (const r of args.results) {
    if (r.weatherId) weatherCastCounts.set(r.weatherId, (weatherCastCounts.get(r.weatherId) ?? 0) + 1);
    if (r.mode) modeCastCounts.set(r.mode, (modeCastCounts.get(r.mode) ?? 0) + 1);
    if (r.kind !== 'fish') continue;
    const qty = r.quantity ?? 1;
    biomeFish.set(r.biomeId, (biomeFish.get(r.biomeId) ?? 0) + qty);
    rarityFish.set(r.rarity, (rarityFish.get(r.rarity) ?? 0) + qty);
    if (r.baitId) baitFish.set(r.baitId, (baitFish.get(r.baitId) ?? 0) + qty);
  }

  let bonusGold = 0;
  let bonusRelics = 0;
  const now = new Date();

  for (const q of quests) {
    let delta = 0;
    switch (q.objectiveType) {
      case 'casts_total':
        delta = args.casts;
        break;
      case 'casts_in_mode':
        delta = q.settlementMode ? (modeCastCounts.get(q.settlementMode) ?? (args.mode === q.settlementMode ? args.casts : 0)) : 0;
        break;
      case 'casts_in_weather':
        delta = q.weatherId ? (weatherCastCounts.get(q.weatherId) ?? (q.weatherId === args.weatherId ? args.casts : 0)) : 0;
        break;
      case 'fish_total':
        delta = Object.values(args.fishByRarity).reduce((a, b) => a + b, 0);
        break;
      case 'fish_in_biome':
        delta = q.biomeId ? (biomeFish.get(q.biomeId) ?? 0) : 0;
        break;
      case 'fish_rarity_at_least': {
        const minIdx = RARITY_ORDER.indexOf((q.rarity ?? 'common') as any);
        let total = 0;
        for (const [rar, qty] of rarityFish) {
          const idx = RARITY_ORDER.indexOf(rar as any);
          if (idx >= minIdx) total += qty;
        }
        delta = total;
        break;
      }
      case 'fish_with_specific_bait':
        delta = q.baitId ? (baitFish.get(q.baitId) ?? 0) : 0;
        break;
      default:
        break;
    }

    if (delta <= 0) continue;

    const targetNum = Number(q.target);
    const nextProgress = Math.min(targetNum, Number(q.progress) + delta);
    if (nextProgress >= targetNum) {
      const claimedRows = await tx.update(schema.playerQuests).set({
        progress: targetNum,
        status: 'claimed',
        completedAt: now,
        claimedAt: now,
      }).where(and(
        eq(schema.playerQuests.id, q.id),
        eq(schema.playerQuests.status, 'in_progress'),
      )).returning();
      if (claimedRows.length > 0) {
        bonusGold += Number(q.rewardGold ?? 0);
        bonusRelics += Number(q.rewardRelics ?? 0);
      }
    } else {
      await tx.update(schema.playerQuests).set({
        progress: sql`LEAST(${schema.playerQuests.target}, ${schema.playerQuests.progress} + ${delta})`,
      }).where(and(
        eq(schema.playerQuests.id, q.id),
        eq(schema.playerQuests.status, 'in_progress'),
      ));
    }
  }

  if (bonusGold > 0 || bonusRelics > 0) {
    await tx.update(schema.players).set({
      gold: sql`${schema.players.gold} + ${bonusGold}`,
      relics: sql`${schema.players.relics} + ${bonusRelics}`,
    }).where(eq(schema.players.id, playerId));
  }
}

async function getDailyHarvest(playerId: string, conn: any = db) {
  const today = chinaDate();
  const [rows, dailyArtRows] = await Promise.all([
    conn.select().from(schema.dailyHarvest).where(and(
      eq(schema.dailyHarvest.playerId, playerId), eq(schema.dailyHarvest.date, today),
    )),
    conn.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `daily-artifacts:${playerId}`)),
  ]);
  const row = rows[0];
  const artVal = dailyArtRows[0]?.value as { date?: string; levels?: number } | undefined;
  const artifactLevels = artVal?.date === today ? Number(artVal.levels ?? 0) : 0;
  const fishByRarity = Object.fromEntries(RARITY_ORDER.map((rarity) => [rarity, Number(row?.fishByRarity?.[rarity] ?? 0)]));
  if (!row) return {
    date: today, casts: 0, fishByRarity, gear: 0, chests: 0, relics: 0,
    artifactLevels, goldIncome: 0, baitCost: 0, netGold: 0,
  };
  return {
    date: row.date, casts: row.casts, fishByRarity, gear: row.gear, chests: row.chests,
    relics: row.relics, artifactLevels, goldIncome: row.goldIncome,
    baitCost: row.baitCost, netGold: row.netGold,
  };
}

export async function fishingExtras(playerId: string, conn: any = db) {
  const [dailyHarvest, onlineCount, membership, entitlements, lighthouseSetting] = await Promise.all([
    getDailyHarvest(playerId, conn),
    conn.select({ count: sql<number>`count(DISTINCT ${schema.fishingRuns.playerId})::int` })
      .from(schema.fishingRuns)
      .where(eq(schema.fishingRuns.status, 'running')),
    conn.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, playerId)),
    conn.select().from(schema.convenienceEntitlements).where(eq(schema.convenienceEntitlements.playerId, playerId)),
    conn.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, 'lighthouse-lottery-state')),
  ]);
  const member = membership[0];
  const boat = member ? (await conn.select().from(schema.partyBoats).where(eq(schema.partyBoats.id, member.boatId)))[0] : null;
  const lightUntil = typeof (lighthouseSetting[0]?.value as any)?.litUntil === 'string' ? new Date((lighthouseSetting[0].value as any).litUntil) : null;
  const lighthouseLit = !!lightUntil && lightUntil > new Date();
  const fishingEntitlement = entitlements.find((item: any) => item.productId === 'unlimited-online-fishing' && item.isActive && !!item.endsAt && item.endsAt > new Date());
  return {
    dailyHarvest,
    customStatistics: null,
    latestMarketTradeAt: null,
    latestMarketFishTradeAt: null,
    latestMarketGearTradeAt: null,
    latestMarketItemTradeAt: null,
    latestTournamentParticipationAt: null,
    tournamentHistoryViewedAt: null,
    pendingGuildApplicationCount: await countPendingGuildApps(playerId, conn),
    onlinePlayerCount: Number(onlineCount[0]?.count ?? 0),
    nextDailyHarvestResetAt: nextChinaMidnight().toISOString(),
    activeBuffs: await activeBuffsFor(playerId, conn),
    nextBuffBoundaryAt: null,
    arcaneSacrifice: await arcaneSacrificeState(conn),
    globalNotification: await currentGlobalNotification(conn),
    guildBiomeBoosts: await activeGuildBiomeBoostsFor(playerId, conn),
    party: {
      isInParty: !!boat,
      role: member?.role ?? null,
      canChangeBoatBiome: member?.role === 'captain' || member?.role === 'helm',
      status: boat?.status ?? null,
      source: boat ? (boat.isPermanent ? 'owned' : 'rented') : null,
      boatDefinitionId: boat?.boatDefinitionId ?? null,
      boatName: boat?.name ?? null,
      visibility: boat?.visibility ?? null,
      boatBiomeId: boat?.biomeId ?? null,
      rentalEndsAt: boat?.rentalEndsAt?.toISOString() ?? null,
      maintenanceDueAt: boat?.maintenanceDueAt?.toISOString() ?? null,
      rosterVersion: (boat as any)?.rosterVersion ?? null,
      biomeVersion: (boat as any)?.biomeVersion ?? null,
      identityVersion: (boat as any)?.identityVersion ?? null,
    },
    unlimitedOnlineFishing: {
      isActive: !!fishingEntitlement || lighthouseLit,
      endsAt: lighthouseLit ? lightUntil!.toISOString() : fishingEntitlement?.endsAt?.toISOString() ?? null,
    },
  };
}

async function activeGuildBiomeBoostsFor(playerId: string, conn: any = db) {
  const membership = (await conn.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, playerId)))[0];
  if (!membership) return [];
  const now = new Date();
  const rows = await conn.select().from(schema.guildBoosts).where(eq(schema.guildBoosts.guildId, membership.guildId));
  return rows
    .filter((row: any) => row.isActive && !!row.endsAt && new Date(row.endsAt) > now)
    .map((row: any) => ({
      biomeId: row.type,
      startsAt: row.startsAt?.toISOString?.() ?? new Date().toISOString(),
      endsAt: row.endsAt.toISOString(),
      experienceBonusBasisPoints: 5000,
    }));
}

async function countPendingGuildApps(playerId: string, conn: any = db) {
  const guildIds = await conn.select({ guildId: schema.guildMembers.guildId }).from(schema.guildMembers).where(eq(schema.guildMembers.playerId, playerId));
  if (!guildIds.length) return 0;
  let count = 0;
  for (const g of guildIds) {
    const rows = await conn.select().from(schema.guildApplications).where(and(
      eq(schema.guildApplications.guildId, g.guildId),
      eq(schema.guildApplications.status, 'pending'),
    ));
    count += rows.length;
  }
  return count;
}

async function activeBuffsFor(playerId: string, conn: any = db) {
  const now = new Date();
  const [playerBuffs, globalBuffs, shopCatalog]: [
    (typeof schema.playerBuffs.$inferSelect)[],
    (typeof schema.globalBuffs.$inferSelect)[],
    (typeof schema.shopBuffs.$inferSelect)[],
  ] = await Promise.all([
    conn.select().from(schema.playerBuffs).where(and(eq(schema.playerBuffs.playerId, playerId), gt(schema.playerBuffs.endsAt, now))),
    conn.select().from(schema.globalBuffs).where(gt(schema.globalBuffs.endsAt, now)),
    conn.select().from(schema.shopBuffs),
  ]);
  const out: any[] = [];
  for (const b of collapsePlayerBuffs(playerBuffs)) {
    const isPersonalShop = b.source === 'personal_shop' || b.source === 'player_shop';
    const matched = isPersonalShop
      ? shopCatalog.find((item) => !item.isGlobal && item.buffCategory === b.buffType && item.bonusBasisPoints === b.bonusBasisPoints)
      : null;
    const shop = isPersonalShop ? (matched?.shop ?? 'relic') : undefined;
    out.push({
      id: b.id,
      source: isPersonalShop ? 'personal_shop' : b.source,
      ...(shop ? { shop } : {}),
      buffType: b.buffType,
      displayTag: matched?.name ?? displayTag(b.buffType, b.bonusBasisPoints),
      displayDescription: isPersonalShop
        ? (shop === 'relic' ? '遗物商店个人增益' : '奥秘碎片商店个人增益')
        : `个人${displayTag(b.buffType, b.bonusBasisPoints)}`,
      bonusBasisPoints: b.bonusBasisPoints,
      startsAt: b.startsAt.toISOString(),
      endsAt: b.endsAt.toISOString(),
      status: 'active',
      purchaser: null,
    });
  }
  for (const b of globalBuffs) {
    out.push({
      id: b.id,
      source: 'player_shop',
      buffType: b.buffType,
      displayTag: displayTag(b.buffType, b.bonusBasisPoints),
      displayDescription: `玩家购买的全服${displayTag(b.buffType, b.bonusBasisPoints)}`,
      bonusBasisPoints: b.bonusBasisPoints,
      startsAt: b.startsAt.toISOString(),
      endsAt: b.endsAt.toISOString(),
      status: 'active',
      purchaser: null,
    });
  }
  return out;
}

function displayTag(buffType: string, bp: number): string {
  const names: Record<string, string> = {
    experience: '经验', gold: '金币', strength: '力量', intelligence: '智力', luck: '运气', endurance: '耐力',
  };
  const sign = bp >= 0 ? '+' : '';
  return `${names[buffType] ?? buffType} ${sign}${bp / 100}%`;
}

async function arcaneSacrificeState(conn: any = db) {
  const today = chinaDate();
  const [rounds, overrideRows] = await Promise.all([
    conn.select().from(schema.arcaneSacrificeRounds)
      .where(eq(schema.arcaneSacrificeRounds.dayDate, today)).orderBy(schema.arcaneSacrificeRounds.roundNumber),
    conn.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, 'weatherOverride:all')),
  ]);
  const completed = rounds.filter((r: any) => r.status === 'completed');
  const current = rounds.find((r: any) => r.status === 'open');
  const surge = completed[completed.length - 1];
  const nextTypes = ['fish', 'gold', 'relic'];
  const nextResourceType = current
    ? nextTypes[(Math.max(0, nextTypes.indexOf(current.resourceType)) + 1) % 3]
    : nextTypes[completed.length % 3];

  const now = new Date();
  let surgeOut: any = surge && surge.effectEndsAt && surge.effectEndsAt > now
    ? { isActive: true, weatherId: 'arcane_surge', startedAt: surge.completedAt?.toISOString(), endsAt: surge.effectEndsAt.toISOString(), nextBoundaryAt: surge.effectEndsAt.toISOString() }
    : { isActive: false, startedAt: null, endsAt: null, nextBoundaryAt: null };

  const overrideVal = overrideRows[0]?.value as { weatherId?: string; setAt?: string } | undefined;
  if (overrideVal?.weatherId) {
    const startMs = overrideVal.setAt ? Date.parse(overrideVal.setAt) : now.getTime();
    const validStart = Number.isFinite(startMs) ? startMs : now.getTime();
    const endMs = validStart + 24 * 3600 * 1000;
    if (endMs > now.getTime()) {
      const startIso = new Date(validStart).toISOString();
      const endIso = new Date(endMs).toISOString();
      surgeOut = {
        isActive: true,
        weatherId: overrideVal.weatherId,
        startedAt: startIso,
        endsAt: endIso,
        nextBoundaryAt: endIso,
      };
    }
  }

  return {
    resourceType: current?.resourceType ?? null,
    nextResourceType,
    roundNumber: current?.roundNumber ?? null,
    completedRounds: completed.length,
    settledRounds: completed.length,
    target: current?.target ?? null,
    progress: current?.progress ?? 0,
    opensAt: current?.opensAt.toISOString() ?? null,
    surge: surgeOut,
  };
}

async function currentGlobalNotification(conn: any = db) {
  const rows = await conn.select().from(schema.globalNotifications).where(sql`${schema.globalNotifications.endsAt} > now()`).orderBy(desc(schema.globalNotifications.startsAt)).limit(10);
  if (!rows.length) return null;
  const fishDefs = await conn.select().from(schema.fish);
  const fishMap = new Map<string, typeof schema.fish.$inferSelect>(fishDefs.map((fish: any) => [fish.id, fish]));
  const n = rows.find((row: any) => {
    if (row.kind !== 'rare_catch' || !row.fishId) return row.kind === 'arcane_surge_gift_box';
    return ['exotic', 'arcane'].includes(fishMap.get(row.fishId)?.rarity ?? '');
  });
  if (!n) return null;
  const player = (await conn.select().from(schema.players).where(eq(schema.players.id, n.playerId)))[0];
  const fishRow = n.fishId ? fishMap.get(n.fishId) : null;
  return {
    id: n.id,
    kind: n.kind,
    startsAt: n.startsAt.toISOString(),
    endsAt: n.endsAt.toISOString(),
    identity: player ? {
      publicId: player.publicId,
      nickname: player.nickname,
      guildTag: null,
      level: player.level,
      avatar: { id: 'moonfall-scout', name: '溪谷巡游者', imagePath: '/fish/b_001_common_01.webp', isActive: true },
      equippedTitle: null,
      nameStyle: { mode: 'default' },
    } : null,
    fish: fishRow ? { id: fishRow.id, name: fishRow.name, biomeId: fishRow.biomeId, biomeName: await biomeNameOf(fishRow.biomeId, conn), rarity: fishRow.rarity } : null,
    item: n.kind === 'arcane_surge_gift_box'
      ? { id: 'relic_fragment_gift_box', name: '遗物碎片礼盒', imagePath: '/items/relic-fragment-gift-box.webp' }
      : undefined,
    quantity: n.quantity,
    caughtAt: n.startsAt.toISOString(),
  };
}

const biomeNameCache = new Map<string, string>();
async function biomeNameOf(id: string, conn: any = db): Promise<string> {
  if (biomeNameCache.has(id)) return biomeNameCache.get(id)!;
  const row = (await conn.select().from(schema.biomes).where(eq(schema.biomes.id, id)))[0];
  const name = row?.name ?? id;
  biomeNameCache.set(id, name);
  return name;
}

function nextChinaMidnight(): Date {
  const now = new Date();
  const china = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  const midnight = new Date(Date.UTC(china.getUTCFullYear(), china.getUTCMonth(), china.getUTCDate() + 1, 0, 0, 0));
  return new Date(midnight.getTime() - 8 * 60 * 60 * 1000);
}

export async function summarizeSettlement(results: any[], mode: 'online' | 'offline', conn: any = db) {
  const definitions = await conn.select().from(schema.fish);
  const definitionMap = new Map<string, typeof schema.fish.$inferSelect>(definitions.map((item: any) => [item.id, item]));
  const fish = new Map<string, {
    fishId: string; name: string; biomeId: string | null; description: string; rarity: string;
    imagePath: string; quantity: number; sellPrice: number; totalSellValue: number; titanValues: any[];
  }>();
  const gear: any[] = [];
  const chests: any[] = [];
  let gold = 0, experience = 0, relics = 0;
  for (const result of results) {
    gold += result.gold ?? 0;
    experience += result.experience ?? 0;
    relics += result.relics ?? 0;
    if (result.fishId) {
      const definition = definitionMap.get(result.fishId);
      const quantity = result.quantity ?? 1;
      const sellPrice = definition?.sellPrice ?? 0;
      const entry = fish.get(result.fishId) ?? {
        fishId: result.fishId,
        name: definition?.name ?? result.name ?? '',
        biomeId: definition?.biomeId ?? null,
        description: definition?.description ?? '',
        rarity: definition?.rarity ?? result.rarity ?? 'common',
        imagePath: definition?.imagePath ?? '',
        quantity: 0,
        sellPrice,
        totalSellValue: 0,
        titanValues: [],
      };
      entry.quantity += quantity;
      entry.totalSellValue += sellPrice * quantity;
      fish.set(result.fishId, entry);
    }
    if (result.gearId) gear.push({ id: result.gearId, name: result.name ?? '装备' });
    if (result.chests > 0) chests.push({ id: 'chest', quantity: result.chests });
  }
  const artifactMap = new Map<string, { artifactId: string; levelsGained: number; level: number }>();
  let totalCarbon = 0;
  let totalGiftBoxes = 0;
  let partyBonusExperienceTotal = 0;
  let minCrew = Infinity;
  let maxCrew = 1;
  for (const result of results) {
    partyBonusExperienceTotal += Number(result.partyBonusExperience ?? 0);
    const crew = Number(result.effectiveCrewCount ?? 1);
    if (crew < minCrew) minCrew = crew;
    if (crew > maxCrew) maxCrew = crew;
    if (result.kind === 'artifact' && result.artifactId) {
      const prev = artifactMap.get(result.artifactId) ?? { artifactId: result.artifactId, levelsGained: 0, level: Number(result.artifactLevel ?? 1) };
      prev.levelsGained += 1;
      prev.level = Math.max(prev.level, Number(result.artifactLevel ?? prev.level));
      artifactMap.set(result.artifactId, prev);
    }
    if (Number(result.furnaceCarbon ?? 0) > 0) {
      totalCarbon += Number(result.furnaceCarbon);
    }
    if (Number(result.giftBoxCount ?? 0) > 0) {
      totalGiftBoxes += Number(result.giftBoxCount);
    }
  }
  const bonusItems: Array<{ itemId: string; quantity: number }> = [];
  if (totalCarbon > 0) bonusItems.push({ itemId: 'furnace_carbon', quantity: totalCarbon });
  if (totalGiftBoxes > 0) bonusItems.push({ itemId: 'relic_fragment_gift_box', quantity: totalGiftBoxes });
  const baitConsumedMap = new Map<string, number>();
  let latestAutoRefill: { baitId: string; remainingQuantity: number } | null = null;
  let latestBaitFallback: { fromBaitId: string; toBaitId: string } | null = null;
  for (const result of results) {
    if (result.baitId && Number(result.baitCost ?? 0) > 0) {
      baitConsumedMap.set(result.baitId, (baitConsumedMap.get(result.baitId) ?? 0) + 1);
    }
    if (result.baitAutoRefill) latestAutoRefill = result.baitAutoRefill;
    if (result.baitFallback) latestBaitFallback = result.baitFallback;
  }
  const baitConsumed = [...baitConsumedMap.entries()].map(([baitId, quantity]) => ({ baitId, quantity }));
  return {
    mode,
    castsResolved: results.length,
    gold,
    directGoldGross: gold,
    guildTaxGold: 0,
    directGoldNet: gold,
    nonTaxableGold: 0,
    experience,
    partyBonusExperience: partyBonusExperienceTotal,
    minimumEffectiveCrewCount: Number.isFinite(minCrew) ? minCrew : 1,
    maximumEffectiveCrewCount: maxCrew,
    fish: [...fish.values()],
    gear,
    chests,
    artifacts: [...artifactMap.values()],
    bonusItems,
    relics,
    baitConsumed,
    ...(latestAutoRefill ? { baitAutoRefill: latestAutoRefill } : {}),
    ...(latestBaitFallback ? { baitFallback: latestBaitFallback } : {}),
    recentResults: results,
    appliedBuffs: [],
  };
}

function emptySummary() {
  return {
    casts: 0, fishQuantity: 0, gold: 0, directGoldGross: 0, guildTaxGold: 0,
    directGoldNet: 0, nonTaxableGold: 0, experience: 0, partyBonusExperience: 0, furnaceCarbon: 0,
  };
}

export async function buildFishingState(playerId: string, run: any, settlementOverride?: any, conn: any = db) {
  const extras = await fishingExtras(playerId, conn);
  const playerRow = (await conn.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
  const results: any[] = run?.results ?? [];
  const lastResult = results[results.length - 1] ?? null;
  let liveEffects = run ? normalizeRunEffects(run.snapshot?.effects ?? run.effects) : null;
  if (run && liveEffects) {
    const [pbRows, talentRows, artifactRows] = await Promise.all([
      conn.select().from(schema.playerBiomes).where(and(eq(schema.playerBiomes.playerId, playerId), eq(schema.playerBiomes.biomeId, run.biomeId))),
      conn.select().from(schema.playerTalents).where(eq(schema.playerTalents.playerId, playerId)),
      conn.select().from(schema.playerArtifacts).where(eq(schema.playerArtifacts.playerId, playerId)),
    ]);
    const talentMap: Record<string, number> = {};
    for (const row of talentRows) talentMap[row.talentId] = Number(row.rank ?? 0);
    const liveBonus = computeTalentAndArtifactBonuses(talentMap, artifactRows);
    liveEffects = {
      ...liveEffects,
      ...(pbRows[0] ? {
        mapMasteryLevel: Number(pbRows[0].masteryLevel ?? 0),
        mapXpBonusBasisPoints: Number(pbRows[0].xpBonusBasisPoints ?? 0),
        mapDirectGoldBonusBasisPoints: Number(pbRows[0].directGoldBonusBasisPoints ?? 0),
      } : {}),
      talentRanks: talentMap,
      globalXpBonusBasisPoints: liveBonus.globalXpBonusBasisPoints,
      directGoldMinBonus: liveBonus.directGoldMinBonus,
      directGoldMaxBonus: liveBonus.directGoldMaxBonus,
      gildedGoldMinBonus: liveBonus.gildedGoldMinBonus,
      gildedGoldMaxBonus: liveBonus.gildedGoldMaxBonus,
    };
  }
  if (run) {
    const membership = (await conn.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, playerId)))[0];
    if (membership) {
      const [guildRow, expTotemRow] = await Promise.all([
        conn.select().from(schema.guilds).where(eq(schema.guilds.id, membership.guildId)),
        conn.select().from(schema.guildTotems).where(and(
          eq(schema.guildTotems.guildId, membership.guildId),
          eq(schema.guildTotems.type, 'experience'),
        )),
      ]);
      const g = guildRow[0];
      if (g) {
        const activeBoostForRun = (extras.guildBiomeBoosts ?? []).find((b: any) => b.biomeId === run.biomeId);
        const expTotemBp = Number(expTotemRow[0]?.level ?? 0) * 100;
        const baseGuild = liveEffects?.guild ?? normalizeGuildEffect({
          id: g.id,
          name: g.name,
          tag: g.tag,
          taxRatePercent: g.taxRatePercent,
          experienceBonusBasisPoints: expTotemBp,
          biomeBoostExperienceBasisPoints: activeBoostForRun ? Number(activeBoostForRun.experienceBonusBasisPoints ?? 5000) : 0,
          biomeBoostEndsAt: activeBoostForRun?.endsAt ?? null,
          trophyStatBonus: 0,
          statBonus: { strength: 0, intelligence: 0, luck: 0, endurance: 0 },
        });
        liveEffects = {
          ...liveEffects,
          guild: {
            ...baseGuild,
            experienceBonusBasisPoints: expTotemBp,
            biomeBoostExperienceBasisPoints: activeBoostForRun ? Number(activeBoostForRun.experienceBonusBasisPoints ?? 5000) : 0,
            biomeBoostEndsAt: activeBoostForRun?.endsAt ?? null,
          },
        };
      }
    } else if (liveEffects?.guild) {
      liveEffects = { ...liveEffects, guild: null };
    }
  }
  return {
    run: run ? {
      id: run.id,
      status: run.status,
      mode: run.mode,
      remainingCasts: run.remainingCasts,
      totalCasts: run.totalCasts,
      cycleDurationMs: run.cycleDurationMs ?? 6000,
      biomeId: run.biomeId,
      startedAt: run.startedAt?.toISOString?.() ?? run.startedAt ?? null,
      lastSyncAt: run.lastSyncAt?.toISOString?.() ?? run.lastSyncAt ?? null,
      nextCastAt: run.nextCastAt?.toISOString?.() ?? null,
      effects: liveEffects,
      stats: await resolveRunStats(playerId, run, conn),
      snapshotKey: `v1:${run.snapshotKey || 'A0'}`,
      snapshot: run.snapshot,
    } : null,
    lastResult,
    batchSummary: run ? {
      casts: Number(run.snapshot?.batchCasts ?? (run.results ?? []).length),
      gold: run.batchGold,
      fishQuantity: run.batchFishQuantity,
      guildTaxGold: run.guildTaxGold,
      directGoldNet: run.batchGold,
      nonTaxableGold: 0,
      directGoldGross: run.batchGold,
      partyBonusExperience: run.partyBonusExperience,
      experience: run.batchExperience,
      furnaceCarbon: (run.bonusItems ?? []).filter((item: any) => item.itemId === 'furnace_carbon').reduce((sum: number, item: any) => sum + Number(item.quantity ?? 0), 0),
    } : emptySummary(),
    ...extras,
    unlimitedOnlineFishing: extras.unlimitedOnlineFishing,
    routeAssistant: null,
    settlement: settlementOverride ?? {
      mode: run?.mode ?? 'online',
      castsResolved: 0,
      gold: 0,
      directGoldGross: 0,
      guildTaxGold: 0,
      directGoldNet: 0,
      nonTaxableGold: 0,
      experience: 0,
      partyBonusExperience: 0,
      minimumEffectiveCrewCount: 1,
      maximumEffectiveCrewCount: 1,
      fish: [],
      gear: [],
      chests: [],
      bonusItems: [],
      relics: 0,
      baitConsumed: [],
      recentResults: run?.results ?? [],
      appliedBuffs: [],
    },
    partyTravelNotice: null,
    playerPatch: playerRow ? {
      id: playerRow.id, level: playerRow.level, experience: playerRow.experience,
      experienceToNextLevel: LEVEL_EXP_FORMULA(playerRow.level), gold: playerRow.gold,
      relics: playerRow.relics, fragments: playerRow.fragments, unspentStatPoints: playerRow.unspentStatPoints,
      currentBiomeId: playerRow.currentBiomeId, selectedBaitId: playerRow.selectedBaitId,
      equippedRodId: playerRow.equippedRodId, marketAccessStatus: playerRow.marketAccessStatus,
      goldPenaltyTotal: playerRow.goldPenaltyTotal,
      acknowledgedGoldPenaltyTotal: playerRow.acknowledgedGoldPenaltyTotal,
    } : null,
    serverTime: new Date().toISOString(),
  };
}


// ---- 前端渲染兼容：钓鱼页在 run 运行中会直接读取 run.effects.guild.statBonus / trophyStatBonus，
// 离线（恢复中快照）模式还会直接读取 run.stats.strength / luck。字段缺失会抛 TypeError，
// 整个 React 树卸载导致白屏，并且同步逻辑随之卸载，run 永远停在 offline，刷新也无法恢复。
function num(v: any): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function normalizeGuildEffect(g: any) {
  if (!g || typeof g !== 'object') return null;
  const trophy = num(g.trophyStatBonus);
  const sb = g.statBonus && typeof g.statBonus === 'object' ? g.statBonus : {};
  return {
    ...g,
    experienceBonusBasisPoints: num(g.experienceBonusBasisPoints),
    biomeBoostExperienceBasisPoints: num(g.biomeBoostExperienceBasisPoints),
    biomeBoostEndsAt: g.biomeBoostEndsAt ?? null,
    trophyStatBonus: trophy,
    statBonus: {
      strength: g.statBonus ? num(sb.strength) : trophy,
      intelligence: g.statBonus ? num(sb.intelligence) : trophy,
      luck: g.statBonus ? num(sb.luck) : trophy,
      endurance: g.statBonus ? num(sb.endurance) : trophy,
    },
  };
}

function normalizeRunEffects(e: any) {
  const src = e && typeof e === 'object' ? e : {};
  return {
    ...src,
    mapMasteryLevel: num(src.mapMasteryLevel),
    mapXpBonusBasisPoints: num(src.mapXpBonusBasisPoints),
    mapDirectGoldBonusBasisPoints: num(src.mapDirectGoldBonusBasisPoints),
    globalXpBonusBasisPoints: num(src.globalXpBonusBasisPoints),
    globalDirectGoldBonusBasisPoints: num(src.globalDirectGoldBonusBasisPoints),
    directGoldMinBonus: num(src.directGoldMinBonus),
    directGoldMaxBonus: num(src.directGoldMaxBonus),
    gildedGoldMinBonus: num(src.gildedGoldMinBonus),
    gildedGoldMaxBonus: num(src.gildedGoldMaxBonus),
    guild: normalizeGuildEffect(src.guild),
  };
}

async function resolveRunStats(playerId: string, run: any, conn: any = db) {
  try {
    const ctx = await loadPlayerContext(playerId, conn);
    const t = ctx.stats.total;
    return { strength: num(t.strength), intelligence: num(t.intelligence), luck: num(t.luck), endurance: num(t.endurance) };
  } catch {
    const s = run?.snapshot?.stats;
    if (s && typeof s === 'object' && ['strength', 'intelligence', 'luck', 'endurance'].every((k) => Number.isFinite(Number(s[k])))) {
      return { ...s, strength: num(s.strength), intelligence: num(s.intelligence), luck: num(s.luck), endurance: num(s.endurance) };
    }
    return { strength: 0, intelligence: 0, luck: 0, endurance: 0 };
  }
}

import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { z } from 'zod';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { eq, and, sql } from 'drizzle-orm';
import { requireAuth, requireAuthOrNull } from '../services/auth.js';
import { buildSession } from './auth.js';
import { AppError } from '../util/errors.js';
import { RARITIES, RARITY_ORDER, GEAR_SLOTS } from '../constants.js';
import { loadPlayerContext } from '../services/playerState.js';
import { getWeatherForBiome, nextCycleStart } from '../services/weather.js';
import { publicSiteConfig } from '../services/siteConfig.js';
import { withPlayerLock } from '../services/playerLock.js';
import { settleAllRunsTx, buildFishingState, summarizeSettlement, startFishingRunTx } from './fishing.js';
import { syncAchievementProgress } from '../services/achievements.js';
import { computeRareFishHardPity, loadPityReductionPercent, loadPlayerPityState } from '../services/rareFishPity.js';
import { competitionDisplayBiomeId } from '../services/tournamentScoring.js';
let bootstrapCache = null;
let avatarImageCache = null;
async function getAvatarImageMaps() {
    const now = Date.now();
    if (avatarImageCache && now - avatarImageCache.loadedAt < 60_000) {
        return avatarImageCache;
    }
    const [avatarRows, fishRows] = await Promise.all([
        db.select({ id: schema.avatars.id, imagePath: schema.avatars.imagePath }).from(schema.avatars),
        db.select({ id: schema.fish.id, imagePath: schema.fish.imagePath }).from(schema.fish),
    ]);
    const avatars = new Map();
    for (const a of avatarRows) {
        if (a.imagePath && !a.imagePath.startsWith('/api/avatars/')) {
            avatars.set(a.id, a.imagePath);
        }
    }
    const fish = new Map();
    for (const f of fishRows) {
        if (f.imagePath)
            fish.set(f.id, f.imagePath);
    }
    avatarImageCache = { loadedAt: now, avatars, fish };
    return avatarImageCache;
}
export async function registerContentRoutes(app) {
    app.get('/api/avatars/:avatarId/image', async (req, reply) => {
        const avatarId = String(req.params.avatarId || 'moonfall-scout');
        if (/^(?:13000000|14000000)-/.test(avatarId))
            return reply.redirect(`/avatars/${avatarId}.webp`);
        const maps = await getAvatarImageMaps();
        const mappedAvatar = maps.avatars.get(avatarId);
        if (mappedAvatar)
            return reply.redirect(mappedAvatar);
        const fishKey = avatarId.startsWith('fish:') ? avatarId.slice(5) : avatarId;
        const mappedFish = maps.fish.get(fishKey);
        if (mappedFish)
            return reply.redirect(mappedFish);
        return reply.redirect(maps.avatars.get('moonfall-scout') ?? '/fish/b_001_common_01.90188ba7bdd6cf23.webp');
    });
    app.get('/api/site-config', async () => publicSiteConfig());
    app.get('/api/announcements', async () => {
        const rows = await db.select().from(schema.announcements).where(and(eq(schema.announcements.isActive, true), sql `(${schema.announcements.expiresAt} IS NULL OR ${schema.announcements.expiresAt} > now())`)).orderBy(sql `${schema.announcements.createdAt} DESC`).limit(10);
        return { items: rows };
    });
    app.get('/api/content/bootstrap', async (req, reply) => {
        await requireAuthOrNull(req, reply);
        const nowMs = Date.now();
        if (!bootstrapCache || nowMs >= bootstrapCache.expiresAt) {
            const [meta, biomes, fish, avatars, baits, rods, weather] = await Promise.all([
                db.select().from(schema.contentMeta),
                db.select().from(schema.biomes).orderBy(schema.biomes.orderIndex),
                db.select().from(schema.fish),
                db.select().from(schema.avatars).where(eq(schema.avatars.source, 'base')).orderBy(schema.avatars.orderIndex),
                db.select().from(schema.baits).orderBy(schema.baits.orderIndex),
                db.select().from(schema.rods).orderBy(schema.rods.orderIndex),
                db.select().from(schema.weather).orderBy(schema.weather.orderIndex),
            ]);
            const body = {
                contentVersion: meta[0]?.contentVersion ?? '2026.22',
                statResetCost: { currency: 'gold', amount: meta[0]?.statResetCostGold ?? 10000 },
                rarities: RARITIES,
                biomes: biomes.map((b) => ({
                    id: b.id, name: b.name, theme: b.theme,
                    requiredLevel: b.requiredLevel, unlockCost: b.unlockCost, valueMultiplier: b.valueMultiplier,
                })),
                fish: fish.map((f) => ({
                    id: f.id, name: f.name, description: f.description, category: '鱼类',
                    biomeId: f.biomeId, rarity: f.rarity, sellPrice: f.sellPrice, imagePath: f.imagePath,
                })),
                avatars: avatars.map((a) => ({ id: a.id, name: a.name, imagePath: a.imagePath, isActive: a.isActive })),
                baits: baits.map((b) => ({
                    id: b.id, tier: b.tier, name: b.name, unitPrice: b.unitPrice, luck: b.luck,
                    minRarity: b.minRarityIndex, maxRarity: b.maxRarityIndex,
                    fishRarityMultipliers: b.fishRarityMultipliers ?? {},
                    allowsRelic: b.allowsRelic, allowsGear: b.allowsGear, allowsChest: b.allowsChest, isUnlimited: b.isUnlimited,
                })),
                rods: rods.map((r) => ({
                    id: r.id, name: r.name, description: r.description, requiredLevel: r.requiredLevel,
                    purchaseCost: r.purchaseCost, baseUpgradeCost: r.baseUpgradeCost, upgradeCostGrowth: r.upgradeCostGrowth,
                    maxLevel: r.maxLevel, statPerLevel: r.statPerLevel ?? {}, specialEffect: r.specialEffect ?? null,
                    gearCategoryMultiplier: r.specialEffect?.kind === 'gear_weight' ? 1 + r.specialEffect.value / 10_000 : undefined,
                    chestCategoryMultiplier: r.specialEffect?.kind === 'chest_weight' ? 1 + r.specialEffect.value / 10_000 : undefined,
                })),
                weather: weather.map((w) => ({
                    id: w.id, name: w.name, effect: w.effect, refreshWeight: w.refreshWeight,
                    xpMultiplier: w.xpMultiplier, quantityBonus: w.quantityBonus,
                    gearCategoryMultiplier: w.gearCategoryMultiplier, relicCategoryMultiplier: w.relicCategoryMultiplier,
                    rarityMultipliers: w.rarityMultipliers ?? {}, directGoldRangeBonus: w.directGoldRangeBonus ?? null,
                    excludedBiomeIds: w.excludedBiomeIds ?? [], rarityDisplayPercentages: w.rarityDisplayPercentages ?? {},
                })),
                gearSlots: [...GEAR_SLOTS, 'magic_stone'],
                equippedGearSlots: ['head', 'chest', 'legs', 'boots', 'gloves', 'ring_1', 'ring_2', 'amulet', 'charm', 'magic_stone'],
                serverTime: new Date().toISOString(),
            };
            const json = JSON.stringify(body);
            const etag = 'W/"' + crypto.createHash('sha1').update(json).digest('hex').slice(0, 16) + '"';
            const gz = zlib.gzipSync(Buffer.from(json), { level: 6 });
            bootstrapCache = { expiresAt: nowMs + 60_000, json, gz, etag };
        }
        reply.header('Cache-Control', 'public, max-age=60');
        reply.header('ETag', bootstrapCache.etag);
        reply.header('Vary', 'Accept-Encoding');
        if (req.headers['if-none-match'] === bootstrapCache.etag) {
            return reply.code(304).send();
        }
        const ae = String(req.headers['accept-encoding'] ?? '');
        reply.header('Content-Type', 'application/json; charset=utf-8');
        if (/\bgzip\b/i.test(ae)) {
            reply.header('Content-Encoding', 'gzip');
            reply.header('Content-Length', bootstrapCache.gz.length);
            return reply.send(bootstrapCache.gz);
        }
        return reply.send(bootstrapCache.json);
    });
    app.get('/api/biomes', async (req, reply) => {
        const player = await requireAuth(req, reply);
        const [biomes, playerBiomes, activeTournaments, guildMembership, myTournamentRegs, reincRows] = await Promise.all([
            db.select().from(schema.biomes).orderBy(schema.biomes.orderIndex),
            db.select().from(schema.playerBiomes).where(eq(schema.playerBiomes.playerId, player.id)),
            db.select().from(schema.tournaments).where(eq(schema.tournaments.status, 'active')),
            db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)),
            db.select().from(schema.tournamentRegistrations).where(eq(schema.tournamentRegistrations.playerId, player.id)),
            db.select().from(schema.playerReincarnations).where(eq(schema.playerReincarnations.playerId, player.id)),
        ]);
        // 比赛标记必须落在玩家实际参赛的分组地图上：
        // t.biomeId 只是主地图（个人赛上级组/公会赛图一），新星组或公会赛图二可能完全不同。
        const reincRound = Number(reincRows[0]?.round ?? 0);
        const myGuildId = guildMembership[0]?.guildId ?? null;
        const guildRegs = myGuildId
            ? await db.select().from(schema.tournamentRegistrations).where(eq(schema.tournamentRegistrations.guildId, myGuildId))
            : [];
        const competitionBiomeById = new Map();
        for (const t of activeTournaments) {
            competitionBiomeById.set(t.id, competitionDisplayBiomeId(t, {
                personalRegistration: myTournamentRegs.find((r) => r.tournamentId === t.id) ?? null,
                reincarnationRound: reincRound,
                playerLevel: player.level,
                guildRegistrations: guildRegs.filter((r) => r.tournamentId === t.id),
            }));
        }
        const now = new Date();
        const guildBoostMap = new Map();
        if (guildMembership[0]) {
            const boosts = await db.select().from(schema.guildBoosts).where(eq(schema.guildBoosts.guildId, guildMembership[0].guildId));
            for (const boost of boosts) {
                if (boost.isActive && boost.endsAt && boost.endsAt > now) {
                    guildBoostMap.set(boost.type, boost);
                }
            }
        }
        const globalRuns = await db.select({
            biomeId: schema.fishingRuns.biomeId,
            mode: schema.fishingRuns.mode,
            count: sql `count(DISTINCT ${schema.fishingRuns.playerId})::int`,
        }).from(schema.fishingRuns).where(eq(schema.fishingRuns.status, 'running')).groupBy(schema.fishingRuns.biomeId, schema.fishingRuns.mode);
        const counts = new Map();
        for (const r of globalRuns) {
            const entry = counts.get(r.biomeId) ?? { total: 0, online: 0, offline: 0 };
            entry.total += r.count;
            if (r.mode === 'offline')
                entry.offline += r.count;
            else
                entry.online += r.count;
            counts.set(r.biomeId, entry);
        }
        const playerBiomeMap = new Map(playerBiomes.map((pb) => [pb.biomeId, pb]));
        const out = [];
        for (const b of biomes) {
            const pb = playerBiomeMap.get(b.id);
            const unlocked = b.id === 'b_001' || (pb?.isUnlocked ?? false);
            const { weather, startedAt, endsAt } = await getWeatherForBiome(b.id);
            const activeComp = activeTournaments.filter((t) => (competitionBiomeById.get(t.id) ?? t.biomeId) === b.id);
            const activeBoost = guildBoostMap.get(b.id);
            out.push({
                id: b.id,
                name: b.name,
                requiredLevel: b.requiredLevel,
                ...(b.requiredReincarnationRound > 0 ? { requiredReincarnationRound: b.requiredReincarnationRound } : {}),
                unlockCost: b.unlockCost,
                valueMultiplier: b.valueMultiplier,
                gold: [b.directGoldMin, b.directGoldMax],
                theme: b.theme,
                isUnlocked: unlocked,
                isCurrent: player.currentBiomeId === b.id,
                activeCompetitions: activeComp.map((t) => ({ type: t.type, sequence: t.sequence, endAt: t.endAt.toISOString() })),
                fishingCount: counts.get(b.id) ?? { total: 0, online: 0, offline: 0 },
                masteryXpBonusBasisPoints: pb?.xpBonusBasisPoints ?? 0,
                guildXpBonusBasisPoints: activeBoost ? 5000 : 0,
                guildBoostEndsAt: activeBoost?.endsAt ? activeBoost.endsAt.toISOString() : null,
                weather: {
                    biomeId: b.id,
                    weatherId: weather.id,
                    name: weather.name,
                    effect: weather.effect,
                    startedAt: startedAt.toISOString(),
                    endsAt: endsAt.toISOString(),
                },
            });
        }
        return { biomes: out, nextRefreshAt: nextCycleStart().toISOString(), serverTime: new Date().toISOString() };
    });
    app.post('/api/biomes/:biomeId/unlock', async (req, reply) => {
        const authPlayer = await requireAuth(req, reply);
        const biomeId = String(req.params.biomeId);
        const biome = (await db.select().from(schema.biomes).where(eq(schema.biomes.id, biomeId)))[0];
        if (!biome)
            throw new AppError('BIOME_NOT_FOUND', '地图不存在。');
        const updated = await withPlayerLock(authPlayer.id, async (tx) => {
            const context = await loadPlayerContext(authPlayer.id, tx);
            const existing = context.playerBiomes.find((pb) => pb.biomeId === biome.id);
            if (biome.id === 'b_001' || existing?.isUnlocked) {
                throw new AppError('ALREADY_UNLOCKED', '该地图已经解锁。');
            }
            if (context.reincarnation.round < biome.requiredReincarnationRound) {
                throw new AppError('REINCARNATION_REQUIREMENT', `需要至少 ${biome.requiredReincarnationRound} 转才能解锁该地图。`);
            }
            if (context.player.level < biome.requiredLevel) {
                throw new AppError('LEVEL_REQUIREMENT', `需要等级 ${biome.requiredLevel} 才能解锁该地图。`);
            }
            const [deducted] = await tx.update(schema.players)
                .set({ gold: sql `${schema.players.gold} - ${biome.unlockCost}` })
                .where(and(eq(schema.players.id, authPlayer.id), sql `${schema.players.gold} >= ${biome.unlockCost}`))
                .returning();
            if (!deducted)
                throw new AppError('INSUFFICIENT_GOLD', '金币不足，无法解锁该地图。');
            const now = new Date();
            await tx.insert(schema.playerBiomes).values({
                playerId: authPlayer.id,
                biomeId: biome.id,
                isUnlocked: true,
                unlockedAt: now,
            }).onConflictDoUpdate({
                target: [schema.playerBiomes.playerId, schema.playerBiomes.biomeId],
                set: { isUnlocked: true, unlockedAt: now },
            });
            return deducted;
        });
        syncAchievementProgress(authPlayer.id).catch(() => { });
        const session = await buildSession(updated);
        return { player: session.player, publicIdentity: session.publicIdentity, biomeId, serverTime: session.serverTime };
    });
    const switchPersonalBiome = async (req, reply) => {
        const authPlayer = await requireAuth(req, reply);
        const body = { biomeId: String(req.body?.biomeId ?? '') };
        const biome = (await db.select().from(schema.biomes).where(eq(schema.biomes.id, body.biomeId)))[0];
        if (!biome)
            throw new AppError('BIOME_NOT_FOUND', '地图不存在。');
        const { updated, settled, existingRun } = await withPlayerLock(authPlayer.id, async (tx) => {
            const currentPlayer = (await tx.select().from(schema.players).where(eq(schema.players.id, authPlayer.id)))[0];
            if (!currentPlayer)
                throw new AppError('NOT_FOUND', '玩家不存在。', 404);
            if (body.biomeId !== 'b_001') {
                const unlocked = (await tx.select().from(schema.playerBiomes).where(and(eq(schema.playerBiomes.playerId, authPlayer.id), eq(schema.playerBiomes.biomeId, body.biomeId))))[0];
                if (!unlocked?.isUnlocked)
                    throw new AppError('BIOME_LOCKED', '该地图尚未解锁。');
            }
            if (currentPlayer.currentBiomeId === body.biomeId) {
                const running = (await tx.select().from(schema.fishingRuns).where(and(eq(schema.fishingRuns.playerId, authPlayer.id), eq(schema.fishingRuns.status, 'running'))).limit(1))[0] ?? null;
                return { updated: currentPlayer, settled: { results: [], mode: 'online' }, existingRun: running };
            }
            const settled = await settleAllRunsTx(tx, authPlayer.id, 'biome_changed');
            const [updated] = await tx.update(schema.players)
                .set({ currentBiomeId: body.biomeId })
                .where(eq(schema.players.id, authPlayer.id))
                .returning();
            const startedRun = await startFishingRunTx(tx, authPlayer.id, 'online');
            return { updated, settled, existingRun: startedRun };
        });
        if (settled.results.length > 0) {
            syncAchievementProgress(authPlayer.id).catch(() => { });
        }
        const session = await buildSession(updated);
        const settlementOverride = settled.results.length > 0
            ? await summarizeSettlement(settled.results, settled.mode)
            : undefined;
        const fishingState = await buildFishingState(authPlayer.id, existingRun, settlementOverride);
        return {
            ...fishingState,
            player: session.player,
            publicIdentity: session.publicIdentity,
            serverTime: session.serverTime,
        };
    };
    app.put('/api/player/current-biome', switchPersonalBiome);
    let staticContentCache = null;
    async function getStaticContent() {
        const now = Date.now();
        if (staticContentCache && now - staticContentCache.loadedAt < 60_000) {
            return staticContentCache;
        }
        const [biomes, fish, weatherDefs] = await Promise.all([
            db.select().from(schema.biomes).orderBy(schema.biomes.orderIndex),
            db.select().from(schema.fish),
            db.select().from(schema.weather).orderBy(schema.weather.orderIndex),
        ]);
        const biomeMap = new Map(biomes.map((b) => [b.id, b]));
        const fishByBiome = new Map();
        const fishRarityById = new Map();
        for (const f of fish) {
            fishRarityById.set(f.id, f.rarity);
            const list = fishByBiome.get(f.biomeId) ?? [];
            list.push(f);
            fishByBiome.set(f.biomeId, list);
        }
        staticContentCache = { loadedAt: now, biomes, biomeMap, fish, fishByBiome, fishRarityById, weatherDefs };
        return staticContentCache;
    }
    app.get('/api/fishpedia', async (req, reply) => {
        const player = await requireAuth(req, reply);
        const biomeId = String(req.query.biomeId ?? 'b_001');
        const [staticData, inv] = await Promise.all([
            getStaticContent(),
            db.select().from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.playerId, player.id)),
        ]);
        const biome = staticData.biomeMap.get(biomeId);
        if (!biome)
            throw new AppError('BIOME_NOT_FOUND', '地图不存在。');
        const fishRows = staticData.fishByBiome.get(biomeId) ?? [];
        const invMap = new Map(inv.filter((i) => i.totalCaught > 0).map((i) => [i.fishId, i]));
        const discovered = fishRows.filter((f) => invMap.has(f.id));
        const rarityProgress = RARITY_ORDER.map((r) => {
            const all = fishRows.filter((f) => f.rarity === r);
            const disc = all.filter((f) => invMap.has(f.id));
            return { rarity: r, discovered: disc.length, total: all.length };
        });
        return {
            biome: { id: biome.id, name: biome.name, isUnlocked: true },
            progress: {
                discovered: discovered.length,
                total: fishRows.length,
                percentage: Math.round((discovered.length / Math.max(1, fishRows.length)) * 10000) / 100,
            },
            rarityProgress,
            fish: fishRows.map((f) => {
                const rec = invMap.get(f.id);
                return {
                    fishId: f.id,
                    name: f.name,
                    description: f.description,
                    rarity: f.rarity,
                    sellPrice: f.sellPrice,
                    imagePath: f.imagePath,
                    isDiscovered: !!rec,
                    quantity: rec?.quantity ?? 0,
                    totalCaught: rec?.totalCaught ?? 0,
                    firstCaughtAt: rec?.firstCaughtAt?.toISOString() ?? null,
                    lastCaughtAt: rec?.lastCaughtAt?.toISOString() ?? null,
                };
            }),
            serverTime: new Date().toISOString(),
        };
    });
    app.get('/api/rods', async (req, reply) => {
        const player = await requireAuth(req, reply);
        const [rods, playerRods, earlyAccessRow] = await Promise.all([
            db.select().from(schema.rods).orderBy(schema.rods.orderIndex),
            db.select().from(schema.playerRods).where(eq(schema.playerRods.playerId, player.id)),
            db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `dualRodEarlyAccess:${player.id}`)),
        ]);
        const hasDualRodEarlyAccess = Boolean(earlyAccessRow[0]?.value?.granted === true || earlyAccessRow[0]?.value === true);
        const rodMap = new Map(playerRods.map((r) => [r.rodId, r]));
        return {
            rods: rods.map((r) => {
                const owned = rodMap.get(r.id);
                const isOwned = owned?.isOwned ?? false;
                const isEquipped = player.equippedRodId === r.id && isOwned;
                const level = owned?.level ?? 1;
                const isDualStat = Object.keys(r.statPerLevel ?? {}).length >= 2;
                const hasEarlyAccess = isDualStat && hasDualRodEarlyAccess;
                const stats = { strength: 0, intelligence: 0, luck: 0, endurance: 0 };
                for (const [k, v] of Object.entries(r.statPerLevel ?? {})) {
                    stats[k] = isOwned ? v * Math.max(0, level) : 0;
                }
                const remainingLevels = isOwned ? Math.max(0, r.maxLevel - level) : 0;
                const upgradeLevels = [...new Set([1, 5, 10, 25, remainingLevels].filter((amount) => amount > 0 && amount <= remainingLevels))].sort((a, b) => a - b);
                const upgradeOptions = upgradeLevels.map((levels) => ({ levels, cost: rodUpgradeCost(r, level, levels) }));
                return {
                    id: r.id,
                    name: r.name,
                    description: r.description,
                    requiredLevel: r.requiredLevel,
                    purchaseCost: r.purchaseCost,
                    maxLevel: r.maxLevel,
                    isOwned,
                    isEquipped,
                    canPurchase: (player.level >= r.requiredLevel || hasEarlyAccess) && !isOwned,
                    hasEarlyAccess,
                    level: isOwned ? level : null,
                    nextUpgradeCost: upgradeOptions[0]?.cost ?? null,
                    resetRefundGold: isOwned ? Math.floor((owned?.investedGold ?? 0) * (Number(player.freeRodResetCredits ?? 0) > 0 ? 1 : 0.75)) : 0,
                    resetRefundBasisPoints: Number(player.freeRodResetCredits ?? 0) > 0 ? 10_000 : 7_500,
                    upgradeOptions,
                    stats,
                };
            }),
        };
    });
    app.get('/api/meta/frontend-release', async () => ({
        version: '0.27.2',
        releasedAt: '2026-12-05',
        changes: [
            { kind: 'fix', description: '修复时区语义分裂导致的定时误触发：个人赛/公会赛不再在凌晨提前 8 小时激活，奥术献祭按 10:00/14:00 正常节奏运行；赛程显示与实际运行一致。' },
            { kind: 'fix', description: '修复首次传说/神话/奇异/奥秘钓获里程碑时间与封禁到期时间按本地时区写入产生的 8 小时偏差。' },
            { kind: 'feature', description: '奥术献祭达标立即触发 4 小时奥秘涌流；窗口期内可继续溢出捐赠，按「溢出/目标」百分比等比延长涌流，最长 8 小时。第二轮每日 14:00 开启，随第一轮涌流延长顺时延后（最晚 18:00），奖励在窗口结束时统一结算。' },
            { kind: 'feature', description: '每日签到奖励新增属性点、神器等级（随机一件未满级神器 +1，未拥有直接获得）、材料与稀有度鱼兑换券。兑换券永久保留，在周赛专精商店勾选后免积分、不扣每周次数兑换对应稀有度专精进度。' },
            { kind: 'improvement', description: '周赛商店专精鱼下方显示各品级兑换券数量，兑换后地图专精进度实时刷新；某稀有度领先地图最低档 3 级时，显示该图最后一次兑换的鱼（还需 0）并暂停兑换，待最低档推进后自动恢复。' },
            { kind: 'fix', description: '修复地图页比赛标记与实际参赛组不一致的问题（如新星组玩家被标到上级组地图）：计分、赛事面板与地图标记统一跟随报名组。比赛进行中升到 2000 级不再重分组，开赛前仍按实际等级分组。' },
            { kind: 'improvement', description: '周赛匹配尽可能把真人玩家分进同一组，真人不足时由人机补位，不再稀释真人组；已分好的组不受影响。' },
            { kind: 'fix', description: '修复奥秘涌流期间钓鱼页仍显示普通天气、经验加成不生效的问题；涌流现在正确覆盖全服天气与钓鱼收益。' },
            { kind: 'improvement', description: '珍稀钓获记录与全服播报现在包含人机的奇异/奥秘钓获，展示规则与真人一致。' },
            { kind: 'fix', description: '公会金库流水补记公会比赛金币奖励等入账记录；修复点击公会加成条跳转到无效公会页的问题。' },
            { kind: 'improvement', description: 'CDK 兑换支持小写输入自动转大写（如 moyu666 按 MOYU666 兑换）；转生后每级属性点由 3 点调整为 2 点（未转生不变）。' },
            { kind: 'improvement', description: '人机在献祭窗口开始时立即按全服目标的设定百分比捐赠（资产不足最低额不捐），并会不时购买万流共鸣/淘金热潮触发全服增益。' },
            { kind: 'fix', description: '修复以 HTTP 内网地址访问时所有操作提示「无法连接服务器」的问题（非安全上下文缺少 crypto.randomUUID，现已内置兜底）。' },
        ],
        documentation: 'script-api',
        serverTime: new Date().toISOString(),
    }));
    app.get('/api/baits', async (req, reply) => {
        const player = await requireAuth(req, reply);
        const [baits, playerBaits] = await Promise.all([
            db.select().from(schema.baits).orderBy(schema.baits.orderIndex),
            db.select().from(schema.playerBaits).where(eq(schema.playerBaits.playerId, player.id)),
        ]);
        const baitMap = new Map(playerBaits.map((b) => [b.baitId, b]));
        const rarityRange = (min, max) => {
            if (min === max)
                return RARITIES[min]?.name ?? '';
            return `${RARITIES[min]?.name ?? ''}至${RARITIES[max]?.name ?? ''}`;
        };
        return {
            baits: baits.map((b) => {
                const owned = baitMap.get(b.id);
                return {
                    id: b.id,
                    biomeId: null,
                    tier: b.tier,
                    name: b.name,
                    unitPrice: b.unitPrice,
                    luck: b.luck,
                    rarityRange: rarityRange(b.minRarityIndex, b.maxRarityIndex),
                    allowsGear: b.allowsGear,
                    allowsChest: b.allowsChest,
                    allowsRelic: b.allowsRelic,
                    isUnlimited: b.isUnlimited,
                    quantity: b.isUnlimited ? null : (owned?.quantity ?? 0),
                    isSelected: player.selectedBaitId === b.id,
                    autoRefill: owned?.autoRefill ?? false,
                    autoRefillQuantity: owned?.autoRefillQuantity ?? 100,
                };
            }),
            autoRefill: baitMap.get(player.selectedBaitId)?.autoRefill ?? false,
        };
    });
    app.post('/api/baits/:baitId/purchase', async (req, reply) => {
        const authPlayer = await requireAuth(req, reply);
        const baitId = String(req.params.baitId);
        const qty = Math.min(100000, Math.max(1, Math.floor(Number(req.body?.quantity ?? 100))));
        const bait = (await db.select().from(schema.baits).where(eq(schema.baits.id, baitId)))[0];
        if (!bait || bait.isUnlimited)
            throw new AppError('BAIT_NOT_FOUND', '该鱼饵不可购买。');
        const cost = bait.unitPrice * qty;
        const { currentPlayer, baitRow } = await withPlayerLock(authPlayer.id, async (tx) => {
            const [deducted] = await tx.update(schema.players)
                .set({ gold: sql `${schema.players.gold} - ${cost}` })
                .where(and(eq(schema.players.id, authPlayer.id), sql `${schema.players.gold} >= ${cost}`))
                .returning();
            if (!deducted)
                throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
            const [row] = await tx.insert(schema.playerBaits)
                .values({ playerId: authPlayer.id, baitId, quantity: qty })
                .onConflictDoUpdate({
                target: [schema.playerBaits.playerId, schema.playerBaits.baitId],
                set: { quantity: sql `${schema.playerBaits.quantity} + ${qty}` },
            })
                .returning();
            return { currentPlayer: deducted, baitRow: row };
        });
        const session = await buildSession(currentPlayer);
        return { player: session.player, baitId, quantity: baitRow?.quantity ?? 0, serverTime: new Date().toISOString() };
    });
    const selectBaitHandler = async (req, reply) => {
        const authPlayer = await requireAuth(req, reply);
        const baitId = String(req.params.baitId);
        const bait = (await db.select().from(schema.baits).where(eq(schema.baits.id, baitId)))[0];
        if (!bait)
            throw new AppError('BAIT_NOT_FOUND', '该鱼饵不存在。');
        const currentPlayer = await withPlayerLock(authPlayer.id, async (tx) => {
            const [updated] = await tx.update(schema.players)
                .set({ selectedBaitId: baitId })
                .where(eq(schema.players.id, authPlayer.id))
                .returning();
            return updated;
        });
        const session = await buildSession(currentPlayer);
        return { player: session.player, baitId, serverTime: new Date().toISOString() };
    };
    app.post('/api/baits/:baitId/select', selectBaitHandler);
    app.post('/api/baits/:baitId/equip', selectBaitHandler);
    app.patch('/api/baits/auto-refill', async (req, reply) => {
        const authPlayer = await requireAuth(req, reply);
        const rawBody = (req.body ?? {});
        const enabled = Boolean(rawBody.enabled);
        const quantity = Math.min(1000, Math.max(1, Math.floor(Number(rawBody.quantity ?? 100) || 100)));
        await withPlayerLock(authPlayer.id, async (tx) => {
            const p = (await tx.select().from(schema.players).where(eq(schema.players.id, authPlayer.id)))[0];
            if (!p)
                throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。', 404);
            const targetBaitId = typeof rawBody.baitId === 'string' && rawBody.baitId ? rawBody.baitId : p.selectedBaitId;
            const bait = (await tx.select().from(schema.baits).where(eq(schema.baits.id, targetBaitId)))[0];
            if (!bait)
                throw new AppError('BAIT_NOT_FOUND', '该鱼饵不存在。');
            await tx.insert(schema.playerBaits)
                .values({
                playerId: p.id,
                baitId: targetBaitId,
                quantity: 0,
                autoRefill: enabled,
                autoRefillQuantity: quantity,
            })
                .onConflictDoUpdate({
                target: [schema.playerBaits.playerId, schema.playerBaits.baitId],
                set: { autoRefill: enabled, autoRefillQuantity: quantity },
            });
        });
        return { success: true, autoRefill: enabled, autoRefillQuantity: quantity, serverTime: new Date().toISOString() };
    });
    app.get('/api/statistics', async (req, reply) => {
        const player = await requireAuth(req, reply);
        const [staticData, stats, weatherCasts, runGroups, invRows, biomeCasts] = await Promise.all([
            getStaticContent(),
            db.select().from(schema.playerStats).where(eq(schema.playerStats.playerId, player.id)),
            db.select().from(schema.playerWeatherCasts).where(eq(schema.playerWeatherCasts.playerId, player.id)),
            db.select({
                biomeId: schema.fishingRuns.biomeId,
                mode: schema.fishingRuns.mode,
                batchGold: sql `coalesce(sum(${schema.fishingRuns.batchGold}), 0)::bigint`,
                batchExperience: sql `coalesce(sum(${schema.fishingRuns.batchExperience}), 0)::bigint`,
                batchFishQuantity: sql `coalesce(sum(${schema.fishingRuns.batchFishQuantity}), 0)::bigint`,
                batchRelics: sql `coalesce(sum(${schema.fishingRuns.batchRelics}), 0)::bigint`,
            }).from(schema.fishingRuns)
                .where(eq(schema.fishingRuns.playerId, player.id))
                .groupBy(schema.fishingRuns.biomeId, schema.fishingRuns.mode),
            db.select().from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.playerId, player.id)),
            db.select().from(schema.playerBiomeCasts).where(eq(schema.playerBiomeCasts.playerId, player.id)),
        ]);
        const { biomes, fish: totalFish, fishRarityById, weatherDefs } = staticData;
        const st = stats[0];
        const byBiome = new Map();
        for (const b of biomes)
            byBiome.set(b.id, { casts: 0, fishCaught: 0, fishingGold: 0, fishingExperience: 0 });
        for (const row of biomeCasts) {
            const entry = byBiome.get(row.biomeId);
            if (entry)
                entry.casts += Number(row.casts ?? 0);
        }
        const byRarity = new Map();
        let fishingGold = 0, fishingExperience = 0;
        let runsRelicDrops = 0;
        const byMode = new Map();
        for (const r of runGroups) {
            const bg = Number(r.batchGold ?? 0);
            const be = Number(r.batchExperience ?? 0);
            const bfq = Number(r.batchFishQuantity ?? 0);
            const key = byBiome.get(r.biomeId);
            if (key) {
                key.fishingGold += bg;
                key.fishingExperience += be;
                key.fishCaught += bfq;
            }
            fishingGold += bg;
            fishingExperience += be;
            const mk = byMode.get(r.mode) ?? { casts: 0, fishCaught: 0, fishingGold: 0, fishingExperience: 0 };
            mk.fishingGold += bg;
            mk.fishingExperience += be;
            mk.fishCaught += bfq;
            byMode.set(r.mode, mk);
            runsRelicDrops += Number(r.batchRelics ?? 0);
        }
        const discovered = invRows.filter((i) => i.totalCaught > 0).length;
        const wMap = new Map(weatherCasts.map((x) => [x.weatherId, x.casts]));
        const relicDropCount = Math.max(Number(player.totalRelicDrops ?? 0), runsRelicDrops);
        for (const row of invRows) {
            const caught = Number(row.totalCaught ?? 0);
            if (caught <= 0)
                continue;
            const rarity = fishRarityById.get(row.fishId);
            if (!rarity)
                continue;
            byRarity.set(rarity, (byRarity.get(rarity) ?? 0) + caught);
        }
        for (const mode of ['online', 'offline']) {
            const entry = byMode.get(mode) ?? { casts: 0, fishCaught: 0, fishingGold: 0, fishingExperience: 0 };
            entry.casts = mode === 'online' ? Number(st?.onlineCasts ?? 0) : Number(st?.offlineCasts ?? 0);
            byMode.set(mode, entry);
        }
        const [playerCtx, biomeWeather, baitRows, storedPity, pityReductionPercent] = await Promise.all([
            loadPlayerContext(player.id),
            getWeatherForBiome(player.currentBiomeId),
            db.select().from(schema.baits).where(eq(schema.baits.id, player.selectedBaitId)),
            loadPlayerPityState(player.id),
            loadPityReductionPercent(player.id),
        ]);
        const activeWeatherDef = weatherDefs.find((w) => w.id === biomeWeather.weather.id) ?? null;
        const pityCalc = computeRareFishHardPity({
            selectedLuck: playerCtx.stats.total.luck,
            bait: baitRows[0] ?? null,
            weather: activeWeatherDef,
            pityReductionPercent,
        });
        const finalExoticDry = storedPity.exoticCurrentDryCasts;
        const finalExoticMax = Math.max(storedPity.exoticMaxDryCasts, finalExoticDry);
        const finalArcaneDry = storedPity.arcaneCurrentDryCasts;
        const finalArcaneMax = Math.max(storedPity.arcaneMaxDryCasts, finalArcaneDry);
        return {
            totals: {
                totalCasts: player.totalCasts,
                onlineCasts: st?.onlineCasts ?? 0,
                offlineCasts: st?.offlineCasts ?? 0,
                totalFishCaught: player.totalFishCaught,
                discoveredFish: discovered,
                totalFishDefinitions: totalFish.length,
                fishpediaPercentage: Math.round((discovered / Math.max(1, totalFish.length)) * 10000) / 100,
                fishingGold,
                fishingExperience,
                relicDropCount,
                relicQuantity: player.totalRelicQuantity,
                chestsDropped: player.totalChestsDropped,
                gearDropped: player.totalGearDropped,
                npcFishSoldQuantity: player.npcFishSoldQuantity,
                npcFishSoldGold: player.npcFishSoldGold,
                chestsOpened: player.totalChestsOpened,
                gearUpgrades: player.totalGearUpgrades,
            },
            pity: {
                effectiveLuck: pityCalc.effectiveLuck,
                luckTier: null,
                baitId: player.selectedBaitId,
                weatherId: biomeWeather.weather.id,
                exotic: { currentDryCasts: finalExoticDry, maxDryCasts: finalExoticMax, hardPityCasts: pityCalc.exoticHardPityCasts },
                arcane: { currentDryCasts: finalArcaneDry, maxDryCasts: finalArcaneMax, hardPityCasts: pityCalc.arcaneHardPityCasts },
            },
            biomes: biomes.map((b) => {
                const d = byBiome.get(b.id) ?? { casts: 0, fishCaught: 0, fishingGold: 0, fishingExperience: 0 };
                return { biomeId: b.id, name: b.name, ...d };
            }),
            rarities: RARITY_ORDER.map((r) => ({ rarity: r, name: RARITIES[RARITY_ORDER.indexOf(r)]?.name ?? r, fishCaught: byRarity.get(r) ?? 0 })),
            weather: weatherDefs.map((w) => ({ weatherId: w.id, name: w.name, casts: wMap.get(w.id) ?? 0 })),
            modes: [...byMode.entries()].map(([mode, d]) => ({ mode, ...d })),
            serverTime: new Date().toISOString(),
        };
    });
    app.post('/api/rods/:rodId/purchase', async (req, reply) => {
        const authPlayer = await requireAuth(req, reply);
        const rodId = String(req.params.rodId);
        const rod = (await db.select().from(schema.rods).where(eq(schema.rods.id, rodId)))[0];
        if (!rod)
            throw new AppError('ROD_NOT_FOUND', '鱼竿不存在。');
        const updatedPlayer = await withPlayerLock(authPlayer.id, async (tx) => {
            const p = (await tx.select().from(schema.players).where(eq(schema.players.id, authPlayer.id)))[0];
            if (!p)
                throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。', 404);
            const owned = (await tx.select().from(schema.playerRods).where(and(eq(schema.playerRods.playerId, p.id), eq(schema.playerRods.rodId, rodId))))[0];
            if (owned?.isOwned)
                throw new AppError('ALREADY_OWNED', '已拥有该鱼竿。');
            const isDualStat = Object.keys(rod.statPerLevel ?? {}).length >= 2;
            let hasEarlyAccess = false;
            if (isDualStat && p.level < rod.requiredLevel) {
                const earlyRow = (await tx.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `dualRodEarlyAccess:${p.id}`)))[0];
                hasEarlyAccess = Boolean(earlyRow?.value?.granted === true || earlyRow?.value === true);
            }
            if (p.level < rod.requiredLevel && !hasEarlyAccess) {
                throw new AppError('LEVEL_REQUIREMENT', `需要等级 ${rod.requiredLevel} 才能购买。`);
            }
            const [deducted] = await tx.update(schema.players)
                .set({
                gold: sql `${schema.players.gold} - ${rod.purchaseCost}`,
                equippedRodId: rodId,
            })
                .where(and(eq(schema.players.id, p.id), sql `${schema.players.gold} >= ${rod.purchaseCost}`))
                .returning();
            if (!deducted)
                throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
            await tx.insert(schema.playerRods).values({
                playerId: p.id,
                rodId,
                level: 1,
                isOwned: true,
                investedGold: 0,
                upgradeCount: 0,
            }).onConflictDoUpdate({
                target: [schema.playerRods.playerId, schema.playerRods.rodId],
                set: { isOwned: true },
            });
            return deducted;
        });
        const session = await buildSession(updatedPlayer);
        return { player: session.player, serverTime: new Date().toISOString() };
    });
    app.post('/api/rods/:rodId/equip', async (req, reply) => {
        const authPlayer = await requireAuth(req, reply);
        const rodId = String(req.params.rodId);
        const updatedPlayer = await withPlayerLock(authPlayer.id, async (tx) => {
            const owned = (await tx.select().from(schema.playerRods).where(and(eq(schema.playerRods.playerId, authPlayer.id), eq(schema.playerRods.rodId, rodId))))[0];
            if (!owned?.isOwned)
                throw new AppError('ROD_NOT_OWNED', '尚未拥有该鱼竿。');
            const [updated] = await tx.update(schema.players)
                .set({ equippedRodId: rodId })
                .where(eq(schema.players.id, authPlayer.id))
                .returning();
            return updated;
        });
        const session = await buildSession(updatedPlayer);
        return { player: session.player, serverTime: new Date().toISOString() };
    });
    app.post('/api/rods/:rodId/upgrade', async (req, reply) => {
        const authPlayer = await requireAuth(req, reply);
        const rodId = String(req.params.rodId);
        const rod = (await db.select().from(schema.rods).where(eq(schema.rods.id, rodId)))[0];
        if (!rod)
            throw new AppError('ROD_NOT_FOUND', '鱼竿不存在。');
        const { updatedPlayer, levels, cost } = await withPlayerLock(authPlayer.id, async (tx) => {
            const owned = (await tx.select().from(schema.playerRods).where(and(eq(schema.playerRods.playerId, authPlayer.id), eq(schema.playerRods.rodId, rodId))))[0];
            if (!owned?.isOwned)
                throw new AppError('ROD_NOT_OWNED', '尚未拥有该鱼竿。');
            if (owned.level >= rod.maxLevel)
                throw new AppError('ROD_MAX_LEVEL', '鱼竿已满级。');
            const remainingLevels = rod.maxLevel - owned.level;
            const levels = z.object({ levels: z.number().int().min(1).max(remainingLevels) }).parse(req.body ?? {}).levels;
            const cost = rodUpgradeCost(rod, owned.level, levels);
            const [deducted] = await tx.update(schema.players)
                .set({ gold: sql `${schema.players.gold} - ${cost}` })
                .where(and(eq(schema.players.id, authPlayer.id), sql `${schema.players.gold} >= ${cost}`))
                .returning();
            if (!deducted)
                throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
            await tx.update(schema.playerRods).set({
                level: sql `${schema.playerRods.level} + ${levels}`,
                investedGold: sql `${schema.playerRods.investedGold} + ${cost}`,
                upgradeCount: sql `${schema.playerRods.upgradeCount} + ${levels}`,
            }).where(and(eq(schema.playerRods.playerId, authPlayer.id), eq(schema.playerRods.rodId, rodId)));
            await tx.insert(schema.playerStats).values({
                playerId: authPlayer.id,
                rodLevelsGained: levels,
            }).onConflictDoUpdate({
                target: [schema.playerStats.playerId],
                set: { rodLevelsGained: sql `${schema.playerStats.rodLevelsGained} + ${levels}` },
            });
            return { updatedPlayer: deducted, levels, cost };
        });
        syncAchievementProgress(authPlayer.id).catch(() => { });
        const session = await buildSession(updatedPlayer);
        return { player: session.player, levels, goldSpent: cost, serverTime: new Date().toISOString() };
    });
    app.post('/api/rods/:rodId/reset', async (req, reply) => {
        const authPlayer = await requireAuth(req, reply);
        const rodId = String(req.params.rodId);
        const { updatedPlayer, refund, useFreeCredit } = await withPlayerLock(authPlayer.id, async (tx) => {
            const owned = (await tx.select().from(schema.playerRods).where(and(eq(schema.playerRods.playerId, authPlayer.id), eq(schema.playerRods.rodId, rodId))))[0];
            if (!owned?.isOwned)
                throw new AppError('ROD_NOT_OWNED', '尚未拥有该鱼竿。');
            if (owned.level <= 1)
                throw new AppError('ROD_NOT_UPGRADED', '鱼竿尚未升级。');
            const creditRow = (await tx.select({ credits: schema.players.freeRodResetCredits }).from(schema.players).where(eq(schema.players.id, authPlayer.id)))[0];
            const useFreeCredit = Number(creditRow?.credits ?? 0) > 0;
            const refund = Math.floor(Number(owned.investedGold ?? 0) * (useFreeCredit ? 1 : 0.75));
            const resetRows = await tx.update(schema.playerRods)
                .set({ level: 1, investedGold: 0, upgradeCount: 0 })
                .where(and(eq(schema.playerRods.playerId, authPlayer.id), eq(schema.playerRods.rodId, rodId), sql `${schema.playerRods.level} > 1`))
                .returning();
            if (!resetRows.length)
                throw new AppError('ROD_NOT_UPGRADED', '鱼竿尚未升级。');
            const [updatedPlayer] = await tx.update(schema.players)
                .set({
                gold: sql `${schema.players.gold} + ${refund}`,
                ...(useFreeCredit ? { freeRodResetCredits: sql `${schema.players.freeRodResetCredits} - 1` } : {}),
            })
                .where(eq(schema.players.id, authPlayer.id))
                .returning();
            return { updatedPlayer, refund, useFreeCredit };
        });
        const session = await buildSession(updatedPlayer);
        return { player: session.player, refundGold: refund, usedFreeResetCredit: useFreeCredit, serverTime: new Date().toISOString() };
    });
}
function rodUpgradeCost(rod, currentLevel, levels) {
    let total = 0;
    for (let index = 0; index < levels; index += 1) {
        total += Math.floor(Number(rod.baseUpgradeCost ?? 0) * Math.pow(Number(rod.upgradeCostGrowth ?? 1), currentLevel - 1 + index));
    }
    return total;
}
function cycleStarted(weatherId, biomeId) {
    void weatherId;
    void biomeId;
    return new Date(Math.floor(Date.now() / (2 * 60 * 60 * 1000)) * (2 * 60 * 60 * 1000));
}

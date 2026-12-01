import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { and, asc, eq, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { requireAuth } from '../services/auth.js';
import { AppError } from '../util/errors.js';
import { loadPlayerContext } from '../services/playerState.js';

const ATTACK_COST_GOLD = 5000;
const ATTACK_COOLDOWN_MS = 30_000;
const WORLD_BOSS_PERIOD_MS = 3 * 3600_000;
const CHINA_TZ_OFFSET_MS = 8 * 3600_000;
const PREPARE_DURATION_MS = 5 * 60_000;
const BATTLE_DURATION_MS = 20 * 60_000;
const DISPLAY_AFTER_END_MS = 5 * 60_000;
const AUTO_ATTACK_INTERVAL_MS = 3_000;

type StatKey = 'strength' | 'intelligence' | 'luck' | 'endurance';

const BOSS_ROSTER: Array<{
  id: string;
  name: string;
  epithet: string;
  description: string;
  imagePath: string;
  weaknessStat: StatKey;
  defenseStat: StatKey;
  maxHealth: number;
}> = [
  {
    id: 'junhai',
    name: '潮渊吞舟兽',
    epithet: '潮渊巨影',
    description: '从深渊暗流浮上的古老巨兽，正沿着沉钟古港的潮汐逼近水面。',
    imagePath: '/world-boss/bosses/junhai.webp',
    weaknessStat: 'strength',
    defenseStat: 'endurance',
    maxHealth: 50_000_000,
  },
  {
    id: 'miguang',
    name: '迷光水母王',
    epithet: '星海幻影',
    description: '散发出致幻星辉的深海灵体，只有敏锐的智慧能识破其核心。',
    imagePath: '/world-boss/bosses/miguang.webp',
    weaknessStat: 'intelligence',
    defenseStat: 'strength',
    maxHealth: 50_000_000,
  },
  {
    id: 'sereia',
    name: '塞壬潮歌者',
    epithet: '雾海妖灵',
    description: '以诡谲潮音扰乱钓线的海妖，凭运气可抓住其破绽。',
    imagePath: '/world-boss/bosses/sereia.webp',
    weaknessStat: 'luck',
    defenseStat: 'intelligence',
    maxHealth: 50_000_000,
  },
  {
    id: 'wumo',
    name: '无末玄龟',
    epithet: '磐石古灵',
    description: '身覆万载玄岩的远古海龟，唯有持久的耐力方能撼动其甲壳。',
    imagePath: '/world-boss/bosses/wumo.webp',
    weaknessStat: 'endurance',
    defenseStat: 'luck',
    maxHealth: 50_000_000,
  },
];

interface ParticipantState {
  selectedStat: StatKey;
  statValue: number;
  damage: number;
  recentDamage: number;
  lastTickMs: number;
  rewarded: boolean;
  goldReward?: number;
  fragmentReward?: number;
}

interface StoredWorldBossSession {
  id: string;
  slotIndex: number;
  bossIndex: number;
  status: 'preparing' | 'active' | 'defeated' | 'escaped' | 'canceled';
  maxHealth: number;
  currentHealth: number;
  prepareAt: string;
  battleAt: string;
  escapeAt: string;
  endedAt: string | null;
  participants: Record<string, ParticipantState>;
}

function currentSlotInfo(nowMs = Date.now()) {
  const slotIndex = Math.floor((nowMs + CHINA_TZ_OFFSET_MS) / WORLD_BOSS_PERIOD_MS);
  const prepareAtMs = slotIndex * WORLD_BOSS_PERIOD_MS - CHINA_TZ_OFFSET_MS;
  const battleAtMs = prepareAtMs + PREPARE_DURATION_MS;
  const escapeAtMs = battleAtMs + BATTLE_DURATION_MS;
  const hideAtMs = escapeAtMs + DISPLAY_AFTER_END_MS;
  const nextPrepareAtMs = (slotIndex + 1) * WORLD_BOSS_PERIOD_MS - CHINA_TZ_OFFSET_MS;
  return { slotIndex, prepareAtMs, battleAtMs, escapeAtMs, hideAtMs, nextPrepareAtMs };
}

function nextWorldBossPrepareAt(nowMs = Date.now()): string {
  const { nextPrepareAtMs } = currentSlotInfo(nowMs);
  return new Date(nextPrepareAtMs).toISOString();
}

function sessionKey(slotIndex: number) {
  return `wb-session:${slotIndex}`;
}

async function loadOrCreateSession(nowMs = Date.now()): Promise<{ session: StoredWorldBossSession | null; nextPrepareAt: string }> {
  const info = currentSlotInfo(nowMs);
  const nextPrepareAt = new Date(info.nextPrepareAtMs).toISOString();
  if (nowMs < info.prepareAtMs || nowMs >= info.hideAtMs) {
    return { session: null, nextPrepareAt };
  }

  const key = sessionKey(info.slotIndex);
  const row = (await db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, key)))[0];
  const bossIndex = Math.abs(info.slotIndex) % BOSS_ROSTER.length;
  const boss = BOSS_ROSTER[bossIndex]!;

  let state: StoredWorldBossSession = row?.value && typeof row.value === 'object'
    ? (row.value as StoredWorldBossSession)
    : {
        id: `wb-${info.slotIndex}`,
        slotIndex: info.slotIndex,
        bossIndex,
        status: nowMs < info.battleAtMs ? 'preparing' : 'active',
        maxHealth: boss.maxHealth,
        currentHealth: boss.maxHealth,
        prepareAt: new Date(info.prepareAtMs).toISOString(),
        battleAt: new Date(info.battleAtMs).toISOString(),
        escapeAt: new Date(info.escapeAtMs).toISOString(),
        endedAt: null,
        participants: {},
      };

  let dirty = !row;

  // Advance status and simulate 3-second auto-attack ticks
  if (state.status === 'preparing' && nowMs >= info.battleAtMs) {
    state.status = 'active';
    dirty = true;
  }

  if (state.status === 'active') {
    const effectiveNow = Math.min(nowMs, info.escapeAtMs);
    for (const [, p] of Object.entries(state.participants)) {
      const startTick = Math.max(info.battleAtMs, p.lastTickMs || info.battleAtMs);
      const ticks = Math.floor((effectiveNow - startTick) / AUTO_ATTACK_INTERVAL_MS);
      if (ticks > 0 && state.currentHealth > 0) {
        const mult = p.selectedStat === boss.weaknessStat ? 2.0 : p.selectedStat === boss.defenseStat ? 0.5 : 1.0;
        const perTick = Math.max(100, Math.round((p.statValue * 12 + 500) * mult));
        const dealt = Math.min(state.currentHealth, perTick * ticks);
        p.damage += dealt;
        p.recentDamage = perTick;
        p.lastTickMs = startTick + ticks * AUTO_ATTACK_INTERVAL_MS;
        state.currentHealth = Math.max(0, state.currentHealth - dealt);
        dirty = true;
      }
    }

    if (state.currentHealth <= 0) {
      state.status = 'defeated';
      state.endedAt = new Date(Math.min(nowMs, info.escapeAtMs)).toISOString();
      dirty = true;
    } else if (nowMs >= info.escapeAtMs) {
      state.status = 'escaped';
      state.endedAt = new Date(info.escapeAtMs).toISOString();
      dirty = true;
    }
  }

  // Distribute rewards once when session ends
  if (state.status === 'defeated' || state.status === 'escaped') {
    const entries = Object.entries(state.participants).filter(([, p]) => !p.rewarded && p.damage > 0);
    if (entries.length > 0) {
      const avgDamage = entries.reduce((sum, [, p]) => sum + p.damage, 0) / entries.length;
      for (const [pid, p] of entries) {
        const ratio = Math.min(2, Math.max(0.5, p.damage / Math.max(1, avgDamage)));
        const goldReward = Math.round(250_000 * ratio);
        const fragmentReward = Math.round(15 * ratio);
        await db.update(schema.players).set({
          gold: sql`${schema.players.gold} + ${goldReward}`,
          fragments: sql`${schema.players.fragments} + ${fragmentReward}`,
        }).where(eq(schema.players.id, pid));
        p.rewarded = true;
        p.goldReward = goldReward;
        p.fragmentReward = fragmentReward;
        dirty = true;
      }
    }
  }

  if (dirty) {
    await db.insert(schema.globalSettings).values({ key, value: state })
      .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: state, updatedAt: new Date() } });
  }

  return { session: state, nextPrepareAt };
}

async function formatWorldBossOverview(playerId: string, nowMs = Date.now()) {
  const [{ session, nextPrepareAt }, playerCtx] = await Promise.all([
    loadOrCreateSession(nowMs),
    loadPlayerContext(playerId),
  ]);
  const serverTime = new Date(nowMs).toISOString();
  if (!session) {
    return { session: null, nextPrepareAt, serverTime };
  }

  const boss = BOSS_ROSTER[session.bossIndex] ?? BOSS_ROSTER[0]!;
  const participantIds = Object.keys(session.participants);
  const players = participantIds.length ? await db.select().from(schema.players) : [];
  const pMap = new Map(players.map((p) => [p.id, p]));

  const sorted = Object.entries(session.participants).sort((a, b) => b[1].damage - a[1].damage);
  const totalDamage = sorted.reduce((sum, [, p]) => sum + p.damage, 0);

  const topLeaderboard = sorted.slice(0, 10).map(([pid, p], idx) => {
    const row = pMap.get(pid);
    return {
      rank: idx + 1,
      identity: {
        publicId: row?.publicId ?? 0,
        nickname: row?.nickname ?? '匿名钓手',
        guildTag: null,
        level: row?.level ?? 1,
        avatar: { id: row?.avatarId ?? 'default', name: row?.avatarId ?? 'default', imagePath: `/api/avatars/${row?.avatarId ?? 'default'}/image`, isActive: true },
        equippedTitle: null,
        nameStyle: { mode: row?.nameStyleMode ?? 'default', colors: row?.nameStyleColors ?? [], angle: row?.nameStyleAngle ?? undefined },
      },
      damage: p.damage,
      damageShare: totalDamage > 0 ? p.damage / totalDamage : 0,
      selectedStat: p.selectedStat,
      isCurrentPlayer: pid === playerId,
      isMe: pid === playerId,
    };
  });

  const me = session.participants[playerId];
  const myRankIdx = sorted.findIndex(([pid]) => pid === playerId);
  const multiplierBasisPoints = me
    ? (me.selectedStat === boss.weaknessStat ? 20_000 : me.selectedStat === boss.defenseStat ? 5_000 : 10_000)
    : 10_000;
  return {
    session: {
      id: session.id,
      status: session.status,
      prepareAt: session.prepareAt,
      battleAt: session.battleAt,
      escapeAt: session.escapeAt,
      endedAt: session.endedAt,
      reminderAt: session.prepareAt,
      maxHealth: session.maxHealth,
      currentHealth: session.currentHealth,
      participantCount: participantIds.length,
      boss,
      player: {
        selectedStat: me?.selectedStat ?? null,
        multiplierBasisPoints,
        isLocked: session.status !== 'preparing' && session.status !== 'active',
        stats: {
          strength: Number(playerCtx.stats.total.strength ?? 0),
          intelligence: Number(playerCtx.stats.total.intelligence ?? 0),
          luck: Number(playerCtx.stats.total.luck ?? 0),
          endurance: Number(playerCtx.stats.total.endurance ?? 0),
        },
        damage: me?.damage ?? 0,
        damageShare: me && totalDamage > 0 ? me.damage / totalDamage : 0,
        rank: myRankIdx >= 0 ? myRankIdx + 1 : null,
        recentDamage: me?.recentDamage ?? 0,
        dropWeight: me && me.damage > 0 ? Math.max(1, Math.round(me.damage / 100_000)) : null,
        settlement: me?.rewarded ? {
          rewardStatus: 'paid',
          goldReward: me.goldReward ?? 0,
          fragmentReward: me.fragmentReward ?? 0,
          collectible: null,
        } : null,
      },
      topLeaderboard,
      nearbyLeaderboard: [],
    },
    nextPrepareAt,
    serverTime,
  };
}

export async function joinWorldBossAsBot(
  playerId: string,
  preferredStats: Record<StatKey, number>,
  preferWeakness = true,
  nowMs = Date.now(),
): Promise<boolean> {
  const { session } = await loadOrCreateSession(nowMs);
  if (!session || (session.status !== 'preparing' && session.status !== 'active')) {
    return false;
  }
  if (session.participants[playerId]) {
    return false;
  }
  const boss = BOSS_ROSTER[session.bossIndex] ?? BOSS_ROSTER[0]!;
  let stat: StatKey = boss.weaknessStat;
  if (!preferWeakness) {
    const ordered = (['strength', 'intelligence', 'luck', 'endurance'] as StatKey[])
      .filter((k) => k !== boss.defenseStat)
      .sort((a, b) => (preferredStats[b] ?? 0) - (preferredStats[a] ?? 0));
    stat = ordered[0] ?? boss.weaknessStat;
  }
  const statValue = Math.max(100, Number(preferredStats[stat] ?? 100));
  session.participants[playerId] = {
    selectedStat: stat,
    statValue,
    damage: 0,
    recentDamage: 0,
    lastTickMs: Math.max(Date.parse(session.battleAt), nowMs),
    rewarded: false,
  };
  await db.insert(schema.globalSettings).values({ key: sessionKey(session.slotIndex), value: session })
    .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: session, updatedAt: new Date() } });
  return true;
}

export async function registerWorldBossRoutes(app: FastifyInstance) {
  app.get('/api/events/world-boss', async (req, reply) => {
    const player = await requireAuth(req, reply);
    return formatWorldBossOverview(player.id);
  });

  app.get('/api/events/world-boss/history', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const q = (req.query ?? {}) as any;
    const limit = Math.min(50, Math.max(1, Number(q.limit ?? 20)));
    const cursorSlot = q.cursor !== undefined && q.cursor !== '' && Number.isFinite(Number(q.cursor))
      ? Number(q.cursor)
      : null;

    const rows = await db.select().from(schema.globalSettings).where(sql`${schema.globalSettings.key} LIKE 'wb-session:%'`);
    const sessions = rows
      .map((row) => row.value as StoredWorldBossSession)
      .filter((s) => s && typeof s === 'object' && (s.status === 'defeated' || s.status === 'escaped' || s.status === 'canceled'))
      .filter((s) => cursorSlot === null || Number(s.slotIndex) < cursorSlot)
      .sort((a, b) => Number(b.slotIndex) - Number(a.slotIndex));

    const page = sessions.slice(0, limit);
    const hasMore = sessions.length > limit;
    const nextCursor = hasMore && page.length > 0 ? String(page[page.length - 1]!.slotIndex) : null;

    const items = page.map((session) => {
      const boss = BOSS_ROSTER[session.bossIndex] ?? BOSS_ROSTER[0]!;
      const participants = session.participants ?? {};
      const sorted = Object.entries(participants).sort((a, b) => b[1].damage - a[1].damage);
      const me = participants[player.id];
      const rankIdx = sorted.findIndex(([pid]) => pid === player.id);
      return {
        sessionId: session.id,
        status: session.status,
        battleAt: session.battleAt,
        endedAt: session.endedAt,
        boss: {
          id: boss.id,
          name: boss.name,
          epithet: boss.epithet,
          imagePath: boss.imagePath,
        },
        selectedStat: me?.selectedStat ?? null,
        finalRank: rankIdx >= 0 && (me?.damage ?? 0) > 0 ? rankIdx + 1 : null,
        finalDamage: Number(me?.damage ?? 0),
        goldReward: Number(me?.goldReward ?? 0),
        fragmentReward: Number(me?.fragmentReward ?? 0),
        dropWeight: me && me.damage > 0 ? Math.max(1, Math.round(me.damage / 100_000)) : 0,
        collectibleDrop: null,
        collectibleWinner: null,
      };
    });

    return { items, nextCursor, serverTime: new Date().toISOString() };
  });

  app.get('/api/events/world-boss/collections', async (req, reply) => {
    await requireAuth(req, reply);
    const sets = BOSS_ROSTER.map((boss) => ({
      boss: {
        id: boss.id,
        name: boss.name,
        epithet: boss.epithet,
        imagePath: boss.imagePath,
      },
      registeredCount: 0,
      items: [],
      isTitleUnlocked: false,
      title: {
        id: `world_boss_collector_${boss.id}`,
        name: `${boss.name}收藏家`,
        description: `登记${boss.name}的全部 8 件遗珍。`,
        style: { textColor: '#355A78', borderColor: '#78ACCF', borderEffect: 'wave', backgroundColor: '#EDF6FC' },
      },
    }));
    return { sets, serverTime: new Date().toISOString() };
  });

  app.post('/api/events/world-boss/collections/register', async (req, reply) => {
    await requireAuth(req, reply);
    const itemId = String((req.body as any)?.itemId ?? '');
    throw new AppError('COLLECTIBLE_NOT_OWNED', `尚未持有收藏品 ${itemId}，无法登记。`, 409);
  });

  app.post('/api/events/world-boss/selection', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const stat = z.enum(['strength', 'intelligence', 'luck', 'endurance']).parse((req.body as any)?.stat ?? 'strength');
    const nowMs = Date.now();
    const { session } = await loadOrCreateSession(nowMs);
    if (!session || (session.status !== 'preparing' && session.status !== 'active')) {
      throw new AppError('WORLD_BOSS_NOT_ACTIVE', '当前不在围猎报名或战斗阶段。');
    }
    const ctx = await loadPlayerContext(player.id);
    const statValue = Number(ctx.stats.total[stat] ?? 100);
    const existing = session.participants[player.id];
    session.participants[player.id] = {
      selectedStat: stat,
      statValue,
      damage: existing?.damage ?? 0,
      recentDamage: existing?.recentDamage ?? 0,
      lastTickMs: existing?.lastTickMs ?? Math.max(Date.parse(session.battleAt), nowMs),
      rewarded: existing?.rewarded ?? false,
    };
    await db.insert(schema.globalSettings).values({ key: sessionKey(session.slotIndex), value: session })
      .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: session, updatedAt: new Date() } });
    return { overview: await formatWorldBossOverview(player.id, nowMs) };
  });

  app.post('/api/events/world-boss/attack', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const boss = (await db.select().from(schema.worldBosses).where(eq(schema.worldBosses.status, 'active')).limit(1))[0];
    if (!boss) throw new AppError('WORLD_BOSS_NOT_ACTIVE', '当前没有进行中的世界首领。');
    if (boss.endsAt < new Date()) throw new AppError('WORLD_BOSS_ENDED', '世界首领已经离开。');
    if (boss.currentHp <= 0) throw new AppError('WORLD_BOSS_DEFEATED', '世界首领已被击退。');
    if (player.gold < ATTACK_COST_GOLD) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
    const existing = (await db.select().from(schema.worldBossDamage).where(and(eq(schema.worldBossDamage.bossId, boss.id), eq(schema.worldBossDamage.playerId, player.id))))[0];
    const remaining = existing ? ATTACK_COOLDOWN_MS - (Date.now() - existing.updatedAt.getTime()) : 0;
    if (remaining > 0) throw new AppError('WORLD_BOSS_COOLDOWN', `钓组仍在整备，请 ${Math.ceil(remaining / 1000)} 秒后再试。`);

    const context = await loadPlayerContext(player.id);
    const stats = context.stats.total;
    const base = player.level * 45 + (stats.strength + stats.intelligence + stats.luck + stats.endurance) * 2.5;
    const damage = Math.max(100, Math.round(base * (0.8 + Math.random() * 0.45)));
    await db.transaction(async (tx) => {
      await tx.update(schema.players).set({ gold: sql`${schema.players.gold} - ${ATTACK_COST_GOLD}` }).where(eq(schema.players.id, player.id));
      if (existing) {
        await tx.update(schema.worldBossDamage).set({
          damage: sql`${schema.worldBossDamage.damage} + ${damage}`,
          attacks: sql`${schema.worldBossDamage.attacks} + 1`,
          updatedAt: new Date(),
        }).where(and(eq(schema.worldBossDamage.bossId, boss.id), eq(schema.worldBossDamage.playerId, player.id)));
      } else {
        await tx.insert(schema.worldBossDamage).values({ bossId: boss.id, playerId: player.id, damage, attacks: 1 });
      }
      const newHp = Math.max(0, boss.currentHp - damage);
      await tx.update(schema.worldBosses).set({
        currentHp: newHp,
        status: newHp <= 0 ? 'completed' : 'active',
      }).where(eq(schema.worldBosses.id, boss.id));
    });
    return { success: true, damage, costGold: ATTACK_COST_GOLD, remainingHp: Math.max(0, boss.currentHp - damage), defeated: boss.currentHp - damage <= 0 };
  });
}

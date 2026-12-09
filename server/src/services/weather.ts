import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { desc, eq, gt } from 'drizzle-orm';
import { serverNow, getTestClockOffsetMs } from './testClock.js';

export const WEATHER_CYCLE_MS = 2 * 60 * 60 * 1000;

type WeatherDef = typeof schema.weather.$inferSelect;

export function cycleStartTime(): Date {
  return new Date(Math.floor(Date.now() / WEATHER_CYCLE_MS) * WEATHER_CYCLE_MS);
}

export function nextCycleStart(): Date {
  return new Date((Math.floor(Date.now() / WEATHER_CYCLE_MS) + 1) * WEATHER_CYCLE_MS);
}

/** 玩家端地图列表刷新时间：取「下个 2h 周期边界」与「当前各地图天气最早结束时间」的较早者。
 *  奥秘涌流可能在周期中途结束——若只返回周期边界，涌流结束后地图页最长 2h 不重新拉取，
 *  每张地图会一直显示「奥秘涌流」而不是恢复后的实际天气（用户反馈 v0.30.4）。 */
export function biomesRefreshAt(weatherEndsAtMs: number[]): Date {
  const cycleEndMs = nextCycleStart().getTime();
  if (weatherEndsAtMs.length === 0) return new Date(cycleEndMs);
  return new Date(Math.min(cycleEndMs, ...weatherEndsAtMs));
}

let weatherCache: Map<string, WeatherDef> | null = null;
let weatherCacheAt = 0;

async function loadWeather(): Promise<Map<string, WeatherDef>> {
  if (!weatherCache || Date.now() - weatherCacheAt > 60_000) {
    const rows = await db.select().from(schema.weather).orderBy(schema.weather.orderIndex);
    weatherCache = new Map(rows.map((r) => [r.id, r]));
    weatherCacheAt = Date.now();
  }
  return weatherCache;
}

async function loadOverride(biomeId: string | null): Promise<string | null> {
  const key = biomeId ? `weatherOverride:${biomeId}` : 'weatherOverride:all';
  const row = (await db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, key)))[0];
  if (!row) return null;
  const value = row.value as { weatherId: string; setAt?: string };
  if (value.setAt && Date.now() - new Date(value.setAt).getTime() > 24 * 3600 * 1000) {
    // override expires after 24h
    await db.delete(schema.globalSettings).where(eq(schema.globalSettings.key, key));
    return null;
  }
  return value.weatherId ?? null;
}

const UINT32_RANGE = 2 ** 32;

function hashSeed(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mix32(value: number): number {
  let n = value >>> 0;
  n ^= n >>> 16;
  n = Math.imul(n, 2146121005);
  n ^= n >>> 15;
  n = Math.imul(n, 2221713035);
  n ^= n >>> 16;
  return n >>> 0;
}

function firstPrngRoll(seedStr: string): number {
  const seed = hashSeed(seedStr);
  return mix32(seed ^ Math.imul(1, 2654435761)) / UINT32_RANGE;
}


let surgeCache: { checkedAt: number; startedAt: Date; endsAt: Date } | { checkedAt: number; endsAt: null } | null = null;

export function invalidateArcaneSurgeWeatherCache() {
  surgeCache = null;
}

/** 献祭轮次首次达标时「吸收」后台天气覆盖的奥秘涌流：
 *  覆盖（weatherOverride:all = arcane_surge，setAt 起 24h）没有轮次记录，
 *  若不吸收，叠加基准查不到它，且覆盖显示优先级高于轮次涌流会盖住新涌流。
 *  这里删除覆盖（由轮次涌流接管天气与显示），并返回其结束时间换算到测试时钟口径
 *  （setAt + 24h + 当前偏移），供达标 +4h 叠加。无覆盖/非奥秘涌流/已过期返回 null。 */
export async function consumeArcaneSurgeOverride(conn: any = db): Promise<Date | null> {
  const key = 'weatherOverride:all';
  const row = (await conn.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, key)))[0];
  const value = row?.value as { weatherId?: string; setAt?: string } | undefined;
  if (value?.weatherId !== 'arcane_surge') return null;
  const startMs = value.setAt ? Date.parse(value.setAt) : Date.now();
  const validStart = Number.isFinite(startMs) ? startMs : Date.now();
  const endRealMs = validStart + 24 * 3600 * 1000;
  if (endRealMs <= Date.now()) return null;
  await conn.delete(schema.globalSettings).where(eq(schema.globalSettings.key, key));
  invalidateArcaneSurgeWeatherCache();
  return new Date(endRealMs + getTestClockOffsetMs());
}

async function getActiveArcaneSurge(): Promise<{ startedAt: Date; endsAt: Date } | null> {
  const nowMs = Date.now();
  if (surgeCache && nowMs - surgeCache.checkedAt < 5_000) {
    if (surgeCache.endsAt && surgeCache.endsAt.getTime() > nowMs) {
      return { startedAt: surgeCache.startedAt, endsAt: surgeCache.endsAt };
    }
    return null;
  }
  // 达标判定用测试时钟（与轮次 completedAt/effectEndsAt 同一时间基准），
  // 返回时换算回真实时间基准，供前端天气时钟（真实时间）对齐显示。
  const testNow = serverNow();
  const offset = getTestClockOffsetMs();
  const rows = await db
    .select({
      completedAt: schema.arcaneSacrificeRounds.completedAt,
      effectEndsAt: schema.arcaneSacrificeRounds.effectEndsAt,
    })
    .from(schema.arcaneSacrificeRounds)
    .where(gt(schema.arcaneSacrificeRounds.effectEndsAt, testNow))
    .orderBy(desc(schema.arcaneSacrificeRounds.effectEndsAt))
    .limit(1);
  const active = rows[0];
  if (active?.effectEndsAt && active.effectEndsAt.getTime() > testNow.getTime()) {
    const startedAt = active.completedAt ? new Date(active.completedAt.getTime() - offset) : cycleStartTime();
    const endsAt = new Date(active.effectEndsAt.getTime() - offset);
    surgeCache = { checkedAt: nowMs, startedAt, endsAt };
    return { startedAt, endsAt };
  }
  surgeCache = { checkedAt: nowMs, endsAt: null };
  return null;
}

export async function getWeatherForBiome(biomeId: string): Promise<{ weather: WeatherDef; startedAt: Date; endsAt: Date }> {
  const defs = await loadWeather();
  const cycle = cycleStartTime();
  const cycleIndex = Math.floor(cycle.getTime() / WEATHER_CYCLE_MS);
  const endsAt = nextCycleStart();

  // admin override (all or per-biome) takes precedence
  const override = (await loadOverride(biomeId)) ?? (await loadOverride(null));
  if (override && defs.has(override)) {
    return { weather: defs.get(override)!, startedAt: cycle, endsAt };
  }

  // active Arcane Surge overrides all biome weather globally until effectEndsAt
  const activeSurge = await getActiveArcaneSurge();
  if (activeSurge && defs.has('arcane_surge')) {
    return { weather: defs.get('arcane_surge')!, startedAt: activeSurge.startedAt, endsAt: activeSurge.endsAt };
  }

  // Must match frontend Wg() / C9 / iM deterministic weather roll
  const candidates: WeatherDef[] = [];
  for (const w of defs.values()) {
    if (w.refreshWeight <= 0) continue;
    if ((w.excludedBiomeIds ?? []).includes(biomeId)) continue;
    candidates.push(w);
  }
  if (candidates.length === 0) {
    const clear = defs.get('clear')!;
    return { weather: clear, startedAt: cycle, endsAt };
  }
  const totalWeight = candidates.reduce((s, w) => s + Math.max(0, w.refreshWeight), 0);
  let roll = firstPrngRoll(`weather:${biomeId}:${String(cycleIndex)}`) * totalWeight;
  let chosen: WeatherDef = candidates[candidates.length - 1];
  for (const w of candidates) {
    roll -= Math.max(0, w.refreshWeight);
    if (roll < 0) {
      chosen = w;
      break;
    }
  }
  return { weather: chosen, startedAt: cycle, endsAt };
}

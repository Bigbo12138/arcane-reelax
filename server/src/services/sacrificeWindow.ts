import { eq } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';

/** 奥术献祭每日固定开始时刻（北京时间 10 点） */
export const SACRIFICE_START_HOUR_CHINA = 10;
/** 第二轮固定开始时刻（北京时间 14 点，第一轮溢出导致涌流延长时顺时延后） */
export const SACRIFICE_ROUND2_START_HOUR_CHINA = 14;
/** 奥秘涌流基础时长：4 小时 */
export const SURGE_BASE_DURATION_MS = 4 * 3600_000;
/** 奥秘涌流时长上限：8 小时（溢出延长封顶，第二轮最晚 18:00 开始） */
export const SURGE_MAX_DURATION_MS = 8 * 3600_000;
export const DEFAULT_SACRIFICE_WINDOW_HOURS = 1;
export const SACRIFICE_WINDOW_HOURS_LIMITS = { min: 1, max: 24 } as const;

export function sanitizeSacrificeWindowHours(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_SACRIFICE_WINDOW_HOURS;
  return Math.min(SACRIFICE_WINDOW_HOURS_LIMITS.max, Math.max(SACRIFICE_WINDOW_HOURS_LIMITS.min, Math.round(n)));
}

/** 给定北京时间日期（YYYY-MM-DD）与窗口时长，返回窗口的绝对时间边界 */
export function sacrificeWindowBounds(dayDate: string, windowHours: number): { startAt: Date; endAt: Date } {
  const [y, m, d] = dayDate.split('-').map(Number);
  const startMs = Date.UTC(y!, (m ?? 1) - 1, d ?? 1, SACRIFICE_START_HOUR_CHINA - 8, 0, 0);
  const hours = sanitizeSacrificeWindowHours(windowHours);
  return { startAt: new Date(startMs), endAt: new Date(startMs + hours * 3600_000) };
}

/** 是否处于可以自动开启新轮次的窗口内（10:00 ≤ now < 10:00+时长） */
export function canOpenSacrificeRound(now: Date, dayDate: string, windowHours: number): boolean {
  const { startAt, endAt } = sacrificeWindowBounds(dayDate, windowHours);
  return now >= startAt && now < endAt;
}

/** 窗口是否已结束（now ≥ 10:00+时长）：结束后不再接受献祭，未完成的轮次自动关闭 */
export function sacrificeWindowExpired(now: Date, dayDate: string, windowHours: number): boolean {
  const { endAt } = sacrificeWindowBounds(dayDate, windowHours);
  return now >= endAt;
}

/** 达标即触发涌流（4h）；溢出部分按「溢出/目标」的百分比等比延长涌流时长，封顶 8h */
export function surgeEndsAtForProgress(completedAt: Date, target: number, progress: number): Date {
  const overflowRatio = Number.isFinite(target) && target > 0
    ? Math.max(0, Number(progress) - target) / target
    : 0;
  const duration = Math.min(SURGE_MAX_DURATION_MS, SURGE_BASE_DURATION_MS * (1 + overflowRatio));
  return new Date(completedAt.getTime() + duration);
}

/** 涌流因溢出而延长的毫秒数（effectEndsAt - completedAt - 4h） */
export function surgeExtensionMs(completedAt: Date | null | undefined, effectEndsAt: Date | null | undefined): number {
  if (!completedAt || !effectEndsAt) return 0;
  return Math.max(0, effectEndsAt.getTime() - completedAt.getTime() - SURGE_BASE_DURATION_MS);
}

/** 取当日第一轮（最早达标的轮次）的涌流顺延期，用于推迟第二轮开始时间 */
export function extensionFromRounds(rounds: Array<{ completedAt: Date | null; effectEndsAt: Date | null }>): number {
  const first = rounds.find((r) => r.completedAt && r.effectEndsAt);
  return first ? surgeExtensionMs(first.completedAt, first.effectEndsAt) : 0;
}

/** 按轮次取窗口边界：第一轮 10:00 起；第二轮 14:00 + 第一轮涌流顺延期 起；时长相同。
 *  若轮次实际开启时间（opensAt）晚于计划窗口结束（后台手动开轮），则以 opensAt 为起点重新计一个窗口。 */
export function roundWindowBounds(dayDate: string, roundNumber: number, windowHours: number, extensionMs = 0, opensAt?: Date | null): { startAt: Date; endAt: Date } {
  const hours = sanitizeSacrificeWindowHours(windowHours);
  const scheduled = roundNumber <= 1
    ? sacrificeWindowBounds(dayDate, hours)
    : (() => {
      const [y, m, d] = dayDate.split('-').map(Number);
      const startMs = Date.UTC(y!, (m ?? 1) - 1, d ?? 1, SACRIFICE_ROUND2_START_HOUR_CHINA - 8, 0, 0) + Math.max(0, extensionMs);
      return { startAt: new Date(startMs), endAt: new Date(startMs + hours * 3600_000) };
    })();
  if (opensAt && opensAt.getTime() > scheduled.endAt.getTime()) {
    return { startAt: opensAt, endAt: new Date(opensAt.getTime() + hours * 3600_000) };
  }
  return scheduled;
}

export function roundWindowExpired(now: Date, dayDate: string, roundNumber: number, windowHours: number, extensionMs = 0, opensAt?: Date | null): boolean {
  return now >= roundWindowBounds(dayDate, roundNumber, windowHours, extensionMs, opensAt).endAt;
}

export function canOpenRound(now: Date, dayDate: string, roundNumber: number, windowHours: number, extensionMs = 0): boolean {
  const { startAt, endAt } = roundWindowBounds(dayDate, roundNumber, windowHours, extensionMs);
  return now >= startAt && now < endAt;
}

/** 选取当前生效的涌流轮次：只看 effectEndsAt > now，取最晚者。
 *  达标后轮次仍可能保持 open（窗口内溢出捐赠），故绝不能依赖 status==='completed'，
 *  否则钓鱼页天气时钟拿不到涌流、经验加成显示不一致。 */
export function pickActiveSurgeRound<T extends { effectEndsAt: Date | null }>(rounds: T[], now: Date): T | null {
  let best: T | null = null;
  for (const r of rounds) {
    if (r.effectEndsAt && r.effectEndsAt.getTime() > now.getTime()) {
      if (!best || r.effectEndsAt.getTime() > best.effectEndsAt!.getTime()) best = r;
    }
  }
  return best;
}

export async function loadSacrificeWindowHours(): Promise<number> {
  const row = (await db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, 'sacrifice.config')))[0];
  const value = row?.value as Record<string, unknown> | undefined;
  return sanitizeSacrificeWindowHours(value?.windowHours);
}

export async function updateSacrificeWindowHours(hours: number): Promise<number> {
  const next = sanitizeSacrificeWindowHours(hours);
  const value = { windowHours: next, startHourChina: SACRIFICE_START_HOUR_CHINA, updatedAt: new Date().toISOString() };
  await db.insert(schema.globalSettings).values({ key: 'sacrifice.config', value })
    .onConflictDoUpdate({
      target: schema.globalSettings.key,
      set: { value, updatedAt: new Date() },
    });
  return next;
}
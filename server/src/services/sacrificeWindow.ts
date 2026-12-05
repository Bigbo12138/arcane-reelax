import { eq } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';

/** 奥术献祭每日固定开始时刻（北京时间 10 点） */
export const SACRIFICE_START_HOUR_CHINA = 10;
/** 第二轮固定开始时刻（北京时间 14 点，第一轮溢出导致涌流延长时顺时延后） */
export const SACRIFICE_ROUND2_START_HOUR_CHINA = 14;
/** 奥秘涌流基础时长：4 小时 */
export const SURGE_BASE_DURATION_MS = 4 * 3600_000;
/** 奥秘涌流时长上限：8 小时（溢出延长封顶） */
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

/** 单轮涌流总时长：4h 基础，溢出部分按「溢出/目标」的百分比等比延长，封顶 8h */
export function surgeDurationMs(target: number, progress: number): number {
  const overflowRatio = Number.isFinite(target) && target > 0
    ? Math.max(0, Number(progress) - target) / target
    : 0;
  return Math.min(SURGE_MAX_DURATION_MS, SURGE_BASE_DURATION_MS * (1 + overflowRatio));
}

/** 达标瞬间的涌流结束时间：立即 +4h。若其他轮次的涌流仍在生效（结束时间晚于本轮达标时间），
 *  在其结束时间之上叠加（+4h）——而不是从本轮达标时间重新计 4h，
 *  否则新轮次达标对现有涌流「毫无反应」。无其他生效涌流时从达标时间起算。
 *  溢出部分不在此刻计入，由结算时 extendSurgeEndAtSettlement 一次性追加。 */
export function surgeEndsAtOnComplete(completedAt: Date, otherSurgeEnd?: Date | null): Date {
  const base = Math.max(completedAt.getTime(), otherSurgeEnd?.getTime() ?? 0);
  return new Date(base + SURGE_BASE_DURATION_MS);
}

/** 溢出应追加的涌流时长（0..4h，整毫秒）：单轮总时长封顶 8h，故追加量 = 总时长 - 4h 基础 */
export function overflowExtensionMs(target: number, progress: number): number {
  return Math.round(surgeDurationMs(target, progress) - SURGE_BASE_DURATION_MS);
}

/** 结算时一次性追加溢出延长：在达标已给的结束时间之上加溢出部分 */
export function extendSurgeEndAtSettlement(effectEndsAt: Date, target: number, progress: number): Date {
  return new Date(effectEndsAt.getTime() + overflowExtensionMs(target, progress));
}

/** 取其他轮次（排除自身）中最晚的涌流结束时间；没有则 null。
 *  是否「仍在生效」由 surgeEndsAtOnComplete 的 max 处理，这里不做时间过滤。 */
export function latestOtherSurgeEnd(rounds: Array<{ id: string; effectEndsAt: Date | null }>, selfId: string): Date | null {
  let best: Date | null = null;
  for (const r of rounds) {
    if (r.id === selfId || !r.effectEndsAt) continue;
    if (!best || r.effectEndsAt.getTime() > best.getTime()) best = r.effectEndsAt;
  }
  return best;
}

/** 两个涌流结束基准取较晚者（轮次涌流 vs 被吸收的天气覆盖涌流），null 视为无 */
export function laterSurgeEnd(a: Date | null | undefined, b: Date | null | undefined): Date | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return a.getTime() >= b.getTime() ? a : b;
}

/** 第二轮相对 14:00 的顺延量：第二轮开始 = max(14:00, 第一轮涌流结束时间)。
 *  涌流在 14:00 前已结束则不顺延（返回 0）——顺延只为避免与仍在生效的涌流重叠，
 *  不能无条件叠加全部溢出延长量（否则凌晨达标、涌流上午结束的轮次会把第二轮白白推迟到下午晚些）。 */
export function extensionFromRounds(rounds: Array<{ completedAt: Date | null; effectEndsAt: Date | null }>, dayDate: string): number {
  // 只看当日第一轮（调用方均按 roundNumber 升序传入）；第一轮无涌流则不顺延
  const first = rounds[0];
  if (!first?.completedAt || !first.effectEndsAt) return 0;
  const [y, m, d] = dayDate.split('-').map(Number);
  const round2StartMs = Date.UTC(y!, (m ?? 1) - 1, d ?? 1, SACRIFICE_ROUND2_START_HOUR_CHINA - 8, 0, 0);
  return Math.max(0, first.effectEndsAt.getTime() - round2StartMs);
}

/** 按轮次取窗口边界：第一轮 10:00 起；第二轮 max(14:00, 第一轮涌流结束时间) 起；时长相同。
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
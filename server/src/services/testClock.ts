import { eq } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';

/**
 * 测试时钟（仅作用于比赛/献祭/周赛/任务等时间驱动子系统）。
 * 通过一个全局偏移量让 serverNow() 返回「设定后的服务器时间」，
 * 复用现有定时任务触发比赛激活/结算/刷新。天气、市场、会话等仍走真实时间。
 *
 * 偏移量持久化在 globalSettings('test.clock')，进程内缓存，
 * 仅在启动时加载、后台修改时更新——不引入额外的常驻轮询。
 */
const SETTINGS_KEY = 'test.clock';
const DAY_MS = 86_400_000;
/** 偏移上限：前后各 60 天，避免误操作把日程推到极端 */
export const TEST_CLOCK_MAX_OFFSET_MS = 60 * DAY_MS;

let offsetMs = 0;

export function serverNowMs(): number {
  return Date.now() + offsetMs;
}

export function serverNow(): Date {
  return new Date(serverNowMs());
}

export function getTestClockOffsetMs(): number {
  return offsetMs;
}

export function isTestClockActive(): boolean {
  return offsetMs !== 0;
}

export function getTestClockState() {
  return {
    offsetMs,
    enabled: offsetMs !== 0,
    serverTime: serverNow().toISOString(),
    realTime: new Date().toISOString(),
    maxOffsetMs: TEST_CLOCK_MAX_OFFSET_MS,
  };
}

function clampOffset(ms: number): number {
  if (!Number.isFinite(ms)) return 0;
  return Math.max(-TEST_CLOCK_MAX_OFFSET_MS, Math.min(TEST_CLOCK_MAX_OFFSET_MS, Math.round(ms)));
}

async function persistOffset(next: number): Promise<void> {
  const value = { offsetMs: next, updatedAt: new Date().toISOString() };
  await db.insert(schema.globalSettings).values({ key: SETTINGS_KEY, value })
    .onConflictDoUpdate({
      target: schema.globalSettings.key,
      set: { value, updatedAt: new Date() },
    });
}

/** 启动时从数据库恢复偏移量 */
export async function initTestClock(): Promise<void> {
  try {
    const row = (await db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, SETTINGS_KEY)))[0];
    const raw = Number((row?.value as Record<string, unknown> | undefined)?.offsetMs);
    offsetMs = clampOffset(raw);
  } catch {
    offsetMs = 0;
  }
}

/** 直接设定偏移量（毫秒） */
export async function setTestClockOffsetMs(ms: number): Promise<number> {
  offsetMs = clampOffset(ms);
  await persistOffset(offsetMs);
  return offsetMs;
}

/** 把服务器时间设定到指定绝对时刻 */
export async function setTestClockTo(target: Date): Promise<number> {
  return setTestClockOffsetMs(target.getTime() - Date.now());
}

/** 快进（或回退）X 天 */
export async function skipTestClockDays(days: number): Promise<number> {
  const n = Number(days);
  if (!Number.isFinite(n)) return offsetMs;
  return setTestClockOffsetMs(offsetMs + n * DAY_MS);
}

/** 复位到真实时间 */
export async function resetTestClock(): Promise<number> {
  return setTestClockOffsetMs(0);
}
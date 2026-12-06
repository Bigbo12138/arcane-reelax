import { describe, it, expect, vi, beforeEach } from 'vitest';

// 假 DB：testClock 仅用 globalSettings 做持久化，这里返回空读取并忽略写入。
vi.mock('../db/client.js', () => {
  const chain: any = {
    select: () => chain,
    from: () => chain,
    where: () => Promise.resolve([]),
    insert: () => chain,
    values: () => chain,
    onConflictDoUpdate: () => Promise.resolve(undefined),
  };
  return { db: chain };
});

import {
  serverNow, serverNowMs, getTestClockOffsetMs, isTestClockActive,
  setTestClockOffsetMs, skipTestClockDays, resetTestClock, setTestClockTo,
  initTestClock, TEST_CLOCK_MAX_OFFSET_MS,
} from './testClock.js';

const DAY_MS = 86_400_000;

describe('testClock', () => {
  beforeEach(async () => {
    await resetTestClock();
  });

  it('defaults to real time (offset 0)', async () => {
    await initTestClock();
    expect(getTestClockOffsetMs()).toBe(0);
    expect(isTestClockActive()).toBe(false);
    expect(Math.abs(serverNowMs() - Date.now())).toBeLessThan(1000);
  });

  it('setTestClockOffsetMs shifts serverNow by the offset', async () => {
    await setTestClockOffsetMs(3_600_000);
    expect(getTestClockOffsetMs()).toBe(3_600_000);
    expect(isTestClockActive()).toBe(true);
    const delta = serverNowMs() - Date.now();
    // 两次取时跨毫秒边界时 delta 可能比 offset 小 1ms，容忍边界抖动
    expect(delta).toBeGreaterThanOrEqual(3_600_000 - 1);
    expect(delta).toBeLessThan(3_600_000 + 1000);
    // 两次取时可能跨毫秒边界，允许微小误差
    expect(Math.abs(serverNow().getTime() - serverNowMs())).toBeLessThan(50);
  });

  it('skipTestClockDays accumulates days on top of the current offset', async () => {
    await setTestClockOffsetMs(3_600_000);
    await skipTestClockDays(2);
    expect(getTestClockOffsetMs()).toBe(3_600_000 + 2 * DAY_MS);
    await skipTestClockDays(-1);
    expect(getTestClockOffsetMs()).toBe(3_600_000 + DAY_MS);
  });

  it('setTestClockTo targets an absolute instant', async () => {
    const target = new Date(Date.now() + 5 * 3_600_000);
    await setTestClockTo(target);
    const delta = serverNowMs() - target.getTime();
    expect(Math.abs(delta)).toBeLessThan(1000);
  });

  it('clamps offset to the configured maximum', async () => {
    await setTestClockOffsetMs(TEST_CLOCK_MAX_OFFSET_MS * 10);
    expect(getTestClockOffsetMs()).toBe(TEST_CLOCK_MAX_OFFSET_MS);
    await setTestClockOffsetMs(-TEST_CLOCK_MAX_OFFSET_MS * 10);
    expect(getTestClockOffsetMs()).toBe(-TEST_CLOCK_MAX_OFFSET_MS);
  });

  it('reset returns to real time', async () => {
    await skipTestClockDays(3);
    expect(isTestClockActive()).toBe(true);
    await resetTestClock();
    expect(getTestClockOffsetMs()).toBe(0);
    expect(isTestClockActive()).toBe(false);
  });
});
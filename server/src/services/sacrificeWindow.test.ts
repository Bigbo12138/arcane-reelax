import { describe, it, expect } from 'vitest';
import {
  canOpenRound,
  canOpenSacrificeRound,
  extensionFromRounds,
  roundWindowBounds,
  roundWindowExpired,
  sacrificeWindowBounds,
  sacrificeWindowExpired,
  sanitizeSacrificeWindowHours,
  surgeEndsAtForProgress,
  surgeExtensionMs,
  SURGE_BASE_DURATION_MS,
  SURGE_MAX_DURATION_MS,
} from './sacrificeWindow.js';

const DAY = '2026-12-04';
// 北京时间 h 点 = UTC h-8 点
const atChinaHour = (h: number, m = 0) => new Date(Date.UTC(2026, 11, 4, h - 8, m));

describe('sacrificeWindow', () => {
  it('window of 1 hour runs 10:00–11:00 China time', () => {
    const { startAt, endAt } = sacrificeWindowBounds(DAY, 1);
    expect(startAt.toISOString()).toBe('2026-12-04T02:00:00.000Z');
    expect(endAt.toISOString()).toBe('2026-12-04T03:00:00.000Z');
  });

  it('window of 3 hours ends at 13:00 China time', () => {
    expect(sacrificeWindowBounds(DAY, 3).endAt.toISOString()).toBe('2026-12-04T05:00:00.000Z');
  });

  it('opens only within [10:00, 10:00+hours)', () => {
    expect(canOpenSacrificeRound(atChinaHour(9, 59), DAY, 1)).toBe(false);
    expect(canOpenSacrificeRound(atChinaHour(10), DAY, 1)).toBe(true);
    expect(canOpenSacrificeRound(atChinaHour(10, 59), DAY, 1)).toBe(true);
    expect(canOpenSacrificeRound(atChinaHour(11), DAY, 1)).toBe(false);
    expect(canOpenSacrificeRound(atChinaHour(12), DAY, 3)).toBe(true);
    expect(canOpenSacrificeRound(atChinaHour(13), DAY, 3)).toBe(false);
  });

  it('expires at window end, not before', () => {
    expect(sacrificeWindowExpired(atChinaHour(10, 30), DAY, 1)).toBe(false);
    expect(sacrificeWindowExpired(atChinaHour(11), DAY, 1)).toBe(true);
    expect(sacrificeWindowExpired(atChinaHour(23), DAY, 1)).toBe(true);
  });

  it('sanitizes hours to integer 1..24 with default 1', () => {
    expect(sanitizeSacrificeWindowHours(undefined)).toBe(1);
    expect(sanitizeSacrificeWindowHours(0)).toBe(1);
    expect(sanitizeSacrificeWindowHours(99)).toBe(24);
    expect(sanitizeSacrificeWindowHours(2.4)).toBe(2);
    expect(sanitizeSacrificeWindowHours('abc')).toBe(1);
  });
});

describe('surge duration & overflow extension', () => {
  const completedAt = atChinaHour(10, 30);

  it('reaching target triggers exactly 4h surge', () => {
    expect(surgeEndsAtForProgress(completedAt, 1000, 1000).getTime())
      .toBe(completedAt.getTime() + SURGE_BASE_DURATION_MS);
  });

  it('overflow extends surge proportionally (10% overflow → 4.4h, 100% → 8h)', () => {
    expect(surgeEndsAtForProgress(completedAt, 1000, 1100).getTime())
      .toBe(completedAt.getTime() + SURGE_BASE_DURATION_MS * 1.1);
    expect(surgeEndsAtForProgress(completedAt, 1000, 2000).getTime())
      .toBe(completedAt.getTime() + SURGE_BASE_DURATION_MS * 2);
  });

  it('surge duration is capped at 8h no matter how large the overflow is', () => {
    expect(surgeEndsAtForProgress(completedAt, 1000, 3000).getTime())
      .toBe(completedAt.getTime() + SURGE_MAX_DURATION_MS);
    expect(surgeEndsAtForProgress(completedAt, 1000, 1_000_000).getTime())
      .toBe(completedAt.getTime() + SURGE_MAX_DURATION_MS);
    // 顺延期随之封顶 4h → 第二轮最晚 18:00
    const ends = surgeEndsAtForProgress(completedAt, 1000, 1_000_000);
    expect(surgeExtensionMs(completedAt, ends)).toBe(SURGE_MAX_DURATION_MS - SURGE_BASE_DURATION_MS);
    const round2 = roundWindowBounds(DAY, 2, 1, surgeExtensionMs(completedAt, ends));
    expect(round2.startAt.toISOString()).toBe('2026-12-04T10:00:00.000Z'); // 18:00 北京时间
  });

  it('progress below target never shortens the base 4h', () => {
    expect(surgeEndsAtForProgress(completedAt, 1000, 500).getTime())
      .toBe(completedAt.getTime() + SURGE_BASE_DURATION_MS);
  });

  it('surgeExtensionMs extracts only the overflow part', () => {
    const ends = surgeEndsAtForProgress(completedAt, 1000, 1100);
    expect(surgeExtensionMs(completedAt, ends)).toBe(Math.round(SURGE_BASE_DURATION_MS * 0.1));
    expect(surgeExtensionMs(completedAt, new Date(completedAt.getTime() + SURGE_BASE_DURATION_MS))).toBe(0);
    expect(surgeExtensionMs(null, ends)).toBe(0);
    expect(surgeExtensionMs(completedAt, null)).toBe(0);
  });

  it('extensionFromRounds uses the first completed round', () => {
    const ends = surgeEndsAtForProgress(completedAt, 1000, 1500);
    expect(extensionFromRounds([
      { completedAt: null, effectEndsAt: null },
      { completedAt, effectEndsAt: ends },
    ])).toBe(Math.round(SURGE_BASE_DURATION_MS * 0.5));
    expect(extensionFromRounds([{ completedAt: null, effectEndsAt: null }])).toBe(0);
    expect(extensionFromRounds([])).toBe(0);
  });
});

describe('round 2 window (14:00 + delay)', () => {
  it('round 1 window is unchanged (10:00 start)', () => {
    const b = roundWindowBounds(DAY, 1, 1, 999_999);
    expect(b.startAt.toISOString()).toBe('2026-12-04T02:00:00.000Z');
    expect(b.endAt.toISOString()).toBe('2026-12-04T03:00:00.000Z');
  });

  it('round 2 starts at 14:00 with no extension', () => {
    const b = roundWindowBounds(DAY, 2, 1, 0);
    expect(b.startAt.toISOString()).toBe('2026-12-04T06:00:00.000Z');
    expect(b.endAt.toISOString()).toBe('2026-12-04T07:00:00.000Z');
  });

  it('round 2 is delayed by the surge extension (24min → 14:24–15:24)', () => {
    const delay = 24 * 60_000;
    const b = roundWindowBounds(DAY, 2, 1, delay);
    expect(b.startAt.toISOString()).toBe('2026-12-04T06:24:00.000Z');
    expect(b.endAt.toISOString()).toBe('2026-12-04T07:24:00.000Z');
  });

  it('canOpenRound / roundWindowExpired respect the delayed round-2 window', () => {
    const delay = 24 * 60_000;
    expect(canOpenRound(atChinaHour(14, 10), DAY, 2, 1, delay)).toBe(false);
    expect(canOpenRound(atChinaHour(14, 24), DAY, 2, 1, delay)).toBe(true);
    expect(canOpenRound(atChinaHour(15, 23), DAY, 2, 1, delay)).toBe(true);
    expect(canOpenRound(atChinaHour(15, 24), DAY, 2, 1, delay)).toBe(false);
    expect(roundWindowExpired(atChinaHour(15, 0), DAY, 2, 1, delay)).toBe(false);
    expect(roundWindowExpired(atChinaHour(15, 24), DAY, 2, 1, delay)).toBe(true);
    // 第一轮窗口不受顺延期影响
    expect(roundWindowExpired(atChinaHour(11), DAY, 1, 1, delay)).toBe(true);
  });
});
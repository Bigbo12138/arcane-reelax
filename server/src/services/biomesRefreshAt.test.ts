import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { biomesRefreshAt, WEATHER_CYCLE_MS } from './weather.js';

// 守护：地图接口 nextRefreshAt 必须取「下个 2h 周期边界」与「各地图天气最早结束时间」的较早者。
// 回归背景（v0.30.4 用户反馈）：奥秘涌流在周期中途结束后，若 nextRefreshAt 仍硬编码周期边界，
// 地图页最长 2h 不重新拉取，每张地图一直显示「奥秘涌流」而不是实际天气。
const NOW = new Date('2026-12-04T02:55:00Z');
const NOW_MS = NOW.getTime();
const CYCLE_END_MS = (Math.floor(NOW_MS / WEATHER_CYCLE_MS) + 1) * WEATHER_CYCLE_MS;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('biomesRefreshAt', () => {
  it('涌流中途结束（早于周期边界）→ 返回涌流结束时间（回归用例：旧逻辑在此失败）', () => {
    const surgeEndMs = CYCLE_END_MS - 30 * 60_000;
    expect(biomesRefreshAt([CYCLE_END_MS, surgeEndMs, CYCLE_END_MS]).getTime()).toBe(surgeEndMs);
  });

  it('对照项：全部为普通天气（endsAt=周期边界）→ 仍返回周期边界，行为不变', () => {
    expect(biomesRefreshAt([CYCLE_END_MS, CYCLE_END_MS]).getTime()).toBe(CYCLE_END_MS);
  });

  it('涌流结束晚于周期边界 → 取周期边界（边界后本来就会重掷天气）', () => {
    const lateSurgeEndMs = CYCLE_END_MS + 45 * 60_000;
    expect(biomesRefreshAt([lateSurgeEndMs]).getTime()).toBe(CYCLE_END_MS);
  });

  it('空数组（无地图）→ 返回周期边界', () => {
    expect(biomesRefreshAt([]).getTime()).toBe(CYCLE_END_MS);
  });
});

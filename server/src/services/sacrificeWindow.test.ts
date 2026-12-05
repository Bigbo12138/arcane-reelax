import { describe, it, expect } from 'vitest';
import {
  canOpenRound,
  canOpenSacrificeRound,
  extensionFromRounds,
  latestOtherSurgeEnd,
  laterSurgeEnd,
  pickActiveSurgeRound,
  roundWindowBounds,
  roundWindowExpired,
  sacrificeWindowBounds,
  sacrificeWindowExpired,
  sanitizeSacrificeWindowHours,
  surgeEndsAtOnComplete,
  overflowExtensionMs,
  extendSurgeEndAtSettlement,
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

  it('reaching target triggers exactly 4h surge immediately (overflow NOT included yet)', () => {
    // 达标瞬间只给 4h——即使进度已略超目标，溢出部分也留到结算时再加
    expect(surgeEndsAtOnComplete(completedAt).getTime())
      .toBe(completedAt.getTime() + SURGE_BASE_DURATION_MS);
  });

  it('overflow extension is proportional (10% overflow → +24min, 100% → +4h)', () => {
    expect(overflowExtensionMs(1000, 1100)).toBe(Math.round(SURGE_BASE_DURATION_MS * 0.1));
    expect(overflowExtensionMs(1000, 2000)).toBe(SURGE_BASE_DURATION_MS);
  });

  it('overflow extension is capped at +4h (single-round total 8h) no matter how large the overflow is', () => {
    expect(overflowExtensionMs(1000, 3000)).toBe(SURGE_MAX_DURATION_MS - SURGE_BASE_DURATION_MS);
    expect(overflowExtensionMs(1000, 1_000_000)).toBe(SURGE_MAX_DURATION_MS - SURGE_BASE_DURATION_MS);
  });

  it('progress below target gives no overflow extension', () => {
    expect(overflowExtensionMs(1000, 500)).toBe(0);
    expect(overflowExtensionMs(1000, 1000)).toBe(0);
  });

  it('settlement appends the overflow extension on top of the end granted at completion', () => {
    const endAtCompletion = surgeEndsAtOnComplete(completedAt); // 14:30
    const settled = extendSurgeEndAtSettlement(endAtCompletion, 1000, 1500); // 50% 溢出 → +2h
    expect(settled.toISOString()).toBe(atChinaHour(16, 30).toISOString());
    // 无溢出 → 结算不改变结束时间
    expect(extendSurgeEndAtSettlement(endAtCompletion, 1000, 1000).getTime()).toBe(endAtCompletion.getTime());
  });

  it('negative control: old immediate-overflow behavior granted 4.4h at completion; new behavior grants 4h now and +24min only at settlement', () => {
    const oldImmediate = completedAt.getTime() + SURGE_BASE_DURATION_MS * 1.1; // 旧：达标即 4.4h
    const newAtCompletion = surgeEndsAtOnComplete(completedAt).getTime();
    expect(newAtCompletion).toBeLessThan(oldImmediate);
    const newAtSettlement = extendSurgeEndAtSettlement(surgeEndsAtOnComplete(completedAt), 1000, 1100).getTime();
    expect(newAtSettlement).toBe(oldImmediate); // 结算后总量与旧规则一致，只是时点后移
  });
});

describe('extensionFromRounds — round 2 deferral = max(14:00, surge end)', () => {
  it('no deferral when the surge ended before 14:00 (production case: midnight round)', () => {
    // 凌晨轮 03:41 达标、溢出把涌流延长到 10:47（14:00 前已结束）→ 第二轮应照常 14:00 开
    const midnightCompleted = atChinaHour(3, 41);
    const midnightEnds = atChinaHour(10, 47);
    const deferral = extensionFromRounds([{ completedAt: midnightCompleted, effectEndsAt: midnightEnds }], DAY);
    expect(deferral).toBe(0);
    const b = roundWindowBounds(DAY, 2, 1, deferral);
    expect(b.startAt.toISOString()).toBe('2026-12-04T06:00:00.000Z'); // 14:00 北京时间
  });

  it('defers round 2 to the surge end when it runs past 14:00', () => {
    // 10:30 达标、50% 溢出（结算时追加）→ 涌流 6h → 16:30 结束 → 第二轮 16:30 开始
    const c = atChinaHour(10, 30);
    const ends = extendSurgeEndAtSettlement(surgeEndsAtOnComplete(c), 1000, 1500);
    const deferral = extensionFromRounds([{ completedAt: c, effectEndsAt: ends }], DAY);
    expect(deferral).toBe(2.5 * 3600_000);
    const b = roundWindowBounds(DAY, 2, 1, deferral);
    expect(b.startAt.toISOString()).toBe('2026-12-04T08:30:00.000Z'); // 16:30 北京时间
  });

  it('uses the first round of the day; rounds without surge give no deferral', () => {
    const c = atChinaHour(10, 30);
    const ends = extendSurgeEndAtSettlement(surgeEndsAtOnComplete(c), 1000, 1500);
    expect(extensionFromRounds([{ completedAt: c, effectEndsAt: ends }], DAY)).toBe(2.5 * 3600_000);
    expect(extensionFromRounds([{ completedAt: null, effectEndsAt: null }], DAY)).toBe(0);
    expect(extensionFromRounds([], DAY)).toBe(0);
    // 第一轮未达标关闭（无涌流）→ 不顺延，即使第二轮自身有涌流
    expect(extensionFromRounds([
      { completedAt: atChinaHour(11), effectEndsAt: null },
      { completedAt: atChinaHour(15), effectEndsAt: atChinaHour(20) },
    ], DAY)).toBe(0);
  });

  it('negative control: old formula (14:00 + full overflow extension) over-defers the midnight case', () => {
    // 旧实现：顺延 = effectEndsAt - completedAt - 4h = 3h06m → 第二轮被白白推迟到 17:06
    const midnightCompleted = atChinaHour(3, 41);
    const midnightEnds = atChinaHour(10, 47);
    const oldExtension = midnightEnds.getTime() - midnightCompleted.getTime() - SURGE_BASE_DURATION_MS;
    expect(oldExtension).toBe(3.1 * 3600_000);
    const oldStart = roundWindowBounds(DAY, 2, 1, oldExtension).startAt;
    expect(oldStart.toISOString()).toBe('2026-12-04T09:06:00.000Z'); // 17:06 北京 — 错误行为
    // 新实现：涌流 14:00 前已结束 → 第二轮回到 14:00
    expect(extensionFromRounds([{ completedAt: midnightCompleted, effectEndsAt: midnightEnds }], DAY)).toBe(0);
  });
});

describe('surge stacking on completion (other round surge still active)', () => {
  it('stacks +4h on top of the existing surge end instead of restarting', () => {
    // 现有涌流 17:30 结束，本轮 12:05 达标 → 21:30 结束（17:30+4h），而非 16:05
    const ends = surgeEndsAtOnComplete(atChinaHour(12, 5), atChinaHour(17, 30));
    expect(ends.toISOString()).toBe(atChinaHour(21, 30).toISOString());
  });

  it('negative control: unstacked end (16:05) is before existing end (17:30) — completion appears to do nothing', () => {
    const otherEnd = atChinaHour(17, 30);
    const oldBehavior = surgeEndsAtOnComplete(atChinaHour(12, 5)); // 不传叠加基准 = 旧行为
    expect(oldBehavior.toISOString()).toBe(atChinaHour(16, 5).toISOString());
    expect(oldBehavior.getTime()).toBeLessThan(otherEnd.getTime()); // 旧：天气取最晚结束时间 → 毫无反应
    const stacked = surgeEndsAtOnComplete(atChinaHour(12, 5), otherEnd);
    expect(stacked.getTime()).toBeGreaterThan(otherEnd.getTime()); // 新：可见地延长
  });

  it('expired other surge does not stack (starts from own completion)', () => {
    const ends = surgeEndsAtOnComplete(atChinaHour(12, 5), atChinaHour(11));
    expect(ends.toISOString()).toBe(atChinaHour(16, 5).toISOString());
    expect(surgeEndsAtOnComplete(atChinaHour(12, 5), null).toISOString()).toBe(atChinaHour(16, 5).toISOString());
  });

  it('settlement overflow extends the stacked end proportionally, single-round total capped at 8h', () => {
    const otherEnd = atChinaHour(17, 30);
    const stacked = surgeEndsAtOnComplete(atChinaHour(12, 5), otherEnd); // 21:30
    expect(extendSurgeEndAtSettlement(stacked, 1000, 1500).toISOString()).toBe(atChinaHour(23, 30).toISOString()); // +2h 溢出
    expect(extendSurgeEndAtSettlement(stacked, 1000, 99_999).getTime()).toBe(otherEnd.getTime() + SURGE_MAX_DURATION_MS); // 封顶 +4h
  });

  it('latestOtherSurgeEnd excludes self and picks the latest', () => {
    const a = atChinaHour(15);
    const b = atChinaHour(18);
    expect(latestOtherSurgeEnd([
      { id: 'self', effectEndsAt: atChinaHour(23) },
      { id: 'r1', effectEndsAt: a },
      { id: 'r2', effectEndsAt: b },
      { id: 'r3', effectEndsAt: null },
    ], 'self')?.toISOString()).toBe(b.toISOString());
    expect(latestOtherSurgeEnd([{ id: 'self', effectEndsAt: a }], 'self')).toBeNull();
    expect(latestOtherSurgeEnd([], 'self')).toBeNull();
  });

  it('laterSurgeEnd picks the later of round-surge end and absorbed override end', () => {
    const a = atChinaHour(15);
    const b = atChinaHour(18);
    expect(laterSurgeEnd(a, b)).toBe(b);
    expect(laterSurgeEnd(b, a)).toBe(b);
    expect(laterSurgeEnd(a, null)).toBe(a);
    expect(laterSurgeEnd(null, b)).toBe(b);
    expect(laterSurgeEnd(null, null)).toBeNull();
    expect(laterSurgeEnd(undefined, undefined)).toBeNull();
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

describe('manually opened round (opensAt anchor)', () => {
  // 后台在 15:00 手动开第一轮（计划窗口 10:00–11:00 早已结束）。
  // 应以 opensAt 为起点重新计一个窗口（15:00–16:00），否则捐赠会误报「窗口期已结束」。
  const opensAt = atChinaHour(15);

  it('re-anchors the window to opensAt when opened after the scheduled window', () => {
    const b = roundWindowBounds(DAY, 1, 1, 0, opensAt);
    expect(b.startAt.toISOString()).toBe('2026-12-04T07:00:00.000Z'); // 15:00 北京
    expect(b.endAt.toISOString()).toBe('2026-12-04T08:00:00.000Z'); // 16:00 北京
  });

  it('accepts donations inside the re-anchored window and rejects after it', () => {
    expect(roundWindowExpired(atChinaHour(15, 30), DAY, 1, 1, 0, opensAt)).toBe(false);
    expect(roundWindowExpired(atChinaHour(16), DAY, 1, 1, 0, opensAt)).toBe(true);
    // 负向对照：不带 opensAt（旧逻辑）会因计划窗口 11:00 结束而误判已结束
    expect(roundWindowExpired(atChinaHour(15, 30), DAY, 1, 1, 0)).toBe(true);
  });

  it('auto rounds opened within the scheduled window keep the original window', () => {
    // 自动轮在 10:05 开启（仍在 10:00–11:00 内），窗口仍按 10:00–11:00，不因 opensAt 顺延
    const autoOpens = atChinaHour(10, 5);
    const b = roundWindowBounds(DAY, 1, 1, 0, autoOpens);
    expect(b.endAt.toISOString()).toBe('2026-12-04T03:00:00.000Z'); // 11:00 北京
    expect(roundWindowExpired(atChinaHour(10, 30), DAY, 1, 1, 0, autoOpens)).toBe(false);
    expect(roundWindowExpired(atChinaHour(11), DAY, 1, 1, 0, autoOpens)).toBe(true);
  });
});

describe('pickActiveSurgeRound', () => {
  const now = atChinaHour(10, 30);
  it('selects a reached round that is STILL OPEN (overflow), not requiring status completed', () => {
    // 达标后保持 open 供溢出捐赠：effectEndsAt 在未来即生效
    const rounds = [
      { status: 'open', effectEndsAt: atChinaHour(14, 30) },
    ];
    expect(pickActiveSurgeRound(rounds, now)).toBe(rounds[0]);
  });

  it('picks the latest effectEndsAt among multiple active rounds', () => {
    const a = { status: 'open', effectEndsAt: atChinaHour(14) };
    const b = { status: 'open', effectEndsAt: atChinaHour(16) };
    expect(pickActiveSurgeRound([a, b], now)).toBe(b);
  });

  it('ignores expired rounds and null effectEndsAt', () => {
    const rounds = [
      { status: 'completed', effectEndsAt: atChinaHour(9) }, // 已过期
      { status: 'open', effectEndsAt: null },
    ];
    expect(pickActiveSurgeRound(rounds, now)).toBeNull();
  });

  it('negative control: an open round with no effectEndsAt is NOT a surge (old status-only logic would miss the real surge)', () => {
    const rounds = [{ status: 'open', effectEndsAt: null }];
    expect(pickActiveSurgeRound(rounds, now)).toBeNull();
  });
});
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// 守护：后台献祭接口必须与轮次数据/玩家捐赠/人机/定时任务同一时间口径（测试时钟 serverNow）。
// 历史 bug（测试模式下不叠加涌流）：admin.ts 用真实时间 new Date() / chinaDate()，
// 手动开轮的 dayDate 落在真实日期而自动轮次落在测试日期 → 完成轮次按天查叠加基准查不到
// 另一轮 → latestOtherSurgeEnd=null 不叠加；completedAt=真实现在 与测试时钟存的
// effectEndsAt 口径错位，测试时间领先真实时间超过 4h 时新涌流直接被判为已过期。
const src = readFileSync(new URL('./admin.ts', import.meta.url), 'utf8');
const start = src.indexOf('// ============ events ============');
const end = src.indexOf('// ============ test clock');
const section = src.slice(start, end);

describe('admin sacrifice endpoints run on the test clock', () => {
  it('events section is located', () => {
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
  });

  it('no real-time new Date() anywhere in the sacrifice endpoints', () => {
    expect(section).not.toContain('new Date()');
  });

  it('all day-date queries use chinaDate(serverNow()), never bare chinaDate()', () => {
    expect(section).not.toMatch(/chinaDate\(\)/);
    // 手动开轮 / 完成轮次 / 窗口 GET / 窗口 POST 共 4 处
    expect((section.match(/chinaDate\(serverNow\(\)\)/g) ?? []).length).toBe(4);
  });

  it('opensAt, closed-round completedAt fallback and complete-now use serverNow()', () => {
    expect(section).toContain('opensAt: serverNow()');
    expect(section).toContain('completedAt: r.completedAt ?? serverNow()');
    expect(section).toContain('const now = serverNow()');
  });
});
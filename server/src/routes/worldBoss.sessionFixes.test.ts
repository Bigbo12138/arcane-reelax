import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

/**
 * 守护：世界首领四连修复（场次轮换 / 攻击属性切换锁定 / 市场收藏品图片 / 弱点继承的 previousKey 死代码）。
 *
 * bug1 历史问题：bossIndex 用 Math.abs(slotIndex) % BOSS_ROSTER.length，而
 * slotIndex = 24d + {11,19}，24 ≡ 0 (mod 4)、11 ≡ 19 ≡ 3 (mod 4)，恒等于 3 →
 * 每个场次都固定是磐石古灵·无末玄龟。修复为「全局场次序数」轮换：
 * dayIndex × 每天场次数 + 当天第几场，再对 BOSS_ROSTER 取模。
 * 本测试直接导入真实纯函数 worldBossSlotBossIndex 执行轮换数学（非仅源码断言）。
 *
 * bug2 历史问题：selection 端点的 mutate 回调对已有参与者一律 return false →
 * 切换属性静默无效（服务端 200 但保留旧属性）。修复：未造成伤害可改写
 * selectedStat/statValue，已造成伤害（开战约 3 秒内自动攻击即累计）后抛
 * WORLD_BOSS_SELECTION_LOCKED 锁定。
 *
 * bug3 历史问题：market.itemDefinition 对 world_boss_* 走 fallback，imagePath
 * 指向不存在的 /fish/b_001_common_01.webp → 市场里 boss 收藏品无图。修复：
 * itemDefinition 优先查 ALL_WORLD_BOSS_COLLECTIBLES（真实名称/描述/图片路径）。
 *
 * 注意：路由模块 import 会触发 db/client.js 的 Pool 构建（惰性连接），
 * 与 matchFishBook.buyprice.test.ts 同法 mock 掉，测试进程不连数据库。
 */
vi.mock('../db/client.js', () => ({
  db: {},
  pool: { on: () => undefined },
}));

import { ALL_WORLD_BOSS_COLLECTIBLES, worldBossSlotBossIndex } from './worldBoss.js';

const src = readFileSync(new URL('./worldBoss.ts', import.meta.url), 'utf8');
const marketSrc = readFileSync(new URL('./market.ts', import.meta.url), 'utf8');

describe('bug1: world boss rotates by global slot ordinal', () => {
  it('session creation calls worldBossSlotBossIndex instead of raw slotIndex % roster', () => {
    expect(src).toContain('const bossIndex = worldBossSlotBossIndex(info.slotIndex);');
    expect(src).not.toContain('Math.abs(info.slotIndex) % BOSS_ROSTER.length');
  });

  it('WORLD_BOSS_PREPARE_HOURS stays [11, 19] (rotation math below depends on it)', () => {
    expect(src).toMatch(/const WORLD_BOSS_PREPARE_HOURS = \[11, 19\]/);
  });

  it('real function cycles 0→1→2→3 across consecutive sessions', () => {
    const seen: number[] = [];
    for (let day = 0; day < 4; day++) {
      for (const hour of [11, 19]) {
        seen.push(worldBossSlotBossIndex(day * 24 + hour));
      }
    }
    expect(seen).toEqual([0, 1, 2, 3, 0, 1, 2, 3]);
  });

  it('two sessions on the same day map to different bosses', () => {
    for (let day = 0; day < 8; day++) {
      expect(worldBossSlotBossIndex(day * 24 + 11)).not.toBe(worldBossSlotBossIndex(day * 24 + 19));
    }
  });

  it('old formula would pin every slot to index 3 — new formula breaks that identity', () => {
    // 旧实现的恒等：24d+11 与 24d+19 恒 ≡ 3 (mod 4)（负向对照的数学依据）
    for (let day = 0; day < 8; day++) {
      expect((day * 24 + 11) % 4).toBe(3);
      expect((day * 24 + 19) % 4).toBe(3);
    }
    // 新公式必须覆盖全部 4 个 boss：连续 4 场（2 天）各出现一次
    // （每天 2 场 → 序数步长 2，单个 11:00 场次只在 {0,2} 间交替，故必须跨场次采样）
    const seen: number[] = [];
    for (let day = 0; day < 2; day++) {
      for (const hour of [11, 19]) seen.push(worldBossSlotBossIndex(day * 24 + hour));
    }
    expect(seen).toEqual([0, 1, 2, 3]);
    const indexes = new Set(seen);
    expect(indexes.size).toBe(4);
    expect([...indexes].sort()).toEqual([0, 1, 2, 3]);
  });

  it('handles negative slotIndex defensively (result stays in [0, roster))', () => {
    for (let s = -200; s < 0; s++) {
      const idx = worldBossSlotBossIndex(s);
      expect(Number.isInteger(idx)).toBe(true);
      expect(idx).toBeGreaterThanOrEqual(0);
      expect(idx).toBeLessThan(4);
    }
  });
});

describe('bug4: previousKey offset actually hits the last same-boss session', () => {
  it('previousKey uses the 48-hour cycle offset, not the dead -BOSS_ROSTER.length form', () => {
    expect(src).toContain('sessionKey(info.slotIndex - 24 * (BOSS_ROSTER.length / WORLD_BOSS_PREPARE_HOURS.length))');
    expect(src).not.toContain('sessionKey(info.slotIndex - BOSS_ROSTER.length)');
  });

  it('arithmetic property: slotIndex−48 is the previous same-boss session (and −24 is not)', () => {
    // 每天固定 2 场 → 4 场一轮 = 2 天 = 48 小时；且 48 是满足「同 boss」的最小 24 的倍数偏移
    for (let day = 2; day < 30; day++) {
      for (const hour of [11, 19]) {
        const s = day * 24 + hour;
        expect(worldBossSlotBossIndex(s - 48)).toBe(worldBossSlotBossIndex(s));
        expect(worldBossSlotBossIndex(s - 24)).not.toBe(worldBossSlotBossIndex(s));
      }
    }
  });
});

describe('bug2: selection endpoint allows free switching until damage is dealt', () => {
  const start = src.indexOf("app.post('/api/events/world-boss/selection'");
  const end = src.indexOf("app.post('/api/events/world-boss/attack'");

  it('endpoint section is locatable', () => {
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
  });

  it('lock branch throws WORLD_BOSS_SELECTION_LOCKED only when damage > 0', () => {
    const section = src.slice(start, end);
    expect(section).toContain('if (existing.damage > 0)');
    expect(section).toContain("throw new AppError('WORLD_BOSS_SELECTION_LOCKED'");
  });

  it('existing participant without damage gets selectedStat rewritten (mutate returns true, not false)', () => {
    const section = src.slice(start, end);
    expect(section).toContain('existing.selectedStat = stat;');
    expect(section).toContain('existing.statValue = Number(effectiveStats[stat] ?? 100);');
    // 旧实现的静默 no-op 形态不得回归：existing 分支里直接 return false
    expect(section).not.toMatch(/if \(existing\) \{\s*return false;/);
  });
});

describe('bug3: market resolves world boss collectible item definitions with real images', () => {
  it('market.ts itemDefinition consults ALL_WORLD_BOSS_COLLECTIBLES before fallback', () => {
    expect(marketSrc).toContain("import { ALL_WORLD_BOSS_COLLECTIBLES } from './worldBoss.js';");
    const start = marketSrc.indexOf('function itemDefinition(itemId: string)');
    const end = marketSrc.indexOf('async function orderPublicMany');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const section = marketSrc.slice(start, end);
    expect(section).toContain('ALL_WORLD_BOSS_COLLECTIBLES.get(itemId)');
    expect(section).toContain('collectible.imagePath');
    expect(section).toContain("category: 'world_boss_collectible'");
  });

  it('registry exposes exactly 32 collectibles across 4 bosses', () => {
    expect(ALL_WORLD_BOSS_COLLECTIBLES.size).toBe(32);
    const bosses = new Set([...ALL_WORLD_BOSS_COLLECTIBLES.values()].map((c) => c.id.split('_')[2]));
    expect([...bosses].sort()).toEqual(['junhai', 'miguang', 'sereia', 'wumo']);
  });

  it('every collectible image file exists under web/public (no more broken images)', () => {
    const webPublic = fileURLToPath(new URL('../../../web/public', import.meta.url));
    for (const collectible of ALL_WORLD_BOSS_COLLECTIBLES.values()) {
      expect(collectible.imagePath.startsWith('/world-boss/collectibles/')).toBe(true);
      expect(existsSync(path.join(webPublic, collectible.imagePath))).toBe(true);
    }
  });

  it('unknown item ids still fall back to the generic material definition', () => {
    const section = marketSrc.slice(
      marketSrc.indexOf('function itemDefinition(itemId: string)'),
      marketSrc.indexOf('async function orderPublicMany'),
    );
    expect(section).toContain("imagePath: '/fish/b_001_common_01.webp'");
    expect(section).toContain("category: 'material'");
  });
});

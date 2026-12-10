import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 回归守护：后台「参数」页的其他运行参数面板按 /api/admin/settings 全量下发，
 * 内部运行状态键（按玩家/按轮次累积，或已有专属后台面板管理）若不在服务端
 * INTERNAL_SETTING_PREFIXES / INTERNAL_SETTING_KEYS 排除列表里，就会全部泄漏到
 * 「其他运行参数」面板（2026-12-10 用户反馈"后台的参数有一大堆东西"的根因）。
 *
 * 三层守护：
 * 1) 排除列表必须包含全部已知内部键（防误删）；
 * 2) GET /api/admin/settings 过滤逻辑必须真的引用这两份列表（防"定义了但没调用"）；
 * 3) 每个新增排除项必须与其写入侧文件的真实键字面量保持同步（防一侧改名另一侧漏改）。
 */

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const EXPECTED_PREFIXES = [
  'cdk-idemp:',
  'player-pity:',
  'player-items:',
  'player-rename-count:',
  'player-lighthouse-titles:',
  'dualRodEarlyAccess:',
  'daily-artifacts:',
  'fish-inventory-settings:',
  'gear-loadouts:',
  'wb-session:',
  'weekly-shop:',
  'routeAssistant:',
  'routeAssistantSettings:',
  'admin-player-probability:',
  'reincarnation:',
  'weatherOverride:',
  'arcane-sacrifice-settlement:',
  'arcane-trophies:',
  'wb-collections:',
];

const EXPECTED_KEYS = [
  'admin-rmt-reviews',
  'leaderboard-excluded-players',
  'lighthouse-lottery-state',
  'sacrifice.config',
  'dailyCheckIn.rewards',
  'test.clock',
  'arcane-trophy-repair:v1',
];

// 新增排除项 ↔ 写入侧真实键字面量（文件 → 必须包含的字面量片段）
const WRITER_SITE_ANCHORS: Array<{ file: string; literals: string[] }> = [
  { file: 'routes/competition.ts', literals: ['`cdk-idemp:', '`arcane-sacrifice-settlement:${roundId}', '`arcane-trophies:${playerId}', "'arcane-trophy-repair:v1'"] },
  { file: 'routes/worldBoss.ts', literals: ['`wb-collections:${playerId}'] },
  { file: 'services/playerState.ts', literals: ['`arcane-trophies:${playerId}'] },
  { file: 'routes/admin.ts', literals: ['`weatherOverride:${body.biomeId}`', "'weatherOverride:all'"] },
  { file: 'services/weather.ts', literals: ['`weatherOverride:${biomeId}`', "'weatherOverride:all'"] },
  { file: 'routes/fishing.ts', literals: ["'lighthouse-lottery-state'"] },
  { file: 'services/sacrificeWindow.ts', literals: ["'sacrifice.config'"] },
  { file: 'services/dailyCheckInConfig.ts', literals: ["'dailyCheckIn.rewards'"] },
  { file: 'services/testClock.ts', literals: ["'test.clock'"] },
  { file: 'services/marketFees.ts', literals: ["'market-fee-settings'"] },
];

function read(rel: string): string {
  return readFileSync(join(SRC_ROOT, rel), 'utf8');
}

describe('后台「其他运行参数」内部键排除守护', () => {
  it('INTERNAL_SETTING_PREFIXES / INTERNAL_SETTING_KEYS 包含全部已知内部键', () => {
    const admin = read('routes/admin.ts');
    for (const prefix of EXPECTED_PREFIXES) {
      expect(admin, `排除前缀缺失: ${prefix}`).toContain(`'${prefix}'`);
    }
    for (const key of EXPECTED_KEYS) {
      expect(admin, `排除键缺失: ${key}`).toContain(`'${key}'`);
    }
    // market-fee-settings 必须以常量引用进排除集合（marketFees.test.ts 禁止 admin.ts 硬编码该字面量）
    expect(admin).toContain('MARKET_FEE_SETTINGS_KEY,');
  });

  it('GET /api/admin/settings 的过滤逻辑确实引用了两份排除列表（防定义了但没调用）', () => {
    const admin = read('routes/admin.ts');
    expect(admin).toContain('INTERNAL_SETTING_PREFIXES.some');
    expect(admin).toContain('INTERNAL_SETTING_KEYS.has');
  });

  it('每个新增排除项与写入侧文件的真实键字面量同步', () => {
    for (const site of WRITER_SITE_ANCHORS) {
      const source = read(site.file);
      for (const literal of site.literals) {
        expect(source, `${site.file} 缺少键字面量 ${literal}，请同步更新 admin.ts 排除列表与本测试`).toContain(literal);
      }
    }
  });
});

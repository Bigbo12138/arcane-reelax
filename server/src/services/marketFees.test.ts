import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MARKET_FEE_SETTINGS_KEY,
  MAX_FEE_BASIS_POINTS,
  defaultMarketFeeSettings,
  normalizeMarketFeeSettings,
  resolveItemFeeBasisPoints,
} from './marketFees.js';
import { ALL_WORLD_BOSS_COLLECTIBLES } from '../routes/worldBoss.js';

/**
 * 可编辑市场税率守护（用户需求：后台可编辑，默认鱼 5% / 道具 15% / 装备 15%）。
 *
 * 架构约定：
 * - 设置存 schema.globalSettings（key = MARKET_FEE_SETTINGS_KEY），无缓存、无新定时任务。
 * - 税率按"订单快照"写 market_orders.feeBasisPoints，改税率只影响新订单。
 * - 鱼人机卖单与玩家卖单同口径（botFishMarket 也走 feeSettings.fishBasisPoints）。
 * 第二组用例为源码接线断言（仿 sqlTimestampBinding.test.ts 的抽查风格）：
 * 任一接线点被还原/丢失时这里必须红。
 */

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('marketFees 可编辑市场税率', () => {
  it('出厂默认：鱼 500bp / 道具 1500bp / 装备 1500bp', () => {
    const settings = defaultMarketFeeSettings();
    expect(settings.fishBasisPoints).toBe(500);
    expect(settings.itemBasisPoints).toBe(1500);
    expect(settings.gearBasisPoints).toBe(1500);
  });

  it('默认单品覆盖：relic_fragment_gift_box 18%，全部世界首领收藏品 10%，不多不少', () => {
    const settings = defaultMarketFeeSettings();
    expect(settings.itemOverrides['relic_fragment_gift_box']).toBe(1800);
    expect(ALL_WORLD_BOSS_COLLECTIBLES.size).toBeGreaterThan(0);
    for (const id of ALL_WORLD_BOSS_COLLECTIBLES.keys()) {
      expect(settings.itemOverrides[id]).toBe(1000);
    }
    // 覆盖表只包含 礼盒 + 收藏品，防止默认表混入意外条目
    expect(Object.keys(settings.itemOverrides).length).toBe(ALL_WORLD_BOSS_COLLECTIBLES.size + 1);
  });

  it('normalize：越界钳制到 [0, 5000]，小数四舍五入，数字字符串接受', () => {
    const normalized = normalizeMarketFeeSettings({
      fishBasisPoints: -1,
      itemBasisPoints: 9999,
      gearBasisPoints: 12.4,
      itemOverrides: {
        over_item: 6000,
        under_item: -5,
        str_item: '800',
        frac_item: '12.5',
      },
    });
    expect(normalized.fishBasisPoints).toBe(0);
    expect(normalized.itemBasisPoints).toBe(MAX_FEE_BASIS_POINTS);
    expect(normalized.gearBasisPoints).toBe(12);
    expect(normalized.itemOverrides['over_item']).toBe(MAX_FEE_BASIS_POINTS);
    expect(normalized.itemOverrides['under_item']).toBe(0);
    expect(normalized.itemOverrides['str_item']).toBe(800);
    expect(normalized.itemOverrides['frac_item']).toBe(13); // 值单位是 bp：'12.5'bp 四舍五入 = 13bp
  });

  it('normalize：null/undefined/空串/非数字一律丢弃（绝不落成 0 免费卖），空 key 跳过', () => {
    const normalized = normalizeMarketFeeSettings({
      fishBasisPoints: null,
      itemOverrides: {
        null_item: null,
        empty_item: '',
        nan_item: 'abc',
        '': 100,
        good_item: 800,
      },
    });
    expect(normalized.fishBasisPoints).toBe(500); // 回退默认，而非 0
    expect(normalized.itemOverrides).toEqual({ good_item: 800 });
  });

  it('normalize：非对象/数组/缺失字段回退出厂默认', () => {
    for (const input of [null, 'x', 42, [], true, undefined]) {
      expect(normalizeMarketFeeSettings(input)).toEqual(defaultMarketFeeSettings());
    }
    // 缺失字段各自回退，不整体重置
    const partial = normalizeMarketFeeSettings({ fishBasisPoints: 1000 });
    expect(partial.fishBasisPoints).toBe(1000);
    expect(partial.itemBasisPoints).toBe(1500);
    expect(partial.gearBasisPoints).toBe(1500);
    expect(partial.itemOverrides).toEqual(defaultMarketFeeSettings().itemOverrides);
  });

  it('resolveItemFeeBasisPoints：单品覆盖优先（含 0），未覆盖跟随道具市场默认', () => {
    const fees = { fishBasisPoints: 500, itemBasisPoints: 1500, gearBasisPoints: 1500, itemOverrides: { box: 1800, free: 0 } };
    expect(resolveItemFeeBasisPoints(fees, 'box')).toBe(1800);
    expect(resolveItemFeeBasisPoints(fees, 'free')).toBe(0);
    expect(resolveItemFeeBasisPoints(fees, 'not_overridden')).toBe(1500);
    // 默认设置里收藏品解析为 1000 而非通用 1500
    const defaults = defaultMarketFeeSettings();
    const [firstCollectible] = ALL_WORLD_BOSS_COLLECTIBLES.keys();
    expect(resolveItemFeeBasisPoints(defaults, firstCollectible!)).toBe(1000);
    expect(resolveItemFeeBasisPoints(defaults, 'some_random_item')).toBe(1500);
  });

  it('接线：market.ts 三类卖单按快照写 feeBasisPoints，订单簿下发单品税率', () => {
    const src = readFileSync(join(SRC_ROOT, 'routes', 'market.ts'), 'utf8');
    expect(src).toContain("import { loadMarketFeeSettings, resolveItemFeeBasisPoints } from '../services/marketFees.js'");
    expect(src).toContain('feeBasisPoints: feeSettings.fishBasisPoints');
    expect(src).toContain('feeBasisPoints: feeSettings.gearBasisPoints');
    expect(src).toContain('feeBasisPoints: feeBp, itemType');
    expect(src).toContain('marketSellerFeeBasisPoints: itemFeeBasisPoints');
  });

  it('接线：botFishMarket.ts 人机鱼卖单与玩家同口径', () => {
    const src = readFileSync(join(SRC_ROOT, 'services', 'botFishMarket.ts'), 'utf8');
    expect(src).toContain("import { loadMarketFeeSettings } from './marketFees.js'");
    expect(src).toContain('feeBasisPoints: feeSettings.fishBasisPoints');
    // 不允许人机卖单退回常量旧口径
    expect(src).not.toContain('feeBasisPoints: MARKET_CONFIG.sellerFeeBasisPoints');
  });

  it('接线：inventory.ts 道具列表与开箱响应都按单品解析税率', () => {
    const src = readFileSync(join(SRC_ROOT, 'routes', 'inventory.ts'), 'utf8');
    expect(src).toContain("import { loadMarketFeeSettings, resolveItemFeeBasisPoints } from '../services/marketFees.js'");
    const occurrences = src.split('sellerFeeBasisPoints: resolveItemFeeBasisPoints(feeSettings').length - 1;
    expect(occurrences).toBeGreaterThanOrEqual(2);
  });

  it('接线：admin.ts 提供 GET/PUT /api/admin/market/fees，保存带审计，目录含收藏品', () => {
    const src = readFileSync(join(SRC_ROOT, 'routes', 'admin.ts'), 'utf8');
    expect(src).toContain("app.get('/api/admin/market/fees'");
    expect(src).toContain("app.put('/api/admin/market/fees'");
    expect(src).toContain('saveMarketFeeSettings');
    expect(src).toContain("'market.fees.update'");
    expect(src).toContain('ALL_WORLD_BOSS_COLLECTIBLES');
  });

  it('接线：存储 key 常量唯一且被 admin 引用，禁止硬编码别处', () => {
    expect(MARKET_FEE_SETTINGS_KEY).toBe('market-fee-settings');
    const admin = readFileSync(join(SRC_ROOT, 'routes', 'admin.ts'), 'utf8');
    expect(admin).toContain("from '../services/marketFees.js'");
    expect(admin).not.toContain("'market-fee-settings'"); // 必须引常量，不许硬编码
  });
});

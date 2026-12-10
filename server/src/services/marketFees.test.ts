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
  CRYSTAL_ITEM_IDS,
  RELIC_GIFT_BOX_ITEM_ID,
} from './marketFees.js';
import { ALL_WORLD_BOSS_COLLECTIBLES } from '../routes/worldBoss.js';

/**
 * 可编辑市场税率守护（用户定的口径：世界首领收藏品一组一个税率、结晶一组一个税率，
 * 遗物碎片礼盒单品，其余道具跟随道具市场通用税率——不做逐件覆盖表）。
 *
 * 架构约定：
 * - 设置存 schema.globalSettings（key = MARKET_FEE_SETTINGS_KEY），无缓存、无新定时任务。
 * - 税率按"订单快照"写 market_orders.feeBasisPoints，改税率只影响新订单。
 * - 鱼人机卖单与玩家卖单同口径（botFishMarket 也走 feeSettings.fishBasisPoints）。
 * 第二组用例为源码接线断言（仿 sqlTimestampBinding.test.ts 的抽查风格）：
 * 任一接线点被还原/丢失时这里必须红。
 */

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('marketFees 可编辑市场税率（分组口径）', () => {
  it('出厂默认：鱼 500 / 道具 1500 / 装备 1500 / 收藏品组 1000 / 结晶组 1500 / 遗物礼盒 1800', () => {
    const settings = defaultMarketFeeSettings();
    expect(settings.fishBasisPoints).toBe(500);
    expect(settings.itemBasisPoints).toBe(1500);
    expect(settings.gearBasisPoints).toBe(1500);
    expect(settings.worldBossCollectibleBasisPoints).toBe(1000);
    expect(settings.crystalBasisPoints).toBe(1500);
    expect(settings.relicGiftBoxBasisPoints).toBe(1800);
  });

  it('结晶组自动覆盖全部 *_gear_crystal（传说/神话/奇异），不含炉岩碳、礼盒等其余道具', () => {
    expect(CRYSTAL_ITEM_IDS.has('legendary_gear_crystal')).toBe(true);
    expect(CRYSTAL_ITEM_IDS.has('mythic_gear_crystal')).toBe(true);
    expect(CRYSTAL_ITEM_IDS.has('exotic_gear_crystal')).toBe(true);
    expect(CRYSTAL_ITEM_IDS.has('furnace_carbon')).toBe(false);
    expect(CRYSTAL_ITEM_IDS.has(RELIC_GIFT_BOX_ITEM_ID)).toBe(false);
  });

  it('resolveItemFeeBasisPoints：礼盒单品 > 收藏品组 > 结晶组 > 道具通用', () => {
    const fees = {
      fishBasisPoints: 500,
      itemBasisPoints: 1500,
      gearBasisPoints: 1500,
      worldBossCollectibleBasisPoints: 1200,
      crystalBasisPoints: 800,
      relicGiftBoxBasisPoints: 1800,
    };
    expect(resolveItemFeeBasisPoints(fees, RELIC_GIFT_BOX_ITEM_ID)).toBe(1800);
    const [firstCollectible] = ALL_WORLD_BOSS_COLLECTIBLES.keys();
    expect(resolveItemFeeBasisPoints(fees, firstCollectible!)).toBe(1200);
    expect(resolveItemFeeBasisPoints(fees, 'legendary_gear_crystal')).toBe(800);
    expect(resolveItemFeeBasisPoints(fees, 'mythic_gear_crystal')).toBe(800);
    expect(resolveItemFeeBasisPoints(fees, 'exotic_gear_crystal')).toBe(800);
    // 其余道具（如炉岩碳）跟随道具市场通用税率
    expect(resolveItemFeeBasisPoints(fees, 'furnace_carbon')).toBe(1500);
    expect(resolveItemFeeBasisPoints(fees, 'some_random_item')).toBe(1500);
    // 组税率支持显式 0（后台允许免费卖），不回退成通用税率
    expect(resolveItemFeeBasisPoints({ ...fees, crystalBasisPoints: 0 }, 'legendary_gear_crystal')).toBe(0);
    expect(resolveItemFeeBasisPoints({ ...fees, worldBossCollectibleBasisPoints: 0 }, firstCollectible!)).toBe(0);
  });

  it('normalize：逐字段钳制到 [0, 5000]，小数四舍五入，数字字符串接受', () => {
    const normalized = normalizeMarketFeeSettings({
      fishBasisPoints: -1,
      itemBasisPoints: 9999,
      gearBasisPoints: 12.4,
      worldBossCollectibleBasisPoints: '800',
      crystalBasisPoints: 12.5,
      relicGiftBoxBasisPoints: 6000,
    });
    expect(normalized.fishBasisPoints).toBe(0);
    expect(normalized.itemBasisPoints).toBe(MAX_FEE_BASIS_POINTS);
    expect(normalized.gearBasisPoints).toBe(12);
    expect(normalized.worldBossCollectibleBasisPoints).toBe(800);
    expect(normalized.crystalBasisPoints).toBe(13); // 值单位是 bp：12.5bp 四舍五入 = 13bp
    expect(normalized.relicGiftBoxBasisPoints).toBe(MAX_FEE_BASIS_POINTS);
  });

  it('normalize：null/undefined/空串/非数字逐字段回退默认（绝不落成 0 免费卖），旧版 itemOverrides 字段被忽略', () => {
    const normalized = normalizeMarketFeeSettings({
      fishBasisPoints: null,
      crystalBasisPoints: 'abc',
      relicGiftBoxBasisPoints: '',
      itemOverrides: { legacy_item: 100 }, // 旧结构残留：必须无视，不能复活逐件覆盖
    });
    expect(normalized.fishBasisPoints).toBe(500);
    expect(normalized.itemBasisPoints).toBe(1500);
    expect(normalized.gearBasisPoints).toBe(1500);
    expect(normalized.worldBossCollectibleBasisPoints).toBe(1000);
    expect(normalized.crystalBasisPoints).toBe(1500);
    expect(normalized.relicGiftBoxBasisPoints).toBe(1800);
    expect((normalized as any).itemOverrides).toBeUndefined();
  });

  it('normalize：非对象/数组整体回退出厂默认，缺失字段逐字段回退', () => {
    for (const input of [null, 'x', 42, [], true, undefined]) {
      expect(normalizeMarketFeeSettings(input)).toEqual(defaultMarketFeeSettings());
    }
    const partial = normalizeMarketFeeSettings({ fishBasisPoints: 1000 });
    expect(partial.fishBasisPoints).toBe(1000);
    expect(partial.itemBasisPoints).toBe(1500);
    expect(partial.gearBasisPoints).toBe(1500);
    expect(partial.worldBossCollectibleBasisPoints).toBe(1000);
    expect(partial.crystalBasisPoints).toBe(1500);
    expect(partial.relicGiftBoxBasisPoints).toBe(1800);
  });

  // ---------- 源码接线断言 ----------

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

  it('接线：inventory.ts 道具列表与开箱响应都按组解析税率', () => {
    const src = readFileSync(join(SRC_ROOT, 'routes', 'inventory.ts'), 'utf8');
    expect(src).toContain("import { loadMarketFeeSettings, resolveItemFeeBasisPoints } from '../services/marketFees.js'");
    const occurrences = src.split('sellerFeeBasisPoints: resolveItemFeeBasisPoints(feeSettings').length - 1;
    expect(occurrences).toBeGreaterThanOrEqual(2);
  });

  it('接线：admin.ts 提供 GET/PUT /api/admin/market/fees，保存带审计，不许硬编码存储 key', () => {
    expect(MARKET_FEE_SETTINGS_KEY).toBe('market-fee-settings');
    const src = readFileSync(join(SRC_ROOT, 'routes', 'admin.ts'), 'utf8');
    expect(src).toContain("app.get('/api/admin/market/fees'");
    expect(src).toContain("app.put('/api/admin/market/fees'");
    expect(src).toContain('saveMarketFeeSettings');
    expect(src).toContain("'market.fees.update'");
    expect(src).toContain("from '../services/marketFees.js'");
    expect(src).not.toContain("'market-fee-settings'"); // 必须引常量，不许硬编码
  });

  it('接线：marketFees.ts 按组解析——收藏品 Map、结晶后缀过滤、三组字段都在', () => {
    const src = readFileSync(join(SRC_ROOT, 'services', 'marketFees.ts'), 'utf8');
    expect(src).toContain("import { ALL_WORLD_BOSS_COLLECTIBLES } from '../routes/worldBoss.js'");
    expect(src).toContain("import { INVENTORY_ITEMS } from '../constants.js'");
    expect(src).toContain("endsWith('_gear_crystal')");
    expect(src).toContain('worldBossCollectibleBasisPoints');
    expect(src).toContain('crystalBasisPoints');
    expect(src).toContain('relicGiftBoxBasisPoints');
  });
});

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { collectMasteryMissingByFishId, type MasteryGapTarget } from './masteryGap.js';

// 专精缺口口径守护：交换单「提供鱼里有我的专精目标」必须与专精页 / 背包页同一口径。
// 旧实现把「该图所有未完成目标」都算缺口，会把「已完成但只差一点贡献」或「等待态」的鱼也当成缺口，
// 导致匹配行展示 / 匹配出并不能真正补到专精的鱼。

const RARITIES = ['common', 'uncommon', 'fine', 'rare', 'epic', 'legendary', 'mythic', 'exotic', 'arcane'];

/** 造一张图：每个稀有度按 levelIndex 顺序给若干目标 */
function buildBiome(biomeId: string, perRarity: number, required = 10, rarityList: string[] = RARITIES): MasteryGapTarget[] {
  const out: MasteryGapTarget[] = [];
  for (const rarity of rarityList) {
    for (let lv = 0; lv < perRarity; lv++) {
      out.push({ id: `${biomeId}:${rarity}:${lv}`, biomeId, rarity, levelIndex: lv, fishId: `${biomeId}_${rarity}_${lv}`, requiredQuantity: required });
    }
  }
  return out;
}

describe('collectMasteryMissingByFishId（专精缺口口径）', () => {
  it('只有「下一档」算缺口，缺口 = required − contributed', () => {
    const targets = buildBiome('b_001', 2, 10);
    const progress = [
      // common 第 0 档已完成，第 1 档贡献 4
      { targetId: 'b_001:common:0', completedLevel: 1, contributedQuantity: 10 },
      { targetId: 'b_001:common:1', completedLevel: 0, contributedQuantity: 4 },
      // 其余稀有度：第 0 档贡献 3
      ...RARITIES.filter((r) => r !== 'common').map((r) => ({ targetId: `b_001:${r}:0`, completedLevel: 0, contributedQuantity: 3 })),
    ];
    const missing = collectMasteryMissingByFishId({ targets, progress, unlockedBiomeIds: new Set(['b_001']) });
    // 已完成目标不再算缺口
    expect(missing.has('b_001_common_0')).toBe(false);
    // 下一档：累计 10（已完成）+ 10（下一档）− 4 = 16
    expect(missing.get('b_001_common_1')).toBe(16);
    // 未完成档的其它稀有度：10 − 3 = 7
    expect(missing.get('b_001_mythic_0')).toBe(7);
    // 第二档还没轮到
    expect(missing.has('b_001_mythic_1')).toBe(false);
  });

  it('等待态稀有度不推进下一档（与专精页 MAX_RARITY_LEAD 一致）', () => {
    const targets = buildBiome('b_001', 5, 10);
    // common 已完成 4 级，其它稀有度 0 级 → biomeLevel=0，common 已完成 4 ≥ 0+3 → 等待态
    const progress = [
      ...[0, 1, 2, 3].map((lv) => ({ targetId: `b_001:common:${lv}`, completedLevel: 1, contributedQuantity: 10 })),
      { targetId: 'b_001:common:4', completedLevel: 0, contributedQuantity: 1 },
    ];
    const missing = collectMasteryMissingByFishId({ targets, progress, unlockedBiomeIds: new Set(['b_001']) });
    expect(missing.has('b_001_common_4')).toBe(false);
    // 其它稀有度仍未完成，照常算缺口
    expect(missing.get('b_001_exotic_0')).toBe(10);
  });

  it('未解锁地图的专精目标不算缺口', () => {
    const targets = [...buildBiome('b_001', 1, 10), ...buildBiome('b_002', 1, 10)];
    const missing = collectMasteryMissingByFishId({ targets, progress: [], unlockedBiomeIds: new Set(['b_001']) });
    expect(missing.has('b_001_arcane_0')).toBe(true);
    expect(missing.has('b_002_arcane_0')).toBe(false);
  });
});

describe('交换单匹配接线（源码级守护）', () => {
  const routeSrc = readFileSync(new URL('../routes/market.ts', import.meta.url), 'utf8');
  const gapSrc = readFileSync(new URL('./masteryGap.ts', import.meta.url), 'utf8');

  it('列表的专精缺口走统一口径，不再用「所有未完成目标」的旧实现', () => {
    expect(routeSrc).toContain("import { loadMasteryMissingByFishId, masteryGapOffersByOffer, type MasteryGapOffer } from '../services/masteryGap.js'");
    expect(routeSrc).toContain('await loadMasteryMissingByFishId(player.id)');
    expect(routeSrc).not.toContain('async function incompleteMasteryFishIds');
  });

  it('「能填单」按未锁定鱼判断，锁定鱼不算可交', () => {
    expect(routeSrc).toContain('inv.filter((i: any) => i.quantity > 0 && !i.isLocked)');
  });

  it('能填单 / 提供鱼命中专精缺口 / 指定目标鱼 三个条件是「与」关系', () => {
    const canAt = routeSrc.indexOf("if (q.canFulfill === 'true') {");
    const gapAt = routeSrc.indexOf("if (q.offersMastery === 'true') {");
    const targetAt = routeSrc.indexOf('if (q.targetFishId) {', canAt);
    expect(canAt).toBeGreaterThan(0);
    expect(gapAt).toBeGreaterThan(canAt);
    expect(targetAt).toBeGreaterThan(gapAt);
    // 三处都是收窄 rawRows，而不是重写
    expect(routeSrc.slice(canAt, gapAt)).toContain('rawRows = rawRows.filter(');
    expect(routeSrc.slice(gapAt, targetAt)).toContain('rawRows = rawRows.filter(');
    expect(routeSrc.slice(targetAt, targetAt + 400)).toContain('rawRows = rawRows.filter(');
  });

  it('匹配结果带上该单命中专精缺口的提供鱼（玩家任选其一）', () => {
    expect(routeSrc).toContain('masteryOffers: masteryGapByOffer');
    expect(gapSrc).toContain('export async function masteryGapOffersByOffer');
    expect(gapSrc).toContain("if (item.kind === 'offer' && Number(item.remainingQuantity ?? 0) > 0 && missingByFishId.has(item.fishId))");
  });
});

describe('玩家端交换匹配查询（bundle 守护）', () => {
  const bundle = readFileSync(new URL('../../../web/recovered/assets/index-barter-lock-82627974d0c8.js', import.meta.url), 'utf8');

  it('匹配查询同时要求「能填单」与「提供鱼命中专精缺口」（与关系），并带上目标鱼', () => {
    expect(bundle).toContain('K5({canFulfill:!0,offersMastery:!0,...t?.fishId?{targetFishId:t.fishId}:{}})');
    expect(bundle).not.toContain('K5({canFulfill:!0,offersMastery:!1,');
  });

  it('匹配行按该单命中的专精缺口鱼逐个渲染，不再只认目标鱼', () => {
    expect(bundle).toContain('flatMap(L=>(Array.isArray(L.masteryOffers)&&L.masteryOffers.length?L.masteryOffers:');
    expect(bundle).toContain('专精缺 ');
    expect(bundle).not.toContain('?.remainingQuantity??0," 条"');
  });
});

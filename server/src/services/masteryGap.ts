import { eq, inArray } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { biomeMasteryCounts, MAX_RARITY_LEAD } from './mastery.js';

const MASTERY_RARITIES = ['common', 'uncommon', 'fine', 'rare', 'epic', 'legendary', 'mythic', 'exotic', 'arcane'] as const;

export interface MasteryGapTarget {
  id: string;
  biomeId: string;
  rarity: string;
  levelIndex: number;
  fishId: string;
  requiredQuantity?: number | null;
}

export interface MasteryGapProgress {
  targetId: string;
  completedLevel?: number | null;
  contributedQuantity?: number | null;
}

/** 交换单里命中玩家专精缺口的一种提供鱼。 */
export interface MasteryGapOffer {
  fishId: string;
  missing: number;
  remainingQuantity: number;
  name: string;
  biomeId: string | null;
}

/**
 * 玩家当前「专精缺口」：按稀有度「下一档」口径统计还缺多少条。
 * - 口径与背包页 / 专精页一致：每个已完成目标按 requiredQuantity 累计，再进行中的下一档按 required − contributed 计缺口；
 * - 与专精页一致忽略「等待态」稀有度（已完成级数 ≥ 该图最低档级数 + MAX_RARITY_LEAD 时不推进下一档）；
 * - 只统计 goal>0 的鱼。
 * 交换单匹配、市场/交换可用性判断都应走这里，避免此前「该图所有未完成目标」把已达标 / 等待态目标也算成缺口的错判。
 */
export function collectMasteryMissingByFishId(input: {
  targets: MasteryGapTarget[];
  progress: MasteryGapProgress[];
  unlockedBiomeIds: Set<string>;
}): Map<string, number> {
  const progressMap = new Map(input.progress.map((p) => [p.targetId, p]));
  const out = new Map<string, number>();
  const byBiome = new Map<string, MasteryGapTarget[]>();
  for (const target of input.targets) {
    if (!input.unlockedBiomeIds.has(target.biomeId)) continue;
    const list = byBiome.get(target.biomeId);
    if (list) list.push(target);
    else byBiome.set(target.biomeId, [target]);
  }
  for (const biomeTargets of byBiome.values()) {
    const completedByTargetId = new Map<string, number>();
    for (const target of biomeTargets) {
      completedByTargetId.set(target.id, Math.max(0, Number(progressMap.get(target.id)?.completedLevel ?? 0)));
    }
    const { biomeLevel, completedByRarity } = biomeMasteryCounts(biomeTargets, completedByTargetId);
    for (const rarity of MASTERY_RARITIES) {
      const list = biomeTargets
        .filter((t) => t.rarity === rarity)
        .sort((a, b) => a.levelIndex - b.levelIndex);
      // 已完成目标：每条干的条数按需求上限累计（超额贡献不计入下一档）
      let goal = 0;
      for (const target of list) {
        if ((completedByTargetId.get(target.id) ?? 0) >= 1) {
          goal += Number(target.requiredQuantity ?? 0);
        }
      }
      const active = list.find((t) => (completedByTargetId.get(t.id) ?? 0) < 1);
      if (!active) continue;
      const isWaiting = (completedByRarity.get(rarity) ?? 0) >= biomeLevel + MAX_RARITY_LEAD;
      if (isWaiting) continue;
      const required = Number(active.requiredQuantity ?? 0);
      const contributed = Math.min(required, Math.max(0, Number(progressMap.get(active.id)?.contributedQuantity ?? 0)));
      goal += required;
      const missing = goal - contributed;
      if (missing > 0) out.set(active.fishId, missing);
    }
  }
  return out;
}

/** 从库中读取玩家已解锁地图 + 专精目标 + 进度，计算专精缺口。 */
export async function loadMasteryMissingByFishId(playerId: string): Promise<Map<string, number>> {
  const [biomes, targets, progress] = await Promise.all([
    db.select().from(schema.playerBiomes).where(eq(schema.playerBiomes.playerId, playerId)),
    db.select().from(schema.masteryTargets),
    db.select().from(schema.playerMasteryProgress).where(eq(schema.playerMasteryProgress.playerId, playerId)),
  ]);
  const unlockedBiomeIds = new Set(['b_001', ...biomes.filter((b) => b.isUnlocked).map((b) => b.biomeId)]);
  return collectMasteryMissingByFishId({ targets, progress, unlockedBiomeIds });
}

/**
 * 每张交换单里「提供鱼中属于玩家专精缺口」的明细（玩家任选其一即可补到缺口）。
 * 按缺口从大到小排序，最多保留 5 种；调用方再按「玩家能否交出该单需求鱼」做与条件过滤。
 */
export async function masteryGapOffersByOffer(
  offers: { id: string }[],
  items: { barterOfferId: string; kind: string; fishId: string; remainingQuantity?: number | null }[],
  missingByFishId: Map<string, number>,
): Promise<Map<string, MasteryGapOffer[]>> {
  const out = new Map<string, MasteryGapOffer[]>();
  if (!offers.length || !missingByFishId.size) return out;
  const gapFishIds = new Set<string>();
  for (const item of items) {
    if (item.kind === 'offer' && Number(item.remainingQuantity ?? 0) > 0 && missingByFishId.has(item.fishId)) {
      gapFishIds.add(item.fishId);
    }
  }
  if (!gapFishIds.size) return out;
  const fishRows = await db.select({ id: schema.fish.id, name: schema.fish.name, biomeId: schema.fish.biomeId })
    .from(schema.fish)
    .where(inArray(schema.fish.id, [...gapFishIds]));
  const fishMap = new Map(fishRows.map((f) => [f.id, f]));
  for (const offer of offers) {
    const seen = new Set<string>();
    const list: { fishId: string; missing: number; remainingQuantity: number }[] = [];
    for (const item of items) {
      if (item.barterOfferId !== offer.id || item.kind !== 'offer' || seen.has(item.fishId)) continue;
      const missing = missingByFishId.get(item.fishId);
      const remaining = Number(item.remainingQuantity ?? 0);
      if (!missing || remaining <= 0) continue;
      seen.add(item.fishId);
      list.push({ fishId: item.fishId, missing, remainingQuantity: remaining });
    }
    list.sort((a, b) => b.missing - a.missing);
    const withNames = list.slice(0, 5).map((row) => ({
      ...row,
      name: fishMap.get(row.fishId)?.name ?? row.fishId,
      biomeId: fishMap.get(row.fishId)?.biomeId ?? null,
    }));
    if (withNames.length) out.set(offer.id, withNames);
  }
  return out;
}

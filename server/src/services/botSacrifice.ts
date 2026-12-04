import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { loadBotConfig } from './botConfig.js';
import { loadSacrificeWindowHours, extensionFromRounds, roundWindowBounds, surgeEndsAtForProgress } from './sacrificeWindow.js';
import { ARCANE_SACRIFICE_FISH_POINTS, planFishContribution } from './routeAssistantSacrifice.js';
import { invalidateArcaneSurgeWeatherCache } from './weather.js';
import { serverNow } from './testClock.js';

const ALLOWED_FISH_RARITIES = Object.keys(ARCANE_SACRIFICE_FISH_POINTS);
const ASSET_CHANGED_SENTINEL = 'BOT_SACRIFICE_ASSET_CHANGED';

function chinaDate(d = serverNow()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const china = new Date(d.getTime() + 8 * 3600 * 1000);
  return `${china.getUTCFullYear()}-${p(china.getUTCMonth() + 1)}-${p(china.getUTCDate())}`;
}

/**
 * 人机在窗口内的捐赠时刻（确定性分散）：FNV 哈希 (playerId:roundId) → [0,1)。
 * 捐赠时刻 = 窗口起点 + fraction × 窗口时长。同一人机同一轮次时刻固定，
 * 不同人机均匀散布在整个窗口，使进度平滑增长；无需额外存储。
 */
export function botDonationSlotFraction(playerId: string, roundId: string): number {
  let h = 2166136261;
  const s = `${playerId}:${roundId}`;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}

/** 偏移衰减常数：越大偏移越集中在低位。K=45 时非零分支中位偏移≈1.5%、P(>5%|非零)≈9.4%。 */
export const DONATION_OFFSET_K = 45;
/** 大多数捐赠保持设定倍率：以此概率直接返回 0 偏移（恰好按设定百分比捐赠）。 */
export const DONATION_OFFSET_ZERO_PROBABILITY = 0.8;

/**
 * 捐赠偏移量（百分点）：在基础捐赠倍率之上额外多捐的比例。
 * - 80% 的捐赠偏移为 0，恰好按设定倍率捐赠（大多保持设定值）；
 * - 其余 20% 叠加一个小额偏移：offset = maxOffset · t/(t+K)，t = -ln(1-u) ~ Exp(1)。
 *   t/(t+K) ∈ [0,1) 单调递增、上界 1，故 offset 渐近 maxOffset=(100-rate) 而永不可达。
 * 综合分布下 P(偏移>5%) ≤ 2%（最坏 rate→0 时约 1.87%），超过设定值 5% 的捐赠很少。
 */
export function rollDonationOffsetPercent(ratePercent: number, rng: () => number = Math.random): number {
  const maxOffset = Math.max(0, 100 - Math.max(0, Number.isFinite(ratePercent) ? ratePercent : 0));
  if (maxOffset <= 0) return 0;
  if (rng() < DONATION_OFFSET_ZERO_PROBABILITY) return 0;
  const u = Math.min(1 - 1e-12, Math.max(0, rng()));
  const t = -Math.log(1 - u);
  return maxOffset * (t / (t + DONATION_OFFSET_K));
}

/**
 * 人机捐赠额：大多数恰好捐「资产 × 捐赠倍率%」，少数叠加一个小额随机偏移（>5% 的占比 ≤2%，渐近 100%）。
 * 资产不足以产生最低捐赠额（资产×倍率% 向下取整 ≤0）时返回 0（不捐赠）。
 * 不再试图捐满本轮剩余目标——避免 1% 设定却捐出远超比例（如 104%）的情况；
 * 达标后的溢出由「倍率+偏移」自然产生，幅度很小。
 */
export function planBotDonationAmount(assets: number, ratePercent: number, rng: () => number = Math.random): number {
  if (!Number.isFinite(assets) || assets <= 0 || !Number.isFinite(ratePercent) || ratePercent <= 0) return 0;
  const minimum = Math.floor((assets * ratePercent) / 100);
  if (minimum <= 0) return 0;
  const ratio = Math.min(100, ratePercent + rollDonationOffsetPercent(ratePercent, rng));
  const amount = Math.floor((assets * ratio) / 100);
  return Math.max(minimum, Math.min(Math.floor(assets), amount));
}

export interface BotSacrificeTickResult {
  donatedBots: number;
  contributionValue: number;
  roundCompleted: boolean;
}

interface DonationOutcome {
  stop?: boolean;
  value?: number;
  completed?: boolean;
  roundId?: string;
}

/**
 * 奥术献祭窗口期内，人机按捐赠倍率向当前开放轮次捐赠（每轮每人机只捐一次）：
 * - 捐赠总额 = 资产 × (设定倍率 + 一次性偏移)，偏移分布：80% 为 0、>5% 占比 ≤2%；
 * - 捐赠时刻 = 窗口起点 + 哈希(playerId:roundId) 分散在窗口内，进度平滑增长；
 * - 金币/遗物轮：直接扣减对应资产；鱼获轮：从市场在售挂单中扣减并按稀有度计分；
 * - 资产不够（算不出最低捐赠额）的人机跳过，时刻过后资产补足仍可捐（仍只一次）；
 * - 达标后窗口期内未捐过的人机仍可捐赠（溢出），溢出按百分比延长奥秘涌流；
 * - 奖励由定时任务在窗口结束时统一结算。
 */
export async function runBotSacrificeDonations(botPlayerIds: string[]): Promise<BotSacrificeTickResult> {
  const empty: BotSacrificeTickResult = { donatedBots: 0, contributionValue: 0, roundCompleted: false };
  const cfg = await loadBotConfig();
  if (!cfg.enabled || cfg.donationRatePercent <= 0 || botPlayerIds.length === 0) return empty;

  const now = serverNow();
  const today = chinaDate(now);
  const windowHours = await loadSacrificeWindowHours();

  let donatedBots = 0;
  let contributionValue = 0;
  let roundCompleted = false;

  for (const playerId of botPlayerIds) {
    try {
      const outcome = await db.transaction<DonationOutcome>(async (tx) => {
        const lockedRoundRes = await tx.execute(sql`
          SELECT id, resource_type, target, progress, round_number, completed_at, opens_at
          FROM "arcane_sacrifice_rounds"
          WHERE day_date = ${today} AND status = 'open'
          ORDER BY round_number ASC
          LIMIT 1
          FOR UPDATE
        `);
        const round: any = (lockedRoundRes as any).rows?.[0] ?? (Array.isArray(lockedRoundRes) ? lockedRoundRes[0] : null);
        if (!round) return { stop: true as const };

        // 按轮次校验窗口期（第二轮 14:00 + 第一轮涌流顺延期）
        const todayRounds = await tx.select({
          completedAt: schema.arcaneSacrificeRounds.completedAt,
          effectEndsAt: schema.arcaneSacrificeRounds.effectEndsAt,
        }).from(schema.arcaneSacrificeRounds)
          .where(eq(schema.arcaneSacrificeRounds.dayDate, today))
          .orderBy(schema.arcaneSacrificeRounds.roundNumber);
        const opensAt = round.opens_at ? new Date(round.opens_at) : null;
        const bounds = roundWindowBounds(today, Number(round.round_number), windowHours, extensionFromRounds(todayRounds), opensAt);
        if (now >= bounds.endAt) {
          return { stop: true as const };
        }

        // 每轮只捐一次：本轮已有贡献记录则跳过（排行榜总额 = 资产 × (设定倍率+偏移)）
        const already = await tx.select({ id: schema.arcaneSacrificeContributions.id })
          .from(schema.arcaneSacrificeContributions)
          .where(and(
            eq(schema.arcaneSacrificeContributions.roundId, round.id),
            eq(schema.arcaneSacrificeContributions.playerId, playerId),
          ))
          .limit(1);
        if (already.length) return {};

        // 捐赠时刻在窗口内确定性分散：未到该人机的时刻则等后续 tick
        const slotMs = bounds.startAt.getTime()
          + botDonationSlotFraction(playerId, String(round.id)) * (bounds.endAt.getTime() - bounds.startAt.getTime());
        if (now.getTime() < slotMs) return {};

        let value = 0;
        let inputQuantity = 0;

        if (round.resource_type === 'gold' || round.resource_type === 'relic') {
          const isGold = round.resource_type === 'gold';
          const assetColumn = isGold ? schema.players.gold : schema.players.relics;
          const playerRow = (await tx.select({ assets: assetColumn }).from(schema.players).where(eq(schema.players.id, playerId)))[0];
          const amount = planBotDonationAmount(Number(playerRow?.assets ?? 0), cfg.donationRatePercent);
          if (amount <= 0) return {};
          const deducted = isGold
            ? await tx.update(schema.players)
              .set({ gold: sql`${schema.players.gold} - ${amount}` })
              .where(and(eq(schema.players.id, playerId), sql`${schema.players.gold} >= ${amount}`))
              .returning({ id: schema.players.id })
            : await tx.update(schema.players)
              .set({ relics: sql`${schema.players.relics} - ${amount}` })
              .where(and(eq(schema.players.id, playerId), sql`${schema.players.relics} >= ${amount}`))
              .returning({ id: schema.players.id });
          if (!deducted.length) return {};
          value = amount;
          inputQuantity = amount;
        } else if (round.resource_type === 'fish') {
          // 人机钓获的鱼立即挂单出售，因此其鱼资产 = 活跃卖单剩余数量
          const orders = await tx.select({
            orderId: schema.marketOrders.id,
            fishId: schema.marketOrders.fishId,
            rarity: schema.fish.rarity,
            remaining: schema.marketOrders.remainingQuantity,
            createdAt: schema.marketOrders.createdAt,
          })
            .from(schema.marketOrders)
            .innerJoin(schema.fish, eq(schema.fish.id, schema.marketOrders.fishId))
            .where(and(
              eq(schema.marketOrders.ownerId, playerId),
              eq(schema.marketOrders.assetType, 'fish'),
              eq(schema.marketOrders.side, 'sell'),
              eq(schema.marketOrders.status, 'active'),
              inArray(schema.fish.rarity, ALLOWED_FISH_RARITIES),
            ));
          const inventoryByRarity: Record<string, number> = {};
          let assetPoints = 0;
          for (const o of orders) {
            const qty = Math.max(0, Number(o.remaining ?? 0));
            if (qty <= 0) continue;
            inventoryByRarity[o.rarity] = (inventoryByRarity[o.rarity] ?? 0) + qty;
            assetPoints += qty * (ARCANE_SACRIFICE_FISH_POINTS[o.rarity as keyof typeof ARCANE_SACRIFICE_FISH_POINTS] ?? 0);
          }
          const minimum = Math.floor((assetPoints * cfg.donationRatePercent) / 100);
          if (minimum <= 0) return {};
          const ratio = Math.min(100, cfg.donationRatePercent + rollDonationOffsetPercent(cfg.donationRatePercent));
          const desired = Math.max(minimum, Math.min(assetPoints, Math.floor((assetPoints * ratio) / 100)));
          const plan = planFishContribution({
            needed: desired,
            maximumContribution: desired,
            allowedRarities: ALLOWED_FISH_RARITIES,
            inventoryByRarity,
          });
          if (!plan) return {};

          for (const step of plan.steps) {
            let toTake = step.quantity;
            const rarityOrders = orders
              .filter((o) => o.rarity === step.rarity && Number(o.remaining ?? 0) > 0)
              .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
            for (const o of rarityOrders) {
              if (toTake <= 0) break;
              const take = Math.min(toTake, Number(o.remaining));
              if (take <= 0) continue;
              await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'market:fish:' + o.fishId})::bigint)`);
              const updated = await tx.update(schema.marketOrders)
                .set({
                  remainingQuantity: sql`${schema.marketOrders.remainingQuantity} - ${take}`,
                  initialQuantity: sql`${schema.marketOrders.initialQuantity} - ${take}`,
                  updatedAt: new Date(),
                })
                .where(and(eq(schema.marketOrders.id, o.orderId), sql`${schema.marketOrders.remainingQuantity} >= ${take}`))
                .returning({ remaining: schema.marketOrders.remainingQuantity });
              if (!updated.length) continue;
              if (Number(updated[0].remaining) <= 0) {
                await tx.update(schema.marketOrders)
                  .set({ status: 'cancelled', cancelledAt: new Date() })
                  .where(eq(schema.marketOrders.id, o.orderId));
              }
              toTake -= take;
            }
            if (toTake > 0) {
              // 挂单被并发成交导致资产不足：回滚本次捐赠，下轮再试
              throw new Error(ASSET_CHANGED_SENTINEL);
            }
          }
          value = plan.contributionValue;
          inputQuantity = plan.steps.reduce((sum, s) => sum + s.quantity, 0);
        } else {
          return { stop: true as const };
        }

        if (value <= 0) return {};

        await tx.insert(schema.arcaneSacrificeContributions).values({
          roundId: round.id,
          playerId,
          resourceType: round.resource_type,
          amount: value,
          inputQuantity,
          idempotencyKey: null,
        });

        const [updatedRound] = await tx.update(schema.arcaneSacrificeRounds)
          .set({ progress: sql`${schema.arcaneSacrificeRounds.progress} + ${value}` })
          .where(eq(schema.arcaneSacrificeRounds.id, round.id))
          .returning();

        let completed = false;
        if (updatedRound && Number(updatedRound.progress) >= Number(updatedRound.target)) {
          completed = true;
          // 达标立即触发涌流；保持 open 供窗口期内溢出捐赠，溢出按百分比延长涌流
          const completedAt = updatedRound.completedAt ?? serverNow();
          await tx.update(schema.arcaneSacrificeRounds).set({
            completedAt,
            effectEndsAt: surgeEndsAtForProgress(completedAt, Number(updatedRound.target), Number(updatedRound.progress)),
          }).where(eq(schema.arcaneSacrificeRounds.id, round.id));
        }
        return { value, completed, roundId: round.id as string };
      });

      if (!outcome || outcome.stop) break;
      if (outcome.value) {
        donatedBots += 1;
        contributionValue += outcome.value;
      }
      if (outcome.completed) {
        invalidateArcaneSurgeWeatherCache();
        roundCompleted = true;
      }
    } catch (err: any) {
      if (String(err?.message ?? err) === ASSET_CHANGED_SENTINEL) continue;
      console.error('[bot] sacrifice donation error for', playerId, err);
    }
  }

  return { donatedBots, contributionValue, roundCompleted };
}
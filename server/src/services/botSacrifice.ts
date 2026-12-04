import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { loadBotConfig } from './botConfig.js';
import { loadSacrificeWindowHours, extensionFromRounds, roundWindowExpired, surgeEndsAtForProgress } from './sacrificeWindow.js';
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
 * 人机捐赠额：尽可能捐满本轮剩余目标（最多捐出全部资产），
 * 但最低不少于「资产 × 捐赠倍率%」；资产不足以产生最低捐赠额时返回 0（不捐赠）。
 */
export function planBotDonationAmount(assets: number, ratePercent: number, roundRemaining: number): number {
  if (!Number.isFinite(assets) || assets <= 0 || !Number.isFinite(ratePercent) || ratePercent <= 0) return 0;
  const minimum = Math.floor((assets * ratePercent) / 100);
  if (minimum <= 0) return 0;
  const desired = Math.min(assets, Math.max(minimum, Math.max(0, Number.isFinite(roundRemaining) ? roundRemaining : 0)));
  return Math.floor(desired);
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
 * 奥术献祭窗口期内，人机按捐赠倍率向当前开放轮次捐赠：
 * - 金币/遗物轮：直接扣减对应资产；
 * - 鱼获轮：人机的鱼资产即市场在售挂单（钓获后立即挂单），从挂单中扣减并按稀有度计分。
 * 资产不够（算不出最低捐赠额）的人机跳过。达标后窗口期内继续按最低倍率溢出捐赠，
 * 溢出按百分比延长奥秘涌流；奖励由定时任务在窗口结束时统一结算。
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
        if (roundWindowExpired(now, today, Number(round.round_number), windowHours, extensionFromRounds(todayRounds), round.opens_at ? new Date(round.opens_at) : null)) {
          return { stop: true as const };
        }
        const remaining = Number(round.target) - Number(round.progress);

        let value = 0;
        let inputQuantity = 0;

        if (round.resource_type === 'gold' || round.resource_type === 'relic') {
          const isGold = round.resource_type === 'gold';
          const assetColumn = isGold ? schema.players.gold : schema.players.relics;
          const playerRow = (await tx.select({ assets: assetColumn }).from(schema.players).where(eq(schema.players.id, playerId)))[0];
          const amount = planBotDonationAmount(Number(playerRow?.assets ?? 0), cfg.donationRatePercent, remaining);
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
          const desired = Math.min(assetPoints, Math.max(minimum, remaining));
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
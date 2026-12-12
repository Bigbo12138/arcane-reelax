import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { realMasteryFromProgress, PURSUIT_CHUNK_CAP, PURSUIT_BOTS_PER_TICK, BOT_MAX_BUY_ORDERS, BOT_MAX_BARTER_ORDERS, BOT_BARTER_SURPLUS_MIN, isPursuitCoolingDown, startPursuitCooldown, PURSUIT_SKIP_PROBABILITY, PURSUIT_COOLDOWN_MIN_MS, PURSUIT_COOLDOWN_MAX_MS, PURSUIT_NEEDS_PER_BOT, BARTER_BIOME_SPAN, BARTER_RARITIES, BOT_BARTER_MAX_OFFER_TYPES, NEED_PRIORITY_RARITIES, pursueNeededFishIds, selectPursuitWindow } from './botMastery.js';
import { getBotFishListingUnitPriceAnchored, MAX_BOT_ORDER_QUANTITY } from './botFishMarket.js';

// 人机专精目标行为守护：
// 1) 纯函数口径（真实专精重算 / 仿真人定价）
// 2) 接线守护（tick 调用 / 留鱼 / 基线播种 / 售卖人性化），防止「定义了没调用」。

describe('realMasteryFromProgress（真实专精重算，与 contributeMastery 同口径）', () => {
  const targets = [
    { id: 'b1_common_lv0', biomeId: 'b1', rarity: 'common', levelIndex: 0, xpBonusBasisPointsPerLevel: 50, directGoldBonusBasisPointsPerLevel: 50 },
    { id: 'b1_common_lv1', biomeId: 'b1', rarity: 'common', levelIndex: 1, xpBonusBasisPointsPerLevel: 50, directGoldBonusBasisPointsPerLevel: 50 },
    { id: 'b1_mythic_lv0', biomeId: 'b1', rarity: 'mythic', levelIndex: 0, xpBonusBasisPointsPerLevel: 100, directGoldBonusBasisPointsPerLevel: 100 },
  ];
  it('地图等级=9档完成数最小值，加成=已完成目标之和', () => {
    const completed = new Map([['b1_common_lv0', 1], ['b1_common_lv1', 1], ['b1_mythic_lv0', 1]]);
    const r = realMasteryFromProgress(targets as any, completed);
    expect(r.masteryLevel).toBe(0); // 其余 7 档未完成 → 最小值 0
    expect(r.xpBonusBasisPoints).toBe(200);
    expect(r.directGoldBonusBasisPoints).toBe(200);
  });
  it('无进度全 0', () => {
    const r = realMasteryFromProgress(targets as any, new Map());
    expect(r).toEqual({ masteryLevel: 0, xpBonusBasisPoints: 0, directGoldBonusBasisPoints: 0 });
  });
});

describe('getBotFishListingUnitPriceAnchored（仿真人定价：锚定近期成交 ±8% 抖动）', () => {
  const fish = { rarity: 'rare', sellPrice: 100 };
  it('有近期成交均价时以均价为锚，不直接用基础售价', () => {
    const p = getBotFishListingUnitPriceAnchored(fish, 500, 1, () => 0.5);
    expect(p).toBe(500); // jitter=1.0
  });
  it('样本不足回退 基础售价×稀有度倍率', () => {
    const p = getBotFishListingUnitPriceAnchored(fish, null, 1, () => 0.5);
    expect(p).toBe(190); // 100 × 1.9(rare)
  });
  it('抖动范围 ±8%，配置倍率生效', () => {
    const lo = getBotFishListingUnitPriceAnchored(fish, 1000, 1, () => 0);
    const hi = getBotFishListingUnitPriceAnchored(fish, 1000, 1, () => 1);
    expect(lo).toBe(920);
    expect(hi).toBe(1080);
    expect(getBotFishListingUnitPriceAnchored(fish, 1000, 2, () => 0.5)).toBe(2000);
  });
  it('有玩家卖单时围绕玩家最低要价竞争（不系统性压价）', () => {
    // 近期均价 100，但玩家最低要价 1000 → 锚点取 1000×0.92=920
    const p = getBotFishListingUnitPriceAnchored(fish, 100, 1, () => 0.5, 1000, null);
    expect(p).toBe(920);
    // 抖动可高于玩家要价（920×1.08=993.6→994 仍低于 1000；rng=1 时 994）
    const hi = getBotFishListingUnitPriceAnchored(fish, 100, 1, () => 1, 1000, null);
    expect(hi).toBeGreaterThan(920);
  });
  it('奇异/奥秘卖价绝不低于官方回收价（杜绝买人机鱼→卖官方套利）', () => {
    const arcane = { rarity: 'arcane', sellPrice: 1000 }; // 回收价 3000
    // 即使近期均价很低、抖动最低、配置倍率压价，也被回收价兜底
    expect(getBotFishListingUnitPriceAnchored(arcane, 100, 0.1, () => 0, null, 3000)).toBe(3000);
    expect(getBotFishListingUnitPriceAnchored(arcane, null, 1, () => 0, null, 3000)).toBe(3000);
  });
});

describe('行为常量（负载与仿真人约束）', () => {
  it('每 tick 处理人机数受限，购买/交换单有上限，数量分档', () => {
    expect(PURSUIT_BOTS_PER_TICK).toBeLessThanOrEqual(12);
    expect(BOT_MAX_BUY_ORDERS).toBeLessThanOrEqual(10);
    expect(BOT_MAX_BARTER_ORDERS).toBeLessThanOrEqual(5);
    expect(PURSUIT_CHUNK_CAP.common).toBeGreaterThan(PURSUIT_CHUNK_CAP.arcane);
    expect(MAX_BOT_ORDER_QUANTITY).toBeLessThanOrEqual(1000);
    expect(BOT_BARTER_SURPLUS_MIN).toBe(1); // 交换单富余门槛=1 条，保持低出现门槛
  });
  it('犹豫参数合理：跳过概率 (0,1)，冷却 5~25 分钟', () => {
    expect(PURSUIT_SKIP_PROBABILITY).toBeGreaterThan(0);
    expect(PURSUIT_SKIP_PROBABILITY).toBeLessThan(1);
    expect(PURSUIT_COOLDOWN_MIN_MS).toBe(5 * 60_000);
    expect(PURSUIT_COOLDOWN_MAX_MS).toBe(25 * 60_000);
  });
  it('并行专精：每 tick 多条需求但有上限；交换单地图跨度 ±3；挂单档位为神话/奇异/奥秘', () => {
    expect(PURSUIT_NEEDS_PER_BOT).toBeGreaterThan(1);
    expect(PURSUIT_NEEDS_PER_BOT).toBeLessThanOrEqual(5);
    expect(BARTER_BIOME_SPAN).toBe(3);
    expect(BARTER_RARITIES).toEqual(['mythic', 'exotic', 'arcane']);
  });
});

describe('pursueNeededFishIds（专精鱼集合）', () => {
  it('取需求表所有鱼种；空表为空集', () => {
    expect([...pursueNeededFishIds(new Map([['f1', 3], ['f2', 1]]))].sort()).toEqual(['f1', 'f2']);
    expect(pursueNeededFishIds(undefined).size).toBe(0);
    expect(pursueNeededFishIds(new Map()).size).toBe(0);
  });
});

describe('selectPursuitWindow（每档独立的 3 条窗口期）', () => {
  const need = (rarity: string, biomeId: string) => ({ biomeId, rarity, targetId: `${biomeId}_${rarity}`, fishId: `f_${biomeId}_${rarity}`, remaining: 5 });
  const seq = (values: number[]) => { let i = 0; return () => values[i++ % values.length]!; };

  it('低档不会挤出高档：9 档都有需求时，每档都拿到 3 条名额（共 27 条）', () => {
    const needs = ['common', 'uncommon', 'fine', 'rare', 'epic', 'legendary', 'mythic', 'exotic', 'arcane']
      .flatMap((r) => [need(r, 'b_001'), need(r, 'b_002'), need(r, 'b_003'), need(r, 'b_004')]);
    expect(needs.length).toBe(36);
    const picked = selectPursuitWindow(needs, seq([0.1, 0.5, 0.9]));
    expect(picked.length).toBe(9 * PURSUIT_NEEDS_PER_BOT);
    const counts = new Map<string, number>();
    for (const n of picked) counts.set(n.rarity, (counts.get(n.rarity) ?? 0) + 1);
    for (const r of ['common', 'mythic', 'exotic', 'arcane']) expect(counts.get(r)).toBe(PURSUIT_NEEDS_PER_BOT);
  });

  it('同档多地图 shuffled：不同随机序列选出不同的地图（名额不会固定在 orderIndex 靠前的地图）', () => {
    const needs = ['b_001', 'b_002', 'b_003', 'b_004', 'b_005'].map((b) => need('mythic', b));
    const biased = () => 0.999; // 洗牌退化为保持原序
    const first = selectPursuitWindow(needs, biased).map((n) => n.biomeId);
    expect(first).toEqual(['b_001', 'b_002', 'b_003']);
    const mixed = selectPursuitWindow(needs, seq([0.9, 0.1, 0.7, 0.3])).map((n) => n.biomeId);
    expect(mixed.length).toBe(PURSUIT_NEEDS_PER_BOT);
    expect(new Set(mixed)).not.toEqual(new Set(first)); // 名额未固定在同一批地图上
  });

  it('只保留有需求的档，且输出按稀有度由高到低', () => {
    const needs = [need('common', 'b_001'), need('arcane', 'b_001'), need('mythic', 'b_002')];
    const picked = selectPursuitWindow(needs, seq([0.5]));
    expect(picked.map((n) => n.rarity)).toEqual(['arcane', 'mythic', 'common']);
  });
});

describe('仿真人犹豫冷却（纯内存，无定时任务）', () => {
  it('未出手不冷却；出手后冷却期内拒绝行动，到期自动解除', () => {
    const id = 'test-bot-cooldown';
    const t0 = 1_000_000_000_000;
    expect(isPursuitCoolingDown(id, t0)).toBe(false);
    startPursuitCooldown(id, () => 0.5, t0); // 冷却 15 分钟
    expect(isPursuitCoolingDown(id, t0 + 60_000)).toBe(true);
    expect(isPursuitCoolingDown(id, t0 + 14 * 60_000)).toBe(true);
    expect(isPursuitCoolingDown(id, t0 + 15 * 60_000)).toBe(false);
    expect(isPursuitCoolingDown(id, t0 + 16 * 60_000)).toBe(false);
  });
  it('冷却时长随机（rng 决定落在 5~25 分钟区间）', () => {
    const id = 'test-bot-cooldown-range';
    const t0 = 2_000_000_000_000;
    startPursuitCooldown(id, () => 0, t0);
    expect(isPursuitCoolingDown(id, t0 + PURSUIT_COOLDOWN_MIN_MS - 1)).toBe(true);
    expect(isPursuitCoolingDown(id, t0 + PURSUIT_COOLDOWN_MIN_MS)).toBe(false);
    startPursuitCooldown(id, () => 1, t0);
    expect(isPursuitCoolingDown(id, t0 + PURSUIT_COOLDOWN_MAX_MS - 1)).toBe(true);
    expect(isPursuitCoolingDown(id, t0 + PURSUIT_COOLDOWN_MAX_MS)).toBe(false);
  });
});

describe('接线守护（源码级，防「定义了没调用」）', () => {
  const bots = readFileSync(new URL('./botSimulation.ts', import.meta.url), 'utf8');
  const market = readFileSync(new URL('./botFishMarket.ts', import.meta.url), 'utf8');
  const mastery = readFileSync(new URL('./botMastery.ts', import.meta.url), 'utf8');
  const progression = readFileSync(new URL('../routes/progression.ts', import.meta.url), 'utf8');

  it('bot tick 调用专精追求（与捐赠/碎片商店并列）', () => {
    expect(bots).toContain('await runBotMasteryPursuit(botIds)');
  });
  it('抽选排除冷却期 bot，被抽中随机跳过，出手后进入冷却', () => {
    expect(mastery).toContain('botPlayerIds.filter((id) => !isPursuitCoolingDown(id))');
    expect(mastery).toContain('if (rng() < PURSUIT_SKIP_PROBABILITY) continue');
    expect((mastery.match(/startPursuitCooldown\(playerId, rng\)/g) ?? []).length).toBe(2);
  });
  it('钓鱼 tick 保留专精所需鱼，其余挂卖', () => {
    expect(bots).toContain('(await loadBotMasteryNeeds(batchIds)).needs');
    expect(bots).toContain('const retained = Math.min(qty, masteryNeeds.get(info.playerId)?.get(fishId) ?? 0)');
    expect(bots).toContain('const toList = qty - retained');
    expect(bots).toContain('quantity: sql`${schema.playerInventoryFish.quantity} + ${retained}`');
  });
  it('当前地图专精：无进度先播种基线，有进度按真实重算（不再合成覆盖）', () => {
    expect(bots).toContain('await seedBotMasteryBaseline(p.id, b.id, masteryLevel)');
    expect(bots).toContain('realMasteryFromProgress(bt, completed)');
    expect(bots).toContain('if (b.id === p.currentBiomeId)');
  });
  it('contributeMastery 已导出供人机复用', () => {
    expect(progression).toContain('export async function contributeMastery');
  });
  it('专精追求覆盖四种获取行为：市场买鱼/接交换单/挂交换单/挂求购单', () => {
    expect(mastery).toContain('buyNeededFishFromMarket');
    expect(mastery).toContain('fillBarterForNeed');
    expect(mastery).toContain('postBarterOrder');
    expect(mastery).toContain('postBuyOrder');
    expect(mastery).toContain('contributeMastery(playerId, need.targetId');
  });
  it('挂交换单的富余判定走 BOT_BARTER_SURPLUS_MIN 常量（防回退到硬编码高门槛）', () => {
    expect(mastery).toContain('Number(i.quantity ?? 0) >= BOT_BARTER_SURPLUS_MIN');
    expect(mastery).not.toContain('Math.min(need, 10)'); // 旧硬编码门槛禁止回归
  });
  it('专精并行推进：所有已解锁地图 × 所有档位同时取下一个未完成目标（不再按瓶颈档排队）', () => {
    // 需求装载按地图 → 档位双层循环，每个档位各取自己的 levelIndex，不再有 MAX_RARITY_LEAD 排队门槛
    expect(mastery).toContain('for (const biomeId of ordered)');
    expect(mastery).toContain('const levelIndex = completedByRarity.get(rarity) ?? 0');
    expect(mastery).toContain('for (const rarity of MASTERY_RARITIES)');
    expect(mastery).not.toContain('MAX_RARITY_LEAD');
    // 解锁地图按 orderIndex 由近及远（当前地图优先）
    expect(mastery).toContain('function orderUnlockedBiomes');
    expect(mastery).toContain('eq(schema.playerBiomes.isUnlocked, true)');
  });
  it('需求按稀有度由高到低处理：高档需求不会被低档需求在每 tick 配额里挤掉', () => {
    // 0.30.9 线上实测：队列按 MASTERY_RARITIES 正序排，前 3 条全是 common/uncommon/fine，
    // mythic/exotic/arcane 永远轮不到 → 交换单代码路径一次都没执行。必须高档优先。
    expect(NEED_PRIORITY_RARITIES[0]).toBe('arcane');
    expect(NEED_PRIORITY_RARITIES[NEED_PRIORITY_RARITIES.length - 1]).toBe('common');
    expect(NEED_PRIORITY_RARITIES.slice(0, 3)).toEqual(['arcane', 'exotic', 'mythic']);
    // 需求装载必须走 selectPursuitWindow（每档独立 shuffle + 截断）
    expect(mastery).toContain('const orderedNeeds = selectPursuitWindow(allNeeds, rng)');
    expect(mastery).not.toContain('orderedNeeds.push({ biomeId, rarity, targetId: target.id');
  });
  it('接交换单不限地图/档位：只要单里有专精鱼就接，付出「对方请求、人机持有、非专精」的鱼', () => {
    expect(mastery).toContain("const reqItem = items.find((i) => i.kind === 'request' && (heldByFish.get(i.fishId) ?? 0) > 0 && !pursue.has(i.fishId))");
    expect(mastery).toContain('const pursue = new Set([...pursueNeeded].filter((id) => id !== needFishId))');
    // 传给接单/P0 的「专精鱼集合」来自需求表，而不是只认当前地图
    expect(mastery).toContain('const pursueNeeded = pursueNeededFishIds(needMap)');
    expect(mastery).toContain('() => fillBarterForNeed(playerId, need.fishId, need.rarity, remaining, pursueNeeded)');
  });
  it('挂交换单：仅神话/奇异/奥秘，付出鱼跨度 ±BARTER_BIOME_SPAN 内的任意地图库存', () => {
    expect(mastery).toContain('if (!(BARTER_RARITIES as readonly string[]).includes(needRarity)) return false;');
    expect(mastery).toContain('const ordered = await unlockedBiomesOrdered(playerId, center)');
    expect(mastery).toContain('ordered.filter((id, idx) => Math.abs(idx - centerOrder) <= BARTER_BIOME_SPAN)');
    // 付出鱼必须是同档位且非专精鱼（不能把要凑的专精鱼挂出去）
    expect(mastery).toContain('db.select({ id: schema.fish.id, biomeId: schema.fish.biomeId, rarity: schema.fish.rarity })');
    expect(mastery).toContain('.filter((i) => metaByFish.has(i.fishId) && Number(i.quantity ?? 0) >= BOT_BARTER_SURPLUS_MIN && !pursue.has(i.fishId))');
    expect(mastery).toContain('() => postBarterOrder(playerId, need.fishId, need.rarity, remaining, pursueNeeded)');
  });
  it('人机交换单一对多：需求 1 种、可换取多种（有富余就多挂，上限 BOT_BARTER_MAX_OFFER_TYPES）', () => {
    expect(BOT_BARTER_MAX_OFFER_TYPES).toBe(5);
    // 候选排序：地图由近及远 → 同图持有量从多到少，截断到上限
    expect(mastery).toContain('.sort((a, b) => a.idx - b.idx || b.qty - a.qty)');
    expect(mastery).toContain('.slice(0, BOT_BARTER_MAX_OFFER_TYPES)');
    expect(mastery).toContain('if (!candidates.length) return false;');
    // 需求只写 1 条，可换取把全部候选（≥1 条）写入同一张单
    expect(mastery).toContain("...candidates.map((c) => ({ barterOfferId: created.id, kind: 'offer'");
    expect(mastery).toContain('const requestQty = Math.min(need, Math.max(...candidates.map((c) => c.qty)), chunk)');
    // 每种付出鱼都要按各自数量扣减（不再只扣一条）
    expect((mastery.match(/quantity} - \$\{c\.qty\}/g) ?? []).length).toBe(1);
    // 旧的一对一单条写出逻辑禁止回归
    expect(mastery).not.toContain("kind: 'offer', fishId: surplus.fishId");
  });
  it('每台人机每 tick 多条需求但受限，冷却每台只进一次', () => {
    // 每档独立窗口：各稀有度各自最多 PURSUIT_NEEDS_PER_BOT 条，互不挤占
    expect(mastery).toContain('const used = handledByRarity.get(need.rarity) ?? 0');
    expect(mastery).toContain('if (used >= PURSUIT_NEEDS_PER_BOT) continue');
    expect(mastery).toContain('handledByRarity.set(need.rarity, used + 1)');
    expect(mastery).toContain('if (!cooled) { acted++; startPursuitCooldown(playerId, rng); cooled = true; }');
    expect(mastery).toContain('if (succeeded && !cooled) { acted++; startPursuitCooldown(playerId, rng); cooled = true; }');
    // 不再只认当前地图的专精目标（旧逻辑漏掉其它已解锁地图的需求）
    expect(mastery).not.toContain('biomeTargets.find((t) => t.fishId === fishId && t.biomeId === player.currentBiomeId)');
  });
  it('售卖人性化：锚定价（玩家要价+回收兜底）+ 单量上限 + 挂单数上限 + 溢出留包', () => {
    expect(market).toContain('getBotFishListingUnitPriceAnchored(fish, recentAvg, pickMarketSellMultiplier(botCfg), Math.random, playerAsk, buybackFloor)');
    expect(market).toContain('const playerAsk = await cheapestPlayerAsk(fishId)');
    expect(market).toContain('const buybackFloor = getOfficialFishBuybackPrice(fish)');
    expect(market).toContain('Math.min(quantity, MAX_BOT_ORDER_QUANTITY)');
    // 挂单上限改为「事务内持锁 + 本 tick 计数」双重裁决（旧的事务外 activeOrderCount 检查已移除）
    expect(market).toContain('canListAnotherBotOrder({');
    expect(market).toContain('tickOrdersBySeller.get(sellerId)');
    expect(market).not.toContain('activeOrderCount < MARKET_CONFIG.maxActiveOrdersPerPlayer');
    expect(market).toContain('retainFishInInventory(sellerId, fishId, retained)');
  });
  it('同鱼种宽松合并：附近价（±1 或 0.5%）且未满量的人机单直接加量，不再拆成数百条单', () => {
    expect(market).toContain('export function pricesMergeable');
    expect(market).toContain('pricesMergeable(finalUnitPrice, Number(r.limitUnitPrice))');
    expect(market).toContain('const maxPerFish = MARKET_CONFIG.maxActiveOrdersPerFishPerBot ?? 3');
  });
  it('盘口不变量：人机卖价钳到最高人机求购+1，人机求购价钳到最低人机卖价−1（均持锁复核）', () => {
    // 卖侧：listBotCaughtFishOnMarket 持锁查现存最高人机求购并抬价，合并查找与插入都用钳后价
    expect(market).toContain("hashtext(${'market:fish:' + fishId})");
    expect(market).toContain('const finalUnitPrice = clampBotSellPriceAboveBotBids(unitPrice, botBids.length ? Number(botBids[0].price) : null)');
    // 合并与插入都用钳后价（合并判定改为 pricesMergeable(finalUnitPrice, ...)，插入仍写 finalUnitPrice）
    expect(market).toContain('limitUnitPrice: finalUnitPrice');
    // 买侧：postBuyOrder 持锁查现存最低人机卖价并压价，无处可压则放弃本次挂求购
    expect(mastery).toContain("import { clampBotBuyPriceBelowBotAsks, getBotFishListingMultiplier } from './botFishMarket.js'");
    expect(mastery).toContain('const unitPrice = clampBotBuyPriceBelowBotAsks(basePrice, botAsks.length ? Number(botAsks[0].price) : null)');
    expect(mastery).toContain("if (unitPrice === null) throw new Error('BOT_BUY_PRICE_CLAMPED')");
  });
  it('买鱼/接单镜像玩家不变量：行锁/余额守卫/条件扣减/成交记录', () => {
    expect(mastery).toContain(".for('update')");
    expect(mastery).toContain('pg_advisory_xact_lock');
    expect(mastery).toContain('schema.marketTrades');
    expect(mastery).toContain('schema.barterTrades');
    expect(mastery).toContain('${schema.players.gold} >= ${total}');
  });
  it('人机只与真人交易：买鱼/接交换单排除人机对手方，撮合禁止 bot×bot', () => {
    expect(mastery).toContain('async function botOwnerSet');
    expect(mastery).toContain('const playerSells = sells.filter((o) => !botOwners.has(o.ownerId))');
    expect(mastery).toContain('const playerOffers = offers.filter((o) => !botOwners.has(o.ownerId))');
    const marketSrc = readFileSync(new URL('../routes/market.ts', import.meta.url), 'utf8');
    expect(marketSrc).toContain('!(botOwners.has(b.ownerId) && botOwners.has(candidate.ownerId))');
  });
});
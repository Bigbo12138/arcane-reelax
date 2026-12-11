// 一次性清理：人机鱼市场卖单堆积（手动执行，非常驻、不进任何 tick）
//
// 规则（用户 2026-12-11 定）：
//   1) 每个人机：只保留「最新 50 张」活跃鱼卖单（按 created_at 倒序），其余关单
//   2) 每个 (人机, 鱼种)：在这 50 张里再只保留 3 张，其余关单
//   3) 被关的单一律「退回人机背包」(player_inventory_fish 加量)，不销毁资产
//   4) 真人订单绝不触碰；只处理 asset_type='fish' AND side='sell' AND status='active'
//
// 首次上线那批「300+ 段巨墙单」的溢出量也一起退回背包（不丢鱼）。
//
// 用法：
//   DATABASE_URL=... node scripts/cleanup-bot-fish-orders.cjs           # 预演（默认，只读统计，不写库）
//   DATABASE_URL=... node scripts/cleanup-bot-fish-orders.cjs --apply   # 真正执行
//   DATABASE_URL=... node scripts/cleanup-bot-fish-orders.cjs --apply --chunk=5000
//
// 退出码：0 成功；1 参数/连接错误；2 校验失败（退仓总量与关单量对不上）
const path = require('node:path');
let pg;
try {
  pg = require('pg');
} catch {
  pg = require(path.join(__dirname, '..', 'node_modules', 'pg'));
}

const url = process.env.DATABASE_URL || process.argv.find((a) => a.startsWith('postgres'));
if (!url) {
  console.error('缺少 DATABASE_URL');
  process.exit(1);
}
const APPLY = process.argv.includes('--apply');
const chunkArg = process.argv.find((a) => a.startsWith('--chunk='));
const CHUNK = Math.max(100, Number(chunkArg ? chunkArg.split('=')[1] : 2000) || 2000);

const BOT = `LOWER(a.email) LIKE '%@bot.reelax.local'`;
const KEEP_PER_BOT = 50;
const KEEP_PER_FISH = 3;

/** 选中要关闭的单：人机鱼卖单里，按 rank 排掉保留位。 */
const SELECT_CLOSABLE = `
  WITH bot_sells AS (
    SELECT o.id, o.owner_id, o.fish_id, o.remaining_quantity, o.initial_quantity,
           ROW_NUMBER() OVER (PARTITION BY o.owner_id ORDER BY o.created_at DESC, o.id DESC) AS rn_bot,
           ROW_NUMBER() OVER (PARTITION BY o.owner_id, o.fish_id ORDER BY o.created_at DESC, o.id DESC) AS rn_fish
    FROM market_orders o
    JOIN players p ON p.id = o.owner_id
    JOIN accounts a ON a.id = p.account_id
    WHERE o.asset_type = 'fish' AND o.side = 'sell' AND o.status = 'active'
      AND o.remaining_quantity > 0 AND ${BOT}
  )
  SELECT id, owner_id, fish_id, remaining_quantity, initial_quantity, rn_bot, rn_fish
  FROM bot_sells
  WHERE rn_bot > ${KEEP_PER_BOT} OR rn_fish > ${KEEP_PER_FISH}
  ORDER BY owner_id, rn_bot DESC
`;

async function main() {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const before = await client.query(`
      SELECT COUNT(*)::int AS active_orders, COALESCE(SUM(o.remaining_quantity),0)::bigint AS fish_qty
      FROM market_orders o
      JOIN players p ON p.id = o.owner_id JOIN accounts a ON a.id = p.account_id
      WHERE o.asset_type='fish' AND o.side='sell' AND o.status='active' AND o.remaining_quantity>0 AND ${BOT}
    `);
    console.log('[before] 人机活跃鱼卖单 =', before.rows[0].active_orders, ' 在架鱼总尾数 =', String(before.rows[0].fish_qty));

    const plan = await client.query(SELECT_CLOSABLE);
    const rows = plan.rows;
    const refundTotal = rows.reduce((s, r) => s + Number(r.remaining_quantity), 0);
    const wallRefund = rows
      .filter((r) => Number(r.remaining_quantity) > 300)
      .reduce((s, r) => s + (Number(r.remaining_quantity) - 300), 0);
    console.log('[plan] 待关闭单数 =', rows.length, ' 退回背包鱼尾数 =', refundTotal,
      ' 其中「巨墙单超出 300 的溢出」 =', wallRefund);
    console.log('[plan] 保留规则：每人最新', KEEP_PER_BOT, '张；每人每鱼种', KEEP_PER_FISH, '张');
    console.log(APPLY ? '[mode] APPLY（会写库）' : '[mode] DRY-RUN（只读，不写库；加 --apply 才执行）');
    if (!APPLY || rows.length === 0) {
      return 0;
    }

    let closed = 0;
    let refunded = 0;
    let affectedPlayers = new Set();
    for (let i = 0; i < rows.length; i += CHUNK) {
      const slice = rows.slice(i, i + CHUNK);
      const ids = slice.map((r) => r.id);
      // 每个 (player, fish) 的退仓量
      const perFish = new Map();
      for (const r of slice) {
        const k = r.owner_id + '\u0000' + r.fish_id;
        perFish.set(k, (perFish.get(k) ?? 0) + Number(r.remaining_quantity));
      }
      const client2 = client;
      await client2.query('BEGIN');
      try {
        // 只关仍然是 active 的单（二次确认，防并发撮合后重复退仓）
        const closeRes = await client2.query(`
          UPDATE market_orders
          SET status = 'cancelled', remaining_quantity = 0, cancelled_at = NOW(), updated_at = NOW()
          WHERE id = ANY($1::uuid[]) AND status = 'active' AND asset_type = 'fish' AND side = 'sell'
          RETURNING id
        `, [ids]);
        const closedIds = new Set(closeRes.rows.map((r) => r.id));
        // 只给真正被关掉的单退仓
        for (const r of slice) {
          if (!closedIds.has(r.id)) continue;
          const qty = Number(r.remaining_quantity);
          if (qty <= 0) continue;
          await client2.query(`
            INSERT INTO player_inventory_fish (player_id, fish_id, quantity, total_caught, last_caught_at)
            VALUES ($1, $2, $3, 0, NOW())
            ON CONFLICT (player_id, fish_id)
            DO UPDATE SET quantity = player_inventory_fish.quantity + EXCLUDED.quantity
          `, [r.owner_id, r.fish_id, qty]);
          closed += 1;
          refunded += qty;
          affectedPlayers.add(r.owner_id);
        }
        await client2.query('COMMIT');
      } catch (err) {
        await client2.query('ROLLBACK');
        throw err;
      }
      console.log(`[apply] 进度 ${Math.min(i + CHUNK, rows.length)}/${rows.length}  已关 ${closed}  已退 ${refunded}`);
    }

    const after = await client.query(`
      SELECT COUNT(*)::int AS active_orders, COALESCE(SUM(o.remaining_quantity),0)::bigint AS fish_qty
      FROM market_orders o
      JOIN players p ON p.id = o.owner_id JOIN accounts a ON a.id = p.account_id
      WHERE o.asset_type='fish' AND o.side='sell' AND o.status='active' AND o.remaining_quantity>0 AND ${BOT}
    `);
    console.log('[after] 人机活跃鱼卖单 =', after.rows[0].active_orders, ' 在架鱼总尾数 =', String(after.rows[0].fish_qty));
    console.log('[done] 关闭单数 =', closed, ' 退仓鱼尾数 =', refunded, ' 影响人机 =', affectedPlayers.size);

    // 一致性校验：退仓总量必须等于被关单的剩余量
    if (refunded !== refundTotal || closed !== rows.length) {
      console.error('[FAIL] 退仓/关单数量与计划不一致：expected', rows.length, refundTotal, 'got', closed, refunded);
      return 2;
    }
    // 保留位校验：任何 bot 不应再超过 50/鱼种 3
    const check = await client.query(`
      WITH bot_sells AS (
        SELECT o.owner_id, o.fish_id,
               ROW_NUMBER() OVER (PARTITION BY o.owner_id ORDER BY o.created_at DESC, o.id DESC) AS rn_bot,
               ROW_NUMBER() OVER (PARTITION BY o.owner_id, o.fish_id ORDER BY o.created_at DESC, o.id DESC) AS rn_fish
        FROM market_orders o JOIN players p ON p.id=o.owner_id JOIN accounts a ON a.id=p.account_id
        WHERE o.asset_type='fish' AND o.side='sell' AND o.status='active' AND o.remaining_quantity>0 AND ${BOT}
      )
      SELECT COUNT(*)::int AS over_bot FROM bot_sells WHERE rn_bot > ${KEEP_PER_BOT}
    `);
    const checkFish = await client.query(`
      WITH bot_sells AS (
        SELECT o.owner_id, o.fish_id,
               ROW_NUMBER() OVER (PARTITION BY o.owner_id, o.fish_id ORDER BY o.created_at DESC, o.id DESC) AS rn_fish
        FROM market_orders o JOIN players p ON p.id=o.owner_id JOIN accounts a ON a.id=p.account_id
        WHERE o.asset_type='fish' AND o.side='sell' AND o.status='active' AND o.remaining_quantity>0 AND ${BOT}
      )
      SELECT COUNT(*)::int AS over_fish FROM bot_sells WHERE rn_fish > ${KEEP_PER_FISH}
    `);
    console.log('[verify] 超 50 张的 bot 行数 =', check.rows[0].over_bot, ' 超 3 张的 (bot,鱼种) 行数 =', checkFish.rows[0].over_fish);
    if (check.rows[0].over_bot !== 0 || checkFish.rows[0].over_fish !== 0) {
      console.error('[FAIL] 清理后仍有超限单');
      return 2;
    }
    return 0;
  } finally {
    await client.end();
  }
}

main().then((code) => process.exit(code)).catch((err) => {
  console.error(err);
  process.exit(1);
});

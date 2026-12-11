// 替换版清理：先一次性选出需关闭的单，再按 chunk 并发 UPDATE+退仓（每 chunk 独立事务），
// 天然拿到锁之后才会卡在行锁上，不会把同一批的更新串行化成一小时。
// 用法：node scripts/cleanup-bot-fish-orders.cjs --apply [--chunk=2000] [--concurrency=4]
const path = require('node:path');
let pg;
try { pg = require('pg'); } catch { pg = require(path.join(__dirname, '..', 'node_modules', 'pg')); }
const url = process.env.DATABASE_URL || process.argv.find((a) => a.startsWith('postgres'));
if (!url) { console.error('缺少 DATABASE_URL'); process.exit(1); }
const APPLY = process.argv.includes('--apply');
const chunkArg = process.argv.find((a) => a.startsWith('--chunk='));
const CHUNK = Math.max(100, Number(chunkArg ? chunkArg.split('=')[1] : 2000) || 2000);
const concArg = process.argv.find((a) => a.startsWith('--concurrency='));
const CONCURRENCY = Math.max(1, Math.min(8, Number(concArg ? concArg.split('=')[1] : 3) || 3));
const BOT = `LOWER(a.email) LIKE '%@bot.reelax.local'`;
const KEEP_PER_BOT = 50;
const KEEP_PER_FISH = 3;

const SELECT_CLOSABLE = `
  WITH bot_sells AS (
    SELECT o.id, o.owner_id, o.fish_id, o.remaining_quantity,
           ROW_NUMBER() OVER (PARTITION BY o.owner_id ORDER BY o.created_at DESC, o.id DESC) AS rn_bot,
           ROW_NUMBER() OVER (PARTITION BY o.owner_id, o.fish_id ORDER BY o.created_at DESC, o.id DESC) AS rn_fish
    FROM market_orders o
    JOIN players p ON p.id = o.owner_id
    JOIN accounts a ON a.id = p.account_id
    WHERE o.asset_type = 'fish' AND o.side = 'sell' AND o.status = 'active'
      AND o.remaining_quantity > 0 AND ${BOT}
  )
  SELECT id, owner_id, fish_id, remaining_quantity
  FROM bot_sells
  WHERE rn_bot > ${KEEP_PER_BOT} OR rn_fish > ${KEEP_PER_FISH}
`;

async function processChunk(slice) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  let closed = 0;
  let refunded = 0;
  try {
    const ids = slice.map((r) => r.id);
    await client.query('BEGIN');
    try {
      // 按 id 排序加锁，降低与其它事务的交叉死锁概率
      const closeRes = await client.query(
        `SELECT id, owner_id, fish_id, remaining_quantity FROM market_orders
         WHERE id = ANY($1::uuid[]) AND status = 'active' AND asset_type = 'fish' AND side = 'sell'
         ORDER BY id FOR UPDATE`, [ids]);
      if (closeRes.rows.length) {
        const closeIds = closeRes.rows.map((r) => r.id);
        await client.query(
          `UPDATE market_orders SET status = 'cancelled', remaining_quantity = 0, cancelled_at = NOW(), updated_at = NOW()
           WHERE id = ANY($1::uuid[])`, [closeIds]);
        // 按 (player, fish) 聚合退仓，单条语句批量 upsert
        const perFish = new Map();
        for (const r of closeRes.rows) {
          const qty = Number(r.remaining_quantity);
          if (qty <= 0) continue;
          const k = r.owner_id + '|' + r.fish_id;
          const cur = perFish.get(k);
          if (cur) cur.qty += qty; else perFish.set(k, { playerId: r.owner_id, fishId: r.fish_id, qty });
        }
        if (perFish.size) {
          const vals = [...perFish.values()];
          const placeholders = vals.map((_, i) => `($${i * 3 + 1}, $${i * 3 + 2}, $${i * 3 + 3}, 0, NOW())`).join(',');
          const params = vals.flatMap((v) => [v.playerId, v.fishId, v.qty]);
          await client.query(
            `INSERT INTO player_inventory_fish (player_id, fish_id, quantity, total_caught, last_caught_at)
             VALUES ${placeholders}
             ON CONFLICT (player_id, fish_id)
             DO UPDATE SET quantity = player_inventory_fish.quantity + EXCLUDED.quantity`, params);
          refunded = vals.reduce((s, v) => s + v.qty, 0);
        }
        closed = closeRes.rows.length;
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  } finally {
    await client.end();
  }
  return { closed, refunded };
}

async function main() {
  const sel = new pg.Client({ connectionString: url });
  await sel.connect();
  let before;
  try {
    before = await sel.query(`
      SELECT COUNT(*)::int AS active_orders, COALESCE(SUM(o.remaining_quantity),0)::bigint AS fish_qty
      FROM market_orders o JOIN players p ON p.id=o.owner_id JOIN accounts a ON a.id=p.account_id
      WHERE o.asset_type='fish' AND o.side='sell' AND o.status='active' AND o.remaining_quantity>0 AND ${BOT}
    `);
    console.log('[before] 人机活跃鱼卖单 =', before.rows[0].active_orders, ' 在架鱼总尾数 =', String(before.rows[0].fish_qty));
    const plan = await sel.query(SELECT_CLOSABLE);
    const rows = plan.rows;
    const refundTotal = rows.reduce((s, r) => s + Number(r.remaining_quantity), 0);
    console.log('[plan] 待关闭单数 =', rows.length, ' 退回背包鱼尾数 =', refundTotal,
      ' 保留规则：每人最新', KEEP_PER_BOT, '张；每人每鱼种', KEEP_PER_FISH, '张');
    console.log(APPLY ? `[mode] APPLY（会写库，chunk=${CHUNK}，并发=${CONCURRENCY}）` : '[mode] DRY-RUN（只读）');
    if (!APPLY || rows.length === 0) { return 0; }

    let closed = 0, refunded = 0;
    const chunks = [];
    for (let i = 0; i < rows.length; i += CHUNK) chunks.push(rows.slice(i, i + CHUNK));
    const interleaved = [];
    for (let k = 0; k < CONCURRENCY; k += 1) {
      for (let i = k; i < chunks.length; i += CONCURRENCY) interleaved.push(chunks[i]);
    }
    let next = 0;
    let doneBlocks = 0;
    const worker = async () => {
      while (true) {
        const idx = next++;
        if (idx >= interleaved.length) return;
        const r = await processChunk(interleaved[idx]);
        closed += r.closed; refunded += r.refunded;
        doneBlocks += 1;
        if (doneBlocks % 10 === 0 || doneBlocks === interleaved.length) console.log(`[apply] 块 ${doneBlocks}/${interleaved.length}  已关 ${closed}  已退 ${refunded}`);
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

    const after = await sel.query(`
      SELECT COUNT(*)::int AS active_orders, COALESCE(SUM(o.remaining_quantity),0)::bigint AS fish_qty
      FROM market_orders o JOIN players p ON p.id=o.owner_id JOIN accounts a ON a.id=p.account_id
      WHERE o.asset_type='fish' AND o.side='sell' AND o.status='active' AND o.remaining_quantity>0 AND ${BOT}
    `);
    console.log('[after] 人机活跃鱼卖单 =', after.rows[0].active_orders, ' 在架鱼总尾数 =', String(after.rows[0].fish_qty));
    console.log('[done] 关闭单数 =', closed, ' 退仓鱼尾数 =', refunded);
    if (closed !== rows.length || refunded !== refundTotal) {
      console.error('[FAIL] 与计划不一致: expected', rows.length, refundTotal, 'got', closed, refunded);
      return 2;
    }
    const verify = await sel.query(`
      WITH bot_sells AS (
        SELECT o.owner_id, o.fish_id,
               ROW_NUMBER() OVER (PARTITION BY o.owner_id ORDER BY o.created_at DESC, o.id DESC) AS rn_bot,
               ROW_NUMBER() OVER (PARTITION BY o.owner_id, o.fish_id ORDER BY o.created_at DESC, o.id DESC) AS rn_fish
        FROM market_orders o JOIN players p ON p.id=o.owner_id JOIN accounts a ON a.id=p.account_id
        WHERE o.asset_type='fish' AND o.side='sell' AND o.status='active' AND o.remaining_quantity>0 AND ${BOT}
      )
      SELECT COUNT(*) FILTER (WHERE rn_bot > ${KEEP_PER_BOT})::int AS over_bot,
             COUNT(*) FILTER (WHERE rn_fish > ${KEEP_PER_FISH})::int AS over_fish
      FROM bot_sells
    `);
    const v = verify.rows[0];
    console.log('[verify] 超 50 张的 bot 行数 =', v.over_bot, ' 超 3 张的 (bot,鱼种) 行数 =', v.over_fish);
    if (v.over_bot !== 0 || v.over_fish !== 0) { console.error('[FAIL] 清理后仍有超限单'); return 2; }
    return 0;
  } finally {
    await sel.end();
  }
}

main().then((c) => process.exit(c)).catch((e) => { console.error(e); process.exit(1); });

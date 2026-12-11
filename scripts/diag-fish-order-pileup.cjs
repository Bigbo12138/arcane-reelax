// 一次性只读：诊断鱼市场挂单堆积的 3 个关键事实（纯 SELECT）
// 用法：DATABASE_URL=postgres://... node scripts/diag-fish-order-pileup.cjs
const path = require('node:path');
let pg;
try { pg = require('pg'); } catch { pg = require(path.join(__dirname, '..', 'node_modules', 'pg')); }

const url = process.env.DATABASE_URL || process.argv[2];
if (!url) { console.error('缺少 DATABASE_URL'); process.exit(1); }
const BOT = `LOWER(a.email) LIKE '%@bot.reelax.local'`;

const queries = [
  ['A. 活跃鱼卖单里，已过期但仍是 active 的数量（= 没有过期结算的证据）', `
    SELECT COUNT(*) FILTER (WHERE o.expires_at <= NOW()) AS already_expired_but_active,
           COUNT(*) AS total_active,
           MIN(o.expires_at) AS oldest_expiry,
           MAX(o.expires_at) AS latest_expiry
    FROM market_orders o
    WHERE o.asset_type='fish' AND o.side='sell' AND o.status='active' AND o.remaining_quantity>0`],
  ['B. 单个 bot 卖单超 50 张（= 上限失效的证据）。按 bot 列出前 5', `
    SELECT a.email, COUNT(*) AS active_orders
    FROM market_orders o JOIN players p ON p.id = o.owner_id JOIN accounts a ON a.id = p.account_id
    WHERE o.asset_type='fish' AND o.side='sell' AND o.status='active' AND o.remaining_quantity>0 AND ${BOT}
    GROUP BY a.email HAVING COUNT(*) > 50 ORDER BY 2 DESC LIMIT 5`],
  ['B2. 超上限 bot 的占比（>50 张 / 全部有人机挂单的 bot）', `
    WITH per_bot AS (
      SELECT o.owner_id, COUNT(*) AS n
      FROM market_orders o JOIN players p ON p.id = o.owner_id JOIN accounts a ON a.id = p.account_id
      WHERE o.asset_type='fish' AND o.side='sell' AND o.status='active' AND o.remaining_quantity>0 AND ${BOT}
      GROUP BY o.owner_id
    )
    SELECT COUNT(*) FILTER (WHERE n > 50) AS bots_over_cap,
           COUNT(*) AS bots_listing,
           ROUND(AVG(n)::numeric, 1) AS avg_orders_per_bot,
           MAX(n) AS max_orders
    FROM per_bot`],
  ['C. 卖单数量分布：单张单 remaining_quantity 的分档（看是不是全是巨量堆单）', `
    SELECT CASE
             WHEN o.remaining_quantity >= 300 THEN '300+'
             WHEN o.remaining_quantity >= 100 THEN '100-299'
             WHEN o.remaining_quantity >= 10 THEN '10-99'
             ELSE '1-9' END AS bucket,
           COUNT(*) AS orders, SUM(o.remaining_quantity) AS qty
    FROM market_orders o
    WHERE o.asset_type='fish' AND o.side='sell' AND o.status='active' AND o.remaining_quantity>0
    GROUP BY 1 ORDER BY 1 DESC`],
  ['D. 同一 fishId 的活跃人机卖单种类数（看是不是同一鱼种被拆成无数条）', `
    SELECT COUNT(DISTINCT o.fish_id) AS distinct_fish,
           COUNT(*) AS orders,
           ROUND(COUNT(*)::numeric / NULLIF(COUNT(DISTINCT o.fish_id),0), 1) AS orders_per_fish
    FROM market_orders o JOIN players p ON p.id = o.owner_id JOIN accounts a ON a.id = p.account_id
    WHERE o.asset_type='fish' AND o.side='sell' AND o.status='active' AND o.remaining_quantity>0 AND ${BOT}`],
  ['E. 按挂单创建日：近 7 天每天新增的人机鱼卖单数（看是不是持续在涨）', `
    SELECT DATE(o.created_at) AS day, COUNT(*) AS new_orders, SUM(o.initial_quantity) AS listed_qty
    FROM market_orders o JOIN players p ON p.id = o.owner_id JOIN accounts a ON a.id = p.account_id
    WHERE o.asset_type='fish' AND o.side='sell' AND o.created_at > NOW() - interval '7 days' AND ${BOT}
    GROUP BY 1 ORDER BY 1 DESC`],
];

(async () => {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    for (const [name, sql] of queries) {
      const t0 = Date.now();
      try {
        const { rows } = await client.query(sql);
        console.log(`\n=== ${name}  (${Date.now() - t0}ms) ===`);
        if (!rows.length) console.log('(空)');
        for (const r of rows) console.log(JSON.stringify(r));
      } catch (e) { console.log(`\n=== ${name} === 失败: ${e.message}`); }
    }
  } finally { await client.end(); }
})();

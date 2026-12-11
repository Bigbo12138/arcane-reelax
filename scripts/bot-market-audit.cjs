// 一次性只读体检：人机市场/交换单参与度（纯 SELECT，不改数据、无 schema 变更、不留常驻任务）
// 用法：DATABASE_URL=postgres://... node scripts/bot-market-audit.cjs
const path = require('node:path');
let pg;
try {
  pg = require('pg');
} catch {
  pg = require(path.join(__dirname, '..', 'node_modules', 'pg'));
}

const url = process.env.DATABASE_URL || process.argv[2];
if (!url) {
  console.error('缺少 DATABASE_URL（或作为第一个参数传入连接串）');
  process.exit(1);
}

const BOT = `LOWER(a.email) LIKE '%@bot.reelax.local'`;

const queries = [
  ['1. 玩家总数 / 人机总数', `
    SELECT COUNT(*) FILTER (WHERE LOWER(a.email) LIKE '%@bot.reelax.local') AS bots,
           COUNT(*) FILTER (WHERE LOWER(a.email) NOT LIKE '%@bot.reelax.local'
                              AND LOWER(a.email) NOT LIKE '%@system.reelax.local') AS real_players
    FROM players p JOIN accounts a ON p.account_id = a.id`],
  ['2. 活跃鱼卖单：人机 vs 真人', `
    SELECT CASE WHEN ${BOT} THEN 'bot' ELSE 'real' END AS owner,
           COUNT(*) AS orders, SUM(o.remaining_quantity) AS qty
    FROM market_orders o JOIN players p ON p.id = o.owner_id JOIN accounts a ON a.id = p.account_id
    WHERE o.asset_type='fish' AND o.side='sell' AND o.status='active'
      AND o.remaining_quantity>0 AND o.expires_at > NOW()
    GROUP BY 1 ORDER BY 1`],
  ['3. 活跃鱼求购单：人机 vs 真人', `
    SELECT CASE WHEN ${BOT} THEN 'bot' ELSE 'real' END AS buyer,
           COUNT(*) AS orders, SUM(o.remaining_quantity) AS qty
    FROM market_orders o JOIN players p ON p.id = o.owner_id JOIN accounts a ON a.id = p.account_id
    WHERE o.asset_type='fish' AND o.side='buy' AND o.status='active'
      AND o.remaining_quantity>0 AND o.expires_at > NOW()
    GROUP BY 1 ORDER BY 1`],
  ['4. 活跃交换单：人机 vs 真人', `
    SELECT CASE WHEN ${BOT} THEN 'bot' ELSE 'real' END AS owner, COUNT(*) AS orders
    FROM barter_offers b JOIN players p ON p.id = b.owner_id JOIN accounts a ON a.id = p.account_id
    WHERE b.status='active' AND b.expires_at > NOW()
    GROUP BY 1 ORDER BY 1`],
  ['5. 活跃交换单按稀有度（仅人机挂的）', `
    SELECT b.rarity, COUNT(*) AS orders
    FROM barter_offers b JOIN players p ON p.id = b.owner_id JOIN accounts a ON a.id = p.account_id
    WHERE b.status='active' AND b.expires_at > NOW() AND ${BOT}
    GROUP BY 1 ORDER BY 1`],
  ['6. 最近 24h 市场成交：卖方/买方是否人机（不应出现 bot×bot）', `
    SELECT CASE WHEN LOWER(sa.email) LIKE '%@bot.reelax.local' THEN 'bot' ELSE 'real' END AS seller,
           CASE WHEN LOWER(ba.email) LIKE '%@bot.reelax.local' THEN 'bot' ELSE 'real' END AS buyer,
           COUNT(*) AS trades, SUM(t.quantity) AS qty
    FROM market_trades t
    JOIN players sp ON sp.id = t.seller_id JOIN accounts sa ON sa.id = sp.account_id
    JOIN players bp ON bp.id = t.buyer_id  JOIN accounts ba ON ba.id = bp.account_id
    WHERE t.created_at > NOW() - interval '24 hours'
    GROUP BY 1,2 ORDER BY 1,2`],
  ['7. 最近 24h 交换成交：双方是否人机（不应出现 bot×bot）', `
    SELECT CASE WHEN LOWER(ga.email) LIKE '%@bot.reelax.local' THEN 'bot' ELSE 'real' END AS giver,
           CASE WHEN LOWER(ra.email) LIKE '%@bot.reelax.local' THEN 'bot' ELSE 'real' END AS receiver,
           COUNT(*) AS barter_trades, SUM(bt.quantity) AS qty
    FROM barter_trades bt
    JOIN players gp ON gp.id = bt.giver_id    JOIN accounts ga ON ga.id = gp.account_id
    JOIN players rp ON rp.id = bt.receiver_id JOIN accounts ra ON ra.id = rp.account_id
    WHERE bt.created_at > NOW() - interval '24 hours'
    GROUP BY 1,2 ORDER BY 1,2`],
  ['8. 人机当前地图分布（前 12）', `
    SELECT p.current_biome_id AS biome, COUNT(*) AS bots
    FROM players p JOIN accounts a ON p.account_id = a.id
    WHERE ${BOT} GROUP BY 1 ORDER BY 2 DESC LIMIT 12`],
  ['9. 人机每人活跃挂单数分布', `
    SELECT order_count, COUNT(*) AS bots_with_that_many FROM (
      SELECT o.owner_id, COUNT(*) AS order_count
      FROM market_orders o JOIN players p ON p.id = o.owner_id JOIN accounts a ON a.id = p.account_id
      WHERE o.status='active' AND o.expires_at > NOW() AND ${BOT}
      GROUP BY o.owner_id
    ) o GROUP BY 1 ORDER BY 1`],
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
      } catch (e) {
        console.log(`\n=== ${name} === 查询失败: ${e.message}`);
      }
    }
  } finally {
    await client.end();
  }
})();

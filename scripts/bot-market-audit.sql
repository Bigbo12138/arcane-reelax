-- 人机市场/交换单参与度只读体检（纯 SELECT：不改数据、不加索引、不改 schema）
-- 用法：psql "$DATABASE_URL" -f bot-market-audit.sql

\echo '=== 1. 玩家总数 / 人机总数 ==='
SELECT COUNT(*) FILTER (WHERE LOWER(a.email) LIKE '%@bot.reelax.local') AS bots,
       COUNT(*) FILTER (WHERE LOWER(a.email) NOT LIKE '%@bot.reelax.local'
                          AND LOWER(a.email) NOT LIKE '%@system.reelax.local') AS real_players
FROM players p JOIN accounts a ON p.account_id = a.id;

\echo '=== 2. 活跃鱼卖单：人机 vs 真人 ==='
SELECT CASE WHEN LOWER(a.email) LIKE '%@bot.reelax.local' THEN 'bot' ELSE 'real' END AS owner,
       COUNT(*) AS orders, SUM(o.remaining_quantity) AS qty
FROM market_orders o
JOIN players p ON p.id = o.owner_id
JOIN accounts a ON a.id = p.account_id
WHERE o.asset_type='fish' AND o.side='sell' AND o.status='active'
  AND o.remaining_quantity>0 AND o.expires_at > NOW()
GROUP BY 1 ORDER BY 1;

\echo '=== 3. 活跃鱼求购单：人机 vs 真人 ==='
SELECT CASE WHEN LOWER(a.email) LIKE '%@bot.reelax.local' THEN 'bot' ELSE 'real' END AS buyer,
       COUNT(*) AS orders, SUM(o.remaining_quantity) AS qty
FROM market_orders o
JOIN players p ON p.id = o.owner_id
JOIN accounts a ON a.id = p.account_id
WHERE o.asset_type='fish' AND o.side='buy' AND o.status='active'
  AND o.remaining_quantity>0 AND o.expires_at > NOW()
GROUP BY 1 ORDER BY 1;

\echo '=== 4. 活跃交换单：人机 vs 真人 ==='
SELECT CASE WHEN LOWER(a.email) LIKE '%@bot.reelax.local' THEN 'bot' ELSE 'real' END AS owner,
       COUNT(*) AS orders
FROM barter_offers b
JOIN players p ON p.id = b.owner_id
JOIN accounts a ON a.id = p.account_id
WHERE b.status='active' AND b.expires_at > NOW()
GROUP BY 1 ORDER BY 1;

\echo '=== 5. 活跃交换单按稀有度（仅人机挂的） ==='
SELECT b.rarity, COUNT(*) AS orders
FROM barter_offers b
JOIN players p ON p.id = b.owner_id
JOIN accounts a ON a.id = p.account_id
WHERE b.status='active' AND b.expires_at > NOW()
  AND LOWER(a.email) LIKE '%@bot.reelax.local'
GROUP BY 1 ORDER BY 1;

\echo '=== 6. 最近 24h 市场成交：卖方/买方是否人机（应为 bot×real 或 real×real，不应出现 bot×bot） ==='
SELECT CASE WHEN LOWER(sa.email) LIKE '%@bot.reelax.local' THEN 'bot' ELSE 'real' END AS seller,
       CASE WHEN LOWER(ba.email) LIKE '%@bot.reelax.local' THEN 'bot' ELSE 'real' END AS buyer,
       COUNT(*) AS trades, SUM(t.quantity) AS qty
FROM market_trades t
JOIN players sp ON sp.id = t.seller_id JOIN accounts sa ON sa.id = sp.account_id
JOIN players bp ON bp.id = t.buyer_id  JOIN accounts ba ON ba.id = bp.account_id
WHERE t.created_at > NOW() - interval '24 hours'
GROUP BY 1,2 ORDER BY 1,2;

\echo '=== 7. 最近 24h 交换成交：双方是否人机 ==='
SELECT CASE WHEN LOWER(ga.email) LIKE '%@bot.reelax.local' THEN 'bot' ELSE 'real' END AS giver,
       CASE WHEN LOWER(ra.email) LIKE '%@bot.reelax.local' THEN 'bot' ELSE 'real' END AS receiver,
       COUNT(*) AS barter_trades, SUM(bt.quantity) AS qty
FROM barter_trades bt
JOIN players gp ON gp.id = bt.giver_id    JOIN accounts ga ON ga.id = gp.account_id
JOIN players rp ON rp.id = bt.receiver_id JOIN accounts ra ON ra.id = rp.account_id
WHERE bt.created_at > NOW() - interval '24 hours'
GROUP BY 1,2 ORDER BY 1,2;

\echo '=== 8. 人机当前地图分布（前 12）；用于判断交易所鱼种是否集中在少数地图 ==='
SELECT p.current_biome_id AS biome, COUNT(*) AS bots
FROM players p JOIN accounts a ON p.account_id = a.id
WHERE LOWER(a.email) LIKE '%@bot.reelax.local'
GROUP BY 1 ORDER BY 2 DESC LIMIT 12;

\echo '=== 9. 人机活跃挂单数分布（卖单条数 / 每人） ==='
SELECT o.order_count, COUNT(*) AS bots_with_that_many
FROM (
  SELECT o.owner_id, COUNT(*) AS order_count
  FROM market_orders o
  JOIN players p ON p.id = o.owner_id JOIN accounts a ON a.id = p.account_id
  WHERE o.status='active' AND o.expires_at > NOW()
    AND LOWER(a.email) LIKE '%@bot.reelax.local'
  GROUP BY o.owner_id
) o
GROUP BY 1 ORDER BY 1;

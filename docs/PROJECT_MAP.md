# 项目 Map — 奥术垂钓师 Arcane Reelax

> 适用版本：0.27.x ｜  monorepo（npm workspaces：`server` + `web`）
> 配套文档：[部署 Wiki](./DEPLOYMENT.md)

---

## 1. 顶层目录

```
arcane-reelax/
├── bin/                    # 运维脚本：backup.sh（PG 备份）、patch-insecure-context.py（旧版 HTTP polyfill 补丁）
├── scripts/                # 校验/审计/素材脚本（verify-assets、verify-current-frontend、audit-ui、smoke-current-ui 等）
├── server/                 # 后端工作区（Fastify + Drizzle + PG）
│   ├── drizzle/            # SQL 迁移 0000–0022 + meta/_journal.json
│   ├── src/
│   │   ├── index.ts        # 入口：中间件/静态托管/路由注册/定时任务启动
│   │   ├── routes/         # 14 个路由模块（HTTP 接口层）
│   │   ├── services/       # 业务服务层（含 *.test.ts 守护测试）
│   │   ├── config/         # fishingProbability 等概率配置
│   │   ├── db/             # schema.ts（全部表定义）+ client.ts（pg 连接池）
│   │   ├── seed/           # run.ts 静态数据种子（鱼种/地图/商店/测试账号）
│   │   ├── constants.ts    # 稀有度/经验公式/属性点/签到默认奖励等常量
│   │   └── util/           # errors（AppError 统一错误）等
│   └── drizzle.config.ts
├── web/                    # 前端工作区（双前端架构，见 §4）
│   ├── src/pages/          # 管理后台 React 源码（AdminPage / AdminExtended / AdminPlayerInspector）
│   ├── recovered/          # ★ 玩家前端恢复产物（压缩 bundle，受版本控制，是唯一可改源）
│   ├── dist/               # 构建产物（gitignore）：admin 构建 + recovered 组装
│   ├── public/             # 静态素材（鱼图/图标/头像/品牌等）
│   ├── scripts/            # assemble-current-frontend.mjs（recovered → dist 组装）
│   └── vite.admin.config.ts
├── docs/                   # 本文档 + 部署 Wiki
├── docker-compose.yml      # 本地 PG（17-alpine，reelax/reelax_dev）
└── .env.example
```

## 2. 服务端架构

### 2.1 启动流程（`server/src/index.ts`）

```
Fastify(trustProxy) → cookie → CORS 白名单(FRONTEND_ORIGIN + localhost)
→ onSend gzip(>1KB JSON/JS/文本/SVG) + 安全头
→ onResponse 登录 IP 记录(10min 去重)
→ 静态托管 web/dist（SPA 回退：/admin*→admin.html，非 API 无扩展名→index.html）
→ /api/health → 注册 14 个路由模块
→ initTestClock()（恢复测试时钟偏移）→ startScheduledJobs()
```

### 2.2 路由模块（`server/src/routes/`）

| 模块 | 领域 | 代表接口 / 职责 |
|---|---|---|
| `auth.ts` | 账号 | 注册/登录/会话、邮箱验证码、chinaDate 工具 |
| `content.ts` | 静态内容 | 游戏 bootstrap 内容（鱼种/地图/天气定义等，带缓存/gzip） |
| `player.ts` | 玩家 | `/api/me`、属性点分配/重置 |
| `fishing.ts` | 钓鱼核心 | 在线/离线钓鱼结算、经验/金币/鱼获/装备/宝箱掉落、比赛计分入口、`/api/biomes`（含比赛地图标记）、全局通知 feed |
| `inventory.ts` | 背包 | 鱼获/物品库存、锁定 |
| `progression.ts` | 成长 | 地图专精状态/贡献（`MASTERY_WAITING` 领先 3 级门槛）、天赋 |
| `shop.ts` | 商店 | 每日签到（`/api/daily-check-in`、`/claim`、`/leaderboard`）、金币↔遗物/碎片兑换、周兑换、碎片商店 |
| `market.ts` | 市场 | 挂单/成交/撤单、官方收鱼、交易快照 |
| `social.ts` | 社交 | 公会（金库/图腾/加成/活动流水 `/api/guilds/me/activities`）、派对船租赁/跨域 |
| `competition.ts` | 赛事 | 个人赛/公会赛、周赛（`/api/weekly-tournaments/shop`、`/purchases`）、奥术献祭捐赠、珍稀钓获记录（`/api/fishing/global-notifications/history`）、赞助 |
| `leaderboards.ts` | 排行榜 | 各类目排行（定时重算） |
| `admin.ts` | 管理后台 | 玩家管理/发鱼、人机参数（`/api/admin/bots/config`）、事件控制/献祭窗口、签到奖励编辑（`/api/admin/daily-check-in`）、CDK、测试时钟（`/api/admin/test-clock/*`）、全服广播/全局 buff、审计日志 |
| `lighthouse.ts` | 灯塔 | 神器升级（`/api/lighthouse/artifacts/:id/upgrade`）、抽卡、转生/天赋 |
| `worldBoss.ts` | 世界 Boss | 准备/开打时段、伤害结算、奖励 |

### 2.3 服务层（`server/src/services/`，按域分组）

| 域 | 服务 | 职责要点 |
|---|---|---|
| **基础设施** | `playerLock` | 按玩家串行事务锁（防重复结算/并发写） |
| | `testClock` | 测试时钟：`serverNow()` 全局偏移，仅作用于时间驱动子系统；持久化 `test.clock`，±60 天 |
| | `jobs` | 全部定时任务（见 §2.5）；`runTestClockTick` 供测试模式立即触发 |
| | `auth` / `mail` / `siteConfig` | 会话、SMTP 发信、站点配置 |
| **钓鱼核心** | `playerState` | `loadPlayerContext`：属性/装备/buff/神器汇总（缺列会 500，见 0022 迁移） |
| | `config/fishingProbability` | 类别/稀有度/数量掷骰、玩家概率覆盖（人机共用） |
| | `weather` | 2h 周期确定性天气 + 管理员覆盖 + **奥秘涌流全局覆盖**（读献祭轮 `effectEndsAt`，5s 缓存） |
| | `gearGeneration` / `gearDismantle` / `magicStone` / `titanFish` / `rareFishPity` | 装备生成/拆解、魔法石、泰坦鱼价值、珍稀保底 |
| | `buffs` / `quests` / `achievements` | 全局/个人 buff 排队、日周月任务、成就 |
| | `reincarnationTalents` / `reincarnationDisplay` | 转生天赋效果/展示 |
| | `partyBoatCrossBiome` / `lighthouseConvenience` | 派对船跨域加成、灯塔便利功能 |
| **人机系统** | `botSimulation` | 20 公会 400 人机；tick 管线（§3.1）；成长同步 10min |
| | `botConfig` | `bot.config`：难度 0.1–5 / 售卖倍率范围 0.1–10 / 捐赠倍率 0–100（默认 1，**基数=全服轮次目标**） |
| | `botFishMarket` | 人机钓获立即挂单（范围内随机售卖倍率） |
| | `botSacrifice` | 窗口内捐赠：目标×(倍率+偏移)，每轮一次、开场即捐；偏移 80% 为 0、>5% 占比≤2%、渐近 100% |
| | `botFragmentShop` | 人机不时购买万流共鸣/淘金热潮（全局 buff） |
| **献祭/事件** | `sacrificeWindow` | 窗口边界（第一轮 10:00、第二轮 max(14:00, 第一轮涌流结束)）、涌流时长 `surgeEndsAtForProgress`（4h 基础、8h 封顶；其他轮次涌流仍生效时在其结束时间上叠加）、手动开轮按 `opensAt` 重锚 |
| | `routeAssistantSacrifice` | 鱼获献祭点数表/凑数规划 `planFishContribution` |
| **赛事** | `tournamentScoring` | 分组配置解析、`pickWeeklyGroupForPlayer`（真人极易同组、人机补位）、`competitionDisplayBiomeId`（地图标记跟随报名组）、周赛计分 |
| | `weeklyTournamentSettlement` / `weeklyTournamentRewards` | 周赛结算/奖励 |
| | `worldBossRewards` / `leaderboardExclusion` | 世界 Boss 奖励、排行榜排除名单 |
| **经济/商店** | `dailyCheckInConfig` | `dailyCheckIn.rewards`：7 天循环奖励编辑/发放（金币/遗物/碎片/属性点/神器等级/宝箱/材料/稀有度鱼兑换券） |
| | `dailyCheckInLeaderboard` / `fishVouchers` | 签到榜；兑换券（`fish-vouchers:<pid>`，永久保留，周赛专精商店免积分免次数） |
| | `officialFishBuyback` / `marketOrderLifecycle` / `marketTradeSnapshot` / `rmtReview` | 官方收鱼、订单生命周期、交易快照、RMT 审查 |
| **社交** | `guildTreasury` / `qqWhitelist` | 公会金库流水（含比赛金币奖励入账）、QQ 群白名单 |
| **管理工具** | `adminFishGrant` / `adminPlayerInspector(+Rules)` | 后台发鱼校验、玩家数据巡检 |
| **共享播报** | `rareCatchBroadcast` | 珍稀钓获全局播报（exotic 30s / arcane 60s），**真人结算与人机 tick 共用** |

### 2.4 数据库与配置存储

- 全部表定义集中在 `server/src/db/schema.ts`（约 1100 行）；Drizzle ORM + `pg` 连接池。
- 迁移：`server/drizzle/0000–0022`。关键：`0014` 玩家锁+幂等约束；`0017` 幂等补建公会表；`0022` 补 `gear_items` 列。
- **运营配置统一走 `globalSettings`（key/value jsonb）**，模式：`sanitize + load + update + LIMITS`：

| key | 内容 |
|---|---|
| `bot.config` | 人机难度/售卖倍率范围/捐赠倍率 |
| `sacrifice.config` | 献祭窗口时长（1–24h，默认 1） |
| `dailyCheckIn.rewards` | 7 天签到奖励配置 |
| `test.clock` | 测试时钟偏移（±60 天） |
| `fish-vouchers:<playerId>` | 各稀有度鱼兑换券数量 |
| `weekly-shop:<playerId>:<weekStart>` | 周赛商店已购/已花积分 |
| `reincarnation:<playerId>` | 转生天赋加点 |
| `weatherOverride:all` / `weatherOverride:<biomeId>` | 管理员天气覆盖（24h 过期） |
| `player-lighthouse-titles:<playerId>` | 已拥有称号 |

### 2.5 定时任务（`jobs.startScheduledJobs`）

| 任务 | 周期 | 内容 |
|---|---|---|
| 人机 tick | 60s | 成长同步(10min)→报名→钓鱼→献祭捐赠→碎片商店→挂单 |
| 比赛 tick | 60s | 激活到期比赛（**开赛时按实际等级重分组**）/结算/取消 + 献祭窗口轮换 |
| 排行榜&日程 | 10min | 排行榜重算、未来比赛生成、周赛结算 |
| 装备订单过期 | 30s | 过期结算 |

> 约定：**不新增常驻轮询/每分钟级新任务**，时间驱动逻辑复用既有 tick；测试模式用 `runTestClockTick` 立即触发。

## 3. 核心机制速查

### 3.1 人机管线（每 60s）

```
syncBotPopulation(难度缩放目标等级, 10min 一次)
→ registerBotsForCompetitions（周赛：真人优先同组，真人不足人机补位）
→ simulateBotFishingTick（概率掷骰→经验/金币/鱼获→库存/日收获→比赛计分→珍稀播报→公会经验）
→ runBotSacrificeDonations（窗口内、每轮一次、开场即捐；额=全服目标×(倍率+偏移)；资产<最低额不捐）
→ runBotFragmentShopPurchases（不时买万流共鸣/淘金热潮）
→ listBotCaughtFishOnMarket（钓获即挂单，售卖倍率范围内随机）
```

### 3.2 奥术献祭生命周期（北京时间）

```
10:00 第一轮开启（鱼/金币/遗物按日轮换，目标 4,862,900 / 185,403,000 / 250,000）
→ 窗口内捐赠（真人+人机；达标立即触发 4h 奥秘涌流，轮次保持 open）
→ 溢出捐赠按「溢出/目标」等比延长涌流，封顶 8h；涌流仍生效时新轮次达标在其结束时间上叠加 +4h 起
→ 窗口结束：统一结算奖励（含溢出）、关闭未完成轮
→ max(14:00, 第一轮涌流结束时间) 第二轮开启（涌流 14:00 前已结束则不顺延），每天最多 2 轮
```

### 3.3 比赛分组铁律

- **开赛前**（激活 tick）：按当时实际等级重分组——未转生且 <2000 级进新星组，否则上级组。
- **比赛进行中**：升级/转生**绝不重分组**，这轮留在原组。
- **显示一致**：计分（fishing）、赛事面板（competition）、biomes 地图标记三者都读报名记录 `groupId`（入口 `competitionDisplayBiomeId`）。
- 周赛匹配：真人尽可能同组，真人不足塞人机；已分好的组不动。

### 3.4 地图专精门槛

- 地图等级 = 9 个稀有度完成数的**最小值**；单稀有度最多**领先 3 级**（`MAX_RARITY_LEAD`）。
- 达到领先上限 → 等待态：专精页禁止贡献（`MASTERY_WAITING`）；周赛商店显示**该图最后一次兑换的鱼（还需 0）**并禁止兑换（含兑换券，券消耗前校验）。
- 每目标行代表 1 级（`completedLevel≥1` 即完成），动态生成下一级（`ensureNextMasteryTarget`）；需求量 1.2x 增长，奥秘封顶 7 条。

### 3.5 签到与兑换券

- 7 天循环，后台可编辑每天奖励：金币/遗物/碎片/属性点/神器等级/宝箱/材料/**稀有度鱼兑换券**。
- 神器等级：每点随机一件未满级神器 +1（未拥有直接获得）。
- 兑换券永久保留；周赛专精商店勾选后免积分、不扣每周次数，消耗 1 张对应稀有度券。
- 领取防重：`withPlayerLock` + 按日期精确去重 + `onConflictDoNothing`（测试时钟快进/复位安全）。

### 3.6 其它数值约定

- 升级属性点：未转生 3 点/级，转生后 2 点/级（`statPointsPerLevel`）。
- 天气：2h 周期确定性掷骰；管理员覆盖 > 奥秘涌流全局覆盖 > 正常天气。
- 珍稀播报：每结算批次只播第一条 exotic/arcane；人机与真人同等待遇。

## 4. Web 前端架构（双前端）

| | 管理后台 | 玩家前端 |
|---|---|---|
| 源码 | `web/src/pages/*.tsx`（React 19 + react-query + lucide） | **无源码**，`web/recovered/` 压缩恢复 bundle |
| 构建 | vite（`vite.admin.config.ts`，入口 `admin.html`） | `assemble-current-frontend.mjs` 组装（剥外链/注入补丁） |
| 产物 | `dist/admin.html` + `admin-*.js/css` | `dist/index.html` + `index-barter-lock-*.js` 等 |
| 改动方式 | 正常改 TSX | Node 脚本 + 唯一 ASCII 锚点替换（见部署 Wiki §8） |
| 守护 | `npm test` | `verify-current-frontend.mjs`（polyfill/关键补丁断言） |

后台页面分工：`AdminPage.tsx`（玩家/游戏数据/事件控制/签到奖励/测试时钟锁）、`AdminExtended.tsx`（人机管理/市场/站点运营扩展）、`AdminPlayerInspector.tsx`（玩家数据巡检）。

## 5. 测试与验证

- `server`：vitest，30 个测试文件 / 269 用例（截至 0.27.0）。
  - 纯函数单测：概率/窗口/分组/专精/偏移分布等。
  - **假 DB 流程测试**范式（`botSacrifice.flow.test.ts`）：`vi.mock('../db/client.js')` 脚本化假事务，真实跑服务全流程。
  - 接线守护：无本地 DB 时对关键调用做静态断言（如 `rareCatchBroadcast.test.ts`）。
- 根目录 `npm test` = server vitest + `verify-assets.mjs`（素材完整性）+ `verify-current-frontend.mjs`（前端守护）。
- `npm run audit:ui`：页面路由/关键接口异常审计。
- 改动验收惯例：守护测试 + **负向对照**（临时改回旧逻辑确认用例失败，再恢复）。

## 6. 开发约定

1. 改动最小化，能复用既有逻辑就不新建；配置持久化统一 `globalSettings` + sanitize 模式。
2. 不新增常驻后台任务/每分钟级 tick；时间驱动复用既有任务。
3. 玩家可见行为改动需**服务端 + recovered bundle 双侧同步**。
4. 写操作走 `withPlayerLock` + 幂等键；金额/资产扣减用条件 UPDATE（`>= amount`）防超扣。
5. 迁移只增不改（修复型幂等补建除外）；老库升级必须 `db:migrate`。
6. 提交信息沿用 conventional commits（feat/fix/revert + 中文要点正文）。
# 部署 Wiki — 奥术垂钓师 Arcane Reelax

> 适用版本：0.27.x ｜ 技术栈：Node.js 20+ / Fastify 5 / Drizzle ORM / PostgreSQL 16+ / React（管理后台）
> 本文档覆盖本地开发、生产部署、HTTP 内网部署、数据库迁移与备份、测试模式、升级流程与常见故障。

---

## 1. 环境要求

| 依赖 | 版本 | 说明 |
|---|---|---|
| Node.js | 20+ | 含 npm workspaces（`server`、`web` 两个工作区） |
| PostgreSQL | 16+（compose 默认 17-alpine） | 本地可用仓库自带 `docker-compose.yml` 一键启动 |
| Python 3 | 可选 | 仅旧版 HTTP 补丁脚本 `bin/patch-insecure-context.py` 需要 |
| Docker | 可选 | 仅本地快速起数据库用 |

## 2. 本地开发快速开始

```bash
# 1) 环境变量
cp .env.example .env        # Windows: Copy-Item .env.example .env
# 按需修改 DATABASE_URL / ADMIN_PASSWORD / ADMIN_SESSION_SECRET

# 2) 数据库（无本地 PG 时）
docker compose up -d        # 默认账号 reelax / reelax_dev，库名 reelax，端口 5432

# 3) 安装、迁移、种子、启动
npm install
npm run db:migrate -w server
npm run seed                # 首次部署初始化鱼种/地图/商店等静态数据
npm run dev                 # 同时起 server(3000) 与 admin 前端(5173)
```

访问入口：

| 入口 | 地址 |
|---|---|
| 游戏（玩家前端） | http://localhost:3000 |
| 管理后台 | http://localhost:3000/admin |
| 健康检查 | http://localhost:3000/api/health |
| 后台前端热更（dev） | http://localhost:5173/admin.html |

> `npm run dev` 的 `predev` 钩子会先构建一次 web（组装玩家前端到 `web/dist`），服务端直接托管 `web/dist`。
> 测试账号：在 `.env` 填 `TEST_USER_EMAIL` / `TEST_USER_PASSWORD` 后执行 `npm run seed` 自动创建；注册验证码默认 `123456`（未配 SMTP 时）。

## 3. 环境变量一览（`.env`）

| 变量 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `DATABASE_URL` | ✅ | — | PG 连接串，生产务必强密码 |
| `ADMIN_USERNAME` | ✅ | `admin` | 后台登录账号 |
| `ADMIN_PASSWORD` | ✅ | — | 后台登录密码（生产用强密码） |
| `ADMIN_SESSION_SECRET` | ✅ | — | 后台会话签名密钥（随机长字符串） |
| `HOST` | — | `0.0.0.0` | 监听地址；反代后面建议 `127.0.0.1` |
| `PORT` | — | `3000` | 监听端口 |
| `NODE_ENV` | — | `development` | 生产设 `production` |
| `LOG_LEVEL` | — | `warn` | Fastify 日志级别 |
| `FRONTEND_ORIGIN` | 生产建议 | — | CORS 允许源（如 `https://your-domain.example.com`） |
| `COOKIE_SECURE` | — | 生产自动 `true` | **纯 HTTP 内网部署必须显式设 `false`**，否则会话 Cookie 不下发、登录失效；上 HTTPS 后改回 `true` 或删除 |
| `TEST_USER_EMAIL` / `TEST_USER_PASSWORD` | — | 空 | seed 时创建测试账号 |

SMTP 邮件（注册验证码真实发信）在后台「站点配置」中配置，不在 `.env`。

## 4. 生产部署（Linux + HTTPS 推荐）

```bash
# 1) .env（生产示例）
DATABASE_URL=postgres://reelax:<强密码>@127.0.0.1:5432/reelax
HOST=127.0.0.1
PORT=3000
NODE_ENV=production
LOG_LEVEL=warn
ADMIN_USERNAME=admin
ADMIN_PASSWORD=[REDACTED]
ADMIN_SESSION_SECRET=[REDACTED]
FRONTEND_ORIGIN=https://your-domain.example.com

# 2) 安装 → 迁移 → 种子（仅首次）→ 构建 → 启动
npm install
npm run db:migrate -w server
npm run seed                # 仅首次初始化静态数据时执行
npm run build               # server(tsc) + web(admin 构建 + 玩家前端组装)
npm start                   # node server/dist/index.js
```

进程守护建议 `systemd` 或 PM2；前置 Nginx / Caddy / Nginx Proxy Manager 做 HTTPS 终结与反代。

**反向代理注意**：服务端 `trustProxy: true`，登录 IP 记录按 `CF-Connecting-IP` / `X-Forwarded-For` 等头提取，反代请正确透传客户端 IP；不要改写 `Content-Encoding`（服务端自带 gzip，>1KB 的 JSON/JS/文本响应会压缩）。

### 静态资源与缓存策略（服务端自动设置）

- `index.html` / `admin.html` / `site-config.js`：`no-cache, must-revalidate`
- `/assets/*`：`max-age=31536000, immutable`（一年强缓存）
  - 后台 vite 产物文件名自带内容哈希，内容变则 URL 变，安全。
  - **玩家前端 bundle 文件名固定**（`index-barter-lock-*.js`，恢复产物原地打补丁），必须靠 `index.html` 里的 `?v=<版本号>` 参数换 URL。**每次发版必须同步 bump `?v=`**（0.27.2 起 `verify-current-frontend.mjs` 守护断言 `?v=` === package.json 版本，漏改直接构建失败）。否则浏览器永远命中旧缓存——信息页版本号/更新日志不刷新就是这么来的。
- 其余静态文件：`max-age=604800`
- SPA 回退：非 `/api` 的无扩展名 GET → `index.html`；`/admin*` → `admin.html`

## 5. HTTP 内网部署（无 HTTPS）专项注意

用 `http://内网IP:端口` 访问时浏览器处于**非安全上下文**，有两个坑：

1. **Cookie**：`.env` 必须 `COOKIE_SECURE=false`（见上表）。
2. **`crypto.randomUUID` 缺失**：该 API 仅在安全上下文可用，玩家前端所有写操作（签到/钓鱼/兑换等）用它生成幂等键，缺失时抛 TypeError，前端统一表现为「无法连接服务器，请检查网络后重试」（GET 读接口不受影响）。
   - **当前版本已内置兜底**：`web/recovered/index.html` 在模块脚本前注入了基于 `crypto.getRandomValues`（CSPRNG，非安全上下文仍可用）的 `randomUUID` polyfill，`npm run build -w web` 后自动带上；HTTPS 下条件不成立、polyfill 休眠，零影响。`scripts/verify-current-frontend.mjs` 会守护断言其存在。
   - 旧部署产物可用 `python3 bin/patch-insecure-context.py` 补打（配套 `bin/insecure-context-shim.html`）。

> 安全提醒：纯 HTTP 下会话 Cookie 明文传输，同网段可被嗅探。内网测试可接受，正式对外务必 HTTPS。

## 6. 数据库迁移

- 迁移文件：`server/drizzle/0000_*.sql … 0022_*.sql`，由 drizzle-kit 按 `meta/_journal.json` 顺序执行：
  ```bash
  npm run db:migrate -w server
  ```
- **老库升级必须跑迁移**，两个关键修复迁移：
  - `0017_tournament_alignment.sql`：幂等补建 `guild_trophies` / `guild_activities`（上游 0000 漏建约 20 张表，曾导致 0017 卡住、后续表全部缺失）。
  - `0022_gear_special_affixes.sql`：补 `gear_items.special_affixes` / `cultivation_revision` 列（缺列时 `loadPlayerContext` 抛错，`/api/me`、钓鱼、排行榜全 500，游戏不可玩）。
- 新增结构变更流程：改 `server/src/db/schema.ts` → `npm run db:generate -w server` 生成迁移 → 评审 SQL → 提交。**不要手改已发布的迁移文件**（修复型幂等补建除外，如 0017/0022 的做法）。

## 7. 数据库备份与恢复

```bash
bash bin/backup.sh          # pg_dump -Fc -Z6，默认 /var/backups/reelax，保留 14 天
```

| 覆盖变量 | 默认 | 说明 |
|---|---|---|
| `REELAX_APP_DIR` | 脚本上级目录 | 仓库根 |
| `REELAX_ENV_FILE` | `$APP_DIR/.env` | 从中读 `DATABASE_URL` |
| `REELAX_BACKUP_DIR` | `/var/backups/reelax` | 备份目录 |
| `REELAX_BACKUP_KEEP_DAYS` | `14` | 保留天数 |

脚本自带 `pg_restore -l` 可读性校验。恢复：`pg_restore -d <库名> --clean --if-exists <dump文件>`（先停服）。建议 crontab 每日执行。

## 8. 构建体系（重要：玩家前端是恢复产物）

| 部分 | 来源 | 构建方式 |
|---|---|---|
| 服务端 | `server/src`（TS 源码） | `tsc` → `server/dist` |
| 管理后台 | `web/src`（React 源码，`AdminPage.tsx` / `AdminExtended.tsx` / `AdminPlayerInspector.tsx`） | vite（`vite.admin.config.ts`）→ `web/dist/admin.html` + assets |
| **玩家前端** | `web/recovered/`（**压缩恢复 bundle，无法从源码重建**） | `web/scripts/assemble-current-frontend.mjs` 组装到 `web/dist` |

玩家前端补丁工作流（改玩家可见行为时）：

1. 改 `web/recovered/assets/index-barter-lock-*.js`（或 `recovered/index.html`）——用 Node 脚本 + **唯一 ASCII 锚点** + 出现次数断言做替换（PowerShell 内联引号易翻车，写临时 `.mjs` 执行）。
2. `npm run build -w web` 组装到 `dist`（组装时剥离 `static.reelax.cn` 等外链、注入刷新补丁）。
3. `node scripts/verify-current-frontend.mjs` 守护校验（含 polyfill 断言）；`node --check` 验语法。
4. `dist` 被 gitignore，**受版本控制的是 `recovered`**；提交 recovered 的改动。
5. 玩家可见行为常需**服务端 + bundle 双侧同步**（例如新奖励类型：服务端发了但 bundle 不渲染＝用户看不到）。

## 9. 定时任务与时间驱动（部署后自动运行）

| 任务 | 周期 | 内容 |
|---|---|---|
| 人机模拟 tick | 60s（启动 5s 后首跑） | 成长同步（10min 一次）→ 报名比赛 → 钓鱼结算 → 奥术献祭捐赠 → 碎片商店购买 → 鱼获挂单 |
| 比赛 tick | 60s（启动 15s 后首跑） | 激活到期比赛（个人赛开赛时按实际等级重分组）/ 结算结束比赛 / 取消错过比赛 / 献祭窗口轮换 |
| 排行榜 & 日程 | 10min（启动 12s 后首跑） | 重算排行榜、生成未来比赛日程、周赛结算 |
| 装备订单过期 | 30s（启动 5s 后首跑） | 结算过期装备订单 |

献祭窗口节奏（北京时间）：第一轮 10:00 起、第二轮 max(14:00, 第一轮涌流结束时间)——涌流在 14:00 前已结束则不顺延，仍在生效则顺延至其结束；窗口时长后台可配 1–24h（默认 1）；达标即触发 4h 奥秘涌流，溢出按百分比延长、封顶 8h；**涌流仍生效时新轮次达标会在现有涌流结束时间之上叠加 4h 起**（不重新起算）；奖励窗口结束统一结算。

### 时区约定（重要部署约束）

- 全库时间列是 `timestamp without time zone`（naive），约定存储 **UTC 墙钟**：drizzle 读写按 `toISOString()` / `+0000` 映射，自洽。
- **PostgreSQL 会话时区必须保持 UTC**（docker-compose 默认 UTC）。两类逻辑依赖它：① 列默认值 `DEFAULT now()`；② 原生 SQL 里的 `now()` 比较（buff/CDK/公告/易物/通知等）。若把 PG 时区改成 +8，这些会整体偏移 8 小时。
- 原生 `sql` 模板绑定时间参数**必须用 `.toISOString()` 字符串**，绝不能绑裸 `Date` 对象：node-pg 按进程本地时区序列化 Date，PG 解析 naive timestamp 时丢弃偏移，导致 +8 服务器上比较/写入提前 8 小时。这正是 2026-12-05「凌晨误触发个人赛/献祭」的根因，0.27.1 已统一修复，并有源码守护测试 `sqlTimestampBinding.test.ts` 防回归。
- Node 进程时区（TZ）不影响上述约定：写入走 toISOString（恒 UTC），比较走 ISO 字符串参数（恒 UTC）。

## 10. 测试模式（测试时钟）

后台右上角「测试模式」锁：**默认隐藏测试区**，点击锁 → 重新输入后台账号密码 → 警告弹窗确认后才显示。

- 能力：把服务器时间设定到指定时刻（如 10:00 触发比赛）、快进 X 天（刷新后续比赛日程）、复位真实时间。
- 作用域：仅比赛 / 献祭 / 周赛 / 任务等时间驱动子系统（`serverNow()`）；天气、市场、会话仍走真实时间。
- 偏移持久化在 `globalSettings('test.clock')`，上限 ±60 天，重启自动恢复；设定/快进会立即触发一次 `runTestClockTick`（复用既有任务，无新增常驻轮询）。
- **正式服切勿开启**；测试完务必「复位真实时间」，否则日程类内容持续按偏移时间运行。

## 11. 升级流程（已有部署）

### 方式 B（推荐）：GitHub Actions 预构建，服务器免 build

仓库内置 `.github/workflows/release-build.yml`（工作流名 **Build & Publish Release**）：**push 到 main 自动跑全量测试 + 构建**，然后把「源码 + `server/dist` + `web/dist`」强制推到 **`release` 分支**。服务器直接下载该分支 tarball 部署，不再执行 `npm run build`。构建全程约 1–2 分钟，比服务器自举快且不吃服务器内存。

#### 流水线工作机制

| 环节 | 行为 |
|---|---|
| 触发 | ① push 到 `main` 自动触发；② Actions 页 → Build & Publish Release → **Run workflow**（可选任意分支手动试跑） |
| 步骤 | `npm ci` → `npm test`（vitest 全量 + 素材守护 + 前端守护）→ `npm run build`（server tsc + web vite/assemble）→ 把 `server/dist`、`web/dist` 用 `git add -f` 提交并 **force-push 到 release 分支** |
| 质量门 | 测试或构建任一步失败即中断，**不会发布 release**——release 分支上永远是测试通过的构建；服务器拉到的最差是上一版（安全默认） |
| 提交标记 | release 分支每次更新的提交信息为 `build: <main 的 commit SHA>`，用于核对产物对应的源码版本 |
| 并发保护 | 同一时刻只跑一条（`concurrency: release-build`）；期间再 push main 会**取消进行中的旧构建**，只有最后一次会发布 |
| 权限 | 仅 `contents: write`（够推分支），无 secrets、无部署密钥 |

#### ⚠️ 注册规则（首次部署必踩的坑）

GitHub 只把**存在于默认分支（main）上的工作流文件**注册进 Actions——`.github/workflows/*.yml` 若只提交在功能分支并推送，**Actions 页看不到该工作流、也不会被触发、Run workflow 按钮也不出现**。新建或改名工作流后，必须先合并到 main 才生效。

#### 确认构建状态与产物

```bash
# 方法一：浏览器打开
# https://github.com/Bigbo12138/arcane-reelax/actions

# 方法二：API（公开仓库匿名可查）
curl -s https://api.github.com/repos/Bigbo12138/arcane-reelax/actions/runs?per_page=1 \
  | grep -E '"name"|"status"|"conclusion"'

# 方法三：核对 release 分支是否指向最新 main 的构建
git ls-remote --heads origin main release
# release SHA 对应提交信息应为 build: <main 最新 SHA>

# 方法四：抽查产物存在（web 前端 + server 入口）
# https://github.com/Bigbo12138/arcane-reelax/tree/release/server/dist
# https://github.com/Bigbo12138/arcane-reelax/tree/release/web/dist
```

#### 服务器部署步骤

```bash
# 1. 下载预构建产物（公开仓库，匿名即可；release 分支由 CI 维护，勿在其上开发——会被 force-push 覆盖）
curl -L https://codeload.github.com/Bigbo12138/arcane-reelax/tar.gz/refs/heads/release -o release.tar.gz
tar -xzf release.tar.gz          # 解出 arcane-reelax-release/
cd arcane-reelax-release

# 2. 沿用现有 .env（tarball 不含 .env，务必从旧目录复制）
cp /path/to/old/.env .env

# 3. 依赖 + 迁移
#    tarball 不含 node_modules。注意 db:migrate 用的 drizzle-kit 是 devDependency，
#    所以只要本次版本有新迁移，就必须完整 npm ci（不能 --omit=dev）。
#    若本次 release 既无依赖变化也无新迁移，node_modules 可从旧目录整体复制过去。
npm ci
npm run db:migrate -w server     # ★ 有新迁移时必须，且必须在重启新代码之前完成

# 4. 重启（无需 npm run build，dist 已由 CI 构建并测试通过）
pm2 restart reelax               # 或 systemctl restart reelax
curl http://127.0.0.1:3000/api/health   # version 应为当前发布版本
```

#### 红线与注意

- **不要在 `release` 分支上开发或提交**——CI 每次都会 force-push 覆盖。
- **不要把 dist 提交进 main**——`server/dist`、`web/dist` 保持 gitignore，构建产物只存在于 release 分支。
- **修改 `release-build.yml` 本身也要走 main** 合并才生效（同上注册规则）。
- CI 的 Node 版本固定 **20**（与服务器要求一致）；升级运行时需同步改 yml。
- 迁移与重启的顺序铁律、升级后检查清单与方式 A 相同（见下）。

### 方式 A（备用）：服务器上自行构建

```bash
git pull
npm install                   # 无依赖变化时可跳过，跑了也无害
npm run db:migrate -w server  # ★ 必须，且必须在重启新代码之前完成
npm run build                 # ★ 必须，server + web 一起构建
# 重启进程（systemctl restart reelax / pm2 restart reelax）
curl http://127.0.0.1:3000/api/health   # version 应为当前发布版本（如 0.27.0）
```

### 两步为什么是必须的（不是可选项）

> 方式 B 下「构建」由 CI 代劳（release 分支自带 dist），但 `db:migrate` 两步仍然都在服务器上执行；下表说明跳过后果。

| 步骤 | 跳过的后果 |
|---|---|
| `db:migrate` | 新代码读老库缺失的表/列直接报错：如 0022 未跑时 `gear_items` 缺 `special_affixes` / `cultivation_revision`，`loadPlayerContext` 抛错 → `/api/me`、钓鱼、排行榜**全部 500，游戏不可玩**；0017 未补齐时公会相关接口报表不存在。drizzle 只执行未应用过的迁移，重复跑安全。 |
| `npm run build` | 正式服跑的是 `node dist/index.js`：不构建 server，所有 TS 改动（玩法/修复/版本号）完全不生效；不构建 web，玩家前端更新日志（`information?section=updates`）、按钮禁用、polyfill 等 recovered 补丁不会组装进 dist，后台面板改动也不生效——玩家看不到新版本内容。 |

**顺序铁律**：迁移完成 → 再重启新代码。新代码配老库结构会 500。

### 升级后检查清单

- [ ] `/api/health` 返回的 `version` 是本次发布版本。
- [ ] **seed 不用重跑**（仅首次初始化静态数据用）。
- [ ] **测试时钟**：偏移持久化在 `globalSettings('test.clock')`，重启也会恢复。若该库曾开过测试模式，升级后去后台确认已「复位真实时间」，否则日程类内容持续按偏移时间运行。
- [ ] HTTPS 正式服：`COOKIE_SECURE` 保持默认（true），polyfill 自动休眠，无需额外操作。
- [ ] 玩家侧抽查：信息页显示新版本号与更新日志；签到/钓鱼/周赛商店各操作一次正常。

## 12. 验证与巡检

```bash
npm test            # server vitest 全量 + 游戏素材校验 + 玩家前端守护校验
npm run audit:ui    # 页面路由 / 关键接口异常审计
```

- 健康检查：`GET /api/health` 返回 `{ status: 'ok', version, serverTime }`（含 DB 连通性探测）。
- 日志：`LOG_LEVEL` 控制；定时任务错误带 `[job]` / `[bot]` 前缀。

## 13. 常见故障速查

| 症状 | 根因 | 处置 |
|---|---|---|
| 全站写操作报「无法连接服务器」，读接口正常 | HTTP 非安全上下文缺 `crypto.randomUUID`（旧产物） | 重新构建前端（内置 polyfill）或跑 `bin/patch-insecure-context.py` |
| 登录后立刻掉线 / Cookie 不下发 | 生产模式 HTTP 访问但 `COOKIE_SECURE` 未设 false | `.env` 设 `COOKIE_SECURE=false`（上 HTTPS 后改回） |
| `/api/me`、钓鱼、排行榜全 500 | 老库缺 `gear_items` 新列（0022 未跑） | `npm run db:migrate -w server` |
| 公会相关接口报表不存在 | 老库 0017 卡住缺 `guild_trophies` 等 | 同上，0017 已幂等补建 |
| 后台手动开献祭轮后捐赠提示「窗口期已结束」 | 旧版窗口锚定 10:00 | 已修复：手动开轮按 `opensAt` 重锚窗口（升级即可） |
| 快进/复位测试时间后签到报 500 | 旧版签到主键冲突 | 已修复：按日期精确去重 + `onConflictDoNothing`（升级即可） |
| 反代后响应乱码/解压失败 | 反代改写了 `Content-Encoding` | 反代透传，勿二次压缩 |
| 个人赛/公会赛/献祭凌晨提前 8 小时触发（如 10:00 的赛 02:00 激活） | 时区语义分裂：naive 时间列存 UTC 墙钟，但原生 SQL 绑裸 Date 被 node-pg 按本地时区序列化、PG 丢弃偏移 | 0.27.1 已修复（统一绑 `.toISOString()`）；升级即可，无需修数据（已排期的未来赛事字面量本身正确）。保持 PG 会话时区为 UTC |
| 信息页版本号/更新日志停在旧版，重新构建部署也不刷新 | 玩家 bundle 文件名固定 + `?v=` 参数未变，immutable 一年强缓存永远命中旧 URL | 0.27.2 起 `?v=` 绑定发布版本并有守护断言；升级后老玩家需一次强制刷新（Ctrl+F5）或等 index.html 协商缓存生效后自动带新 `?v=` 加载 |
| 献祭第二轮被多余推迟（涌流上午已结束，第二轮却拖到下午晚些） | 旧公式无条件 14:00 + 全部溢出延长量 | 0.27.2 已修复：第二轮 = max(14:00, 第一轮涌流结束时间)，涌流 14:00 前结束则不顺延 |
| 涌流生效期间新轮次达标，天气/时长毫无反应 | 旧逻辑从本轮达标时间重新起算 4h，新结束时间早于现有涌流 → 天气取最晚者不变 | 0.27.2 已修复：在现有涌流结束时间之上叠加 4h 起（玩家捐赠/人机捐赠/后台手动完成三路径一致） |
| Actions 页看不到 Build & Publish Release / push main 没触发构建 | 工作流 yml 只存在于非默认分支——GitHub 只注册默认分支（main）上的工作流文件 | 把含 `.github/workflows/release-build.yml` 的分支合并进 main 并推送，即刻注册并触发 |
| 部署拉到的 release 不是最新版本 | CI 还没跑完，或测试/构建失败导致未发布（release 停留在上一次成功构建） | 看 Actions 页最新 run 的结论；failed 先修代码重推 main，成功 release 才会更新。可对照 release HEAD 提交信息 `build: <SHA>` 确认 |
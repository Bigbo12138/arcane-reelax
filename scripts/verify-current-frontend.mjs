import fs from 'node:fs';
import path from 'node:path';
const root=process.cwd();
const required=[
  'web/recovered/index.html',
  'web/recovered/assets/index-4tUIWu2j.js',
  'web/recovered/assets/index-Ck9Srn7m.css',
  'web/public/assets/ibm-plex-mono-latin-400-normal-DMJ8VG8y.woff2',
  'web/public/branding/arcane-reelax-lockup.webp',
  'web/public/branding/arcane-reelax-lockup-dark.webp',
  'web/public/world-boss/bosses/sereia.webp',
  'web/public/world-boss/bosses/junhai.webp',
  'web/public/world-boss/bosses/miguang.webp',
  'web/public/world-boss/bosses/wumo.webp',
];
const missing=required.filter(p=>!fs.existsSync(path.join(root,p)));
console.log({currentFrontendFiles:required.length,missing});
if(missing.length) process.exit(1);

// 守护：非安全上下文（http+内网IP）下 crypto.randomUUID 缺失会让全站写操作报“无法连接服务器”。
// index.html 必须在模块 bundle 之前注入 getRandomValues 版 randomUUID polyfill。
const indexHtml=fs.readFileSync(path.join(root,'web/recovered/index.html'),'utf8');
const polyfillAt=indexHtml.indexOf('c.randomUUID = function');
const moduleAt=indexHtml.indexOf('<script type="module"');
const hasPolyfill=indexHtml.includes('getRandomValues')&&polyfillAt>=0&&moduleAt>=0&&polyfillAt<moduleAt;
console.log({insecureContextRandomUuidPolyfill:hasPolyfill});
if(!hasPolyfill){console.error('missing crypto.randomUUID polyfill before module bundle in web/recovered/index.html');process.exit(1);}

// 守护：更新日志首条版本（NS[0].version，即信息页显示的 v 号）必须与
// APP_VERSION（/api/health 与 /api/meta/frontend-release 共用的唯一版本常量）、
// 根 package.json 版本一致，防止发版漏改（曾发生 health 硬编码漏 bump：前端 0.28.0 / health 0.27.3）。
const bundle=fs.readFileSync(path.join(root,'web/recovered/assets/index-barter-lock-82627974d0c8.js'),'utf8');
const nsMatch=bundle.match(/const NS=\[\{"?version"?:\s*"([^"]+)"/);
const constantsSrc=fs.readFileSync(path.join(root,'server/src/constants.ts'),'utf8');
const appVersionMatch=constantsSrc.match(/export const APP_VERSION = '([^']+)'/);
const contentSrc=fs.readFileSync(path.join(root,'server/src/routes/content.ts'),'utf8');
const relUsesConstant=/frontend-release[\s\S]{0,80}?version: APP_VERSION/.test(contentSrc);
const indexSrc=fs.readFileSync(path.join(root,'server/src/index.ts'),'utf8');
const healthUsesConstant=/\/api\/health[\s\S]{0,200}?version: APP_VERSION/.test(indexSrc);
const pkg=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
console.log({releaseVersionConsistency:{bundleLedger:nsMatch?.[1],appVersion:appVersionMatch?.[1],package:pkg.version,frontendReleaseUsesConstant:relUsesConstant,healthUsesConstant}});
if(!nsMatch||!appVersionMatch||nsMatch[1]!==appVersionMatch[1]||pkg.version!==nsMatch[1]||!relUsesConstant||!healthUsesConstant){
  console.error('release version mismatch: bundle NS ledger / APP_VERSION / package.json must be equal, and /api/health + /api/meta/frontend-release must use APP_VERSION (no hardcoded version strings)');
  process.exit(1);
}

// 守护：bundle 缓存版本参数必须等于发布版本。静态资源是 immutable 一年强缓存，
// URL（文件名+?v=）不变则浏览器永远用旧 bundle——信息页版本/更新日志不刷新的根因。
const vMatch=indexHtml.match(/index-barter-lock-82627974d0c8\.js\?v=([^"]+)/);
console.log({bundleCacheBust:{vParam:vMatch?.[1],package:pkg.version}});
if(!vMatch||vMatch[1]!==pkg.version){
  console.error('bundle ?v= cache-bust param must equal package.json version (bump it every release)');
  process.exit(1);
}

// 守护：献祭事件页不得在仅完成 1/2 轮时无条件显示「本期两轮均已完成」；
// 轮次轨道必须显示 scheduled 轮次的计划开启时间。
const hasWaitText=bundle.includes('function sacrificeWaitText');
const oldFallbackGone=!bundle.includes(':"本期两轮均已完成。"');
const railScheduled=bundle.includes('scheduled:"待开启"')&&bundle.includes(':i.status==="scheduled"&&i.opensAt?');
console.log({sacrificeDisplayGuards:{hasWaitText,oldFallbackGone,railScheduled}});
if(!hasWaitText||!oldFallbackGone||!railScheduled){
  console.error('sacrifice display guards failed (wait-text helper / conditional fallback / scheduled rail time)');
  process.exit(1);
}

// 守护：签到卡片渲染器必须支持同类型多项奖励（chests/items/fishVouchers 数组），
// 否则后台配置了「普通券+罕见券」等多项奖励时玩家端只显示第一项。
const multiChest=bundle.includes('...(t.chests??(t.chest?[t.chest]:[])).map');
const multiItem=bundle.includes('...(t.items??(t.item?[t.item]:[])).map');
const multiVoucher=bundle.includes('...(t.fishVouchers??(t.fish?[t.fish]:[])).map');
console.log({checkInMultiRewardRenderer:{multiChest,multiItem,multiVoucher}});
if(!multiChest||!multiItem||!multiVoucher){
  console.error('check-in reward renderer must map chests/items/fishVouchers arrays (multi-entry support)');
  process.exit(1);
}

// 守护：后台「发布公告」表单布局。admin-main.tsx 导入顺序是 pages-more.css → admin.css，
// 同优先级规则后者胜：admin.css 的 .admin-form-card{display:flex} 会覆盖单类
// .admin-form-inline{display:grid}，grid-template-columns 被丢弃而 align-items:end
// 残留为 flex 交叉轴对齐——公告表单字段全部靠右（v0.30.4 二次修复）。因此：
// (1) grid 布局必须用双类 .admin-form-card.admin-form-inline（specificity 更高，与导入顺序解耦）；
// (2) ≤900px 的 media query 必须同步用双类设置 1fr，否则窄屏折单列不生效；
// (3) admin.css 不得定义 .admin-form-inline，其 .admin-form-card 块不得含 align-items。
const adminCss=fs.readFileSync(path.join(root,'web/src/pages/admin.css'),'utf8');
const pagesMoreCss=fs.readFileSync(path.join(root,'web/src/pages/pages-more.css'),'utf8');
const inlineDupInAdmin=/\.admin-form-inline\s*\{/.test(adminCss);
const inlineGridDoubleClass=pagesMoreCss.includes('.admin-form-card.admin-form-inline { display: grid; grid-template-columns: 220px minmax(0, 1fr) 120px auto; align-items: end; }');
const inlineSingleClassGrid=/(?<![\w.])\.admin-form-inline\s*\{[^}]*display:\s*grid/.test(pagesMoreCss);
const inlineNarrowDoubleClass=pagesMoreCss.includes('.admin-form-card.admin-form-inline { grid-template-columns: 1fr; }');
const formCardBlock=(adminCss.match(/\.admin-form-card\s*\{([^}]*)\}/)||[])[1]||'';
const formCardAlignPollution=formCardBlock.includes('align-items');
console.log({adminFormInlineGuard:{duplicateDefinitionInAdminCss:inlineDupInAdmin,doubleClassGridInPagesMore:inlineGridDoubleClass,singleClassGridBanned:inlineSingleClassGrid,narrowDoubleClassInMediaQuery:inlineNarrowDoubleClass,formCardAlignPollutionInAdminCss:formCardAlignPollution}});
if(inlineDupInAdmin||!inlineGridDoubleClass||inlineSingleClassGrid||!inlineNarrowDoubleClass||formCardAlignPollution){
  console.error('.admin-form-card.admin-form-inline must be a double-class selector in pages-more.css (single-class .admin-form-inline { display:grid } loses the cascade to admin.css .admin-form-card { display:flex } imported later; leftover align-items:end then right-aligns every field); the <=900px media query must use the same double class; admin.css must not define .admin-form-inline or put align-items inside .admin-form-card');
  process.exit(1);
}

// 守护：玩家 bundle 必须内置「服务端更新检测」模块（v0.30.4 新增）：轮询 /api/meta/frontend-release，
// 版本不一致时顶部弹窗 + 10 秒倒计时后单次 reload。检测代码以 __arUpdateCheck 为标记，且必须
// 追加在 const NS=[ 账本之后（运行时引用 NS[0].version，需要它已定义）。缺失或位置错误即失败。
const updateMarkerAt=bundle.indexOf('__arUpdateCheck');
const nsLedgerAt=nsMatch?bundle.indexOf('const NS=['):-1;
const updateEndpointPresent=bundle.includes('"/api/meta/frontend-release"')||bundle.includes("'/api/meta/frontend-release'");
const updateAfterNs=nsLedgerAt>=0&&updateMarkerAt>nsLedgerAt;
const updateReloadGuard=bundle.includes("window.__arUpdateCheck=true")&&bundle.includes("location.reload()");
console.log({updateCheckGuard:{markerPresent:updateMarkerAt>=0,endpointPresent:updateEndpointPresent,afterNsLedger:updateAfterNs,reloadGuard:updateReloadGuard}});
if(updateMarkerAt<0||!updateEndpointPresent||!updateAfterNs||!updateReloadGuard){
  console.error('bundle update-check module missing or misplaced: needs __arUpdateCheck polling /api/meta/frontend-release, appended AFTER the NS ledger, with single-reload guard');
  process.exit(1);
}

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

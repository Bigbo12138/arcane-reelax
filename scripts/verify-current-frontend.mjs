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

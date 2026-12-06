import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { APP_VERSION } from './constants.js';

// 守护：/api/health 与 /api/meta/frontend-release 的版本必须来自唯一常量 APP_VERSION，
// 且与根/server package.json 一致。
// 历史 bug（v0.28.0 发布事故）：health 版本是 index.ts 里的硬编码字符串，feature 分支
// bump 时漏改且不在合并冲突文件里被静默保留 → CI 产物「前端 0.28.0 / health 自报 0.27.3」。
// 旧守护只查 bundle NS / frontend-release / package.json 三处，拦不住 health 硬编码。
const indexSrc = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
const contentSrc = readFileSync(new URL('./routes/content.ts', import.meta.url), 'utf8');
const rootPkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const serverPkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

describe('app version single source of truth', () => {
  it('APP_VERSION matches root and server package.json', () => {
    expect(APP_VERSION).toBe(rootPkg.version);
    expect(APP_VERSION).toBe(serverPkg.version);
  });

  it('/api/health uses APP_VERSION, never a hardcoded version string', () => {
    const at = indexSrc.indexOf("app.get('/api/health'");
    expect(at).toBeGreaterThan(0);
    const section = indexSrc.slice(at, at + 300);
    expect(section).toContain('version: APP_VERSION');
    expect(section).not.toMatch(/version: '\d+\.\d+\.\d+'/);
  });

  it('/api/meta/frontend-release uses APP_VERSION, never a hardcoded version string', () => {
    const at = contentSrc.indexOf("app.get('/api/meta/frontend-release'");
    expect(at).toBeGreaterThan(0);
    const section = contentSrc.slice(at, at + 200);
    expect(section).toContain('version: APP_VERSION');
    expect(section).not.toMatch(/version: '\d+\.\d+\.\d+'/);
  });
});
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 回归守护：时区语义分裂 bug（2026-12-05 凌晨个人赛/献祭提前 8 小时触发）。
 *
 * 全库时间列是 naive timestamp（without time zone）。drizzle 读写都按 UTC 墙钟
 * （mapToDriverValue = toISOString()，mapFromDriverValue = new Date(value + '+0000')），自洽。
 * 但原生 sql`` 模板里若直接绑 Date 对象，会绕过 drizzle 映射、走 node-pg 的序列化：
 * node-pg 按【进程本地时区】输出墙钟 + 偏移，PG 解析 naive timestamp 时【丢弃偏移】，
 * 于是比较/写入用的是本地墙钟而非 UTC 墙钟——服务器 TZ=+8 时整体提前 8 小时。
 *
 * 修复约定：原生 sql`` 里所有时间参数必须绑 .toISOString() 字符串（UTC 墙钟，与写入侧归一）。
 * 本测试扫描源码，禁止裸 Date 绑定重新出现。
 */

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// 已知的 Date 型裸绑定（修复前的形态）。绑 .toISOString() 后不再命中。
const DANGEROUS_BINDINGS: Array<{ name: string; re: RegExp }> = [
  { name: '${now}', re: /\$\{now\}/ },
  { name: '${serverNow()}', re: /\$\{serverNow\(\)\}/ },
  { name: '${firstLegendary/Mythic/Exotic/Arcane}', re: /\$\{first(?:Legendary|Mythic|Exotic|Arcane)\}/ },
  // new Date(...) 未紧跟 .toISOString()（如 ${new Date(x)} 或 ${cond ? new Date(x) : null}）
  { name: '${new Date(...)} 未转 ISO', re: /\$\{[^}]*new Date\([^)]*\)(?!\.toISOString)[^}]*\}/ },
];

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkTsFiles(full));
    else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) out.push(full);
  }
  return out;
}

// 提取 sql`...` 模板体（含跨行）。嵌套 sql.join 的内层模板也会被全局扫描单独命中。
function sqlTemplateBodies(source: string): string[] {
  const bodies: string[] = [];
  const re = /sql`([\s\S]*?)`/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) bodies.push(m[1]!);
  return bodies;
}

describe('原生 sql`` 时间参数绑定守护（禁止裸 Date，必须 toISOString）', () => {
  it('server/src 下所有 sql`` 模板都不含裸 Date 绑定', () => {
    const violations: string[] = [];
    for (const file of walkTsFiles(SRC_ROOT)) {
      const source = readFileSync(file, 'utf8');
      const bodies = sqlTemplateBodies(source);
      for (const body of bodies) {
        for (const { name, re } of DANGEROUS_BINDINGS) {
          if (re.test(body)) {
            const rel = file.slice(SRC_ROOT.length + 1).replace(/\\/g, '/');
            violations.push(`${rel}: 裸 Date 绑定 ${name}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('修复点确实使用 toISOString（抽查 jobs 激活/结算与 fishing 里程碑）', () => {
    const jobs = readFileSync(join(SRC_ROOT, 'services', 'jobs.ts'), 'utf8');
    expect(jobs).toContain('${now.toISOString()}');
    const fishing = readFileSync(join(SRC_ROOT, 'routes', 'fishing.ts'), 'utf8');
    expect(fishing).toContain('${firstLegendary.toISOString()}');
    expect(fishing).toContain('${firstArcane.toISOString()}');
    const admin = readFileSync(join(SRC_ROOT, 'routes', 'admin.ts'), 'utf8');
    expect(admin).toContain('new Date(body.expiresAt).toISOString()');
  });
});
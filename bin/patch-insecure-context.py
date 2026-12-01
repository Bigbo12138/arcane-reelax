#!/usr/bin/env python3
"""给 web/dist 的 HTML 注入 crypto.randomUUID 兜底脚本（幂等）。

重新 npm run build 之后需要再次执行本脚本。
"""
import pathlib, sys

MARK_BEGIN = '<!-- reelax-insecure-context-shim: start -->'
MARK_END = '<!-- reelax-insecure-context-shim: end -->'
SHIM = pathlib.Path('/opt/reelax/bin/insecure-context-shim.html').read_text(encoding='utf-8')
ANCHOR = '<meta charset="UTF-8" />'

dist = pathlib.Path('/opt/reelax/app/web/dist')
changed = []
for name in ('index.html', 'admin.html'):
    p = dist / name
    if not p.exists():
        continue
    text = p.read_text(encoding='utf-8')
    if MARK_BEGIN in text:
        # 已在位，先移除旧块再插入，方便升级脚本
        start = text.index(MARK_BEGIN)
        end = text.index(MARK_END) + len(MARK_END) + 1
        text = text[:start] + text[end:]
    if ANCHOR not in text:
        print('SKIP %s: anchor not found' % name)
        continue
    text = text.replace(ANCHOR, ANCHOR + '\n' + SHIM.rstrip('\n'), 1)
    p.write_text(text, encoding='utf-8')
    changed.append(name)

print('PATCHED:', ', '.join(changed) if changed else 'none')

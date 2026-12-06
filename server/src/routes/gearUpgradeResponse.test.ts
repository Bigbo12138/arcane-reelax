import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// 守护：装备强化成功回调（bundle）读取 J.affectedLoadoutSlots.length（无可选链）。
// react-query v5 的 onSuccess 在 try 块内执行，抛错会 dispatch error → mutation 失败 →
// W(TypeError) 弹「无法连接服务器，请检查网络后重试」，而服务端强化事务已提交。
// 历史 bug：/api/gear/:gearId/upgrade 响应漏返回 affectedLoadoutSlots（reforge/limit-break/
// magic-stone/equip 都有），非 magic_stone 装备强化必现。服务端必须补齐该契约字段。
const src = readFileSync(new URL('./inventory.ts', import.meta.url), 'utf8');
const bundle = readFileSync(new URL('../../../web/recovered/assets/index-barter-lock-82627974d0c8.js', import.meta.url), 'utf8');

describe('gear upgrade response satisfies the frontend loadout contract', () => {
  it('frontend onSuccess really reads affectedLoadoutSlots.length (contract exists, no optional chaining)', () => {
    expect(bundle).toContain('J.affectedLoadoutSlots.length>0');
    expect(bundle).not.toContain('J.affectedLoadoutSlots?.length');
  });

  it('upgrade handler returns affectedLoadoutSlots derived from equipped state', () => {
    const start = src.indexOf("app.post('/api/gear/:gearId/upgrade'");
    const end = src.indexOf("app.post('/api/gear/:gearId/reforge'");
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const section = src.slice(start, end);
    expect(section).toContain('affectedLoadoutSlots: updated.isEquipped ? [updated.equippedSlot ?? updated.slot] : []');
  });

  it('all five gear mutation endpoints return affectedLoadoutSlots (upgrade/reforge/limit-break/magic-stone/equip)', () => {
    expect((src.match(/affectedLoadoutSlots/g) ?? []).length).toBeGreaterThanOrEqual(5);
  });
});
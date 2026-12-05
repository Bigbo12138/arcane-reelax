import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// 守护：人机货币管理只能作用于人机账号（@bot.reelax.local），绝不能波及真人玩家；
// add 模式必须用 GREATEST 夹到 0（负数增量不能把货币扣成负值）；操作必须留审计。
const src = readFileSync(new URL('./admin.ts', import.meta.url), 'utf8');
const start = src.indexOf('// ============ 人机货币管理');
const end = src.indexOf("app.post('/api/admin/bots/sync-now'");
const section = src.slice(start, end);

describe('admin bot currency management safety guards', () => {
  it('section is located', () => {
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
  });

  it('bot-only filter: updates are scoped to bot accounts, never all players', () => {
    expect(section).toContain("a.email LIKE '%@bot.reelax.local'");
    expect(section).toContain('.where(BOT_ACCOUNT_COND)');
    // 负向对照：无过滤的全表 update 会波及真人——section 内不得出现裸 update(players) 无 where
    const updateAt = section.indexOf('db.update(schema.players)');
    expect(updateAt).toBeGreaterThan(0);
    const afterUpdate = section.slice(updateAt, updateAt + 400);
    expect(afterUpdate).toContain('.where(BOT_ACCOUNT_COND)');
  });

  it('add mode clamps at zero via GREATEST (negative delta cannot go below 0)', () => {
    expect(section).toContain('GREATEST(0, ${column} + ${body.amount})');
  });

  it('set mode rejects negative amounts; both modes bounded', () => {
    expect(section).toContain("body.mode === 'set' && (body.amount < 0");
    expect(section).toContain('1_000_000_000_000');
  });

  it('currency is a closed enum (no arbitrary column injection) and operation is audited', () => {
    expect(section).toContain("z.enum(['gold', 'relics', 'fragments'])");
    expect(section).toContain("audit(ADMIN_USERNAME, 'bots.currency.update'");
  });
});
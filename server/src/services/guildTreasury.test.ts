import { describe, it, expect } from 'vitest';
import { GUILD_TREASURY_ACTIVITY_TYPES, guildTreasuryTypeAndAmount } from './guildTreasury.js';

const costs = { boostUnitCost: 500_000, identityChangeCost: 5_000_000 };

describe('guildTreasuryTypeAndAmount（金库流水映射守护）', () => {
  it('公会赛奖励入账：type=guild_tournament_reward，金额为正（修复用户报的奖励不显示）', () => {
    expect(guildTreasuryTypeAndAmount({ type: 'guild_tournament_reward', data: { amount: 1_234_567 } }, costs))
      .toEqual({ type: 'guild_tournament_reward', amount: 1_234_567 });
  });

  it('成员存入：type=donation，金额为正', () => {
    expect(guildTreasuryTypeAndAmount({ type: 'donation', data: { amount: 8000 } }, costs))
      .toEqual({ type: 'donation', amount: 8000 });
  });

  it('区域增益：type=boost_purchase，金额=-(units*单价)', () => {
    expect(guildTreasuryTypeAndAmount({ type: 'boost_activated', data: { units: 3 } }, costs))
      .toEqual({ type: 'boost_purchase', amount: -1_500_000 });
  });

  it('名称与简称修改：type=guild_identity_update，金额=-改名成本', () => {
    expect(guildTreasuryTypeAndAmount({ type: 'guild_identity_updated', data: {} }, costs))
      .toEqual({ type: 'guild_identity_update', amount: -5_000_000 });
  });

  it('名称样式修改：type=guild_name_style_update，金额=-data.amount', () => {
    expect(guildTreasuryTypeAndAmount({ type: 'guild_name_style_update', data: { amount: 5_000_000 } }, costs))
      .toEqual({ type: 'guild_name_style_update', amount: -5_000_000 });
  });

  it('缺失 data 时金额安全归零，不抛异常', () => {
    expect(guildTreasuryTypeAndAmount({ type: 'donation', data: null }, costs).amount).toBe(0);
    expect(guildTreasuryTypeAndAmount({ type: 'guild_tournament_reward' }, costs).amount).toBe(0);
  });

  it('金库流水类型白名单必须包含公会赛奖励（否则端点过滤会把它丢掉）', () => {
    expect(GUILD_TREASURY_ACTIVITY_TYPES).toContain('guild_tournament_reward');
    expect(GUILD_TREASURY_ACTIVITY_TYPES).toContain('donation');
  });

  it('负向对照：非金库动态（成员加入）不计入金库流水白名单，金额归零', () => {
    expect(GUILD_TREASURY_ACTIVITY_TYPES as readonly string[]).not.toContain('member_joined');
    expect(guildTreasuryTypeAndAmount({ type: 'member_joined', data: {} }, costs).amount).toBe(0);
  });
});
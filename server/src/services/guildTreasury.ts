import { GUILD_CONFIG } from '../constants.js';

/** 计入金库流水的公会动态类型（与金库金币收支相关） */
export const GUILD_TREASURY_ACTIVITY_TYPES = [
  'donation',
  'guild_tournament_reward',
  'boost_activated',
  'guild_identity_updated',
  'guild_name_style_update',
] as const;

/** 把公会动态映射为前端金库流水条目所需的 type 与 amount（正=入账，负=支出）。
 * 前端识别：donation=成员存入 / guild_tournament_reward=公会赛奖励 /
 * boost_purchase=区域增益 / guild_identity_update=名称与简称修改 / guild_name_style_update=名称样式修改。 */
export function guildTreasuryTypeAndAmount(
  row: { type: string; data?: unknown },
  costs: { boostUnitCost: number; identityChangeCost: number } = GUILD_CONFIG,
): { type: string; amount: number } {
  const data = (row.data ?? {}) as Record<string, any>;
  switch (row.type) {
    case 'donation':
      return { type: 'donation', amount: Number(data.amount ?? 0) };
    case 'guild_tournament_reward':
      return { type: 'guild_tournament_reward', amount: Number(data.amount ?? 0) };
    case 'boost_activated':
      return { type: 'boost_purchase', amount: -(Number(data.units ?? 0) * costs.boostUnitCost) };
    case 'guild_identity_updated':
      return { type: 'guild_identity_update', amount: -costs.identityChangeCost };
    case 'guild_name_style_update':
      return { type: 'guild_name_style_update', amount: -Number(data.amount ?? 0) };
    default:
      return { type: row.type, amount: 0 };
  }
}
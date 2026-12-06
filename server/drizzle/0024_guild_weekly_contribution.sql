-- 0024: 公会贡献实装——成员周贡献统计（税收+捐赠），周界惰性重置（写入时按 week_key 滚动，无需定时任务）
ALTER TABLE guild_members ADD COLUMN IF NOT EXISTS weekly_tax_contributed bigint NOT NULL DEFAULT 0;
ALTER TABLE guild_members ADD COLUMN IF NOT EXISTS weekly_donated_gold bigint NOT NULL DEFAULT 0;
ALTER TABLE guild_members ADD COLUMN IF NOT EXISTS week_key varchar(10) NOT NULL DEFAULT '';
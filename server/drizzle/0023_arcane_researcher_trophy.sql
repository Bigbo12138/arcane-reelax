-- 补建缺失的奥术研究员奖杯定义。
-- player_trophies.trophy_id 外键引用 tournament_trophies(id)，而 seed 历来漏了 arcane_researcher，
-- 导致奥术献祭结算发放参与奖时整条 insert 撞外键（23503）失败、奖杯静默丢失。
-- 幂等：已存在则跳过，老库跑 db:migrate 即补齐，无需重跑 seed。
INSERT INTO "tournament_trophies" ("id", "name", "all_stat_bonus")
VALUES ('arcane_researcher', '奥术研究员', 2)
ON CONFLICT ("id") DO NOTHING;
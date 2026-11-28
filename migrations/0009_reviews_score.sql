-- 2026-11-28（工单【D】前置修复 §6.3①）：reviews.score 独立列。
-- 分数从 result JSON 解耦：种子哨兵化后 result 不再可 json_extract（SQLite 对
-- 非法 JSON 抛错而非返回 NULL——实测 x'5e' 即报 malformed JSON [7500]），而作文列表的
-- latest_score 相关子查询会对该用户全部 review 求值，任何一行 result 非法 = 整个列表 500。
-- ALTER TABLE ADD COLUMN 在 SQLite 是 O(1) 元数据操作，不重写表。
-- ⚠️ 本文件刻意只有一条 ALTER（审计 R2 🟡-1）：migrate.js 的重放容错会把首条 ignorable
--    错误后的语句静默跳过——score 的 json_extract 回填放在 0013 头部（哨兵替换之前），
--    0009 半途失败的重放（ALTER 报 duplicate column 被容错）不会丢掉回填步骤。
ALTER TABLE reviews ADD COLUMN score INTEGER;

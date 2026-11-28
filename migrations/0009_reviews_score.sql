-- 2026-11-28（工单【D】前置修复 §6.3①）：reviews.score 独立列。
-- 分数从 result JSON 解耦：种子哨兵化后 result 不再可 json_extract（SQLite 对
-- 非法 JSON 抛错而非返回 NULL——实测 x'5e' 即报 malformed JSON [7500]），而作文列表的
-- latest_score 相关子查询会对该用户全部 review 求值，任何一行 result 非法 = 整个列表 500。
-- ALTER TABLE ADD COLUMN 在 SQLite 是 O(1) 元数据操作，不重写表。
ALTER TABLE reviews ADD COLUMN score INTEGER;
-- 回填（工单 §8.5 已实测：全部 35 行 result 都有 $.score，不会丢分数）。
-- 必须先于 0013 的哨兵替换执行（文件名序保证）。
UPDATE reviews SET score = json_extract(result, '$.score')
 WHERE score IS NULL AND json_valid(result);

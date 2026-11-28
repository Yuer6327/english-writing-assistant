-- 2026-11-29（工单 §9 清理项）：api_keys 表退役。
-- BYOK 已迁 yuer-billing（加密存储、跨项目复用），本表零读写点（src/ 全量 grep 核查，
-- settings.ts 仅注释提及）；src/utils/crypto.ts（表的历史伴生代码）已一并删除。
-- 表内仅存 1 行 2026-10-25 的历史加密 key——一个再也不会被使用的密钥（已随全库备份留存）。
DROP TABLE IF EXISTS api_keys;

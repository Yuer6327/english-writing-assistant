-- 2026-11-28（工单【D】§6.4）：content_key 列。
-- 非空 = 该行正文在代码常量 SEED_CONTENT[content_key] 里（种子骨架行）；
-- NULL = 该行有真实正文（用户编辑过 copy-on-write / 非种子行）。
-- 只加 drafts 与 reviews：essays.topic_text 保持写真值（261B × 3 读点不值得动），
-- polishes.result 只写不读、直接存摘要（工单 E5.3），两者无需 content_key。
-- ADD COLUMN 在 SQLite 是 O(1) 元数据操作，不重写表。
-- ⚠️ 重放限制（审计 R2 🟡-1）：SQLite 无 ADD COLUMN IF NOT EXISTS——若本文件半途失败重放，
--    首条 duplicate column 被容错后第二条会被静默跳过；下游 0013 随即以「no such column」
--    **响亮失败**（非静默），恢复 = 手动补列或清 d1_migration_state 重放。SQLite 3.35+ 的
--    ALTER 不支持 IF NOT EXISTS，此处无纯 SQL 解，靠下游响亮失败兜底。
ALTER TABLE drafts ADD COLUMN content_key TEXT;
ALTER TABLE reviews ADD COLUMN content_key TEXT;

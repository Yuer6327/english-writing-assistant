-- 2026-11-28（工单【D】§6.4）：content_key 列。
-- 非空 = 该行正文在代码常量 SEED_CONTENT[content_key] 里（种子骨架行）；
-- NULL = 该行有真实正文（用户编辑过 copy-on-write / 非种子行）。
-- 只加 drafts 与 reviews：essays.topic_text 保持写真值（261B × 3 读点不值得动），
-- polishes.result 只写不读、直接存摘要（工单 E5.3），两者无需 content_key。
-- ADD COLUMN 在 SQLite 是 O(1) 元数据操作，不重写表。
ALTER TABLE drafts ADD COLUMN content_key TEXT;
ALTER TABLE reviews ADD COLUMN content_key TEXT;

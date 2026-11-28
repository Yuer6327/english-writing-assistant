-- 2026-11-28：存储清理三件套（工单 E5.2 / E5.4 / E5.3，全部零质量影响）。

-- ① reviewed_text 快照冗余：生产实测 33/33 行与 drafts.text 逐字节相同（纯冗余 44KB）。
--    写路径已改为「与稿件正文完全一致时存 NULL」；「稿件已修改」提示由 PUT /drafts/:id
--    在改正文前回填 NULL 前值实现，NULL 恒不误报。守卫式置 NULL：只在逐字节相等时清，
--    任何不相等行（真实快照）原样保留。
UPDATE reviews SET reviewed_text = NULL
 WHERE reviewed_text IS NOT NULL
   AND reviewed_text = (SELECT text FROM drafts WHERE drafts.id = reviews.draft_id);

-- ② 冗余索引清理（工单 E5.4，均已在生产库 EXPLAIN QUERY PLAN 逐条核对 + 确认存在）：
--    · idx_drafts_essay(essay_id)：被 uq_drafts_version(essay_id, version) 左前缀覆盖（且为覆盖索引）
--    · idx_reviews_essay(essay_id)：全仓无任何 WHERE essay_id 的 reviews 查询
--    · uq_quota_guest_draft(user_id, draft_id, kind)：被 0008 的 uq_quota_guest_draft_lane
--      (user_id, draft_id) 覆盖 —— 游客 ocr 行 draft_id 恒为 NULL，被两索引同时排除，
--      0003 的行集合 ⊆ 0008。回滚 = CREATE INDEX 重建同名即可。
DROP INDEX IF EXISTS idx_drafts_essay;
DROP INDEX IF EXISTS idx_reviews_essay;
DROP INDEX IF EXISTS uq_quota_guest_draft;

-- ③ polishes.result 摘要化（工单 E5.3）：只写不读（详情只取 id/draft_id/mode/created_at、
--    前端从不渲染 state.polishes、导出不含 polishes）。存量行裁掉 versions/learnings 长文本；
--    行级元数据（mode/fragment/instruction/created_at 列）不受影响。新写入已改为摘要对象。
--    审计 R1 🟡#5：全文润色行（mode='full'）的 result 形状是 rewritten/paragraph_changes/summary
--    （无 $.versions）→ 补 paragraph_changes 分支，两类行都裁。
UPDATE polishes SET result = '{"v":2,"kind":"polish-summary","archived":true}'
 WHERE json_valid(result)
   AND (json_extract(result, '$.versions') IS NOT NULL
        OR json_extract(result, '$.paragraph_changes') IS NOT NULL);

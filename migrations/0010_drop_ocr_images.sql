-- 2026-11-28：删除历史手写稿原图（工单【B】，用户已拍板）。
-- 依据：全仓零读取点 —— GET /api/drafts/:id/images 前端从未调用（已删除该端点）、
-- ocr_image_count 从不渲染、导出只含 topic_images、OCR 链路不落库
-- （src/routes/ocr.ts 无 DB. 调用，drafts.text 存的是识别文字）。
-- OCR 文字（drafts.text）与书写质量（handwriting_score）不受影响；
-- 题目照片在 essays.topic_images，不在本迁移范围。
-- ⚠️ 不可逆删除。执行前已做全库备份（english-writing-assistant-backups/backup-pre-resource-2026-11-28.sql）。
-- 注：SQLite UPDATE 只把页放回 freelist，库文件物理大小可能不变（D1 内部复用），不影响正确性。
UPDATE drafts SET ocr_images = NULL WHERE ocr_images IS NOT NULL;

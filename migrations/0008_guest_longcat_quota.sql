-- ============================================================
-- 0008 — 游客 LongCat 体验次数改为运行时可配（/admin 免费额度）
-- ============================================================
-- 背景：0006 用「(user_id, day) 唯一」把游客 LongCat 硬钉在 1 次/天。2026-11-27
-- 起次数来自 system_settings.quota_config（管理员可在 /admin 调 guest.longcat，
-- 默认仍是 1），旧索引会让「调成 3 次」静默无效（第二次 INSERT OR IGNORE 落空）。
--
-- 新的硬约束分两层：
--   · 每稿一次（跨车道）：uq_quota_guest_draft_lane —— 同一游客同一稿最多一条
--     review/longcat 计数（免费通道与 LongCat 互斥，与 0004 的 reviews 唯一索引同口径）；
--   · 每日次数：由 checkReviewGate 预检 + 路由层「先插后验」收敛（essays.ts runReview
--     的 longcat 守卫 SQL：`SELECT COUNT(*) ... < ?` 与 INSERT 在同一条语句内，
--     D1 写串行化保证计数判定原子，不会超发）。

DROP INDEX IF EXISTS uq_quota_guest_longcat_day;

-- 游客同一稿最多一条「占次数」的计数（review=免费次数 / longcat=体验次数），
-- 跨车道每稿一次；登录用户不受影响（谓词限定 guest:%）。
-- 幂等自愈：存量重复行只留最早一条（正常情况下不存在；draft_id 为空的行不参与，
-- 避免 NULL 分组把无稿计次误删）。
DELETE FROM quota_events
 WHERE user_id LIKE 'guest:%' AND kind IN ('review', 'longcat')
   AND draft_id IS NOT NULL
   AND id NOT IN (
     SELECT MIN(id) FROM quota_events
      WHERE user_id LIKE 'guest:%' AND kind IN ('review', 'longcat') AND draft_id IS NOT NULL
      GROUP BY user_id, draft_id
   );

CREATE UNIQUE INDEX IF NOT EXISTS uq_quota_guest_draft_lane
  ON quota_events(user_id, draft_id)
  WHERE draft_id IS NOT NULL AND user_id LIKE 'guest:%' AND kind IN ('review', 'longcat');

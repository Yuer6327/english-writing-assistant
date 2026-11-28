-- 2026-11-28（P1/P2）：批改任务表 —— 批改迁 Cloudflare Workflows 后的任务账本 + 跨 isolate 并发锁。
-- 旧并发锁是进程内 Map（inflight.ts，isolate 各一份、跨 isolate 无保护、isolate 崩溃锁消失）；
-- review 改走工作流后请求立即返回，必须用持久化任务行承载状态与互斥。
-- id = UUID，同时作为 workflow instance id（满足 instance id 规则 ^[a-zA-Z0-9_][a-zA-Z0-9-_]*$ ≤100）。
-- 全部 DDL 带 IF NOT EXISTS（审计 R2 🟡-1）：半途失败重放时，首条报 duplicate 被容错后
-- 不再吞掉后面的索引——三类语句各自幂等可重放。
CREATE TABLE IF NOT EXISTS review_jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  essay_id INTEGER NOT NULL,
  draft_id INTEGER NOT NULL,
  mode TEXT NOT NULL DEFAULT 'platform',   -- platform | byok（BYOK 不参与并发锁，与旧 Map 口径一致）
  lane TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',  -- running | complete | failed | canceled
  hold_id TEXT,                            -- billing 预扣 id（platform+hold 模式失败时释放）
  hold_mode TEXT NOT NULL,                 -- hold | free | byok
  started_at INTEGER NOT NULL,             -- epoch ms（POST 路由入口时刻，与 aiDeadline 锚点一致）
  finished_at INTEGER,
  result_json TEXT,                        -- complete 时的最终响应体（与旧 200 响应同形状；48h 后修剪）
  error TEXT,                              -- failed 时的 {error, code?, rate_limited?} JSON
  review_id INTEGER,                       -- persist 步 INSERT 成功后立即回填：终态化对账依据——
                                           -- review 已落库时绝不许标 failed（诱导重试=付费双烧，审计 R1-B 🟠-1）
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_review_jobs_user ON review_jobs(user_id, status);
-- 跨 isolate 并发锁：同用户同时至多一笔 platform 批改在飞（UNIQUE 部分索引，INSERT 撞即 429）。
-- BYOK 不占锁（mode='byok' 不落索引谓词）。
CREATE UNIQUE INDEX IF NOT EXISTS uq_review_jobs_running ON review_jobs(user_id) WHERE status = 'running' AND mode = 'platform';

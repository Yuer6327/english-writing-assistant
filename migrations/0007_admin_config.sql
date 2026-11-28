-- ============================================================
-- 0007 — 运行时配置（管理员可视化调整免费额度）
-- ============================================================
-- 背景（docs/ADMIN-CONFIG.md）：免费额度的数值单源从硬编码常量迁到
-- system_settings.quota_config（JSON），管理员在 /admin 页修改、60s isolate 缓存生效。
-- 服务商/模型目录仍以 billing catalog 为唯一源，本库不存模型表。
--
-- admin_audit：配置面可发放免费容量（把游客每日次数调到 200 等于放开刷），
-- 每次写操作必须留 who/action/before/after 溯源（与 billing catalog_audit 同构）。

CREATE TABLE IF NOT EXISTS system_settings (
  key        TEXT PRIMARY KEY,          -- 'quota_config'
  value      TEXT NOT NULL,             -- JSON
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS admin_audit (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  actor      TEXT NOT NULL,             -- 管理员 userId（服务端从会话注入，不信客户端）
  actor_name TEXT,
  action     TEXT NOT NULL,             -- quota.update
  target     TEXT,
  before     TEXT,
  after      TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_created ON admin_audit(id DESC);

// ============================================================
// index.ts — Worker 入口：Hono app + 静态资源服务
// ============================================================

import { Hono } from 'hono';
import { trimTrailingSlash } from 'hono/trailing-slash';
import type { Env, Vars } from './types';
import { corsMiddleware, sameOriginGuard, withSecurityHeaders } from './middleware/security';

import authRoutes from './routes/auth';
import essayRoutes from './routes/essays';
import ocrRoutes from './routes/ocr';
import promptRoutes from './routes/prompts';
import settingsRoutes from './routes/settings';
import billingRoutes from './routes/billing';
import adminRoutes from './routes/admin';

const app = new Hono<{ Bindings: Env; Variables: Vars }>();

// ── 中间件（顺序即嵌套层级：安全头最外层，保证任何分支的响应都被覆盖）──
app.use('*', withSecurityHeaders);
// hono access logger 已移除（2026-11-29 降日志量）：成功请求不再各打 2 行（Workers Logs
// 200k events/日免费额度）；异常仍走 console.error/console.warn 全量保留，invocation_logs
// 继续记录每次调用的 outcome（含 exceededCpu/失败标记）。
app.use('*', trimTrailingSlash());

// ── CORS（白名单）+ 写操作同源校验：只作用于 API ──
app.use('/api/*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  await next();
});
app.use('/api/*', corsMiddleware);
app.use('/api/*', sameOriginGuard);

// ── 请求体大小闸门：按 Content-Length 在入口拒绝（旧实现 6MB JSON 也会被完整解析后才截断）──
// /api/ocr 上限 14MB（3 张 ×4MB base64 + JSON 开销）；其余 API 2.5MB（题目 3 图前端压至 ≤300KB/张绰绰有余）
app.use('/api/*', async (c, next) => {
  // chunked / 无 content-length 的请求一律 411：闸门只信显式长度，
  // 否则「缺头按 0 放行」可被 Transfer-Encoding: chunked 绕过（实测 3MB 请求全量解析）
  const raw = c.req.header('content-length');
  if ((c.req.method === 'POST' || c.req.method === 'PUT' || c.req.method === 'PATCH')
      && (raw === undefined || raw === '')) {
    return c.json({ error: '缺少 Content-Length，不接受分块传输', code: 'length_required' }, 411);
  }
  const len = Number(raw || 0);
  const cap = c.req.path.startsWith('/api/ocr') ? 14 * 1024 * 1024 : 2.5 * 1024 * 1024;
  if (len > cap) return c.json({ error: '请求体过大', code: 'payload_too_large' }, 413);
  await next();
});

// ── API 路由 ──
app.route('/api/auth', authRoutes);
app.route('/api', essayRoutes);      // /api/essays..., /api/drafts...
app.route('/api/ocr', ocrRoutes);
app.route('/api/prompts', promptRoutes);
app.route('/api/settings', settingsRoutes);
app.route('/api/billing', billingRoutes);
app.route('/api/admin', adminRoutes);

// ── 健康检查 ──
app.get('/api/health', (c) => c.json({ status: 'ok', time: new Date().toISOString() }));

// ── 未捕获异常统一出口：JSON 而非 HTML「Internal Server Error」──
app.onError((err, c) => {
  console.error('[unhandled]', c.req.method, c.req.path, err instanceof Error ? err.message : err);
  return c.json({ error: '服务器开小差了，请稍后重试' }, 500);
});

// ── 未知 API 路径：明确 404，避免落到静态资源层拿到 index.html ──
app.all('/api/*', (c) => c.json({ error: '接口不存在' }, 404));

// ── 静态资源服务（Workers Assets）──
// Hono 的路由不匹配时交给 assets 处理（SPA fallback 亦然）
app.all('*', async (c) => {
  return c.env.ASSETS.fetch(c.req.raw);
});

// ── 批改工作流入口（P2 迁移）：WorkflowEntrypoint 类必须从主入口导出（与 DO 同规）──
export { ReviewWorkflow } from './workflows/review';

// ── 定时任务（cron 每 5 分钟，见 wrangler.toml [triggers]）：批改任务清扫 ——
// 卡死 running 行终态化 + 释放预扣 + 尽力取消实例；超 48h 已结束行修剪（含 result_json）
import { sweepReviewJobs } from './utils/review-jobs';

export default {
  fetch: (req: Request, env: Env, ctx: ExecutionContext) => app.fetch(req, env, ctx),
  scheduled: (event: ScheduledController, env: Env, ctx: ExecutionContext) => {
    ctx.waitUntil(sweepReviewJobs(env).catch((err) =>
      console.error('[cron] review-jobs 清扫失败:', err instanceof Error ? err.message : err)));
  },
};


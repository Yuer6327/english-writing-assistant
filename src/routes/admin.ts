// ============================================================
// routes/admin.ts — 管理后台 API（挂 /api/admin）
// ============================================================
// 权限：authMiddleware（必须登录）+ role === 'admin' 服务端硬校验。
// 此前 admin 页只在客户端判 role——服务端没有闸门，任何登录用户直接打
// /api/billing/admin/* 都能过（旧代理已下线，但本次新增配置面必须服务端收口）。
//
// 分工（docs/ADMIN-CONFIG.md）：
//   · 模型/车道/默认模型/免费模型 → 透传 billing /internal/catalog-admin/*
//     （模型库单源在 billing；写操作在 billing 落 catalog_audit）
//   · 免费额度 → 本库 system_settings.quota_config（写操作落 admin_audit）
// 生效延迟：本实例写后立即失效缓存；全站最坏 = 本仓 catalog 5min 缓存 / 额度 60s。
// ============================================================

import { Hono } from 'hono';
import type { Env, Vars } from '../types';
import { authMiddleware } from '../middleware/auth';
import { rateLimitHit } from '../utils/rate-limit';
import * as billing from '../utils/billing';
import { getQuotaConfig, saveQuotaConfig, platformInfo, type QuotaConfig } from '../utils/config-store';
import { invalidateCatalogCache, invalidateServiceConfig } from '../utils/api-config';

const admin = new Hono<{ Bindings: Env; Variables: Vars }>();

admin.use('*', authMiddleware);
// 服务端管理员闸门：非 admin 一律 403（不泄漏接口是否存在之外的信息）
admin.use('*', async (c, next) => {
  if (c.get('role') !== 'admin') {
    return c.json({ error: '需要管理员权限', code: 'admin_required' }, 403);
  }
  await next();
});
// 写操作限流：配置面可发放免费容量，被盗会话不能无限刷写
admin.use('*', async (c, next) => {
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    if (rateLimitHit(`admin:w:${c.get('userId')}`, 30, 60_000)) {
      return c.json({ error: '操作过于频繁，请稍后再试', code: 'write_rate_limited' }, 429);
    }
  }
  await next();
});

/** billing 错误 → HTTP 响应（402/409 等直接透传，code 供前端分流）。
 *  401/403 例外：那是**本仓与 billing 之间的内部令牌**问题（WRITING_INTERNAL_TOKEN
 *  缺失/轮换），不是管理员会话失效。原样透传会让前端把 401 当成「登录过期」弹去
 *  统一认证登录页——管理员明明已登录。统一映射成 502 + 内部错误 code。 */
function fail(c: { json: (b: unknown, s: any) => Response }, err: unknown): Response {
  if (err instanceof billing.BillingError) {
    if (err.status === 401 || err.status === 403) {
      console.error('[admin] billing 内部鉴权失败（检查 WRITING_INTERNAL_TOKEN）:', err.message);
      return c.json({ error: '计费服务内部鉴权失败，请联系运维', code: 'billing_internal_auth' }, 502);
    }
    return c.json({ error: err.message, code: err.code }, err.status);
  }
  console.error('[admin] 调用异常:', err instanceof Error ? err.message : err);
  return c.json({ error: '服务暂不可用，请稍后重试' }, 503);
}

/** 把会话身份注入写操作 body（actor 绝不信客户端） */
function withActor(c: { get: (k: string) => any }, body: Record<string, unknown>): Record<string, unknown> {
  return { ...body, actor: c.get('userId'), actorName: c.get('username') };
}

async function readBody(c: any): Promise<Record<string, unknown>> {
  return ((await c.req.json().catch(() => null)) ?? {});
}

// ── 概览：额度 + 模型目录 + 审计（部分降级不拖垮整页）──

admin.get('/overview', async (c) => {
  const quota = await getQuotaConfig(c.env);
  let services: billing.AdminServiceView[] = [];
  let defaults = { defaultLane: 'free', freeServiceId: 'llm:internai-flash' };
  let groups: { group_key: string; name: string; members: number }[] = [];
  let catalogError: string | null = null;
  try {
    const view = await billing.catalogAdmin(c.env);
    services = view.services;
    defaults = view.defaults;
    groups = view.groups;
  } catch (err) {
    catalogError = err instanceof Error ? err.message : String(err);
  }
  return c.json({
    quota,
    defaults,
    services,
    groups,
    catalog_error: catalogError,
    platform: await platformInfo(c.env),
    audit: await mergedAudit(c.env, 50),
  });
});

admin.get('/services', async (c) => {
  // ?fresh=1 仅由写后的局部刷新携带（击穿 billing 30s 目录缓存看到真值）；
  // 首次加载/普通刷新走缓存，避免管理员每次开页都把共享缓存打穿。
  const fresh = c.req.query('fresh') === '1';
  try {
    return c.json(await billing.catalogAdmin(c.env, { fresh }));
  } catch (err) {
    return fail(c, err);
  }
});

admin.put('/services/:id', async (c) => {
  const body = withActor(c, await readBody(c));
  try {
    await billing.catalogAdminUpdateService(c.env, c.req.param('id'), body);
    invalidateCatalogCache();
    // 该服务的 key/baseUrl/model 缓存（g:<id>）也要失效：否则轮换 Key 后本 isolate
    // 5min 内仍用旧凭证（旧 Key 吊销即 401→502）
    invalidateServiceConfig(c.req.param('id'));
    return c.json({ ok: true });
  } catch (err) {
    return fail(c, err);
  }
});

admin.post('/services', async (c) => {
  const body = withActor(c, await readBody(c));
  try {
    const r = await billing.catalogAdminCreateService(c.env, body);
    invalidateCatalogCache();
    invalidateServiceConfig(r.id);
    return c.json({ ok: true, id: r.id });
  } catch (err) {
    return fail(c, err);
  }
});

admin.delete('/services/:id', async (c) => {
  try {
    await billing.catalogAdminDeleteService(c.env, c.req.param('id'), c.get('userId'), c.get('username'));
    invalidateCatalogCache();
    invalidateServiceConfig(c.req.param('id'));
    return c.json({ ok: true });
  } catch (err) {
    return fail(c, err);
  }
});

admin.put('/defaults', async (c) => {
  const body = withActor(c, await readBody(c));
  try {
    const defaults = await billing.catalogAdminUpdateDefaults(c.env, body);
    invalidateCatalogCache();
    // 换免费模型会改变 'free' 车道解析到哪个服务：相关服务凭证缓存一并清空
    invalidateServiceConfig();
    return c.json({ ok: true, defaults });
  } catch (err) {
    return fail(c, err);
  }
});

// ── 免费额度 ──

admin.put('/quota', async (c) => {
  const body = await readBody(c);
  const raw = body.quota;
  // 空体/坏 JSON 绝不能静默落成「默认额度」（等于把配置清空）——显式 400
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return c.json({ error: '缺少 quota 配置对象', code: 'invalid_quota' }, 400);
  }
  try {
    const quota = await saveQuotaConfig(c.env, raw as QuotaConfig, c.get('userId'), c.get('username'));
    return c.json({ ok: true, quota });
  } catch (err) {
    console.error('[admin] 保存额度配置失败:', err instanceof Error ? err.message : err);
    return c.json({ error: '保存额度配置失败，请稍后重试' }, 500);
  }
});

// ── 审计（本库额度 + billing 模型目录，source 字段区分来源）──

async function mergedAudit(env: Env, limit: number): Promise<Record<string, unknown>[]> {
  const cap = Math.max(1, Math.min(100, limit));
  let rows: Record<string, unknown>[] = [];
  try {
    rows = (await env.DB.prepare(
      'SELECT id, actor, actor_name, action, target, before, after, created_at FROM admin_audit ORDER BY id DESC LIMIT ?',
    ).bind(cap).all<Record<string, unknown>>()).results.map(r => ({ ...r, source: 'quota' }));
  } catch (err) {
    // 本库审计不可读也只降级这一块，不拖垮整个 overview
    console.error('[admin] 读取本地审计失败:', err instanceof Error ? err.message : err);
  }
  let catalogRows: Record<string, unknown>[] = [];
  try {
    catalogRows = (await billing.catalogAdminAudit(env, cap)).map(r => ({ ...r, source: 'catalog' }));
  } catch { /* billing 不可用时只展示本库审计 */ }
  return [...rows, ...catalogRows]
    .sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))
    .slice(0, cap);
}

admin.get('/audit', async (c) => {
  const limit = Math.max(1, Math.min(100, parseInt(c.req.query('limit') || '50', 10) || 50));
  return c.json({ audit: await mergedAudit(c.env, limit) });
});

export default admin;

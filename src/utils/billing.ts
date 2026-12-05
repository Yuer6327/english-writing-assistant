// ============================================================
// billing.ts — 计费平台（yuer-billing）Service Binding 客户端
// 方法与 billing Worker 的 /internal/* 端点一一对应；
// 非 2xx 抛 BillingError（挂 code，路由层据此透传 402/409 等）。
// 2026-11-07 per-caller 令牌拆分（审查 §2 S2）：本仓只持有并发送
// WRITING_INTERNAL_TOKEN；billing /admin/* 只收 auth 侧令牌，本仓无权调用——
// 原管理代理方法（gift/tags/codes/orders/...）已删除，管理入口迁统一认证后台。
// ============================================================

import type { Env } from '../types';
import { swrWrap, swrClearAll } from '../lib/swr';

export class BillingError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'BillingError';
    this.status = status;
    this.code = code;
  }
}

/** 计费调用时间预算（W2，与 auth validate 的 3s 同风格）：billing hang 不能拖住业务请求。
 *  · 快调用（settle/config/wallet/catalog/...）5s：超时按 billing_unreachable 降级
 *    （settle/release 失败由 billing cron 过期释放兜底，不阻塞结果交付）。
 *  · hold 15s：hold 是付费车道的准入门禁，预算必须覆盖正常计费慢查（红队 hold_slow
 *    10s 量级的慢账务也在正常范围内）；超时同样 fail-closed 503，孤儿 hold 由 billing
 *    cron 过期释放。免费车道 hold 本就 fire-and-forget，不受此预算影响。 */
const CALL_TIMEOUT_MS = 5000;
const HOLD_TIMEOUT_MS = 15_000;

// 缺失口令的一次性告警（P3 审计，与 middleware/auth.ts 的 AUTH_VALIDATE_TOKEN 同款）：
// WRITING_INTERNAL_TOKEN 运行时缺失 = 每笔 /internal/* 调用都被 billing 401 拒（fail-closed），
// 此前无任何日志可查。首次实际使用时 console.error 一次，模块级标志防刷屏。
let writingInternalTokenWarned = false;

async function call<T>(env: Env, path: string, init?: { method?: string; body?: unknown }, timeoutMs = CALL_TIMEOUT_MS): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (env.WRITING_INTERNAL_TOKEN) headers['X-Internal-Token'] = env.WRITING_INTERNAL_TOKEN;
  else if (!writingInternalTokenWarned) {
    writingInternalTokenWarned = true;
    console.error('[billing] WRITING_INTERNAL_TOKEN missing — all /internal/* calls will 401');
  }
  const body = init?.body !== undefined ? JSON.stringify(init.body) : undefined;
  let resp: Response;
  try {
  // 本地开发回退：wrangler 多 worker dev registry 在部分环境不稳（Network connection lost）。
  // 双门禁（ENABLE_DEV_SESSION=1 且配置了 DEV_BILLING_URL）才走 HTTP 直连——生产两个变量都不配，
  // 恒走 Service Binding；误配单一变量的半开状态直接被门禁挡掉（否则计费流量+内部令牌会发往任意主机）。
  const devDirect = (env.ENABLE_DEV_SESSION || '') === '1' && !!env.DEV_BILLING_URL;
  resp = devDirect
    ? await fetch((env.DEV_BILLING_URL as string).replace(/\/$/, '') + path, { method: init?.method ?? 'GET', headers, body, signal: AbortSignal.timeout(timeoutMs) })
    : await env.BILLING.fetch(`https://yuer-billing${path}`, { method: init?.method ?? 'GET', headers, body, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    console.error('[billing] BILLING.fetch 异常:', err instanceof Error ? err.message : err);
    throw new BillingError('计费服务暂不可用，请稍后重试', 503, 'billing_unreachable');
  }
  const data: any = await resp.json().catch(() => ({ error: '计费服务响应异常' }));
  if (!resp.ok) {
    throw new BillingError(data.error || `计费服务错误（${resp.status}）`, resp.status, data.code);
  }
  return data as T;
}

// ── 业务调用（/internal/*）──

export interface HoldInfo {
  mode: 'free' | 'hold' | 'byok';
  holdId?: string;
  frozen?: number;
  quotaRemaining?: number;
}

/** service：'llm:agnes-flash' / 'llm:deepseek-flash' / 'ocr:baidu' / 'byok'
 *  skipQuota：跳过 billing 的免费额度判定（次数由本 Worker 的 quota_events 按
 *  「成功批改」自计，避免调用失败也扣次数） */
export async function hold(
  env: Env, userId: string, project: string, service: string,
  opts: { estInputTokens?: number; maxOutputTokens?: number; calls?: number; skipQuota?: boolean } = {},
): Promise<HoldInfo> {
  const r = await call<HoldInfo>(env, '/internal/hold', { method: 'POST', body: { userId, project, service, ...opts } }, HOLD_TIMEOUT_MS);
  // 付费车道 hold 即冻结（billing 侧冻结即扣账），可用余额立刻变少：读缓存立即失效。
  // 免费/0 元车道（skipQuota / byok）不动钱包，无需失效。
  if (r.mode === 'hold') swrClearAll();
  return r;
}

export async function settle(
  env: Env, holdId: string,
  usage: {
    promptTokens?: number; completionTokens?: number;
    /** 上游 usage 的输入缓存命中/未命中拆分：billing 按上游实际计费维度计价（N=1） */
    promptCacheHitTokens?: number; promptCacheMissTokens?: number;
    calls?: number;
  },
  /** 可选归属校验：携带即要求 hold.user_id 匹配（纵深防御，2026-11-06 审计） */
  userId?: string,
): Promise<{ charged: number; refunded: number; balance: number }> {
  const r = await call<{ charged: number; refunded: number; balance: number }>(
    env, `/internal/holds/${holdId}/settle`, { method: 'POST', body: { ...usage, userId } },
  );
  swrClearAll(); // 余额/用量已变：读缓存立即失效
  return r;
}

export async function release(
  env: Env, holdId: string, userId?: string,
): Promise<{ refunded: number; balance: number }> {
  const r = await call<{ refunded: number; balance: number }>(
    env, `/internal/holds/${holdId}/release`, { method: 'POST', body: { userId } },
  );
  swrClearAll(); // 余额已变：读缓存立即失效
  return r;
}

/** 静默释放（失败路径兜底，绝不掩盖主错误）。userId 可选透传（hold 归属校验，与 settle 同口径） */
export async function releaseQuietly(env: Env, holdId: string | undefined, userId?: string): Promise<void> {
  if (!holdId) return;
  try { await release(env, holdId, userId); } catch (err) {
    console.error('[billing] release 失败（将被 cron 过期释放兜底）:', err instanceof Error ? err.message : err);
  }
}

export function wallet(env: Env, userId: string): Promise<{ balance: number }> {
  return call(env, `/internal/wallet/${userId}`);
}

export interface ModelConfig {
  provider: string;   // 'agnes' | 'longcat' | 'deepseek' | 'byok' | ...（由 billing catalog 单源下发，客户端不再枚举）
  key: string;
  baseUrl: string | string[];
  model: string;
  vision: { key: string; baseUrl: string; model: string } | null;
  /** 上游协议（缺省 'openai'）。'systemone' = TypeSafe Jev 专有协议，客户端须走 typesafe.ts */
  protocol?: 'openai' | 'systemone';
}

/** modelId：'llm:agnes-flash' / 'llm:deepseek-flash' / 'byok'（明文 Key 仅内网） */
export function config(env: Env, userId: string, modelId: string): Promise<ModelConfig> {
  return call(env, `/internal/config/${userId}/${encodeURIComponent(modelId)}`);
}

export interface ByokStatus {
  configured: boolean;
  baseUrl: string | null;
  model: string | null;
  visionModel: string | null;
  visionBaseUrl: string | null;
  agnes_available: boolean;
}

/** 服务目录条目（GET /internal/catalog 下发的脱敏子集；模型库单源，客户端不自维护模型表）。
 *  免费档 'free' 也是目录里的普通条目（2026-11-23 起服务商由 catalog 决定）。 */
export interface CatalogEntry {
  id: string;              // billing 服务 id（'llm:longcat' 等；hold/settle/config 用）
  lane: string;            // 对外车道短名（前端选项 value，兼容旧 model_id）
  provider: string;        // 'deepseek' | 'longcat' | ...
  tier: 'free' | 'free-quota' | 'paid';
  enabled: boolean;
  heavy: boolean;
  vision: boolean;
  jsonMode: boolean;       // 上游支持 response_format
  displayName: string;     // 下拉显示名（也是响应里 model 展示串）
  hint: string | null;     // 选中提示文案
  streamOnly: boolean;     // 仅流式可用
  maxOutputFactor: number; // max_tokens 放大倍数（reasoning 占预算）
  maxOutputMin: number | null;
  budgetMs: number | null; // AI 时间预算
  thinkingBudget: number | null; // 思考预算（LongCat 系 budget_tokens；null = 不发思考参数）
  reasoningEffort: 'low' | 'high' | 'xhigh' | 'max' | null; // 思考强度（InternAI 系顶层 reasoning_effort）
  imageTokenEstimate: number | null;
  noRetry: boolean;
  /** 游客是否可用该车道（2026-11-27 起由管理员配置，前端/路由据此放行游客） */
  guestAllowed: boolean;
  /** 下拉排序（越小越前） */
  sortOrder: number;
  /** 运行时自定义服务（管理员新增）；自定义 baseUrl 不做 provider 端点覆盖 */
  custom?: boolean;
  /** 固定 temperature（上游只接受特定几档时用，见 ADMIN-CONFIG.md §1.1.2）；null/缺省 = 不设 */
  fixedTemperature?: number | null;
  price: { inputHitPer1k: number; inputMissPer1k: number; outputPer1k: number } | null; // 微积分/1k；null=免费
}

/** 模型库（billing 目录）。TTL 缓存由 api-config.getCatalog 管理（含失败降级口径） */
export async function catalog(env: Env): Promise<CatalogEntry[]> {
  const d = await call<{ services: CatalogEntry[] }>(env, '/internal/catalog');
  return d.services;
}

/** 目录默认项（默认车道 / 免费服务 id / 付费默认车道）。管理员可在 /admin 页调整。 */
export interface CatalogDefaults {
  defaultLane: string;
  freeServiceId: string;
  /** 余额>0 的登录用户未显式选择模型时的默认车道；空串/缺省 = 无此规则（见 ADMIN-CONFIG.md §1.1.1） */
  paidDefaultLane?: string;
}

/** 目录 + 默认项一次取回（api-config 的 5min 缓存用）。旧版 billing 无 defaults 字段时回落推导 */
export async function catalogWithDefaults(
  env: Env,
): Promise<{ services: CatalogEntry[]; defaults: CatalogDefaults }> {
  const d = await call<{ services: CatalogEntry[]; defaults?: Partial<CatalogDefaults> }>(env, '/internal/catalog');
  const services = Array.isArray(d.services) ? d.services : [];
  const free = services.find(s => s.lane === 'free');
  return {
    services,
    defaults: d.defaults && typeof d.defaults.defaultLane === 'string'
      ? {
        defaultLane: d.defaults.defaultLane,
        freeServiceId: d.defaults.freeServiceId ?? free?.id ?? 'llm:internai-flash',
        // 旧 billing 不下发 → 空串（无此规则）；绝不让缺字段变成 undefined 流到业务判断里
        paidDefaultLane: typeof d.defaults.paidDefaultLane === 'string' ? d.defaults.paidDefaultLane : '',
      }
      : { defaultLane: 'free', freeServiceId: free?.id ?? 'llm:internai-flash', paidDefaultLane: '' },
  };
}

/** 用户所属的 billing 标签组（免费额度档位用；游客/无标签返回 []） */
export async function groups(env: Env, userId: string): Promise<string[]> {
  const d = await call<{ groups: string[] }>(env, `/internal/groups/${encodeURIComponent(userId)}`);
  return Array.isArray(d.groups) ? d.groups : [];
}

// ── 管理面（/internal/catalog-admin/*；管理员身份由 writing 的 auth 会话判定，
//    billing 只信任 writing 注入的 actor。所有写操作在 billing 侧落 catalog_audit）──

export interface AdminServiceView {
  id: string;
  /** 对外车道短名；null = 该服务当前没有对外车道（如被免费模型顶替后失去 'free'），
   *  管理面仍列出它（可改显示名/停用/删除），但「设为默认」按钮应禁用。 */
  lane: string | null;
  provider: string;
  tier: 'free' | 'free-quota' | 'paid';
  enabled: boolean;
  /** 内部服务（不下发给客户端的车道，如 decision:jev）：管理页据此禁用「设为免费 / 设为默认」。
   *  2026-12-05 补：此前管理视图不下发该字段，而 jev 满足 freeEligible 全部条件（enabled +
   *  非付费 + 无价 + 有 Key），管理员可点「设为免费」——实测会把免费链路打成 unknown_lane
   *  （游客与余额 0 用户全部无法批改）。服务端写时/读时均已强拒，前端禁用只是体验。 */
  hidden?: boolean;
  builtin: boolean;
  custom: boolean;
  heavy: boolean;
  vision: boolean;
  jsonMode: boolean;
  displayName: string;
  hint: string | null;
  streamOnly: boolean;
  maxOutputFactor: number;
  maxOutputMin: number | null;
  budgetMs: number | null;
  thinkingBudget: number | null;
  reasoningEffort: 'low' | 'high' | 'xhigh' | 'max' | null;
  imageTokenEstimate: number | null;
  noRetry: boolean;
  guestAllowed: boolean;
  sortOrder: number;
  price: { inputHitPer1k: number; inputMissPer1k: number; outputPer1k: number } | null;
  hasKey: boolean;
  secretName: string | null;
  baseUrl?: string;
  upstreamModel?: string;
  overridden: string[];
}

export interface CatalogAdminView {
  services: AdminServiceView[];
  defaults: CatalogDefaults;
  groups: { group_key: string; name: string; members: number }[];
}

/**
 * 管理面目录视图。
 * 默认走 billing 的 30s 目录缓存——GET 不受写限流约束，若每次页面加载都 fresh=1，
 * 任何一次管理员刷新都会击穿所有 isolate 共享的缓存（每次重读三张表）。
 * 只有「刚写完、必须看到真值」的局部刷新才传 fresh=true。
 */
export function catalogAdmin(env: Env, opts: { fresh?: boolean } = {}): Promise<CatalogAdminView> {
  return call<CatalogAdminView>(env, `/internal/catalog-admin${opts.fresh ? '?fresh=1' : ''}`);
}

export async function catalogAdminUpdateService(
  env: Env, id: string, body: Record<string, unknown>,
): Promise<void> {
  await call(env, `/internal/catalog-admin/services/${encodeURIComponent(id)}`, { method: 'PUT', body });
  swrClearAll();
}

export async function catalogAdminCreateService(
  env: Env, body: Record<string, unknown>,
): Promise<{ id: string }> {
  const r = await call<{ id: string }>(env, '/internal/catalog-admin/services', { method: 'POST', body });
  swrClearAll();
  return r;
}

export async function catalogAdminDeleteService(
  env: Env, id: string, actor?: string, actorName?: string,
): Promise<void> {
  await call(env, `/internal/catalog-admin/services/${encodeURIComponent(id)}`, {
    method: 'DELETE', body: { actor, actorName },
  });
  swrClearAll();
}

export async function catalogAdminUpdateDefaults(
  env: Env, body: Record<string, unknown>,
): Promise<CatalogDefaults> {
  const r = await call<{ ok: boolean; defaults: CatalogDefaults }>(
    env, '/internal/catalog-admin/defaults', { method: 'PUT', body });
  swrClearAll();
  return r.defaults;
}

export async function catalogAdminAudit(env: Env, limit = 50): Promise<Record<string, unknown>[]> {
  const d = await call<{ audit: Record<string, unknown>[] }>(
    env, `/internal/catalog-admin/audit?limit=${Math.max(1, Math.min(100, limit))}`);
  return Array.isArray(d.audit) ? d.audit : [];
}

export function byokStatus(env: Env, userId: string): Promise<ByokStatus> {
  return call(env, `/internal/byok/${userId}`);
}

/** 用户自助保存 BYOK（settings 页）：走 /internal/byok/set（原 /admin/byok/set 已随
 *  per-caller 令牌拆分对本仓关闭，审查 §4.3 #8）。 */
export async function byokSet(
  env: Env, userId: string,
  payload: {
    key?: string; baseUrl: string; model: string;
    visionKey?: string; visionBaseUrl?: string; visionModel?: string; clear?: boolean;
  },
): Promise<{ ok: boolean }> {
  const r = await call<{ ok: boolean }>(env, '/internal/byok/set', { method: 'POST', body: { userId, ...payload } });
  // 防御性失效：当前 overview 缓存不含 byok 字段（byok_configured 来自未缓存的
  // byokStatus 直调），此处清缓存无害且为将来 overview 收编 byok 字段时兜底
  swrClearAll();
  return r;
}

export interface BillingOverview {
  balance: number;
  paid_enabled: boolean;
  relay_enabled?: boolean;
  longcat_enabled?: boolean;
  /** 客户端模型库单源（含免费档）；旧版逐车道 flag 保留一个版本兼容 */
  models?: CatalogEntry[];
  quota: Record<string, { service: string; period: string; used: number; limit: number }[]>;
  recent_usage: Record<string, unknown>[];
}

export function overview(env: Env, userId: string, project = 'writing'): Promise<BillingOverview> {
  return call(env, `/internal/overview/${userId}?project=${project}`);
}

// ── 读路径 isolate 缓存（丝滑化）：overview 是设置页余额/用量与批改车道目录的
//    唯一来源（每次进设置页、每次进工作台 loadLaneInfo 都会打一次 billing），
//    TTL 内免一次 binding 往返；billing 抖动时 ≤10min 内回退旧值不致页面挂掉。
//    一致性边界：isolate 缓存跨实例不共享——本实例的一切写路径成功后 swrClearAll()
//    （settle/release/redeem/byokSet/付费 hold），其它实例的读不一致最长窗口 =
//    TTL（45s），由响应 served_age_ms 如实标注、前端印章展示，绝不当实时数据；
//    写后需要真值的场景走 GET /api/billing/me?fresh=1 直查（绕过缓存）。──
const OVERVIEW_TTL_MS = 45_000;

export async function overviewCached(
  env: Env, userId: string, project = 'writing',
): Promise<{ overview: BillingOverview; ageMs: number }> {
  const r = await swrWrap<BillingOverview>(
    `billing:overview:${userId}:${project}`,
    OVERVIEW_TTL_MS,
    () => overview(env, userId, project),
  );
  return { overview: r.value, ageMs: r.ageMs };
}

export function usageView(
  env: Env, userId: string, limit = 50,
): Promise<{ usage: Record<string, unknown>[]; ledger: Record<string, unknown>[] }> {
  return call(env, `/internal/usage/${userId}?limit=${limit}`);
}

export async function redeem(
  env: Env, userId: string, code: string,
): Promise<{ balance: number; points: number }> {
  const r = await call<{ balance: number; points: number }>(env, '/internal/redeem', { method: 'POST', body: { userId, code } });
  swrClearAll(); // 兑换到账：读缓存立即失效
  return r;
}

// ── 管理代理已整体删除（2026-11-07）：/admin/* 只收 auth 侧令牌，本仓无权调用。
// 送分/标签/兑换码/订单等管理入口迁统一认证后台 https://auth.yuer6327.top/admin
// （链接待 auth 子代理产物核对）；用量查询走上方 usageView（/internal/usage，只读）。

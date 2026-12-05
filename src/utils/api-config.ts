// ============================================================
// api-config.ts — AI 车道解析（模型库单源 = billing catalog）
// 车道约定（2026-11-23 修订）：
//   · 'free' 是**稳定车道契约**（前端 value / 游客车道 / 次数门禁都按它判定），
//     但具体服务商由 billing catalog 的 lane='free' 条目决定（当前 = InternAI
//     DeepSeek V4.1 Flash）；换免费服务商只改 billing catalog；
//   · 'byok' 伪车道在客户端硬编码（自备 Key，无服务商目录）；
//   · 其余车道（agnes/longcat/deepseek/...）以 billing /internal/catalog 为唯一源，
//     本文件不维护车道表——加模型只改 billing catalog。
// BYOK 凭证与上游密钥均已上收 yuer-billing（加密存储、跨项目复用）；
// 本文件只负责：车道选择 → 车道归一（catalog 校验）→ 经 Service Binding
// 取明文配置（仅内网），并保留 Agnes 共享额度的限流闸门（lane='agnes' 与预清洗）。
// billing 不可用时的免费链路（2026-11-07 审查 #3 口径修订）：
//   config 走 isolate 缓存（全局 5min）+ 失败回退旧缓存，批改侧免费车道 hold 为
//   fire-and-forget——billing 短暂宕机时免费批改照常（目录同样 5min 缓存；
//   isolate 冷启动 + 从未成功取过配置的窗口除外：key 由 billing 托管）。
// ============================================================

import type { Env, ApiConfig } from '../types';
import { agnesGlobalRateHit, AgnesRateLimitError } from './rate-limit';
import * as billing from './billing';
import type { CatalogEntry } from './billing';
import type { AICallOpts } from './ai';

// ── 硬编码车道：仅 BYOK 伪车道（真正服务不由服务商决定）。
// 免费档 'free' 自 2026-11-23 起改由 billing catalog 单源解析（当前 = InternAI
// DeepSeek V4.1 Flash）：服务 id / 显示名 / 输出放大 / 思考强度都随目录走，
// 换免费服务商只改 billing catalog，不改本仓代码。 ──
export const HARDCODED_LANES: Record<string, string> = {
  byok: 'byok',
};

/**
 * 内部服务（billing catalog 里 `hidden: true`，**不下发**给客户端的车道）→ billing 服务 id。
 * 这类服务不在 `/internal/catalog` 的下发列表里（那里只发「用户可选车道」），
 * 所以不能走 `laneToService` 的目录查询——必须按 service id 直接调 `/internal/config`
 * （billing 侧该端点用 `getServiceDef`，不过滤 hidden，只要求 kind='llm' 且 enabled）。
 *
 * 2026-12-05 修复：此前 `resolveLane(env, userId, 'jev')` 走目录查询，而 jev 的
 * id 是 `decision:jev`、lane 是 `jev`、且整条 hidden → 目录里查不到 → 抛 unknown_lane
 * → 每次批改静默降级（预清洗回落 agnes、定调恒取默认中档）。生产 reviews.meta 佐证：
 * 近 3 天 5 条新链批改的 tone_offset 全部为 1，0 档 / 2 档为 0。
 */
export const INTERNAL_LANES: Record<string, string> = {
  jev: 'decision:jev',
};

// ── 公用免费 API（Agnes）——常量保留（lane='agnes' 的端点覆盖 + 设置页展示用）──
export const AGNES_BASE_URLS = [
  'https://apihub.agnes-ai.cn/v1',   // 中国大陆（Workers 出网实际能通）
  'https://apihub.agnes-ai.com/v1',  // 国际
];
export const AGNES_MODEL = 'agnes-3.0-flash';

/**
 * 上游端点覆盖（env 感知）。仅当 ENABLE_DEV_SESSION=1（本地联调/攻防测试门禁）
 * 且配置了 DEV_AGNES_BASE_URL / DEV_INTERNAI_BASE_URL 时，才把对应车道指向本地 mock；
 * 生产两个变量都不配置，恒走 catalog 下发的官方端点。用于本地无外呼的 AI 链路测试。
 */
export function agnesBaseUrls(env: Env): string | string[] {
  if ((env.ENABLE_DEV_SESSION || '') === '1' && env.DEV_AGNES_BASE_URL) {
    return env.DEV_AGNES_BASE_URL;
  }
  return AGNES_BASE_URLS;
}

/** 免费通道（InternAI）端点覆盖：仅本地 dev mock 使用，生产原样返回 catalog 地址。 */
function internaiBaseUrl(env: Env, baseUrl: string | string[]): string | string[] {
  if ((env.ENABLE_DEV_SESSION || '') === '1' && env.DEV_INTERNAI_BASE_URL) {
    return env.DEV_INTERNAI_BASE_URL;
  }
  return baseUrl;
}

/** 用户可选车道：'free'/'byok' 硬编码 + billing catalog 下发的车道短名。
 *  用 string 而非字面量联合——车道集合由 billing catalog 单源定义，客户端不再枚举。 */
export type Lane = string;

/** 模型目录 + 平台默认值（isolate 内存 TTL 缓存）：一次拉取，所有请求 5 分钟内复用。
 *  2026-11-27 起缓存改存 { services, defaults }（默认车道 / 免费服务 id 由管理员在
 *  billing 侧配置，本仓不再硬编码）。 */
interface CatalogSnapshot {
  services: CatalogEntry[];
  defaults: { defaultLane: string; freeServiceId: string; paidDefaultLane: string };
}

/** 目录/平台默认值不可用时的兜底（与 billing 迁移的初始值一致） */
const FALLBACK_DEFAULTS = { defaultLane: 'free', freeServiceId: 'llm:internai-flash', paidDefaultLane: '' } as const;

let catalogCache: { at: number; data: CatalogSnapshot } | null = null;
/** 失败负缓存：只记「刚刚失败过」，绝不缓存数据本身（旧教训：缓存坏形状会让
 *  resolveLane 全线 TypeError）。作用是 billing 宕机时 /me、OCR、批改不再逐个请求
 *  各等满 5s 超时——30s 内直接按目录不可用快速失败/回落。 */
let catalogFailAt = 0;
const CATALOG_FAIL_TTL_MS = 30_000;
/** 刷新失败时允许回落的旧快照上限（与 billing 侧目录陈旧上限同量级） */
const STALE_MAX_MS = 10 * 60_000;
const CATALOG_TTL_MS = 5 * 60_000;

/** 读取 billing 目录并归一为 { services, defaults }。
 *  兼容两种响应形态：新 billing 下发 `{ services, defaults }`；旧 billing 只下发 services 数组
 *  → defaults 按「lane === 'free' 的服务」与缺省车道推导。失败/形状非法上抛且不缓存
 *  （2026-11-06 审计：曾把 undefined 缓存 5 分钟 → resolveLane 变 TypeError 全线 500）。 */
async function fetchCatalogSnapshot(env: Env): Promise<CatalogSnapshot> {
  // 必须连同 defaults 一起取：只读 services 会把管理员的 default_lane / free_service_id
  // 配置吞掉（默认车道永远是回落值 'free'）。
  const raw = await billing.catalogWithDefaults(env);
  // 空目录一律视为坏响应：billing 目录永远含内置服务（internai/agnes/longcat/…），
  // 空列表只可能来自形状不匹配/迁移未执行。若照常缓存 5min，所有目录车道会变
  // unknown_lane、免费链路跟着塌（billing.catalogWithDefaults 已把坏形状归一成 []，
  // 所以这里的判空是唯一防线）。
  if (!Array.isArray(raw.services) || raw.services.length === 0) {
    throw new billing.BillingError('模型目录响应异常', 503, 'catalog_invalid');
  }
  const services = raw.services;
  const d = raw.defaults as { defaultLane?: unknown; freeServiceId?: unknown; paidDefaultLane?: unknown } | null | undefined;
  // paidDefaultLane 读时复核（billing 侧也复核过一遍，这里是纵深防御）：
  // 必须仍是目录里「启用 + 付费档」的车道，否则按无此规则处理——绝不把用户推向
  // 一个不存在/已停用/其实免费的 lane（会 400 unknown_lane 或静默走免费）。
  const paidRaw = typeof d?.paidDefaultLane === 'string' ? d.paidDefaultLane.trim() : '';
  const paidDefaultLane = paidRaw && services.some((x) => x.lane === paidRaw && x.enabled && x.tier === 'paid')
    ? paidRaw
    : FALLBACK_DEFAULTS.paidDefaultLane;
  return {
    services,
    defaults: {
      defaultLane: typeof d?.defaultLane === 'string' && d.defaultLane ? d.defaultLane : FALLBACK_DEFAULTS.defaultLane,
      freeServiceId: typeof d?.freeServiceId === 'string' && d.freeServiceId
        ? d.freeServiceId
        : services.find((x) => x.lane === 'free')?.id ?? FALLBACK_DEFAULTS.freeServiceId,
      paidDefaultLane,
    },
  };
}

/** 目录快照（缓存优先）。
 *  · 成功：缓存 5min。
 *  · 失败：有 ≤10min 的旧快照则回落（billing 短暂宕机时免费批改照常——免费车道的
 *    serviceId/baseUrl 也来自目录，硬失败会把整条免费链路打死）；否则上抛。
 *  · 失败本身 30s 负缓存：避免宕机期间每个 /me、OCR、批改请求都各等满 5s 超时。 */
async function getCatalogSnapshot(env: Env): Promise<CatalogSnapshot> {
  const now = Date.now();
  if (catalogCache && now - catalogCache.at < CATALOG_TTL_MS) return catalogCache.data;
  const staleUsable = catalogCache && now - catalogCache.at < STALE_MAX_MS ? catalogCache.data : null;
  if (catalogFailAt && now - catalogFailAt < CATALOG_FAIL_TTL_MS) {
    if (staleUsable) return staleUsable;
    throw new billing.BillingError('模型目录暂不可用，请稍后重试', 503, 'catalog_unavailable');
  }
  let data: CatalogSnapshot;
  try {
    data = await fetchCatalogSnapshot(env);
  } catch (err) {
    catalogFailAt = now;
    if (staleUsable) {
      console.warn('[api-config] 目录刷新失败，回落旧快照:',
        err instanceof Error ? err.message : err);
      return staleUsable;
    }
    throw err;
  }
  catalogFailAt = 0;
  catalogCache = { at: now, data };
  return data;
}

/** 拉取模型目录（仅服务列表；调用方兼容旧行为） */
export async function getCatalog(env: Env): Promise<CatalogEntry[]> {
  return (await getCatalogSnapshot(env)).services;
}

/** 平台默认值（默认车道 / 免费服务 id / 付费默认车道）。**永不抛错**：目录不可用时回落
 *  `{ defaultLane: 'free', freeServiceId: 'llm:internai-flash', paidDefaultLane: '' }`（免费链路必须可用）。 */
export async function getCatalogDefaults(
  env: Env,
): Promise<{ defaultLane: string; freeServiceId: string; paidDefaultLane: string }> {
  try {
    return { ...(await getCatalogSnapshot(env)).defaults };
  } catch (err) {
    console.error('[api-config] 目录默认值拉取失败，回落默认:', err instanceof Error ? err.message : err);
    return { ...FALLBACK_DEFAULTS };
  }
}

/** 目录缓存失效（管理写操作成功后调用；同 isolate 立即生效，跨 isolate 等 5min TTL） */
export function invalidateCatalogCache(): void {
  catalogCache = null;
}

// ── billing.config isolate 缓存（2026-11-07 审查 #1：省掉每次 AI 请求 1 次跨 Worker 往返）──
// 缓存键设计（实读 resolveLane→billing.config 返回形状后定）：
//   · 非 byok 服务（agnes/deepseek/longcat/...）：key/baseUrl/model 均为平台级共享凭证，
//     与 userId 无关（billing 按 modelId 确定性下发）→ 全局键 `g:${serviceId}`，TTL 5min（与 catalog 对齐）；
//   · byok：key/baseUrl/model/vision 全部随用户 → 用户键 `u:${userId}`，TTL 60s。
// 用户在设置页保存 BYOK 后由 routes/settings.ts 调 invalidateUserConfig(userId) 立即失效
// （同 isolate 即时生效；跨 isolate 最多滞后 60s，可接受）。账单/余额等用户态不在此缓存。
const configCache = new Map<string, { at: number; cfg: billing.ModelConfig }>();
const CONFIG_GLOBAL_TTL_MS = 5 * 60_000;
const CONFIG_USER_TTL_MS = 60_000;
const CONFIG_CACHE_MAX = 500;

/** billing.config 缓存优先；失败时回退过期旧条目（stale grace——billing 短暂宕机不中断免费链路，
 *  代价最多是 5min/60s 内的旧凭证，凭证轮换由 billing 保证旧 key 短期仍有效）。 */
async function getConfigCached(env: Env, userId: string, serviceId: string): Promise<billing.ModelConfig> {
  const isGlobal = serviceId !== 'byok';
  const key = isGlobal ? `g:${serviceId}` : `u:${userId}`;
  const ttl = isGlobal ? CONFIG_GLOBAL_TTL_MS : CONFIG_USER_TTL_MS;
  const hit = configCache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.cfg;
  try {
    const cfg = await billing.config(env, userId, serviceId);
    // 形状防御：关键字段缺失不缓存（防止把坏响应钉住整个 TTL，同 getCatalog 教训）
    if (!cfg || typeof cfg.key !== 'string' || typeof cfg.model !== 'string' || !cfg.baseUrl) return cfg;
    if (configCache.size >= CONFIG_CACHE_MAX) configCache.clear();
    configCache.set(key, { at: Date.now(), cfg });
    return cfg;
  } catch (err) {
    if (hit) {
      console.error('[api-config] config 拉取失败，回退过期缓存:', err instanceof Error ? err.message : err);
      return hit.cfg;
    }
    throw err;
  }
}

/** 用户相关配置缓存失效（settings 保存 BYOK / 切回 Agnes 后调用） */
export function invalidateUserConfig(userId: string): void {
  configCache.delete(`u:${userId}`);
}

/** 服务级配置缓存失效（管理员改目录后调用）：自定义服务轮换 Key/baseUrl/上游模型、
 *  或内置服务被覆盖时，`g:${serviceId}` 条目会让本 isolate 在 5min 内继续用旧凭证。
 *  不传 serviceId 则清空全部全局（`g:`）条目——目录写操作可能连带改到多条服务。 */
export function invalidateServiceConfig(serviceId?: string): void {
  if (serviceId) {
    configCache.delete(`g:${serviceId}`);
    return;
  }
  for (const key of configCache.keys()) {
    if (key.startsWith('g:')) configCache.delete(key);
  }
}

/** 解析后的配置：ApiConfig + 计费所需的服务档位 id + 目录条目（硬编码车道为 null） */
export interface ResolvedConfig extends ApiConfig {
  /** billing 服务档位（hold/settle 用）；byok 视觉模型解析后仍为 'byok' */
  serviceId: string;
  /** 归一化后的车道（'deepseek' 对外显示为按量计费档） */
  lane: Lane;
  /** catalog 条目（行为参数/显示名来源）；free/byok 硬编码车道为 null */
  entry: CatalogEntry | null;
}

/** 用户默认车道（未显式选择时）：读 billing 平台默认值（管理员可在 /admin 调整）。
 *  **必须校验车道仍然存在且启用**：管理员切换「免费模型」会让旧免费服务失去 lane
 * （例如默认车道是 agnes，随后把 agnes 设为免费模型 → 它的 lane 变成 'free'），
 * 直接返回旧值会让 laneToService 抛 400 unknown_lane，把整条批改链路打死。
 *  目录不可用 / 车道失效时回落 'free'（免费链路必须可用）。BYOK 需显式选择。 */
export async function defaultLane(env: Env, userId: string): Promise<Lane> {
  const lane = (await getCatalogDefaults(env)).defaultLane || 'free';
  // 平台默认是 free（未显式配置）时保留旧语义：已配置自备 Key 的用户默认走 BYOK——
  // 否则他们会在不选车道时被静默切到免费通道，白吃每日次数（BYOK 本不计次）。
  // 管理员显式把默认车道设成其他值（含 byok/付费档）时以此为准。
  if (lane === 'free') {
    // 游客没有钱包/自备 Key：不查 byokStatus（省一次跨 Worker 往返，游客路径是热路径）
    if (userId.startsWith('guest:')) return 'free';
    try {
      const st = await billing.byokStatus(env, userId);
      if (st.configured) return 'byok';
    } catch { /* billing 不可用 → 免费通道（config 解析会给出明确错误） */ }
    return 'free';
  }
  if (lane === 'byok') return lane;
  try {
    const entries = await getCatalog(env);
    return entries.some((e) => e.lane === lane && e.enabled) ? lane : 'free';
  } catch {
    return 'free';
  }
}

/**
 * 批改/精修/润色的默认车道（`model_id` **缺省**时用；显式传一律尊重用户选择）。
 * 2026-12-05：余额>0 的登录用户默认走 `paid_default_lane`（当前 kimi），其余情况
 * 完全沿用 `defaultLane()`：
 *   · 游客 → free（无钱包，付费车道必然 402）
 *   · 余额 = 0 / 钱包查不到 → free（查不到按 0 处理：宁可走免费，绝不把用户推向必然 402 的车道）
 *   · 已配置 BYOK → byok（自带 Key 不计次，不能把这类用户静默切去扣钱）
 *   · 平台没配 paid_default_lane / 车道已停用 → free
 * `defaultLane()` 本身**未改动**——拍照 OCR 仍调它，恒走免费通道（不计费）。
 *
 * 余额口径：`billing.wallet()` 是 hold 冻结后的可用余额（实时，权威）。每次批改请求都查，
 * 不做用户级缓存——批改是异步的，冻结后余额可能降到 0，下次就该回落免费。
 * 余额恰好只剩几微积分的用户会默认付费车道并在 hold 处 402（前端自动回落免费通道重试）。
 */
export async function defaultReviewLane(env: Env, userId: string): Promise<Lane> {
  const base = await defaultLane(env, userId);
  // BYOK 优先：自带 Key 的用户不参与付费默认（否则等于让他们白付钱）
  if (base === 'byok' || userId.startsWith('guest:')) return base;
  let paid: string;
  try {
    paid = (await getCatalogDefaults(env)).paidDefaultLane;
  } catch {
    return base;   // 目录不可用：getCatalogDefaults 内部已兜底，这里再防一层
  }
  if (!paid) return base;
  try {
    const balance = (await billing.wallet(env, userId)).balance;
    // 非有限 / ≤0 一律按「无余额」处理（含钱包查询异常以外的坏形状）
    if (typeof balance !== 'number' || !Number.isFinite(balance) || balance <= 0) return base;
  } catch (err) {
    // 钱包查不到（billing 抖动 / 用户无钱包行）→ 按无余额处理，走免费通道
    console.error('[api-config] 余额查询失败，付费默认车道回落:', err instanceof Error ? err.message : err);
    return base;
  }
  // 车道仍须存在且启用（getCatalogDefaults 已复核，这里是纵深防御：目录缓存与钱包查询之间可能已停用）
  try {
    const entries = await getCatalog(env);
    return entries.some((e) => e.lane === paid && e.enabled && e.tier === 'paid') ? paid : base;
  } catch {
    return base;
  }
}

/** 车道 → 服务 id：硬编码车道直查；内部服务按 id 直取；目录车道查 catalog（enabled 校验，归一为短名）。
 *  目录拉取失败时目录车道上抛（由调用方 aiConfigFail 兜底）；
 *  未知车道抛 400 unknown_lane，停用车道抛 409 model_disabled。 */
async function laneToService(env: Env, lane: Lane): Promise<{ serviceId: string; entry: CatalogEntry | null }> {
  // Object.hasOwn 防原型链键（'constructor'/'hasOwnProperty' 等会 truthy 命中）
  const hardcoded = Object.hasOwn(HARDCODED_LANES, lane) ? HARDCODED_LANES[lane] : undefined;
  if (hardcoded) return { serviceId: hardcoded, entry: null };
  // 内部服务（hidden，不在 /internal/catalog 下发列表里）：按 service id 直取 config，
  // 不查目录（目录里必然查不到 → 旧行为是抛 unknown_lane 静默降级）。
  // entry 恒为 null：消费方（typesafe.ts / preclean.ts）只读 key/baseUrl/model。
  // 启停由 billing 的 /internal/config 判定（enabled=false → 409 model_disabled）。
  const internal = Object.hasOwn(INTERNAL_LANES, lane) ? INTERNAL_LANES[lane] : undefined;
  if (internal) return { serviceId: internal, entry: null };
  let entries: CatalogEntry[];
  try {
    entries = await getCatalog(env);
  } catch (err) {
    // 降级：目录不可用（billing 宕机 / 冷启动未取过）时免费车道仍须可用——
    // 服务 id 取平台默认免费服务，config 走 isolate 里的陈旧缓存（免费链路不能因
    // 目录抖动整体 503）。其余车道无法判定启停，按原错误上抛（aiConfigFail 兜底）。
    if (lane === 'free') {
      const { freeServiceId } = await getCatalogDefaults(env);
      console.error('[api-config] 目录不可用，免费车道回落默认服务:', freeServiceId,
        err instanceof Error ? `(${err.message})` : '');
      return { serviceId: freeServiceId, entry: null };
    }
    throw err;
  }
  const entry = entries.find((e) => e.lane === lane || e.id === lane);
  // 免费车道在目录里找不到时不能抛 unknown_lane：免费链路是游客与余额 0 用户的唯一通路，
  // 因配置错误（free_service_id 指向被 hidden 过滤的服务、或免费服务被停用）全瘫代价过高。
  // 回落平台默认免费服务 id（billing 侧读时复核已保证它是合法的非 hidden 免费服务）；
  // 该服务真被停用时由 /internal/config 的 409 报出，不会静默调通一个坏服务。
  if (!entry && lane === 'free') {
    const { freeServiceId } = await getCatalogDefaults(env);
    console.error('[api-config] 目录里没有 lane=free 的服务，免费车道回落平台默认:', freeServiceId);
    return { serviceId: freeServiceId, entry: null };
  }
  if (!entry) throw new billing.BillingError(`未知模型通道：${lane}`, 400, 'unknown_lane');
  if (!entry.enabled) {
    // 启停统一由 billing catalog 的 effective enabled 决定（日切/停用等日期逻辑只在 billing 侧）
    const msg = entry.id === 'llm:longcat'
      ? '该体验通道已下线，请改用免费通道'
      : '该模型暂不可用';
    throw new billing.BillingError(msg, 409, 'model_disabled');
  }
  return { serviceId: entry.id, entry };
}

/** 按显式车道解析模型配置（路由层用）。
 *  opts.consumeAgnesSlot=false：只解析配置、不发 Agnes 上游请求的路径用（预清洗车道
 *  解析）——共享 18RPM 桶改在「真正要发请求」时扣（工单 §5.6：此前槽位被"只解析不调用"
 *  的路径消耗，真正在跑预清洗的调用反而没被计入）。 */
export async function resolveLane(
  env: Env, userId: string, lane: Lane, opts: { consumeAgnesSlot?: boolean } = {},
): Promise<ResolvedConfig> {
  const { serviceId, entry } = await laneToService(env, lane);
  // Agnes 共享额度闸门：按 provider 判定而不是车道名——管理员可以把免费车道指向
  // Agnes（服务获得 lane='free'），也可把自定义服务标成 agnes；按车道名会漏拦共享桶。
  // 预清洗走 lane='agnes'，同样受此闸门保护（命中即 fail-open 跳过，不影响主链路）。
  if (entry?.provider === 'agnes' && opts.consumeAgnesSlot !== false && agnesGlobalRateHit()) throw new AgnesRateLimitError();
  const cached = await getConfigCached(env, userId, serviceId);
  // 克隆后再做 env 感知改写，避免污染缓存对象（agnes dev mock 只对本请求生效）。
  // 只对内置服务生效：自定义服务的 baseUrl 由管理员填写，必须原样使用——
  // 否则把 provider 填成 agnes/internai 的自定义服务会被覆盖到官方端点（请求打错地方）。
  const cfg = { ...cached };
  if (entry?.custom !== true) {
    if (cfg.provider === 'agnes') cfg.baseUrl = agnesBaseUrls(env);
    else if (cfg.provider === 'internai') cfg.baseUrl = internaiBaseUrl(env, cfg.baseUrl);
  }
  return {
    provider: cfg.provider,
    key: cfg.key,
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    vision: cfg.vision ?? null,
    protocol: cfg.protocol ?? 'openai',
    serviceId,
    lane,
    entry,
  };
}

/** 请求体里的 model_id → 车道（目录车道归一为短名）。
 *  缺省/未知 → `defaultReviewLane`（2026-12-05：余额>0 的登录用户默认付费默认车道，
 *  其余恒为 byok/free；**绝不静默换成用户没选的付费档**——只有平台显式配了
 *  paid_default_lane 且用户确有余额时才是付费车道）；
 *  显式选择的目录车道：目录拉取失败 → 503 显式报错（2026-11-06 审计：静默降级免费档
 *  会违背用户车道选择并白扣每日免费次数）；车道已停用 → 409（早报错优于 hold 时再炸）。 */
export async function laneFromBody(env: Env, userId: string, modelId: unknown): Promise<Lane> {
  const v = typeof modelId === 'string' ? modelId : null;
  if (!v) return defaultReviewLane(env, userId);
  if (Object.hasOwn(HARDCODED_LANES, v)) return v;
  // 内部服务（jev 等）绝不能被用户当成可选车道：它们不在目录里（hidden），
  // 落到下面的「未知车道 → 回落默认」虽然也不会误解析，但那是巧合而非契约。
  // 显式 400 让「前端/接口调用方误传内部车道名」立刻暴露，而不是静默换成默认车道。
  if (Object.hasOwn(INTERNAL_LANES, v)) {
    throw new billing.BillingError(`未知模型通道：${v}`, 400, 'unknown_lane');
  }
  let entries: CatalogEntry[];
  try {
    entries = await getCatalog(env);
  } catch {
    throw new billing.BillingError('模型通道暂不可用，请稍后重试或改用免费通道', 503, 'catalog_unavailable');
  }
  const entry = entries.find((e) => e.lane === v || e.id === v);
  if (!entry) return defaultReviewLane(env, userId);
  if (!entry.enabled) {
    throw new billing.BillingError('该模型暂不可用', 409, 'model_disabled');
  }
  return entry.lane;
}

/** 主模型配置（兼容旧调用：未显式选择车道时用默认车道） */
export async function getUserApiKey(env: Env, userId: string): Promise<ResolvedConfig> {
  return resolveLane(env, userId, await defaultLane(env, userId));
}

/** 视觉模型配置：BYOK 单独配置了视觉模型则用之，否则与主模型相同（含 Agnes，原生支持图片） */
export async function getVisionConfig(env: Env, userId: string, lane?: Lane): Promise<ResolvedConfig> {
  const resolvedLane = lane ?? (await defaultLane(env, userId));
  const cfg = await resolveLane(env, userId, resolvedLane);
  if (cfg.provider === 'byok' && cfg.vision?.model) {
    return { ...cfg, key: cfg.vision.key, baseUrl: cfg.vision.baseUrl, model: cfg.vision.model };
  }
  return cfg;
}

/** 目录条目 → ai.ts 调用参数（response_format 支持性 / 仅流式 / 思考 / 免重试 / 固定温度）。
 *  硬编码车道（null）不传：ai.ts 按模型名正则 + 运行时记忆推断（既有行为）。
 *  配置了 thinkingBudget / reasoningEffort 的模型：默认调用显式关思考——辅助小调用
 *  （语义检测 / 盲评 / 采样，15~40s 死线）烧不起思考；深度调用用 aiDeepOpts。
 *  fixedTemperature：上游只接受特定几档时由目录下发（kimi-k3.1-pro 只接受 {0,0.6,1}），
 *  ai.ts 用它覆盖请求里的 temperature——所有调用点统一，不配的模型行为不变。 */
export function aiCallOpts(entry: CatalogEntry | null | undefined): AICallOpts | undefined {
  if (!entry) return undefined;
  return {
    supportsResponseFormat: entry.jsonMode,
    streamOnly: entry.streamOnly,
    noRetry: entry.noRetry,
    ...(entry.thinkingBudget || entry.reasoningEffort ? { thinking: 'off' as const } : {}),
    ...(typeof entry.fixedTemperature === 'number' && Number.isFinite(entry.fixedTemperature)
      ? { fixedTemperature: entry.fixedTemperature } : {}),
  };
}

/** 深度调用（批改主调用 / 全文润色）：按目录配置开思考（reasoningEffort 优先于 thinkingBudget）。 */
export function aiDeepOpts(entry: CatalogEntry | null | undefined): AICallOpts | undefined {
  const base = aiCallOpts(entry);
  if (!base) return base;
  if (entry?.reasoningEffort) {
    return { ...base, thinking: undefined, reasoningEffort: entry.reasoningEffort };
  }
  if (entry?.thinkingBudget) return { ...base, thinking: entry.thinkingBudget };
  return base;
}

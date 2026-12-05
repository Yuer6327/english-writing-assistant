// ============================================================
// config-store.ts — 运行时配置（免费额度的数值单源）
// ============================================================
// 2026-11-27 起：游客/登录用户的每日批改次数、每天篇数、每篇稿数、OCR 次数、
// LongCat 体验次数、IP 兜底与 billing 标签组档位全部来自 system_settings.quota_config。
// 管理员在 /admin 页修改（/api/admin/quota），代码里的 DEFAULT_QUOTA_CONFIG 只是
// 「缺行 / 坏 JSON / 库不可用」时的回落值——任何地方都不要再把数字硬编码回业务代码。
//
// 缓存：isolate 内存 60s（与 auth validate 同量级）。管理写成功后本实例立即失效；
// 其它实例最坏 60s 后生效——UI 与注释都如实标注，不承诺即时。
// ============================================================

import type { Env } from '../types';
import { getCatalog, getCatalogDefaults } from './api-config';

export interface QuotaConfig {
  guest: {
    reviews: number;      // 每日免费批改次数
    essays: number;       // 每日可建作文数
    drafts: number;       // 每篇最多稿数
    ocr: number;          // 每日 OCR 次数（游客仅百度通道）
    longcat: number;      // 每日 LongCat 体验次数
    ipReview: number;     // IP 级兜底（清 cookie 也受限）
    ipEssay: number;
    ipOcr: number;
    ipLongcat: number;
  };
  member: {
    reviews: number;      // 登录用户每日免费批改次数（基线）
  };
  /** billing 标签组档位：命中组的 reviews 与 member 基线取 max；游客不适用 */
  groups: Record<string, { reviews: number }>;
  /** 游客 LongCat 体验通道总开关（与车道本身的 enabled 是两道独立闸） */
  allowGuestLongcat: boolean;
}

export const DEFAULT_QUOTA_CONFIG: QuotaConfig = {
  guest: { reviews: 3, essays: 1, drafts: 3, ocr: 3, longcat: 1, ipReview: 15, ipEssay: 15, ipOcr: 10, ipLongcat: 3 },
  member: { reviews: 10 },
  groups: {},
  allowGuestLongcat: true,
};

/** 数值上限：200 已远超正常运营尺度，同时挡住「填个 1e9 等于无限」的误操作 */
const MAX_LIMIT = 200;
/** 标签组档位条数上限（每次读配置都要解析这份 JSON，键无限膨胀会拖慢热路径） */
const MAX_GROUPS = 100;
/** 标签组键：billing 侧 user_groups.group_key 只做 trim（可含 . / 大写 / 中文 /
 *  中间空格，如「高三 组」），这里若收紧成 slug 会把管理员建的组静默丢掉
 *  （保存成功但档位不生效）。只挡真正危险的：控制字符、首尾空白、超长，
 *  以及原型链键（下方显式拒绝）。 */
const GROUP_KEY_RE = /^[^\s\x00-\x1f\x7f](?:[^\x00-\x1f\x7f]{0,62}[^\s\x00-\x1f\x7f])?$/u;

/** 单个额度值 → [0, MAX_LIMIT] 内的整数；空串/空白串 = 未提供（回落 fallback），
 *  有限数值越界则**钳到边界**（250 → 200），不静默变成默认值（250 → 10 会把
 *  「调高额度」变成「降回默认」，管理员看不出来）。非数值一律回落 fallback。 */
function intInRange(v: unknown, fallback: number): number {
  if (typeof v === 'string' && v.trim() === '') return fallback;
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  if (!Number.isFinite(n)) return fallback;
  const i = Math.round(n);
  return Math.min(MAX_LIMIT, Math.max(0, i));
}

/** 任意输入 → 合法 QuotaConfig。
 *  `base` 提供未出现字段的回落值：读路径用默认值（`getQuotaConfig` 的坏 JSON/缺行），
 *  写路径用**当前已存配置**（部分提交不能把未提及的字段静默重置成默认——那会把
 *  管理员辛苦配的标签组档位和游客 LongCat 开关一次抹掉）。
 *  未知键丢弃；`groups` 显式提供则整体替换（空对象 = 清空），未提供则沿用 base。 */
export function clampQuotaConfig(raw: unknown, base: QuotaConfig = DEFAULT_QUOTA_CONFIG): QuotaConfig {
  const src = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const g = (src.guest && typeof src.guest === 'object' ? src.guest : {}) as Record<string, unknown>;
  const m = (src.member && typeof src.member === 'object' ? src.member : {}) as Record<string, unknown>;

  let groups: Record<string, { reviews: number }>;
  if (src.groups === undefined || src.groups === null) {
    groups = cloneGroups(base.groups);
  } else {
    const rawGroups = (src.groups && typeof src.groups === 'object' ? src.groups : {}) as Record<string, unknown>;
    groups = {};
    for (const [k, v] of Object.entries(rawGroups)) {
      // 组数封顶：quota_config JSON 在每次读路径都被解析，无限键会拖慢每个请求
      if (Object.keys(groups).length >= MAX_GROUPS) break;
      // default 组不覆盖（基线即 member）；原型链键显式拒绝（JSON 里的 __proto__ 会改对象原型）
      if (!GROUP_KEY_RE.test(k) || k === 'default'
        || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      const r = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
      if (r.reviews === undefined || r.reviews === null) continue;
      groups[k] = { reviews: intInRange(r.reviews, base.member.reviews) };
    }
  }

  return {
    guest: {
      reviews: intInRange(g.reviews, base.guest.reviews),
      essays: intInRange(g.essays, base.guest.essays),
      drafts: intInRange(g.drafts, base.guest.drafts),
      ocr: intInRange(g.ocr, base.guest.ocr),
      longcat: intInRange(g.longcat, base.guest.longcat),
      ipReview: intInRange(g.ipReview, base.guest.ipReview),
      ipEssay: intInRange(g.ipEssay, base.guest.ipEssay),
      ipOcr: intInRange(g.ipOcr, base.guest.ipOcr),
      ipLongcat: intInRange(g.ipLongcat, base.guest.ipLongcat),
    },
    member: { reviews: intInRange(m.reviews, base.member.reviews) },
    groups,
    allowGuestLongcat: typeof src.allowGuestLongcat === 'boolean' ? src.allowGuestLongcat : base.allowGuestLongcat,
  };
}

function cloneGroups(groups: Record<string, { reviews: number }>): Record<string, { reviews: number }> {
  const out: Record<string, { reviews: number }> = {};
  for (const [key, val] of Object.entries(groups)) out[key] = { reviews: val.reviews };
  return out;
}

/** 结构拷贝：缓存对象绝不按引用交给调用方（调用方改写不会污染 isolate 缓存 / 默认值） */
function cloneConfig(cfg: QuotaConfig): QuotaConfig {
  return {
    guest: { ...cfg.guest },
    member: { ...cfg.member },
    groups: cloneGroups(cfg.groups),
    allowGuestLongcat: cfg.allowGuestLongcat,
  };
}

const TTL_MS = 60_000;
let cache: { at: number; value: QuotaConfig } | null = null;

export function invalidateQuotaConfig(): void {
  cache = null;
}

/** 读取（60s isolate 缓存）。缺行 / 坏 JSON → 默认值 + 告警；DB 异常 → 旧缓存或默认值
 *  （同样写 60s 负缓存：期间不再逐请求重试打库，TTL 到了再探一次） */
export async function getQuotaConfig(env: Env): Promise<QuotaConfig> {
  if (cache && Date.now() - cache.at < TTL_MS) return cloneConfig(cache.value);
  try {
    const row = await env.DB.prepare(
      "SELECT value FROM system_settings WHERE key = 'quota_config'",
    ).first<{ value: string }>();
    if (!row?.value) {
      console.warn('[config-store] system_settings 缺少 quota_config，使用默认额度');
      cache = { at: Date.now(), value: DEFAULT_QUOTA_CONFIG };
      return cloneConfig(DEFAULT_QUOTA_CONFIG);
    }
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(row.value);
    } catch {
      // 坏 JSON：优先保留旧缓存，否则默认值；一并写入 60s 缓存，
      // 避免每个请求（/me、每次进作文列表）都重复打库 + 刷警告
      const value = cache?.value ?? DEFAULT_QUOTA_CONFIG;
      console.warn('[config-store] quota_config 不是合法 JSON，回落%s', cache ? '旧缓存' : '默认值');
      cache = { at: Date.now(), value };
      return cloneConfig(value);
    }
    const value = clampQuotaConfig(parsed);
    cache = { at: Date.now(), value };
    return cloneConfig(value);
  } catch (err) {
    // DB 异常（含迁移未应用 / 抖动）：回退旧缓存或默认值，并做 60s 负缓存
    // （缓存旧值也刷新 at：期间每个请求不再重试打库；TTL 到了再探一次）
    const value = cache?.value ?? DEFAULT_QUOTA_CONFIG;
    console.error('[config-store] 读取 quota_config 失败，回落%s:', cache ? '旧缓存' : '默认值',
      err instanceof Error ? err.message : err);
    cache = { at: Date.now(), value };
    return cloneConfig(value);
  }
}

/** 保存（钳制 → 与审计同一 batch 事务写入 → 本实例缓存失效）。返回落库后的值。
 *  钳制以**当前已存配置**为 base：部分提交只改出现的字段，未提及的字段保持原值
 *  （否则 `PUT {quota:{}}` 会把标签组档位、游客 LongCat 开关等一次性抹回默认）。 */
export async function saveQuotaConfig(
  env: Env, cfg: QuotaConfig, actor: string, actorName?: string,
): Promise<QuotaConfig> {
  let before: string | null = null;
  let base: QuotaConfig = DEFAULT_QUOTA_CONFIG;
  try {
    const row = await env.DB.prepare(
      "SELECT value FROM system_settings WHERE key = 'quota_config'",
    ).first<{ value: string }>();
    before = row?.value ?? null;
    if (row?.value) {
      try {
        base = clampQuotaConfig(JSON.parse(row.value));
      } catch { /* 坏 JSON：按默认值作 base */ }
    }
  } catch { /* 读旧值失败不影响写入，before 记 null、base 用默认 */ }

  const next = clampQuotaConfig(cfg, base);
  const after = JSON.stringify(next);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO system_settings (key, value, updated_at) VALUES ('quota_config', ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).bind(after),
    env.DB.prepare(
      `INSERT INTO admin_audit (actor, actor_name, action, target, before, after)
       VALUES (?, ?, 'quota.update', 'quota_config', ?, ?)`,
    ).bind(actor, actorName ?? null, before, after),
  ]);
  cache = { at: Date.now(), value: next };
  return cloneConfig(next);
}

// ── 平台信息（/api/auth/me 与 /api/admin/overview 共用）──

export interface PlatformInfo {
  default_lane: string;
  /** 余额>0 的登录用户未显式选择模型时的默认车道；空串 = 无此规则（2026-12-05，见 ADMIN-CONFIG.md §1.1.1）。
   *  前端据此默认选中，保证下拉框显示与服务端 `defaultReviewLane()` 实际解析一致。 */
  paid_default_lane: string;
  free_lane_name: string;
  guest_lanes: string[];
  /** 游客车道下拉的展示项（lane + 显示名 + 提示）；游客不拉 billing 目录也能拿到名字 */
  guest_lane_options: { lane: string; display_name: string; hint: string | null }[];
}

const PLATFORM_FALLBACK: PlatformInfo = {
  default_lane: 'free',
  paid_default_lane: '',
  free_lane_name: '免费通道',
  guest_lanes: ['free'],
  guest_lane_options: [{ lane: 'free', display_name: '免费通道', hint: null }],
};

/** 平台信息预算：/me 在每次导航的关键路径上（primeSession 预取），目录调用不能拖住它。
 *  目录本身有 5min 缓存 + 30s 失败负缓存，命中时是同步返回；这里只兜住冷启动 / billing 慢
 *  的窗口——超时即回落 fallback（游客少看到一个体验车道，服务端门禁不受影响）。 */
const PLATFORM_BUDGET_MS = 1200;

export async function platformInfo(env: Env): Promise<PlatformInfo> {
  try {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('platform budget exceeded')), PLATFORM_BUDGET_MS);
    });
    // 预算先到时 buildPlatformInfo 仍在跑：必须自带 catch 吞掉后续 rejection，
    // 否则 Promise.race 已 settle、无人接管 → 未处理拒绝（Workers 会打 error 日志）。
    const work = buildPlatformInfo(env);
    work.catch(() => { /* 由 race 的 catch 统一处理；这里只为消除 unhandled rejection */ });
    try {
      return await Promise.race([work, budget]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  } catch (err) {
    console.warn('[config-store] 平台目录不可用/超时，platform 回落默认:',
      err instanceof Error ? err.message : err);
    return {
      ...PLATFORM_FALLBACK,
      guest_lanes: [...PLATFORM_FALLBACK.guest_lanes],
      guest_lane_options: [...PLATFORM_FALLBACK.guest_lane_options],
    };
  }
}

async function buildPlatformInfo(env: Env): Promise<PlatformInfo> {
  // 顺序取：getCatalogDefaults 先拉快照并写入缓存，getCatalog 直接命中，避免并发双拉
  const defaults = await getCatalogDefaults(env);
  const models = await getCatalog(env);
  const free = models.find((m) => m.id === defaults.freeServiceId)
    ?? models.find((m) => m.lane === 'free');
  const guest = new Set<string>(['free']);   // 'free' 永远是游客可用车道
  // LongCat 还有两道独立闸：quota_config.allowGuestLongcat（总开关）与 guest.longcat（次数）。
  // 只隐藏车道而不管这两闸，前端会出现「可选但一点就 403」的选项。
  const qcfg = await getQuotaConfig(env);
  for (const m of models) {
    if (!m.lane || m.lane === 'free' || !m.guestAllowed || !m.enabled) continue;
    // 游客车道必须是免费车道（billing 保存时已拒绝付费开放游客，这里兜底存量脏数据：
    // 让游客选中付费车道只会在 hold 处 402，不如根本不下发）
    if (m.tier === 'paid' || m.price !== null) continue;
    if (m.lane === 'longcat' && (!qcfg.allowGuestLongcat || qcfg.guest.longcat <= 0)) continue;
    guest.add(m.lane);
  }
  // 默认车道同样要校验仍存在且启用：切换免费模型会让旧免费服务失去车道，
  // 前端拿着失效的 default_lane 会选中一个不存在的选项。
  const configured = defaults.defaultLane || PLATFORM_FALLBACK.default_lane;
  const laneOk = configured === 'free' || configured === 'byok'
    || models.some((m) => m.lane === configured && m.enabled);
  // 付费默认车道同款校验（前端拿到失效值会选中不存在的选项 → 提交后 400 unknown_lane）
  const paidConfigured = defaults.paidDefaultLane || '';
  const paidOk = !!paidConfigured
    && models.some((m) => m.lane === paidConfigured && m.enabled && m.tier === 'paid');
  const freeName = free?.displayName || PLATFORM_FALLBACK.free_lane_name;
  const guestOptions: PlatformInfo['guest_lane_options'] = [
    { lane: 'free', display_name: freeName, hint: free?.hint ?? null },
  ];
  for (const m of models) {
    if (!m.lane || m.lane === 'free' || !guest.has(m.lane)) continue;
    guestOptions.push({ lane: m.lane, display_name: m.displayName, hint: m.hint ?? null });
  }
  return {
    default_lane: laneOk ? configured : PLATFORM_FALLBACK.default_lane,
    paid_default_lane: paidOk ? paidConfigured : PLATFORM_FALLBACK.paid_default_lane,
    free_lane_name: freeName,
    guest_lanes: [...guest],
    guest_lane_options: guestOptions,
  };
}

// ============================================================
// quota.ts — 批改次数额度（业务层 · 成功计数）
// ============================================================
// 与 billing 的分工：
//   billing  = 钱（钱包 / 预扣 / 付费档 / BYOK），调 hold 时带 skipQuota 直通免费档；
//   本模块   = 次数（口径是「**成功**批改 N 次」，失败不计数）。
// 计数写入 quota_events，只在拿到合法批改结果并落库前 +1。
//
// 规则（数值全部来自 system_settings.quota_config，见 config-store.ts；此处不再硬编码）：
//   游客（未登录，设备 cookie 标识）：免费通道每日 N 次，且必须是「当天唯一一篇作文的
//        一稿/二稿/三稿」——每篇最多 M 稿、每稿最多成功批改 1 次（跨车道：LongCat 批过的稿
//        同样不能再批）。
//   登录用户：免费通道每日 N 次（命中 billing 标签组的用户取 max(基线, 组档位)）。
//   LongCat 限时免费档：游客每日独立次数（不占免费通道次数）；登录用户不占次数。
//   付费通道（tier='paid'）与自备 Key：按量计费，不占免费次数（由调用方传 countsAsFree=false）。
//
// 「哪些车道算免费次数」不再按车道名枚举：由调用方按 catalog 条目的 tier 算出 countsAsFree。
// ============================================================

import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import type { Env } from '../types';
import { getQuotaConfig, type QuotaConfig } from './config-store';
import * as billing from './billing';

/** 北京日期（与 billing 的 periodKey 同口径，避免跨时区跨日错位） */
export function beijingDay(now: Date = new Date()): string {
  return now.toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
}

export type QuotaScope = 'guest' | 'member';
export type QuotaKind = 'review' | 'ocr' | 'longcat';

export interface QuotaState {
  scope: QuotaScope;
  day: string;
  /** 本用户今日的免费批改次数上限（登录用户已含标签组档位） */
  limit: number;
  used: number;
  remaining: number;
  /** 登录用户基线上限（游客视图也下发：前端「登录后每天 N 次」文案用） */
  member_limit: number;
  /** 游客免费通道上限（登录用户为 null） */
  guest_limit: number | null;
  /** 游客每日 OCR 次数（登录用户为 null） */
  ocr_limit: number | null;
  /** 命中的 billing 标签组（未命中为 null） */
  group: string | null;
  /** 游客 LongCat 体验档（登录用户为 null：LongCat 不计次） */
  longcat_limit: number | null;
  longcat_used: number | null;
  /** 游客专属约束（登录用户为 null / false） */
  essay_limit: number | null;
  essay_used: number | null;
  draft_limit: number | null;
  per_draft_once: boolean;
}

export interface GateFailure {
  ok: false;
  status: 403 | 409 | 429;
  code: string;
  error: string;
}
export type GateResult = { ok: true; state: QuotaState } | GateFailure;

// ── 计数查询 ──

async function usedCount(db: D1Database, userId: string, day: string, kind: QuotaKind): Promise<number> {
  const row = await db.prepare(
    'SELECT COUNT(*) AS n FROM quota_events WHERE user_id = ? AND day = ? AND kind = ?',
  ).bind(userId, day, kind).first<{ n: number }>();
  return row?.n ?? 0;
}

/** 游客今日已建作文数（created_at 存 UTC，按 +8h 归到北京日期） */
async function essaysToday(db: D1Database, userId: string, day: string): Promise<number> {
  const row = await db.prepare(
    "SELECT COUNT(*) AS n FROM essays WHERE user_id = ? AND date(created_at, '+8 hours') = ?",
  ).bind(userId, day).first<{ n: number }>();
  return row?.n ?? 0;
}

/** 该稿是否已经有成功批改记录（游客「每稿只能一次」的判据；LongCat 批过同样算数） */
async function draftReviewed(db: D1Database, userId: string, draftId: number): Promise<boolean> {
  const row = await db.prepare(
    "SELECT 1 AS x FROM quota_events WHERE user_id = ? AND draft_id = ? AND kind IN ('review', 'longcat') LIMIT 1",
  ).bind(userId, draftId).first();
  return !!row;
}

// ── 标签组档位（billing user_group_members）──
// 免费额度不是资金面：billing 不可用时 fail-open 回落 member 基线，绝不因计费抖动拒评。
const groupCache = new Map<string, { at: number; groups: string[] }>();
const GROUP_TTL_MS = 60_000;
const GROUP_CACHE_MAX = 1000;

async function userGroupsCached(env: Env, userId: string): Promise<string[]> {
  const hit = groupCache.get(userId);
  if (hit && Date.now() - hit.at < GROUP_TTL_MS) return hit.groups;
  try {
    const groups = await billing.groups(env, userId);
    if (groupCache.size >= GROUP_CACHE_MAX) groupCache.clear();
    groupCache.set(userId, { at: Date.now(), groups });
    return groups;
  } catch (err) {
    console.error('[quota] 标签组查询失败（回落基线）:', err instanceof Error ? err.message : err);
    // 负缓存：billing 抖动时不要每个请求都重打 5s 超时（/me 与批改门禁都会被拖慢）；
    // 60s 后再探。命中旧值的用户继续按旧档位 fail-open。
    const fallback = hit?.groups ?? [];
    if (groupCache.size >= GROUP_CACHE_MAX) groupCache.clear();
    groupCache.set(userId, { at: Date.now(), groups: fallback });
    return fallback;
  }
}

/** 登录用户 → 每日批改上限：max(member 基线, 命中的各标签组档位) */
export async function resolveReviewLimit(
  env: Env, userId: string, isGuest: boolean, cfg: QuotaConfig,
): Promise<{ limit: number; group: string | null }> {
  if (isGuest) return { limit: cfg.guest.reviews, group: null };
  let limit = cfg.member.reviews;
  let group: string | null = null;
  // 没有配置任何组档位时不必打 billing（默认部署下每次 /me、每次批改都省一次内网调用）
  if (Object.keys(cfg.groups).length === 0) return { limit, group };
  let groupLimit = -1;
  for (const key of await userGroupsCached(env, userId)) {
    // 只用配置对象的自有属性（billing 组名理论上可能是 __proto__ 等原型键）
    const g = Object.hasOwn(cfg.groups, key) ? cfg.groups[key] : undefined;
    if (!g) continue;
    if (group === null || g.reviews > groupLimit) { group = key; groupLimit = g.reviews; }
    if (g.reviews > limit) limit = g.reviews;
  }
  return { limit, group };
}

// ── 对外：额度状态（前端展示 + 门禁判定共用）──

export async function quotaState(env: Env, userId: string, isGuest: boolean): Promise<QuotaState> {
  const db = env.DB;
  const cfg = await getQuotaConfig(env);
  const day = beijingDay();
  const used = await usedCount(db, userId, day, 'review');
  const { limit, group } = await resolveReviewLimit(env, userId, isGuest, cfg);
  return {
    scope: isGuest ? 'guest' : 'member',
    day,
    limit,
    used,
    remaining: Math.max(0, limit - used),
    member_limit: cfg.member.reviews,
    guest_limit: isGuest ? cfg.guest.reviews : null,
    ocr_limit: isGuest ? cfg.guest.ocr : null,
    group,
    // 总开关关闭时按「无此体验档」下发，前端据此隐藏入口（服务端门禁另有 403 兜底）
    longcat_limit: isGuest && cfg.allowGuestLongcat ? cfg.guest.longcat : null,
    longcat_used: isGuest ? await usedCount(db, userId, day, 'longcat') : null,
    essay_limit: isGuest ? cfg.guest.essays : null,
    essay_used: isGuest ? await essaysToday(db, userId, day) : null,
    draft_limit: isGuest ? cfg.guest.drafts : null,
    per_draft_once: isGuest,
  };
}

// ── 对外：成功计数 ──

/** 成功计数（条件版）：只有紧邻上一条语句（批改结果 INSERT）真的落库（changes()=1）才计次。
 *  用途 = 批改事务里的计次语句。0008 删掉了「游客 LongCat 每日一次」的唯一索引后，
 *  落败的并发请求（日额度/每稿一次守卫让 reviews INSERT 落空）若仍用裸 `INSERT OR IGNORE`
 *  就会写出一条**没有对应批改**的计数行——把日计数器顶到上限，并把该稿永久标成「已批改」。
 *  用 `WHERE (SELECT changes())=1` 把计次绑定到结果落库这一事实（D1 batch 同一事务内）。 */
export function successStmtIfInserted(
  db: D1Database, userId: string, kind: QuotaKind,
  essayId?: number | null, draftId?: number | null,
): D1PreparedStatement {
  return db.prepare(
    `INSERT OR IGNORE INTO quota_events (user_id, day, kind, essay_id, draft_id)
     SELECT ?, ?, ?, ?, ? WHERE (SELECT changes()) = 1`,
  ).bind(userId, beijingDay(), kind, essayId ?? null, draftId ?? null);
}

// ── 对外：门禁 ──

/**
 * 批改前门禁。
 *   · lane='longcat'：游客受每日独立体验次数限制（不占免费次数），每稿一次跨车道生效；
 *     登录用户不判次数。allowGuestLongcat=false 时游客直接 403。
 *   · countsAsFree=true：受每日免费次数限制（游客额外受每稿一次约束）。
 *   · countsAsFree=false（付费/BYOK）：只返回状态，不做次数判定。
 * countsAsFree 由调用方按 catalog 条目的 tier 算出（tier !== 'paid'），不再按车道名枚举。
 */
export async function checkReviewGate(
  env: Env, userId: string, isGuest: boolean,
  opts: { lane: string; draftId: number; countsAsFree: boolean },
): Promise<GateResult> {
  const db = env.DB;
  const cfg = await getQuotaConfig(env);
  const state = await quotaState(env, userId, isGuest);

  // 游客 LongCat 体验档：独立每日次数（成功才计数，见 successStmt kind='longcat'）
  if (opts.lane === 'longcat') {
    if (!isGuest) return { ok: true, state };
    if (!cfg.allowGuestLongcat) {
      return {
        ok: false, status: 403, code: 'guest_longcat_disabled',
        error: 'LongCat 体验通道已关闭，请使用免费通道',
      };
    }
    if (await draftReviewed(db, userId, opts.draftId)) {
      return {
        ok: false, status: 403, code: 'guest_draft_reviewed',
        error: '这稿已经批改过了。写下一篇才能再批改——每稿只评一次（LongCat 与免费通道共用）。',
      };
    }
    if (state.longcat_used! >= cfg.guest.longcat) {
      return {
        ok: false, status: 403, code: 'guest_longcat_limit',
        error: `游客每天可体验 ${cfg.guest.longcat} 次 LongCat 批改，今日已用完；登录后 LongCat 不限次数，或改用免费通道（今日剩余 ${state.remaining} 次）。`,
      };
    }
    return { ok: true, state };
  }

  // 付费/BYOK 车道不占免费次数
  if (!opts.countsAsFree) return { ok: true, state };

  if (isGuest && await draftReviewed(db, userId, opts.draftId)) {
    return {
      ok: false, status: 403, code: 'guest_draft_reviewed',
      error: `这稿已经批改过了。写下一篇才能再批改——游客每天 ${cfg.guest.reviews} 次，每篇最多 ${cfg.guest.drafts} 稿。`,
    };
  }
  if (state.used >= state.limit) {
    return isGuest
      ? {
        ok: false, status: 403, code: 'guest_quota_exhausted',
        error: `游客每天 ${cfg.guest.reviews} 次免费批改已用完，登录后每天 ${cfg.member.reviews} 次。`,
      }
      : {
        ok: false, status: 409, code: 'quota_exhausted',
        error: `今日 ${state.limit} 次免费批改已用完。可切换其他模型通道，或明天再来。`,
      };
  }
  return { ok: true, state };
}

/** 游客建作文门禁：每日 N 篇 */
export async function checkEssayGate(
  env: Env, userId: string, isGuest: boolean,
): Promise<{ ok: true } | GateFailure> {
  if (!isGuest) return { ok: true };
  const cfg = await getQuotaConfig(env);
  const used = await essaysToday(env.DB, userId, beijingDay());
  if (used >= cfg.guest.essays) {
    return {
      ok: false, status: 403, code: 'guest_essay_limit',
      error: `游客每天最多写 ${cfg.guest.essays} 篇（每篇最多 ${cfg.guest.drafts} 稿，共 ${cfg.guest.reviews} 次批改），今天的名额已用完；登录后不限篇数。`,
    };
  }
  return { ok: true };
}

/** 游客建稿门禁：每篇最多 M 稿 */
export async function checkDraftGate(
  env: Env, userId: string, isGuest: boolean, essayId: number, nextVersion: number,
): Promise<{ ok: true } | GateFailure> {
  if (!isGuest) return { ok: true };
  const cfg = await getQuotaConfig(env);
  if (nextVersion > cfg.guest.drafts) {
    return {
      ok: false, status: 403, code: 'guest_draft_limit',
      error: `游客每篇最多 ${cfg.guest.drafts} 稿，登录后可继续写更多稿。`,
    };
  }
  const day = beijingDay();
  // 与建作文时的保留口径一致（reclaimGuestExtraEssays 保留当日 id 最小的前 essays 篇）：
  // 只拒「不在保留名额内」的作文。此前用「其它作文数 >= essays」，管理员把 essays 下调后
  // 存量多篇的游客连被保留的那篇都写不了二稿（当天完全锁死）。
  const rankRow = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM essays WHERE user_id = ? AND date(created_at, '+8 hours') = ? AND id < ?",
  ).bind(userId, day, essayId).first<{ n: number }>();
  if ((rankRow?.n ?? 0) >= cfg.guest.essays) {
    return {
      ok: false, status: 403, code: 'guest_essay_limit',
      error: `游客每天最多写 ${cfg.guest.essays} 篇作文，登录后可以同时写多篇。`,
    };
  }
  return { ok: true };
}

/** 游客 OCR 门禁：仅百度通道 + 每日 N 次；登录用户走 billing 的 ocr:baidu 额度。
 *  返回的 ocrLimit 供成功后做**原子**计次（见 recordGuestOcr）。 */
export async function checkGuestOcrGate(
  env: Env, userId: string, isGuest: boolean, mode: string,
): Promise<{ ok: true; ocrLimit?: number } | GateFailure> {
  if (!isGuest) return { ok: true };
  if (mode !== 'baidu') {
    return {
      ok: false, status: 403, code: 'login_required',
      error: '大模型视觉识别需要登录后使用；游客可先用「百度 OCR」识别手写稿。',
    };
  }
  const cfg = await getQuotaConfig(env);
  const used = await usedCount(env.DB, userId, beijingDay(), 'ocr');
  if (used >= cfg.guest.ocr) {
    return {
      ok: false, status: 403, code: 'guest_ocr_limit',
      error: `游客每天 ${cfg.guest.ocr} 次图片识别，今天已用完；登录后可用大模型识别。`,
    };
  }
  return { ok: true, ocrLimit: cfg.guest.ocr };
}

/** 游客 OCR 成功计次（原子日额度）：仅当今日 kind='ocr' 计数 < limit 时写入。
 *  门禁的 SELECT 与这里的 INSERT 之间存在并发窗口——两个并发请求都能过门禁、
 *  都真的打了百度 OCR（成本已发生），若都无条件计次就会超发。用单条条件 INSERT
 *  （COUNT 子查询 + INSERT 同一语句，D1 写串行化）收敛，落败方丢弃结果并回 429。
 *  返回 true = 已计次；false = 并发落败（已达上限）。 */
export async function recordGuestOcr(
  env: Env, userId: string, limit: number,
): Promise<boolean> {
  const day = beijingDay();
  const r = await env.DB.prepare(
    `INSERT INTO quota_events (user_id, day, kind, essay_id, draft_id)
     SELECT ?, ?, 'ocr', NULL, NULL
     WHERE (SELECT COUNT(*) FROM quota_events WHERE user_id = ? AND day = ? AND kind = 'ocr') < ?`,
  ).bind(userId, day, userId, day, limit).run();
  return (r.meta?.changes ?? 0) > 0;
}

/** 游客 IP 级软兜底限额（清 cookie 也受限；内存计数尽力而为） */
export async function guestIpLimitFor(
  env: Env, scope: 'review' | 'essay' | 'ocr' | 'longcat',
): Promise<number> {
  const cfg = await getQuotaConfig(env);
  switch (scope) {
    case 'review': return cfg.guest.ipReview;
    case 'essay': return cfg.guest.ipEssay;
    case 'ocr': return cfg.guest.ipOcr;
    case 'longcat': return cfg.guest.ipLongcat;
  }
}

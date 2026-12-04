// ============================================================
// routes/essays.ts — 作文 / 稿件 CRUD + 批改 + 精修 / 全文润色
// 挂载于 /api：/essays..., /drafts/:id...
// ============================================================

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Env, Vars } from '../types';
import { userMiddleware } from '../middleware/auth';
import { aiRateLimit, aiConfigFail, rateLimitHit, clientIp, memberWriteLimitHit, agnesGlobalRateHit } from '../utils/rate-limit';
import { callAIStreaming, extractJSON, friendlyAIError, isAIRateLimitError, type AIResult } from '../utils/ai';
import {
  getCatalog, getCatalogDefaults, resolveLane, laneFromBody, aiCallOpts, aiDeepOpts, type Lane, type ResolvedConfig,
} from '../utils/api-config';
import * as billing from '../utils/billing';
import { tryAcquire, releaseSlot, peekInflight } from '../utils/inflight';
import {
  checkReviewGate, quotaState, checkEssayGate, checkDraftGate,
  guestIpLimitFor, beijingDay,
} from '../utils/quota';
import {
  GENRES, fillTemplate,
  FRAGMENT_POLISH_PROMPT, FULL_REWRITE_PROMPT, validatePromptTemplate,
  REVIEW_SYSTEM_PROMPT,
} from '../utils/prompts';
import {
  countWords, sanitizeFragmentPolish, sanitizeFullRewrite, normalizeReviewShape,
} from '../utils/validate';
import { stripInvisible, scanInjection, markSuspiciousSpans } from '../utils/injection';
import { shouldForceHarden } from '../utils/audit';
import { seedSampleEssay } from '../sample/seed';
import { MAX_IMAGES, MAX_IMAGE_CHARS, estimateImageTokens, estimateTextTokens, ALLOWED_IMAGE_RE, ALLOWED_IMAGE_ERROR } from '../utils/limits';
import { resolveSeedContent } from '../sample/seed-content';
import {
  createReviewJob, getReviewJob, finalizeJobAfterFailure, getRunningReviewJob, deleteReviewJob,
  hasRunningReviewJob, REVIEW_JOB_STALE_MS, parseThoughts,
} from '../utils/review-jobs';
// （finalizeReviewJob/markJobReviewId 在 services/review-job.ts 与清扫路径内使用）

const api = new Hono<{ Bindings: Env; Variables: Vars }>();

// ── 常量 ──
const MAX_ESSAY_CHARS = 20_000;

/** 输出上限 = 基础值 × 目录放大倍数（混合推理模型 reasoning 计入 max_tokens 预算，relay/longcat ×3、
 *  deepseek ×2、下限 8192/16384）。倍数/下限由 billing catalog 单源下发（entry），客户端不再按车道枚举。
 *  （P2：批改链路在 services/review-job.ts 内复用本函数与 aiBudgetFor/laneLabel） */
export const maxOutputFor = (entry: billing.CatalogEntry | null | undefined, base: number): number => {
  // isFinite 防呆（R1 验证）：目录条目字段缺失/为 0 时 NaN 会让 max_tokens 整体省略
  if (!entry || !Number.isFinite(entry.maxOutputFactor) || entry.maxOutputFactor <= 1) {
    const min = entry && Number.isFinite(entry.maxOutputMin) ? entry.maxOutputMin! : 0;
    return Math.max(base, min);
  }
  return Math.max(base * entry.maxOutputFactor, Number.isFinite(entry.maxOutputMin!) ? entry.maxOutputMin! : 0);
};

/** 车道时间预算（毫秒）：推理通道思考+生成更慢，心跳保活下放宽到 10 分钟（catalog budgetMs 下发，
 *  缺省 600s 兜底）。等待不烧 token/不占 CPU，预算只是防自掐的天花板，正常速度调用不受影响。
 *  两处用途：辅助链（检测/预清洗/盲评/采样）以路由入口起算封顶；主调用在发起时刻单独取一次
 *  预算（见 runReview mainDeadline）——2026-11-28 调研：180s 链预算下前置链烧 15~35s，
 *  主调用 ~150s 被 ai.ts 逐 chunk deadline 检查自掐，长文批改必超时。 */
export const aiBudgetFor = (entry: billing.CatalogEntry | null | undefined, startedAt: number): number =>
  startedAt + (entry?.budgetMs ?? 600_000);

/** billing 错误 → HTTP 响应（402 等直接透传，code 供前端分流） */
function billingFail(err: unknown): { body: { error: string; code?: string }; status: number } {
  if (err instanceof billing.BillingError) {
    return { body: { error: err.message, code: err.code }, status: err.status };
  }
  console.error('[billing] 调用异常:', err instanceof Error ? err.message : err);
  return { body: { error: '计费服务暂不可用，请稍后重试', code: 'billing_unavailable' }, status: 503 };
}

/** 车道 → 对外标签（前端显示与响应 lane 字段）；目录车道按 tier（longcat 限时 0 元对外同 free） */
export function laneLabel(lane: Lane, entry?: billing.CatalogEntry | null): string {
  if (entry) return entry.tier === 'paid' ? 'paid' : 'free';
  return lane;
}

/** 校验图片数组：每项必须是位图 data URL（拒 SVG 等可携带脚本的 MIME），数量/体积封顶 */
function validImages(images: unknown): { ok: true; images: string[] } | { ok: false, error: string } {
  if (images === undefined || images === null) return { ok: true, images: [] };
  if (!Array.isArray(images)) return { ok: false, error: 'images 需为数组' };
  if (images.length > MAX_IMAGES) return { ok: false, error: `图片最多 ${MAX_IMAGES} 张` };
  for (const img of images) {
    if (typeof img !== 'string' || !ALLOWED_IMAGE_RE.test(img)) {
      return { ok: false, error: ALLOWED_IMAGE_ERROR };
    }
    // base64 字符集校验（比 ocr.ts 更严：禁中间 = / 空白 / URL-safe 变体）：畸形编码在上游报错前就拒
    const b64 = img.slice(img.indexOf(',') + 1);
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
      return { ok: false, error: '图片编码无效（需标准 base64）' };
    }
    if (img.length > MAX_IMAGE_CHARS) return { ok: false, error: '单张图片过大，请压缩后再上传' };
  }
  return { ok: true, images: images as string[] };
}

function parseJsonField<T>(v: unknown, fallback: T, context = ''): T {
  if (typeof v !== 'string' || !v) return fallback;
  try { return JSON.parse(v) as T; } catch {
    console.warn(`[parseJson] JSON 损坏${context ? `（${context}）` : ''}`);
    return fallback;
  }
}

/** 请求体字符串字段统一收敛：JSON 类型混淆（{} / [] / 数字）不再触发 .trim() TypeError → 500 */
function strField(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** 路径/请求体里的自增 id：必须是正整数，否则直接当"不存在"（避免 NaN 绑定与无谓查库） */
function parseId(raw: unknown): number | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** 仅登录用户可用的能力：游客拿到 403（code=login_required），前端弹登录引导而非整页跳转 */
function memberOnly(c: Context<{ Bindings: Env; Variables: Vars }>): Response | null {
  if (!c.get('isGuest')) return null;
  return c.json({ error: '该功能登录后可用（游客仅支持批改）', code: 'login_required' }, 403);
}

/** 游客 IP 级软兜底：清掉 cookie 就能重置次数，IP 计数让刷次数变贵（内存计数，尽力而为）。
 *  scope 分桶：批改/建作文/OCR 的合理频次不同，共用一个桶会互相挤占（过度限制）。 */
function guestIpLimitHit(c: Context<{ Bindings: Env; Variables: Vars }>, scope: string, limit: number): boolean {
  if (!c.get('isGuest')) return false;
  // limit=0 = 关闭该 IP 兜底（语义是「上限」，不是「额度」）：rateLimitHit 在 limit=0 时
  // 恒命中，会把游客整体锁死——而关闭游客的正确旋钮是 quota_config.guest.reviews=0。
  if (!(limit > 0)) return false;
  return rateLimitHit(`guest:ip:${scope}:${clientIp(c)}`, limit, 24 * 3600_000);
}

/** 写路径限流统一响应 */
function writeLimitResponse(c: Context<{ Bindings: Env; Variables: Vars }>): Response {
  return c.json({ error: '操作过于频繁，请稍后再试', code: 'write_rate_limited' }, 429);
}

/**
 * 游客建作文的并发回收：先插入，再看今天名下已有几篇；只保留 id 最小的前
 * essayLimit 篇，其余由各请求自行删除自己的插入。三个并发请求同时通过预检（TOCTOU）时，
 * 每个请求都看到全部插入、只删自己（排名 ≥ essayLimit），最终恰好收敛为 essayLimit 篇 ——
 * 旧实现「先 count 后 insert」没有互斥，实测并发 3 请求能建出 3 篇。
 * 返回 true = 本次插入被回收（应回 403）。
 * essayLimit 由调用方从 quotaState（运行时免费额度配置）读取，本函数不再引用硬编码常量。
 */
async function reclaimGuestExtraEssays(
  db: Env['DB'], userId: string, insertedId: number, essayLimit: number,
): Promise<boolean> {
  const day = beijingDay();
  const rows = (await db.prepare(
    "SELECT id FROM essays WHERE user_id = ? AND date(created_at, '+8 hours') = ? ORDER BY id ASC",
  ).bind(userId, day).all<{ id: number }>()).results;
  const rank = rows.findIndex((r) => r.id === insertedId);
  // 排名在保留名额内（含并发下别人先删、自己已不在列表的情况）→ 留下
  if (rank !== -1 && rank < essayLimit) return false;
  if (rank === -1) return rows.length >= essayLimit;   // 已被回收/删除：按超限处理
  await db.prepare('DELETE FROM essays WHERE id = ? AND user_id = ?').bind(insertedId, userId).run();
  return true;
}

// ============================================================
// 作文 CRUD
// ============================================================

// ── 创建作文 ──
api.post('/essays', userMiddleware, async (c) => {
  const userId = c.get('userId');
  const isGuest = c.get('isGuest');
  const body = ((await c.req.json<{
    title?: string; genre?: string; topic_text?: string;
    topic_images?: string[]; custom_prompt?: string;
  }>().catch(() => null)) ?? ({} as any));

  if (memberWriteLimitHit(c)) return writeLimitResponse(c);
  const title = strField(body.title).trim();
  const topicText = strField(body.topic_text).trim();
  if (!title) return c.json({ error: '标题不能为空' }, 400);
  if (!topicText) return c.json({ error: '题目内容不能为空' }, 400);
  // Object.hasOwn 守卫：'__proto__' 等原型键会被真值判定放过，存库后每次批改 500（实测持久自伤 DoS）
  const genre = body.genre && Object.hasOwn(GENRES, body.genre) ? body.genre : 'sh-gaokao-essay';

  const img = validImages(body.topic_images);
  if (!img.ok) return c.json({ error: img.error }, 400);

  const customPromptRaw = strField(body.custom_prompt).trim();
  const customPrompt = customPromptRaw ? customPromptRaw : null;
  if (customPrompt) {
    const valid = validatePromptTemplate(customPrompt);
    if (!valid.ok) return c.json({ error: valid.error }, 400);
  }

  // 游客 IP 兜底：建作文同样受 IP 计数约束（清 cookie 轮换不能再无限灌作文/图片）
  if (guestIpLimitHit(c, 'essay', await guestIpLimitFor(c.env, 'essay'))) {
    return c.json({ error: '今日请求次数过多，请明天再试或登录使用', code: 'guest_ip_limit' }, 429);
  }

  // 游客：每日篇数/稿数/批改次数全部来自 quota_config（/admin 可调；默认 1 篇 × 3 稿 × 3 次）
  const gate = await checkEssayGate(c.env, userId, isGuest);
  if (!gate.ok) return c.json({ error: gate.error, code: gate.code }, gate.status);

  const result = await c.env.DB.prepare(
    `INSERT INTO essays (user_id, title, genre, topic_text, topic_images, custom_prompt)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(userId, title.slice(0, 200), genre, topicText.slice(0, 8000),
    JSON.stringify(img.images), customPrompt).run();

  // 并发预检绕过回收：预检（count）与插入之间无互斥，N 个并发请求都能通过；
  // 插入后按「保留今日最早一篇」收敛，超出者自删并回 403。
  if (isGuest) {
    // 每日篇数上限来自运行时免费额度配置（quotaState 同一份来源；缺省回落 1）
    const qs = await quotaState(c.env, userId, true);
    const reclaimed = await reclaimGuestExtraEssays(
      c.env.DB, userId, result.meta.last_row_id as number, qs.essay_limit ?? 1);
    if (reclaimed) {
      return c.json({ error: `游客每天最多写 ${qs.essay_limit ?? 1} 篇作文，登录后不限篇数。`, code: 'guest_essay_limit' }, 403);
    }
  }

  return c.json({ essay_id: result.meta.last_row_id as number });
});

// ── 作文列表（含稿件数与最新得分）──
api.get('/essays', userMiddleware, async (c) => {
  const userId = c.get('userId');
  const isGuest = c.get('isGuest');

  // 新用户首次访问：预置示例作文（一次性；标记入 user_flags，用户清空作文后不会重复灌入）
  // 游客不预置：他们要的是空白试用，塞一篇示例会占用"每天 1 篇"的名额
  if (!isGuest) {
    const claim = await c.env.DB.prepare(
      "INSERT OR IGNORE INTO user_flags (user_id, flag) VALUES (?, 'seeded')",
    ).bind(userId).run();
    if (claim.meta.changes === 1) {
      const cnt = await c.env.DB.prepare(
        'SELECT COUNT(*) AS n FROM essays WHERE user_id = ?',
      ).bind(userId).first<{ n: number }>();
      if ((cnt?.n ?? 0) === 0) await seedSampleEssay(c.env.DB, userId);
    }
  }

  const rows = await c.env.DB.prepare(
    `SELECT e.id, e.title, e.genre, e.created_at, e.updated_at,
            (SELECT COUNT(*) FROM drafts WHERE essay_id = e.id) AS draft_count,
            -- score 列（迁移 0009）：分数从 result JSON 解耦。种子哨兵化后 result 不再可
            -- json_extract（SQLite 对非法 JSON 抛错，工单 §6.2 致命坑）；「最新一条」判定
            -- 仍是 ORDER BY id DESC（插入序），语义与旧实现完全一致
            (SELECT r2.score FROM reviews r2 JOIN drafts d2 ON r2.draft_id = d2.id
              WHERE d2.essay_id = e.id ORDER BY r2.id DESC LIMIT 1) AS latest_score
     FROM essays e WHERE e.user_id = ? ORDER BY e.updated_at DESC LIMIT 200`,
  ).bind(userId).all<{ id: number; title: string; genre: string; created_at: string; updated_at: string; draft_count: number; latest_score: number | null }>();

  const essays = rows.results.map(r => ({
    id: r.id, title: r.title, genre: r.genre,
    genre_label: GENRES[r.genre]?.label ?? r.genre,
    draft_count: r.draft_count,
    latest_score: typeof r.latest_score === 'number' ? r.latest_score : null,
    created_at: r.created_at, updated_at: r.updated_at,
  }));
  return c.json({ essays, quota: await quotaState(c.env, userId, isGuest) });
});

// ── 作文详情（题目 + 全部稿件及其批改 + 最近精修记录）──
api.get('/essays/:id', userMiddleware, async (c) => {
  const userId = c.get('userId');
  const essayId = parseId(c.req.param('id'));
  if (essayId === null) return c.json({ error: '作文不存在' }, 404);

  const essay = await c.env.DB.prepare(
    'SELECT * FROM essays WHERE id = ? AND user_id = ?',
  ).bind(essayId, userId).first<{
    id: number; title: string; genre: string; topic_text: string;
    topic_images: string | null; custom_prompt: string | null;
    created_at: string; updated_at: string;
  }>();
  if (!essay) return c.json({ error: '作文不存在' }, 404);

  const drafts = await c.env.DB.prepare(
    `SELECT d.id, d.essay_id, d.version, d.text, d.source, d.word_count,
            d.handwriting_score, d.created_at, d.content_key,
            (SELECT COUNT(*) FROM reviews WHERE draft_id = d.id) AS review_count
     FROM drafts d WHERE d.essay_id = ? ORDER BY d.version ASC`,
  ).bind(essayId).all<any>();

  const draftIds = drafts.results.map(d => d.id);
  // D1 单查询绑定参数上限 100：成员建稿数无上限（by design），
  // ≥100 稿时 IN (?) 展开会直接 500 —— 按 90 一批分片取回后合并。
  const reviews: any[] = [];
  for (let i = 0; i < draftIds.length; i += 90) {
    const chunk = draftIds.slice(i, i + 90);
    const rows = await c.env.DB.prepare(
      `SELECT id, draft_id, result, model, reviewed_text, created_at, content_key FROM reviews
       WHERE draft_id IN (${chunk.map(() => '?').join(',')}) ORDER BY id ASC`,
    ).bind(...chunk).all<any>();
    reviews.push(...rows.results);
  }

  const polishes = (await c.env.DB.prepare(
    `SELECT id, draft_id, mode, created_at
     FROM polishes WHERE essay_id = ? ORDER BY id DESC LIMIT 20`,
  ).bind(essayId).all<any>()).results;

  return c.json({
    essay: {
      ...essay,
      topic_images: parseJsonField<string[]>(essay.topic_images, []),
      genre_label: GENRES[essay.genre]?.label ?? essay.genre,
      genre_total: GENRES[essay.genre]?.total ?? 25,
      word_limits: GENRES[essay.genre] ?? GENRES['sh-gaokao-essay'],
    },
    drafts: drafts.results.map(d => ({
      // 种子骨架行（content_key 非空）先解析出真实正文——漏了这里详情/编辑/导出全空
      //（审计 R1 🔴：工单 §6.6 点名的读点）
      id: d.id, essay_id: d.essay_id, version: d.version, text: resolveSeedContent(d.content_key, d.text),
      source: d.source, word_count: d.word_count, handwriting_score: d.handwriting_score,
      // 停读手写原图（2026-11-28 工单【B】）：ocr_images 无任何读取点（该端点前端从未调用、
      // 此计数前端从不渲染、OCR 文字在 drafts.text、书写质量在 handwriting_score）。
      // 字段保留为 0 维持响应形状稳定；存量图片由迁移 0010 清除。
      ocr_image_count: 0,
      review_count: d.review_count, created_at: d.created_at,
      reviews: reviews.filter(r => r.draft_id === d.id).map(r => ({
        id: r.id, model: r.model, created_at: r.created_at, reviewed_text: r.reviewed_text ?? null,
        // content_key 解析（种子哨兵行 → 常量正文；真实行原样）——单一入口 resolveSeedContent
        result: normalizeReviewShape(parseJsonField(resolveSeedContent(r.content_key, r.result), {}, `review:${r.id}`)),
      })),
    })),
    polishes: polishes.map(p => ({
      id: p.id, draft_id: p.draft_id, mode: p.mode, created_at: p.created_at,
    })),
  });
});

// ── 更新作文（标题/题目/自定义提示词）──
api.put('/essays/:id', userMiddleware, async (c) => {
  const userId = c.get('userId');
  const essayId = parseId(c.req.param('id'));
  if (essayId === null) return c.json({ error: '作文不存在' }, 404);
  if (memberWriteLimitHit(c)) return writeLimitResponse(c);
  const body = ((await c.req.json<{
    title?: string; topic_text?: string; topic_images?: string[]; custom_prompt?: string | null;
  }>().catch(() => null)) ?? ({} as any));

  const essay = await c.env.DB.prepare(
    'SELECT id FROM essays WHERE id = ? AND user_id = ?',
  ).bind(essayId, userId).first();
  if (!essay) return c.json({ error: '作文不存在' }, 404);

  const sets: string[] = [];
  const vals: any[] = [];
  if (body.title !== undefined) {
    const t = strField(body.title).trim();
    if (!t) return c.json({ error: '标题不能为空' }, 400);
    sets.push('title = ?'); vals.push(t.slice(0, 200));
  }
  if (body.topic_text !== undefined) {
    const t = strField(body.topic_text).trim();
    if (!t) return c.json({ error: '题目内容不能为空' }, 400);
    sets.push('topic_text = ?'); vals.push(t.slice(0, 8000));
  }
  if (body.topic_images !== undefined) {
    const img = validImages(body.topic_images);
    if (!img.ok) return c.json({ error: img.error }, 400);
    sets.push('topic_images = ?'); vals.push(JSON.stringify(img.images));
  }
  if (body.custom_prompt !== undefined) {
    // 显式传 null / 空串 = 清除自定义，回落用户模板/内置默认
    const pRaw = strField(body.custom_prompt).trim();
    const p = pRaw ? pRaw : null;
    if (p) {
      const valid = validatePromptTemplate(p);
      if (!valid.ok) return c.json({ error: valid.error }, 400);
    }
    sets.push('custom_prompt = ?'); vals.push(p);
  }
  if (sets.length === 0) return c.json({ ok: true });

  sets.push("updated_at = datetime('now')");
  await c.env.DB.prepare(`UPDATE essays SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`)
    .bind(...vals, essayId, userId).run();
  return c.json({ ok: true });
});

// ── 删除作文（级联删稿件/批改/精修）──
api.delete('/essays/:id', userMiddleware, async (c) => {
  if (memberWriteLimitHit(c)) return writeLimitResponse(c);
  const userId = c.get('userId');
  const essayId = parseId(c.req.param('id'));
  if (essayId === null) return c.json({ error: '作文不存在' }, 404);
  const r = await c.env.DB.prepare('DELETE FROM essays WHERE id = ? AND user_id = ?').bind(essayId, userId).run();
  if (!r.meta.changes) return c.json({ error: '作文不存在' }, 404);
  return c.json({ ok: true });
});

// ============================================================
// 稿件
// ============================================================

// ── 新增稿件（一稿/二稿/…；来源：photo/text/polish）──
api.post('/essays/:id/drafts', userMiddleware, async (c) => {
  if (memberWriteLimitHit(c)) return writeLimitResponse(c);
  const userId = c.get('userId');
  const isGuest = c.get('isGuest');
  const essayId = parseId(c.req.param('id'));
  if (essayId === null) return c.json({ error: '作文不存在' }, 404);
  const body = ((await c.req.json<{
    text?: string; source?: string; handwriting_score?: number; ocr_images?: string[];
  }>().catch(() => null)) ?? ({} as any));

  const essay = await c.env.DB.prepare(
    'SELECT id FROM essays WHERE id = ? AND user_id = ?',
  ).bind(essayId, userId).first();
  if (!essay) return c.json({ error: '作文不存在' }, 404);

  // 入库即剥离零宽 / bidi / Unicode Tag 等不可见字符：批改时的 quote 基准、
  // 前端高亮与导出必须用同一份文本，否则藏起来的指令会在送模型时才生效。
  const text = stripInvisible(strField(body.text)).text.replace(/\r\n/g, '\n').trim();
  if (text.length < 10) return c.json({ error: '稿件内容过短' }, 400);
  if (text.length > MAX_ESSAY_CHARS) return c.json({ error: '稿件内容过长' }, 400);

  const source = ['photo', 'text', 'polish'].includes(body.source) ? body.source : 'text';
  // 保留 ocr_images 入参校验（兼容旧前端 + 防超大 body 混入），但不再落库：
  // 照片存了 3 个月、读了 0 次（详见 docs/RESOURCE-AUDIT-2026-11-28.md §3①）
  const img = validImages(body.ocr_images);
  if (!img.ok) return c.json({ error: img.error }, 400);

  let handwriting: number | null = null;
  if (typeof body.handwriting_score === 'number' && Number.isFinite(body.handwriting_score)) {
    handwriting = Math.max(0, Math.min(1, body.handwriting_score));
  }

  const maxRow = await c.env.DB.prepare(
    'SELECT MAX(version) AS v FROM drafts WHERE essay_id = ?',
  ).bind(essayId).first<{ v: number | null }>();
  const version = (maxRow?.v ?? 0) + 1;

  // 游客：每篇最多 3 稿（一稿/二稿/三稿）；登录用户不限
  const gate = await checkDraftGate(c.env, userId, isGuest, essayId, version);
  if (!gate.ok) return c.json({ error: gate.error, code: gate.code }, gate.status);

  let result: Awaited<ReturnType<ReturnType<typeof c.env.DB.prepare>['run']>> | null = null;
  let actualVersion = version;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      result = await c.env.DB.prepare(
        `INSERT INTO drafts (essay_id, user_id, version, text, source, word_count, handwriting_score)
         SELECT ?, ?, COALESCE(MAX(version), 0) + 1, ?, ?, ?, ?
           FROM drafts WHERE essay_id = ?`,
      ).bind(essayId, userId, text, source, countWords(text), handwriting, essayId).run();
      break;
    } catch (err) {
      if (attempt === 1 || !/UNIQUE constraint failed/i.test(String(err))) throw err;
    }
  }
  if (!result) return c.json({ error: '稿件保存冲突，请重试', code: 'draft_conflict' }, 409);

  const saved = await c.env.DB.prepare('SELECT version FROM drafts WHERE id = ?')
    .bind(result.meta.last_row_id).first<{ version: number }>();
  actualVersion = saved?.version ?? version;

  // 并发可能让实际版本越过预检值；以真实写入版本复核并回收越界稿。
  const actualGate = await checkDraftGate(c.env, userId, isGuest, essayId, actualVersion);
  if (!actualGate.ok) {
    await c.env.DB.prepare('DELETE FROM drafts WHERE id = ?').bind(result.meta.last_row_id).run();
    return c.json({ error: actualGate.error, code: actualGate.code }, actualGate.status);
  }

  await c.env.DB.prepare("UPDATE essays SET updated_at = datetime('now') WHERE id = ?").bind(essayId).run();

  return c.json({ draft_id: result.meta.last_row_id as number, version: actualVersion });
});

// ── 修改稿件文本（保存后可重新批改）──
api.put('/drafts/:id', userMiddleware, async (c) => {
  if (memberWriteLimitHit(c)) return writeLimitResponse(c);
  const userId = c.get('userId');
  const draftId = parseId(c.req.param('id'));
  if (draftId === null) return c.json({ error: '稿件不存在' }, 404);
  const body = ((await c.req.json<{ text?: string }>().catch(() => null)) ?? ({} as any));

  const text = stripInvisible(strField(body.text)).text.replace(/\r\n/g, '\n').trim();
  if (text.length < 10) return c.json({ error: '稿件内容过短' }, 400);
  // 与新建稿件同一条上限，避免绕过前端直接写超长文本撑爆 D1 行体积
  if (text.length > MAX_ESSAY_CHARS) return c.json({ error: '稿件内容过长' }, 400);

  const draft = await c.env.DB.prepare(
    'SELECT id, essay_id, text, content_key FROM drafts WHERE id = ? AND user_id = ?',
  ).bind(draftId, userId).first<{ id: number; essay_id: number; text: string | null; content_key: string | null }>();
  if (!draft) return c.json({ error: '稿件不存在' }, 404);

  // 改稿前正文（种子骨架行先解析 content_key → 真实正文；真实行即当前 text）。
  // 用于回填 reviewed_text 的 NULL 前值：「稿件已修改，建议重新批改」提示依赖它
  //（批改时与正文一致的快照存 NULL，正文一改即可比出差异——工单 E5.2②/D§6.7）
  const previousText = resolveSeedContent(draft.content_key, draft.text);
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE reviews SET reviewed_text = ? WHERE draft_id = ? AND reviewed_text IS NULL')
      .bind(previousText, draftId),
    // copy-on-write：骨架行（content_key 引用常量）首次编辑 → 落真实正文（工单【D】）
    c.env.DB.prepare('UPDATE drafts SET text = ?, word_count = ?, content_key = NULL WHERE id = ?')
      .bind(text, countWords(text), draftId),
  ]);
  await c.env.DB.prepare("UPDATE essays SET updated_at = datetime('now') WHERE id = ?").bind(draft.essay_id).run();
  return c.json({ ok: true, word_count: countWords(text) });
});

// ── 删除稿件（连带其批改记录）──
api.delete('/drafts/:id', userMiddleware, async (c) => {
  if (memberWriteLimitHit(c)) return writeLimitResponse(c);
  const userId = c.get('userId');
  const draftId = parseId(c.req.param('id'));
  if (draftId === null) return c.json({ error: '稿件不存在' }, 404);
  const r = await c.env.DB.prepare('DELETE FROM drafts WHERE id = ? AND user_id = ?').bind(draftId, userId).run();
  if (!r.meta.changes) return c.json({ error: '稿件不存在' }, 404);
  return c.json({ ok: true });
});

// ============================================================
// 批改
// ============================================================

// ── 对稿件执行批改（P2 工作流版，2026-11-28）：门禁 → 预扣 → 建任务行（并发锁）→
//    创建工作流实例 → 立即 202 返回。AI 链路在 Cloudflare Workflow 里异步执行
//    （断开连接不再取消上游——「可离开，结果会自动保存」成为真语义，放弃场景由
//    cron 清扫 + 调用自带 deadline 兜底）；前端轮询 GET /api/review-jobs/:id 取进度与结果。
api.post('/drafts/:id/review', userMiddleware, aiRateLimit, async (c) => {
  const startedAt = Date.now();
  const userId = c.get('userId');
  const isGuest = c.get('isGuest');
  const body = ((await c.req.json<{ model_id?: string }>().catch(() => null)) ?? ({} as any));
  // 游客车道白名单由 billing catalog 的 guestAllowed 决定（2026-11-27 起不再硬编码）：
  //   · 缺省 / 'free' → 免费通道；
  //   · 其余车道查目录，`guestAllowed && enabled` 才放行（停用/日切由 billing 的 effective
  //     enabled 承担，本仓不再持有期限常量）；
  //   · 目录不可用 → 按免费通道放行（免费链路 fail-open，与旧口径一致）；
  //   · 车道存在且启用、但未开放给游客（付费/私有车道）→ 403 login_required；
  //   · 未知车道 / 已停用车道（含 LongCat 日切）→ 静默落免费通道——覆盖未刷新的旧前端，
  //     与日切前的「longcat 自动落免费」口径一致，不把过期客户端打成报错。
  const rawLane = typeof body.model_id === 'string' ? body.model_id : '';
  let lane: Lane;
  let guestLaneDenied = false;
  if (isGuest) {
    if (!rawLane || rawLane === 'free') lane = 'free';
    else {
      try {
        const entries = await getCatalog(c.env);
        const e = entries.find(x => x.lane === rawLane || x.id === rawLane);
        // 游客车道必须是「免费」车道：除 guestAllowed && enabled 外再要求非付费档且无价。
        // billing 保存时已拒绝「付费服务开放游客」，这里是不信任存量脏数据的兜底——
        // 否则游客选中付费车道会穿过白名单、在 billing.hold 处以 402 失败，
        // 而不是得到「请登录」的明确 403。
        const guestFree = !!e && e.guestAllowed && e.enabled && e.tier !== 'paid' && e.price === null;
        if (guestFree) lane = e!.lane;
        else if (e && e.enabled) { lane = 'free'; guestLaneDenied = true; }
        else lane = 'free';
      } catch { lane = 'free'; }
    }
  } else lane = await laneFromBody(c.env, userId, body.model_id);
  if (isGuest && guestLaneDenied) {
    return c.json({ error: '游客可使用免费通道与已开放的体验通道，更多模型请登录', code: 'login_required' }, 403);
  }
  const draftId = parseId(c.req.param('id'));
  if (draftId === null) return c.json({ error: '稿件不存在' }, 404);

  const draft = await c.env.DB.prepare(
    'SELECT id, essay_id, version, text, content_key FROM drafts WHERE id = ? AND user_id = ?',
  ).bind(draftId, userId).first<{ id: number; essay_id: number; version: number; text: string | null; content_key: string | null }>();
  if (!draft) return c.json({ error: '稿件不存在' }, 404);

  const essay = await c.env.DB.prepare(
    'SELECT id, genre, topic_text, topic_images, custom_prompt FROM essays WHERE id = ? AND user_id = ?',
  ).bind(draft.essay_id, userId).first<{
    id: number; genre: string; topic_text: string; topic_images: string | null; custom_prompt: string | null;
  }>();
  if (!essay) return c.json({ error: '作文不存在' }, 404);

  // 次数门禁（业务侧口径：成功才计数）——放在调 AI 之前，避免白烧 token
  if (guestIpLimitHit(c, 'review', await guestIpLimitFor(c.env, 'review'))) {
    return c.json({ error: '今日批改次数过多，请明天再试或登录使用', code: 'guest_ip_limit' }, 429);
  }
  // LongCat 是体验档（比免费通道贵），IP 级软兜底单独收口：清 cookie 重置游客 id 也有上限
  if (lane === 'longcat' && guestIpLimitHit(c, 'longcat', await guestIpLimitFor(c.env, 'longcat'))) {
    return c.json({ error: '今日 LongCat 体验次数过多，请明天再试或登录使用', code: 'guest_ip_limit' }, 429);
  }
  // countsAsFree：该车道是否消耗「免费次数」——free 车道恒计次；longcat 有独立计数档
  // （游客 kind='longcat'、登录不计次），不并入免费口径；其余车道按 catalog tier 判定
  // （paid 不计次），目录不可用时保守按计次（lane !== 'byok'）。
  const laneEntry = lane === 'free' || lane === 'longcat'
    ? null
    : await getCatalog(c.env).then(es => es.find(x => x.lane === lane) ?? null).catch(() => null);
  const countsAsFree = lane !== 'longcat'
    && (lane === 'free' || (laneEntry ? laneEntry.tier !== 'paid' : lane !== 'byok'));
  const gate = await checkReviewGate(c.env, userId, isGuest, { lane, draftId, countsAsFree });
  if (!gate.ok) return c.json({ error: gate.error, code: gate.code }, gate.status);

  // F3 门禁（必须在 billing.hold 之前，hold 后早退会留冻结额度）：
  // 近 7 天 ≥3 次 high 级命中 → 该用户后续所有批改强制硬化（≤7/7/3 + 采样取最小），
  // 无论当前稿是否干净。只压分留痕，不拒评、不扣次数、不封号。
  const forcedHarden = await shouldForceHarden(c.env.DB, userId);

  // 预扣估算（与迁移前同口径；标记符等微小差额由 settle 多退少补）。
  // 注入扫描在这里只为估算金额做一次——工作流 prepare 步会再跑一遍权威版。
  const draftRawText = resolveSeedContent(draft.content_key, draft.text);
  const cleaned = stripInvisible(draftRawText);
  const essayText = cleaned.text;
  const injection = scanInjection(essayText, cleaned.removed, cleaned.tagged);
  const topicClean = stripInvisible(essay.topic_text);
  const topicInjection = scanInjection(topicClean.text, topicClean.removed, topicClean.tagged);
  const topicImages = parseJsonField<string[]>(essay.topic_images, []);
  const topicBase = topicInjection.level !== 'clean'
    ? markSuspiciousSpans(topicClean.text, topicInjection.spans)
    : topicClean.text;
  // 上一稿存在性（估算 +1500 的依据；工作流内会读完整 prevReview）
  const prevDraft0 = await c.env.DB.prepare(
    'SELECT id FROM drafts WHERE essay_id = ? AND version < ? ORDER BY version DESC LIMIT 1',
  ).bind(draft.essay_id, draft.version).first<{ id: number }>();
  // hold 估算用的车道条目：与链路 cfg.entry 同源（byok 无条目 → null，与旧行为一致；
  // free/longcat 也要查目录条目拿 maxOutputFactor / imageTokenEstimate，不能沿用
  // countsAsFree 判定里的 null 捷径）
  const estEntry = lane === 'byok' ? null
    : await getCatalog(c.env).then(es => es.find(x => x.lane === lane) ?? null).catch(() => null);
  const estServiceId = lane === 'byok'
    ? 'byok'
    : estEntry?.id ?? (await getCatalogDefaults(c.env)).freeServiceId;   // 目录不可用 → 免费兜底（与 resolveLane 口径一致）
  const estImageTextTokens = 6000;
  const estUserBase = estimateTextTokens(topicBase) + estimateTextTokens(essayText) + 3000
    + (prevDraft0 ? 1500 : 0);
  const holdOpts = {
    // 系统消息按内置默认（最大静态前缀）估：自定义模板时略高估，方向安全
    estInputTokens: estimateTextTokens(REVIEW_SYSTEM_PROMPT) + estUserBase
      // estEntry 无 imageTokenEstimate 的车道（byok）回落 1600/张通用估值——旧实现按
      // provider/model 推断（DeepSeek 1024）；此处拿不到 cfg，方向是多估（安全），settle 多退少补
      //（审计 R1-B 🟡-7 记录为已知取舍）
      + estimateImageTokens(topicImages, undefined, undefined, estEntry?.imageTokenEstimate) * (topicImages.length ? 2 : 0)
      + (topicImages.length ? estImageTextTokens : 2 * estUserBase),
    maxOutputTokens: maxOutputFor(estEntry, 6144),
    // 不占免费次数的车道（付费档/BYOK）照常走 billing 预扣与额度判定；
    // longcat 保持旧口径（skipQuota=false，0 元由 billing 侧判定 mode:'free'）
    skipQuota: countsAsFree,
  };
  let holdInfo: billing.HoldInfo;
  if (countsAsFree || (isGuest && lane === 'longcat')) {
    // ── 免费/0 元车道：hold 改 fire-and-forget（2026-11-07 审查 F2/§4.3 #2）──
    // 这些车道在 billing 侧本就是 0 元（免费档 skipQuota；游客 LongCat 限时免费档
    // 返回 mode:'free'），hold 的唯一作用是让 billing 记一笔 0 元用量（报表）。
    // 本地立即按 mode:'free' 继续，hold 丢进 waitUntil 后台执行、失败仅记日志——
    // billing 宕机时免费批改完全可用；并发锁照常获取（免费档也必须锁）。
    holdInfo = { mode: 'free' };
    c.executionCtx.waitUntil(
      billing.hold(c.env, userId, 'writing', estServiceId, holdOpts)
        .catch((err) => console.error('[review] 免费车道 hold（0 元用量统计）失败（不影响批改）:',
          err instanceof Error ? err.message : err)),
    );
  } else {
    // 付费/BYOK 车道 fail-closed 不动：hold 失败（含 billing 宕机 503、余额不足 402）直接拒绝
    try {
      holdInfo = await billing.hold(c.env, userId, 'writing', estServiceId, holdOpts);
    } catch (err) {
      const fail = billingFail(err);
      return c.json(fail.body, fail.status as 402);
    }
  }

  // heavy 并发锁（P1）：D1 任务行部分唯一索引，跨 isolate 可靠（旧进程内 Map 对批改退役）。
  // BYOK 不占锁（与旧口径一致）。peek 是同 isolate 内 polish/OCR Map 锁的尽力互查。
  if (holdInfo.mode !== 'byok' && peekInflight(userId)) {
    await billing.releaseQuietly(c.env, holdInfo.holdId, userId);
    return c.json({ error: '已有 AI 任务进行中，请等待完成后再试', code: 'concurrent_limit' }, 429);
  }
  let jobId: string;
  try {
    jobId = await createReviewJob(c.env, {
      userId, essayId: draft.essay_id, draftId,
      mode: holdInfo.mode === 'byok' ? 'byok' : 'platform',
      lane, holdId: holdInfo.holdId ?? null, holdMode: holdInfo.mode, startedAt,
    });
  } catch (err) {
    if (/UNIQUE constraint failed/i.test(String(err))) {
      await billing.releaseQuietly(c.env, holdInfo.holdId, userId);
      const active = await getRunningReviewJob(c.env, userId);
      return c.json({
        error: '已有批改任务进行中，请等待完成后再试',
        code: 'concurrent_limit',
        active_job_id: active?.id ?? null,
        active_started_at: active?.started_at ?? null,
      }, 429);
    }
    // 非 UNIQUE 错误（D1 抖动）也要释放预扣（审计 R1-B 🟡-1：此前直接 throw 会冻结 15min）
    await billing.releaseQuietly(c.env, holdInfo.holdId, userId);
    throw err;
  }
  // 创建工作流实例（instance id = jobId，天然唯一）；失败 → 删任务行 + 释放预扣
  try {
    await c.env.REVIEW_WORKFLOW.create({
      id: jobId,
      params: {
        jobId, userId, isGuest, lane, draftId, countsAsFree,
        gateState: gate.state, forcedHarden,
        holdInfo: { mode: holdInfo.mode, holdId: holdInfo.holdId },
        startedAt,
      },
    });
  } catch (err) {
    await deleteReviewJob(c.env, jobId);
    await billing.releaseQuietly(c.env, holdInfo.holdId, userId);
    console.error('[review] 工作流实例创建失败:', err instanceof Error ? err.message : err);
    return c.json({ error: '批改任务启动失败，请稍后重试' }, 502);
  }
  return c.json({ job_id: jobId, started_at: startedAt }, 202);
});

// ── 批改任务状态轮询（P2 前端契约）：owner 校验 + 卡死懒清扫（cron 之外的第二道兜底）──
api.get('/review-jobs/:id', userMiddleware, async (c) => {
  const job = await getReviewJob(c.env, c.req.param('id'), c.get('userId'));
  if (!job) return c.json({ error: '任务不存在' }, 404);
  let status = job.status;
  let error = job.error;
  if (status === 'running' && Date.now() - job.started_at > REVIEW_JOB_STALE_MS) {
    // review 已落库（review_id 非空）→ 补记 complete 绝不标 failed（审计 R1-B 🟠-1）。
    // finalizeJobAfterFailure 返回真实终态（🟡-2：不用本函数执行前的陈旧快照判定）；
    // 对账 SELECT 抛错时上抛 → 本 GET 500 → 前端轮询重试（未知态绝不落 failed）。
    const staleBody = { error: '批改任务超时（后台执行未在预期时间内完成），请重试', code: 'job_stale' };
    const fin = await finalizeJobAfterFailure(c.env, job.id, staleBody);
    status = fin.status;
    if (job.hold_mode === 'hold' && job.hold_id) await billing.releaseQuietly(c.env, job.hold_id, job.user_id);
    if (!job.review_id) {
      try {
        const inst = await c.env.REVIEW_WORKFLOW.get(job.id);
        // cancel() 在现行运行时存在；安装版 workers-types 类型滞后 → 结构化断言（同 review-jobs.ts）
        await (inst as unknown as { cancel: () => Promise<void> }).cancel();
      } catch { /* 已结束 */ }
    }
    if (status === 'complete') return c.json({
      status, started_at: job.started_at, elapsed_ms: Date.now() - job.started_at,
      essay_id: job.essay_id, draft_id: job.draft_id, stage: job.stage,
      thoughts: parseThoughts(job.thoughts),
      body: fin.resultJson ? parseJsonField<Record<string, unknown>>(fin.resultJson, {}, `job:${job.id}`) : undefined,
    });
    error = JSON.stringify(staleBody);
  }
  // 自愈对账（审计 R2 🟠-1 窗口 3）：清扫已误标 failed、链却晚到完成并回填了 review_id——
  // 返回 recovered-complete 体而非 failed（前端不再抛错重试 = 不再双烧；行由 recoverToComplete
  // 或下一次对账翻正）
  const failedWithReview = status === 'failed' && !!job.review_id;
  const resultJson = failedWithReview
    ? JSON.stringify({ review_id: job.review_id, persisted: true, recovered: true })
    : job.result_json;
  if (failedWithReview) status = 'complete';
  return c.json({
    status,
    started_at: job.started_at,
    elapsed_ms: Date.now() - job.started_at,
    essay_id: job.essay_id,
    draft_id: job.draft_id,
    // v0.2 P2：批改阶段（前端小人动画信号源；纯观测，缺省 null = 旧数据/写入失败，前端退回无阶段体验）
    stage: job.stage,
    // v0.2 P3：三发评价要点（前端批改中思考流；纯观测，解析失败/旧数据 → 空对象，气泡留白）
    thoughts: parseThoughts(job.thoughts),
    body: resultJson ? parseJsonField<Record<string, unknown>>(resultJson, {}, `job:${job.id}`) : undefined,
    error: !failedWithReview && error ? parseJsonField<Record<string, unknown>>(error, {}, `job-err:${job.id}`) : undefined,
  });
});
// ============================================================
// 精修（片段） / 全文润色
// ============================================================

api.post('/essays/:id/polish', userMiddleware, aiRateLimit, async (c) => {
  // 精修/润色对游客关闭（免费通道的 token 成本只留给 3 次批改）
  const denied = memberOnly(c);
  if (denied) return denied;
  const startedAt = Date.now();
  const userId = c.get('userId');
  const essayId = parseId(c.req.param('id'));
  if (essayId === null) return c.json({ error: '作文不存在' }, 404);
  const body = ((await c.req.json<{
    mode?: string; fragment?: string; instruction?: string; draft_id?: number; model_id?: string;
  }>().catch(() => null)) ?? ({} as any));

  // ── 入参校验一律前置到预扣费之前 ──
  // 旧实现把片段长度校验放在 hold 之后，早退时既没 settle 也没 release，
  // 冻结的 credit 要等 cron 过期才回滚（用户会看到"没批改却扣了额度"）。
  const isFragment = body.mode === 'fragment';
  const fragment = strField(body.fragment).trim();
  const instruction = strField(body.instruction).trim().slice(0, 1000) || '无特别要求，按常规标准精修';
  if (isFragment) {
    if (fragment.length < 3) return c.json({ error: '选中的片段过短' }, 400);
    if (fragment.length > 3000) return c.json({ error: '选中的片段过长（≤3000 字符）' }, 400);
  }

  const essay = await c.env.DB.prepare(
    'SELECT id, topic_text FROM essays WHERE id = ? AND user_id = ?',
  ).bind(essayId, userId).first<{
    id: number; topic_text: string;
  }>();
  if (!essay) return c.json({ error: '作文不存在' }, 404);

  // 精修/润色的上下文稿件：指定 draft_id，否则最新稿
  let contextDraftId: number | null = null;
  let contextText = '';
  const bodyDraftId = parseId(body.draft_id);
  if (bodyDraftId !== null) {
    const d = await c.env.DB.prepare(
      'SELECT id, text, content_key FROM drafts WHERE id = ? AND essay_id = ? AND user_id = ?',
    ).bind(bodyDraftId, essayId, userId).first<{ id: number; text: string | null; content_key: string | null }>();
    if (d) { contextDraftId = d.id; contextText = resolveSeedContent(d.content_key, d.text); }
  }
  if (!contextText) {
    const d = await c.env.DB.prepare(
      'SELECT id, text, content_key FROM drafts WHERE essay_id = ? AND user_id = ? ORDER BY version DESC LIMIT 1',
    ).bind(essayId, userId).first<{ id: number; text: string | null; content_key: string | null }>();
    if (d) { contextDraftId = d.id; contextText = resolveSeedContent(d.content_key, d.text); }
  }

  // 全文润色必须有稿件；放在扣费前判断，避免"扣了冻结额度才发现没得润色"
  if (!isFragment && !contextText) {
    return c.json({ error: '该作文还没有稿件，无法润色' }, 400);
  }

  const lane = await laneFromBody(c.env, userId, body.model_id);
  let cfg: ResolvedConfig;
  try {
    cfg = await resolveLane(c.env, userId, lane);
  } catch (err) {
    const fail = aiConfigFail(err);
    return c.json(fail.body, fail.status);
  }

  const maxOutput = maxOutputFor(cfg.entry, isFragment ? 3000 : 4096);
  // countsAsFree：与批改同口径——free 车道恒计 0 元；其余车道按 catalog tier（paid 不计次），
  // 目录条目缺失时保守按 lane !== 'byok' 判定。精修/润色本身不写 quota_events。
  const countsAsFree = lane === 'free' || (cfg.entry ? cfg.entry.tier !== 'paid' : lane !== 'byok');
  // 时间预算按车道下发（推理通道思考 1~3 分钟）：90s 固定值会掐死 LongCat 思考开的全
  // 文润色（2026-11-06 审计 P1）。流式调用不受单请求 75s 超时约束，只用这个总预算。
  const aiDeadline = aiBudgetFor(cfg.entry, startedAt);
  // 客户端断开 → 取消上游（与批改同口径）
  const clientSignal = c.req.raw.signal;
  const liveOpts = (o: ReturnType<typeof aiCallOpts>) => ({ ...o, signal: clientSignal });

  // ── 预扣费（片段 / 全文输出上限）──
  const estBase = estimateTextTokens(
    essay.topic_text + (contextText || '') + (isFragment ? fragment : ''));
  const holdOpts = {
    estInputTokens: estBase,
    maxOutputTokens: maxOutput,
    // 免费档的每日次数由本 Worker 的 quota_events 管（批改才计数，精修/润色不计次），
    // billing 侧不再对它做次数判定（writing 的 LLM 次数规则已删除）
    skipQuota: countsAsFree,
  };
  let holdInfo: billing.HoldInfo;
  if (countsAsFree) {
    // 免费车道与批改同口径：hold 改 fire-and-forget（0 元用量统计，billing 宕机不影响精修/润色）
    holdInfo = { mode: 'free' };
    c.executionCtx.waitUntil(
      billing.hold(c.env, userId, 'writing', cfg.serviceId, holdOpts)
        .catch((err) => console.error('[polish] 免费车道 hold（0 元用量统计）失败（不影响润色）:',
          err instanceof Error ? err.message : err)),
    );
  } else {
    try {
      holdInfo = await billing.hold(c.env, userId, 'writing', cfg.serviceId, holdOpts);
    } catch (err) {
      const fail = billingFail(err);
      return c.json(fail.body, fail.status as 402);
    }
  }

  // 与在飞批改互斥（P1）：批改的并发锁已迁 D1 任务行，这里跨 isolate 可靠互查——
  // 否则批改 5-10 分钟期间同用户可并发润色，双倍烧上游（旧 Map 只能挡住同 isolate）。
  if (holdInfo.mode !== 'byok' && await hasRunningReviewJob(c.env, userId)) {
    await billing.releaseQuietly(c.env, holdInfo.holdId, userId);
    return c.json({ error: '已有批改任务进行中，请等待完成后再试', code: 'concurrent_limit' }, 429);
  }
  const lockToken = holdInfo.mode !== 'byok' ? tryAcquire(userId) : null;
  if (holdInfo.mode !== 'byok' && lockToken === null) {
    await billing.releaseQuietly(c.env, holdInfo.holdId, userId);
    return c.json({ error: '已有 AI 任务进行中，请等待完成后再试', code: 'concurrent_limit' }, 429);
  }
  const locked = holdInfo.mode !== 'byok';

  let settled = false;
  let charged = 0;
  let balance: number | null = null;   // settle 回传的结算后余额（微积分；免费/失败路径为 null）
  try {
    if (isFragment) {
      // ── 片段精修（fragment / instruction 已在扣费前校验）──
      const filled = fillTemplate(FRAGMENT_POLISH_PROMPT, {
        topic: essay.topic_text.slice(0, 2000),
        essay: contextText.slice(0, 8000),
        fragment,
        instruction,
      });

      let parsedResult = null as ReturnType<typeof sanitizeFragmentPolish> | null;
      let lastErr = '';
      let lastUsage: AIResult['usage'];
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const userPrompt = attempt === 0
            ? filled
            : `${filled}\n\n【重试提醒】上一次返回不合法（${lastErr}），请严格按 JSON 格式输出。`;
          // 片段精修也走流式（流式不受 75s 单请求超时约束；relay 车道 streamOnly 仅流式可靠）
          const raw = await callAIStreaming(cfg.key, cfg.baseUrl, cfg.model, '', userPrompt, true, undefined, maxOutput, 0.4, aiDeadline, liveOpts(aiCallOpts(cfg.entry)));
          lastUsage = raw.usage;
          parsedResult = sanitizeFragmentPolish(extractJSON(raw.content));
          break;
        } catch (err: any) {
          if (isAIRateLimitError(err)) {
            await billing.releaseQuietly(c.env, holdInfo.holdId, userId);
            return c.json({ error: friendlyAIError(err), rate_limited: true }, 429);
          }
          lastErr = err?.message ?? String(err);
          if (/^AI API error \d{3}|abort|timed? ?out|fetch failed|超时/i.test(lastErr)) throw err;
        }
      }
      if (!parsedResult) {
        await billing.releaseQuietly(c.env, holdInfo.holdId, userId);
        throw new Error(lastErr || '精修失败');
      }

      if (holdInfo.mode === 'hold') {
        try {
          const s = await billing.settle(c.env, holdInfo.holdId!, {
            promptTokens: lastUsage?.prompt_tokens,
            completionTokens: lastUsage?.completion_tokens,
            promptCacheHitTokens: lastUsage?.prompt_cache_hit_tokens,
            promptCacheMissTokens: lastUsage?.prompt_cache_miss_tokens,
          }, userId);
          charged = s.charged;
          balance = typeof s.balance === 'number' ? s.balance : null;
          settled = true;
        } catch (err) {
          console.error('[polish] settle 失败（hold 将被 cron 过期释放）:', err instanceof Error ? err.message : err);
        }
      }

      // polishes.result 只写不读（详情只取 4 列、前端从不渲染、导出不含 —— 工单 E5.3）：
      // 存摘要对象（合法 JSON 满足 NOT NULL），完整结果已在本次 HTTP 响应里交付给前端。
      const insert = await c.env.DB.prepare(
        `INSERT INTO polishes (essay_id, draft_id, user_id, mode, fragment, instruction, result)
         VALUES (?, ?, ?, 'fragment', ?, ?, ?)`,
      ).bind(essayId, contextDraftId, userId, fragment, instruction,
        JSON.stringify({ v: 2, kind: 'polish-summary', mode: 'fragment', versions: parsedResult.versions?.length ?? 0 })).run();
      return c.json({
        polish_id: insert.meta.last_row_id as number, mode: 'fragment', result: parsedResult,
        points_charged: charged, balance, lane: laneLabel(lane, cfg.entry),
      });
    }

    // ── 全文润色（深度调用：按 catalog thinkingBudget 开思考）──
    if (!contextText) {
      await billing.releaseQuietly(c.env, holdInfo.holdId, userId);
      return c.json({ error: '该作文还没有稿件，无法润色' }, 400);
    }
    const filled = fillTemplate(FULL_REWRITE_PROMPT, {
      topic: essay.topic_text.slice(0, 2000),
      essay: contextText,
      word_count: String(countWords(contextText)),
    });

    let parsedResult = null as ReturnType<typeof sanitizeFullRewrite> | null;
    let lastErr = '';
    let lastUsage: AIResult['usage'];
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const userPrompt = attempt === 0
          ? filled
          : `${filled}\n\n【重试提醒】上一次返回不合法（${lastErr}），请严格按 JSON 格式输出。`;
          // 全文润色走流式 + 思考预算（aiDeepOpts）：75s 非流式硬超时 < LongCat 思考 ~130s，
          // 非流式在该车道必挂（2026-11-06 审计 P1）
          const raw = await callAIStreaming(cfg.key, cfg.baseUrl, cfg.model, '', userPrompt, true, undefined, maxOutput, 0.4, aiDeadline, liveOpts(aiDeepOpts(cfg.entry)));
          lastUsage = raw.usage;
          parsedResult = sanitizeFullRewrite(extractJSON(raw.content), contextText);
        break;
      } catch (err: any) {
        if (isAIRateLimitError(err)) {
          await billing.releaseQuietly(c.env, holdInfo.holdId, userId);
          return c.json({ error: friendlyAIError(err), rate_limited: true }, 429);
        }
        lastErr = err?.message ?? String(err);
        // 与批改/精修同口径：配置/网络/超时类失败立即终止，不白跑第二轮（多等 40-80s）
        if (/^AI API error \d{3}|abort|timed? ?out|fetch failed|超时/i.test(lastErr)) throw err;
      }
    }
    if (!parsedResult) {
      await billing.releaseQuietly(c.env, holdInfo.holdId, userId);
      throw new Error(lastErr || '润色失败');
    }

    if (holdInfo.mode === 'hold') {
      try {
        const s = await billing.settle(c.env, holdInfo.holdId!, {
          promptTokens: lastUsage?.prompt_tokens,
          completionTokens: lastUsage?.completion_tokens,
          promptCacheHitTokens: lastUsage?.prompt_cache_hit_tokens,
          promptCacheMissTokens: lastUsage?.prompt_cache_miss_tokens,
        }, userId);
        charged = s.charged;
        balance = typeof s.balance === 'number' ? s.balance : null;
        settled = true;
      } catch (err) {
        console.error('[polish] settle 失败（hold 将被 cron 过期释放）:', err instanceof Error ? err.message : err);
      }
    }

    // 与片段精修同口径：result 存摘要（完整结果已在响应里，工单 E5.3）。
    // 全文润色结果形状是 rewritten/paragraph_changes/summary → 记 paragraph_changes 数。
    const insert = await c.env.DB.prepare(
      `INSERT INTO polishes (essay_id, draft_id, user_id, mode, fragment, instruction, result)
       VALUES (?, ?, ?, 'full', NULL, NULL, ?)`,
    ).bind(essayId, contextDraftId, userId,
      JSON.stringify({ v: 2, kind: 'polish-summary', mode: 'full', changes: parsedResult.paragraph_changes?.length ?? 0 })).run();
    return c.json({
      polish_id: insert.meta.last_row_id as number, mode: 'full', result: parsedResult,
      points_charged: charged, balance, lane: laneLabel(lane, cfg.entry),
    });
  } catch (err: any) {
    if (holdInfo.mode === 'hold' && !settled) {
      await billing.releaseQuietly(c.env, holdInfo.holdId, userId);
    }
    return c.json({ error: friendlyAIError(err) }, 502);
  } finally {
    if (locked) releaseSlot(userId, lockToken);
  }
});

export default api;

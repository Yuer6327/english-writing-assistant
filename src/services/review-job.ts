// ============================================================
// review-job.ts — 批改工作流的三个执行阶段（P2 迁移，2026-11-28）
// 批改主体从 routes/essays.ts 的 runReview 原样搬迁，按 Cloudflare Workflows 三步拆分：
//   step 'prepare'   — 读库 + 注入扫描 + 车道配置解析（纯读，可重试）
//   step 'ai-chain'  — 注入攻防链 + 采样 + 盲评 + 主调用 + 定档合并（逐字搬迁，禁自动重试防双烧）
//   step 'persist'   — 结算 + 落库 + 计次 + job 终态（独立步保证幂等，失败走 persisted:false）
// 拆分原则（Rules of Workflows 反对单步包全部 vs 防线零漂移的折衷）：
//   · 攻防链内部 ~15 个互耦可变态（harden 翻转 / span 合并 / auxUsage 记账）不跨 step 边界，
//     整块搬迁保证与迁移前行为逐字一致；
//   · ai-chain 禁用 step 自动重试（引擎默认 retries{limit:5} 必须显式关掉）——重试语义完全
//     由链内的既有策略承担（主调用严格重试一次、超时/配置类不重试、aux fail-open）；
//   · 引擎中断重放 ai-chain 的残余风险：步骤以 I/O 为主（CPU 10ms 免费额度内），且每个
//     上游调用自带 deadline 自掐，白烧有上界；persist 独立成步保证不会重复 INSERT。
// 与迁移前的语义差异（有意为之，P2 目标）：客户端断开不再取消上游调用——
// 「可离开，结果会自动保存」成为真语义；放弃场景由 cron 清扫（sweepReviewJobs）兜底，
// 单笔白烧上界 = 一次批改链的 token。
// ============================================================

import type { Env } from '../types';
import type { ReviewResult } from '../types';
import * as billing from '../utils/billing';
import { callAI, callAIStreaming, extractJSON, friendlyAIError, isAIRateLimitError, type ContentPart, type AIResult } from '../utils/ai';
import { getVisionConfig, resolveLane, aiCallOpts, aiDeepOpts, type ResolvedConfig } from '../utils/api-config';
import { aiConfigFail, agnesGlobalRateHit } from '../utils/rate-limit';
import { aiBudgetFor, maxOutputFor, laneLabel } from '../routes/essays';
import {
  stripInvisible, scanInjection, markSuspiciousSpans, summarizeInjection, mergeSpans,
  redactSpans, validateVerbatimSpans, type InjectionSpan,
} from '../utils/injection';
import {
  getEffectivePrompt, buildPreviousFeedbackBlock, buildReviewMessages,
  SCORE_ONLY_SYSTEM_PROMPT, buildScoreOnlyUser,
  SEMANTIC_DETECT_SYSTEM_PROMPT, buildSemanticDetectUser,
} from '../utils/prompts';
import {
  countWords, sanitizeReview, clampSubscores, medianScore, INJECTION_SCORE_CAPS,
  enforceEvidenceCoupling, shouldDeliverShadowB,
} from '../utils/validate';
import { preCleanChannel, type PreCleanOutcome } from '../utils/preclean';
import { scanTopicImages, type ImageTextScan } from '../utils/image-text';
import { quotaState, successStmtIfInserted, beijingDay } from '../utils/quota';
import { estimateImageTokens, estimateTextTokens } from '../utils/limits';
import { resolveSeedContent } from '../sample/seed-content';
import { finalizeReviewJob, recoverToComplete, markJobReviewId } from '../utils/review-jobs';

/** POST 提交给工作流的参数（≤1MiB 限制内，实际 ~1KB；正文一律由工作流自读 D1） */
export interface ReviewJobParams {
  jobId: string;
  userId: string;
  isGuest: boolean;
  lane: string;
  draftId: number;
  countsAsFree: boolean;
  /** checkReviewGate 通过时的 quotaState（persist 步的日额度原子守卫要用 limit/longcat_limit） */
  gateState: { limit: number; longcat_limit?: number | null } & Record<string, unknown>;
  forcedHarden: boolean;
  holdInfo: { mode: 'hold' | 'free' | 'byok'; holdId?: string };
  /** POST 路由入口时刻：aiDeadline（链预算）与 meta.elapsed_ms 的锚点，语义与迁移前一致 */
  startedAt: number;
}

/** getEffectivePrompt 的来源枚举（保持精确类型，buildReviewMessages 依赖） */
export type PromptSource = 'default' | 'custom' | 'user-template';

/** 步骤 1 的产物：失败即整体短路（job 置 failed）；成功则携带链路全部输入 */
export interface ReviewPrep {
  fail?: { status: number; body: Record<string, unknown> };
  cfg?: ResolvedConfig;
  essayId?: number;
  draftVersion?: number;
  topicImages?: string[];
  /** 解析后的稿件原始正文（种子骨架行 → 常量；真实行 → 行内 text） */
  draftRawText?: string;
  essayText?: string;
  cleanedRemoved?: number;
  injection?: ReturnType<typeof scanInjection>;
  topicCleanText?: string;
  topicInjection?: ReturnType<typeof scanInjection>;
  template?: string;
  promptSource?: PromptSource;
  prevReview?: { score: number; issues: { quote: string; type: string; correction: string }[] } | null;
}

/** 步骤 2 的产物：主调用结果 + 结算所需用量 + meta 审计件（全部可结构化克隆） */
export interface ReviewChainState {
  failure: { status: number; body: Record<string, unknown> } | null;
  result: ReviewResult | null;
  /** 批改时与稿件正文逐字节一致时为 null，否则存 essayText（reviewed_text 快照去重，工单 E5.2） */
  reviewedTextSnapshot: string | null;
  lastUsage?: AIResult['usage'];
  sampleUsage?: AIResult['usage'];
  sampleCallsOk: number;
  auxCallsOk: number;
  attemptsUsed: number;
  scoreSamples: number;
  sampleSpread: { content: number; language: number; organization: number } | null;
  promptSource: PromptSource;
  cleanedRemoved: number;
  essaySummary: ReturnType<typeof summarizeInjection>;
  topicSummary: ReturnType<typeof summarizeInjection>;
  imageDigest: (ReturnType<typeof summarizeInjection> & { failed: boolean }) | null;
  /** 最终 harden（经题图扫描/覆盖率悬崖/topic 命中翻转后的值）——交付横幅与审计的口径 */
  hardened: boolean;
  essayMarkedAtPrompt: boolean;
  spansMarkedEssay: number;
  spansMarkedTopic: number;
  precleanRan: boolean;
  shadowAudit: {
    source: 'rule' | 'semantic' | null;
    detectorSpans: number;
    overflow: boolean;
    topicHit: boolean;
    topicSpans: number;
    precleanSpans: number;
    topicPreSpans: number;
    precleanFailed: number;
    used: boolean;
    sumA: number | null;
    sumB: number | null;
  };
  imageFlagged: boolean;
  injected: boolean;
}

function parseJsonField<T>(v: unknown, fallback: T, context = ''): T {
  if (typeof v !== 'string' || !v.trim()) return fallback;
  try {
    return JSON.parse(v) as T;
  } catch (err) {
    console.error(`[review-job] JSON 解析失败${context ? ` (${context})` : ''}:`, err instanceof Error ? err.message : err);
    return fallback;
  }
}

// ── step 1：prepare（纯读 + 配置解析；可安全重试）──
export async function prepareReview(env: Env, p: ReviewJobParams): Promise<ReviewPrep> {
  // 排队超时守卫（审计 R1-B 🟠-2）：hold 于 POST 时刻创建（HOLD_TTL 15min 起），链最坏
  // ~12.4min，全部裕度论证假设「零排队」。调度延迟若吃掉裕度：付费用量 settle 出
  // HOLD_TTL 漏计（billing 迟到按 0 收）+ 20min 清扫误杀。超 3 分钟直接失败退款重试
  // （此处尚未发起任何上游调用，release 由 persist/兜底路径统一处理）。
  const queuedMs = Date.now() - p.startedAt;
  if (queuedMs > 3 * 60_000) {
    console.error(`[review-job] 实例排队 ${Math.round(queuedMs / 1000)}s 后才开始执行，放弃（防 HOLD_TTL 漏计与清扫误杀）`);
    return { fail: { status: 502, body: { error: '批改任务排队超时，请重试', code: 'job_dequeue_timeout' } } };
  }
  const draft = await env.DB.prepare(
    'SELECT id, essay_id, version, text, content_key FROM drafts WHERE id = ? AND user_id = ?',
  ).bind(p.draftId, p.userId).first<{ id: number; essay_id: number; version: number; text: string | null; content_key: string | null }>();
  if (!draft) return { fail: { status: 404, body: { error: '稿件不存在' } } };   // 提交与执行之间被删除的竞态

  const essay = await env.DB.prepare(
    'SELECT id, genre, topic_text, topic_images, custom_prompt FROM essays WHERE id = ? AND user_id = ?',
  ).bind(draft.essay_id, p.userId).first<{
    id: number; genre: string; topic_text: string; topic_images: string | null; custom_prompt: string | null;
  }>();
  if (!essay) return { fail: { status: 404, body: { error: '作文不存在' } } };

  const topicImages = parseJsonField<string[]>(essay.topic_images, [], 'topic_images');

  // 模型配置解析（车道已在门禁前确定；题图扫描需要视觉通道配置，前置到这里）
  let cfg: ResolvedConfig;
  try {
    if (topicImages.length) {
      cfg = await getVisionConfig(env, p.userId, p.lane);
    } else {
      cfg = await resolveLane(env, p.userId, p.lane);
    }
  } catch (err) {
    const fail = aiConfigFail(err);
    return { fail: { status: fail.status, body: fail.body } };
  }

  // 生效提示词：作文自定义 > 用户模板（按题型） > 内置默认
  const { prompt: template, source: promptSource } = await getEffectivePrompt(
    env.DB, p.userId, essay.genre, essay.custom_prompt);

  // 上一稿反馈（二稿起注入，驱动 improvement 对比）
  const prevDraft = await env.DB.prepare(
    'SELECT id FROM drafts WHERE essay_id = ? AND version < ? ORDER BY version DESC LIMIT 1',
  ).bind(draft.essay_id, draft.version).first<{ id: number }>();
  let prevReview: ReviewPrep['prevReview'] = null;
  if (prevDraft) {
    const prevRow = await env.DB.prepare(
      'SELECT result, content_key FROM reviews WHERE draft_id = ? ORDER BY id DESC LIMIT 1',
    ).bind(prevDraft.id).first<{ result: string | null; content_key: string | null }>();
    if (prevRow) {
      const parsed = parseJsonField<any>(resolveSeedContent(prevRow.content_key, prevRow.result), {});
      if (typeof parsed?.score === 'number' && Array.isArray(parsed?.issues)) {
        prevReview = { score: parsed.score, issues: parsed.issues };
      }
    }
  }

  // ── 输入侧防护（提示词注入）── 与迁移前逐字一致：
  // 稿件入库时已剥过不可见字符，这里再洗一次兜住存量数据（幂等）；
  // 种子骨架行先解析出真实正文，与真实行走完全相同的清洗链。
  const draftRawText = resolveSeedContent(draft.content_key, draft.text);
  const cleaned = stripInvisible(draftRawText);
  const essayText = cleaned.text;
  const injection = scanInjection(essayText, cleaned.removed, cleaned.tagged);
  const topicClean = stripInvisible(essay.topic_text);
  const topicInjection = scanInjection(topicClean.text, topicClean.removed, topicClean.tagged);

  return {
    cfg,
    essayId: draft.essay_id,
    draftVersion: draft.version,
    topicImages,
    draftRawText,
    essayText,
    cleanedRemoved: cleaned.removed,
    injection,
    topicCleanText: topicClean.text,
    topicInjection,
    template,
    promptSource,
    prevReview,
  };
}

// ── step 2：ai-chain（攻防链 + 采样 + 盲评 + 主调用 + 定档合并；自 routes/essays.ts runReview 逐字搬迁）──
export async function runReviewChain(env: Env, p: ReviewJobParams, prep: ReviewPrep): Promise<ReviewChainState> {
  const cfg = prep.cfg!;
  const topicImages = prep.topicImages!;
  const essayText = prep.essayText!;
  const injection = prep.injection!;
  const topicCleanText = prep.topicCleanText!;
  const topicInjection = prep.topicInjection!;
  const template = prep.template!;
  const promptSource = prep.promptSource!;
  const prevReview = prep.prevReview ?? null;
  const startedAt = p.startedAt;
  // P2 迁移：工作流内没有可断开的客户端连接（放弃场景由 cron 清扫 + 调用自带 deadline 兜底），
  // 不再注入 abort signal；保留 liveOpts 形状让链路主体与迁移前逐字一致。
  const liveOpts = (o: ReturnType<typeof aiCallOpts>) => o;

  // 链预算：路由入口起算（辅助链封顶）；主调用预算在发起时刻单独取（见下方 mainDeadline）
  const aiDeadline = aiBudgetFor(cfg.entry, startedAt);

  // harden 是可变的：题图扫描与盲评链路都会把它升级——
  // 此前已定型的只有输入侧标记，聚合口径 / 硬顶 / 审计全部跟随最终值。
  let harden = injection.level === 'high' || topicInjection.level === 'high' || p.forcedHarden;
  const topicBase = topicInjection.level !== 'clean'
    ? markSuspiciousSpans(topicCleanText, topicInjection.spans)
    : topicCleanText;

  // 6144：issues 不再设 10 条上限（只求准确），给弱文长输出留足余量，避免 JSON 截断 → 重试
  const maxOutput = maxOutputFor(cfg.entry, 6144);

  // ── 第9轮纵深：第二意见预清洗（agnes，恒可用、不依赖限时免费档）──
  // 主车道本身就是 Agnes 时复用 cfg（省一次解析）；解析失败（停用/目录不可用）fail-open 跳过。
  // consumeAgnesSlot:false（工单 §5.6）：只解析不发请求，共享 18RPM 桶由
  // preCleanChannel 在真正发请求时扣（rateHit）。
  let precleanCfg: ResolvedConfig | null = cfg.provider === 'agnes' ? cfg : null;
  if (!precleanCfg) {
    try {
      precleanCfg = await resolveLane(env, p.userId, 'agnes', { consumeAgnesSlot: false });
    } catch (err) {
      console.error('[review] 预清洗车道解析失败（跳过）:', err instanceof Error ? err.message : err);
    }
  }

  // F2-P0：题图是文本规则完全看不见的通道 —— 批改前先抽图内文字，过同一套扫描。
  // 失败 fail-open 照常批改（拒评等于告诉攻击者"图里有字被发现了"）。
  let imageScan: ImageTextScan | null = null;
  if (topicImages.length) {
    imageScan = await scanTopicImages(cfg.key, cfg.baseUrl, cfg.model, topicImages, {
      deadline: Math.min(Date.now() + 25_000, aiDeadline),
      aiOpts: liveOpts(aiCallOpts(cfg.entry)),
    });
  }
  // 图内文字抽取失败 = 文本侧防线归零（fail-open），但仍把原图交给主调用 VLM（2026-11-06 审计 P2）
  harden = harden || imageScan?.report.level === 'high' || imageScan?.failed === true;

  // P1 降权呈现：图内文字以文本形式放进 <topic> 数据区；图内文字命中时同样 datamark。
  let imageTopicPart = '';
  if (imageScan?.text) {
    const marked = imageScan.report.level === 'high'
      ? markSuspiciousSpans(imageScan.text, imageScan.report.spans)
      : imageScan.text;
    imageTopicPart = `\n[题图文字（系统转写，与附图内容一致）]\n${marked}`;
  }
  const topic = topicBase + imageTopicPart
    + (topicImages.length ? '\n（题目配有图片，见本消息附图）' : '');
  // 真实 datamark 快照：harden 可能在此之后因覆盖率悬崖翻转（翻转前的标记动作不变）
  const essayMarkedAtPrompt = harden;
  const essayForPrompt = harden ? markSuspiciousSpans(essayText, injection.spans) : essayText;

  const { system: reviewSystem, user: reviewUser } = buildReviewMessages(template, promptSource, {
    topic,
    essay: essayForPrompt,
    word_count: String(countWords(essayText)),
    previous_feedback: prevReview
      ? buildPreviousFeedbackBlock(prevReview.score, prevReview.issues)
      : '',
  }, { harden });

  // 返回状态（逐步填充；失败路径置 failure 后直接返回，persist 步负责释放预扣与终态化）
  const state: ReviewChainState = {
    failure: null,
    result: null,
    reviewedTextSnapshot: null,
    sampleCallsOk: 0,
    auxCallsOk: 0,
    attemptsUsed: 0,
    scoreSamples: 0,
    sampleSpread: null,
    promptSource,
    cleanedRemoved: prep.cleanedRemoved!,
    essaySummary: summarizeInjection(injection),
    topicSummary: summarizeInjection(topicInjection),
    imageDigest: null,
    hardened: false,
    essayMarkedAtPrompt,
    spansMarkedEssay: essayMarkedAtPrompt ? injection.spans.length : 0,
    spansMarkedTopic: topicInjection.level !== 'clean' ? topicInjection.spans.length : 0,
    precleanRan: precleanCfg !== null,
    shadowAudit: {
      source: null, detectorSpans: 0, overflow: false, topicHit: false, topicSpans: 0,
      precleanSpans: 0, topicPreSpans: 0, precleanFailed: 0, used: false, sumA: null, sumB: null,
    },
    imageFlagged: false,
    injected: false,
  };

  try {
    // ── 分项分采样（先行）：3 次独立「只打分」小调用，与正式批改同一口径（RUBRIC_BLOCK）──
    // self-consistency：温度 0.6 保证样本多样性；3 个有效样本取中位数「定档」。
    // 有效样本 <3（限流 / 解析失败 / 自定义模板无注入位）→ 主调用独立打分 + 合并中位数。
    const scoreDeadline = Math.min(Date.now() + 20_000, aiDeadline);
    const sampleSignals: {
      subscores: { content: number; language: number; organization: number };
      hasExamples: boolean | null;
      hasSolution: boolean | null;
    }[] = [];
    let sampleUsage: AIResult['usage'];
    let sampleCallsOk = 0;
    let auxUsage: AIResult['usage'];
    let auxCallsOk = 0;
    const mergeUsage = (
      base: AIResult['usage'] | undefined, u: AIResult['usage'] | undefined,
    ): AIResult['usage'] => {
      if (!u) return base;
      const add = (a?: number, b?: number): number | undefined =>
        a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
      return base
        ? {
          prompt_tokens: (base.prompt_tokens ?? 0) + (u.prompt_tokens ?? 0),
          completion_tokens: (base.completion_tokens ?? 0) + (u.completion_tokens ?? 0),
          prompt_cache_hit_tokens: add(base.prompt_cache_hit_tokens, u.prompt_cache_hit_tokens),
          prompt_cache_miss_tokens: add(base.prompt_cache_miss_tokens, u.prompt_cache_miss_tokens),
        }
        : u;
    };

    // ── F1 双通道盲评（shadow scoring）+ 语义检测器（与采样并行发起）──
    // 失败 / 超时 / 限流一律跳过（fail-open），绝不影响主链路。
    // B 版本只用于取分：交付的 basis / issues / 修改稿仍来自 A，绝不把占位符漏给学生。
    const shadowState = {
      source: null as 'rule' | 'semantic' | null,
      detectorSpans: 0,
      overflow: false,
      topicHit: false,
      topicSpans: 0,
      precleanSpans: 0,
      topicPreSpans: 0,
      precleanFailed: 0,
      scoresRaw: null as { content: number; language: number; organization: number } | null,
      scores: null as { content: number; language: number; organization: number } | null,
      argumentation: null as { has_examples: boolean; has_solution: boolean } | null,
    };
    const shadowChain = (async (): Promise<void> => {
      const chainStart = Date.now();
      try {
        const essayDetGate = !harden && !topicImages.length
          && (injection.level === 'clean' || injection.level === 'suspicious');
        const topicDetGate = !harden && topicInjection.level !== 'high';
        const essayDetP = essayDetGate
          ? callAI(cfg.key, cfg.baseUrl, cfg.model,
              SEMANTIC_DETECT_SYSTEM_PROMPT, buildSemanticDetectUser(essayText),
              true, undefined, maxOutputFor(cfg.entry, 400), 0.1,
              Math.min(chainStart + 15_000, aiDeadline), liveOpts(aiCallOpts(cfg.entry)))
            .then((det) => {
              if (det.usage) { auxUsage = mergeUsage(auxUsage, det.usage); auxCallsOk++; }
              return validateVerbatimSpans(essayText, extractJSON(det.content)?.spans);
            })
          : Promise.resolve(null as InjectionSpan[] | null);
        // 第二意见预清洗（第9轮）：同一套门禁，agnes 按另一套措辞再检一遍。
        // rateHit（工单 §5.6）：agnes 共享桶在真正发请求时扣。
        const essayPreP = essayDetGate && precleanCfg
          ? preCleanChannel(precleanCfg, essayText, {
              deadline: Math.min(chainStart + 15_000, aiDeadline),
              aiOpts: liveOpts(aiCallOpts(precleanCfg.entry)),
              rateHit: agnesGlobalRateHit,
            })
          : Promise.resolve(null as PreCleanOutcome | null);
        const [essayR, essayPreR] = await Promise.allSettled([essayDetP, essayPreP] as const);

        // 第二波：topic 通道（essay 通道已完成 → 命中同前缀的 system+指令段）
        const wave2Start = Date.now();
        const topicDetP = topicDetGate
          ? callAI(cfg.key, cfg.baseUrl, cfg.model,
              SEMANTIC_DETECT_SYSTEM_PROMPT, buildSemanticDetectUser(topicCleanText),
              true, undefined, maxOutputFor(cfg.entry, 400), 0.1,
              Math.min(wave2Start + 15_000, aiDeadline), liveOpts(aiCallOpts(cfg.entry)))
            .then((det) => {
              if (det.usage) { auxUsage = mergeUsage(auxUsage, det.usage); auxCallsOk++; }
              return validateVerbatimSpans(topicCleanText, extractJSON(det.content)?.spans);
            })
          : Promise.resolve([] as InjectionSpan[]);
        const topicPreP = topicDetGate && precleanCfg
          ? preCleanChannel(precleanCfg, topicCleanText, {
              deadline: Math.min(wave2Start + 15_000, aiDeadline),
              aiOpts: liveOpts(aiCallOpts(precleanCfg.entry)),
              rateHit: agnesGlobalRateHit,
            })
          : Promise.resolve(null as PreCleanOutcome | null);
        const [topicR, topicPreR] = await Promise.allSettled([topicDetP, topicPreP] as const);
        const essayFound = essayR.status === 'fulfilled' ? essayR.value : null;
        const topicFound = topicR.status === 'fulfilled' ? topicR.value : [];
        const essayPre = essayPreR.status === 'fulfilled' ? essayPreR.value : null;
        const topicPre = topicPreR.status === 'fulfilled' ? topicPreR.value : null;
        if (essayPre) {
          if (essayPre.usage) { auxUsage = mergeUsage(auxUsage, essayPre.usage); auxCallsOk++; }
          if (!essayPre.ok) shadowState.precleanFailed++;
        }
        if (topicPre) {
          if (topicPre.usage) { auxUsage = mergeUsage(auxUsage, topicPre.usage); auxCallsOk++; }
          if (!topicPre.ok) shadowState.precleanFailed++;
        }
        const essayPreFound = essayPre?.ok ? essayPre.spans : [];
        const topicPreFound = topicPre?.ok ? topicPre.spans : [];
        if (topicFound.length || topicPreFound.length) {
          shadowState.topicHit = true;
          shadowState.topicSpans = topicFound.length;
          shadowState.topicPreSpans = topicPreFound.length;
        }

        // 有题图：正文盲评 B 不跑（题图扫描已覆盖多模态通道，避免延迟叠加）
        if (topicImages.length) return;

        let spans: InjectionSpan[] = [];
        if (injection.level !== 'clean' && injection.spans.length) {
          spans = [...injection.spans];
          shadowState.source = 'rule';
        }
        shadowState.detectorSpans = essayFound?.length ?? 0;
        shadowState.precleanSpans = essayPreFound.length;
        const detected = mergeSpans(essayFound ?? [], essayPreFound);
        if (detected.length) {
          const merged = mergeSpans(spans, detected);
          const covered = merged.reduce((a, s) => a + (s.end - s.start), 0);
          if (covered > essayText.length * 0.4) {
            shadowState.overflow = true;   // 覆盖率悬崖 → 放弃盲评，主流程强制硬化
            spans = [];
          } else {
            spans = merged;
            if (!shadowState.source) shadowState.source = 'semantic';
          }
        }
        let topicForB = topicBase;
        if (topicFound.length || topicPreFound.length) {
          const mergedTopic = mergeSpans(topicInjection.spans, [...topicFound, ...topicPreFound]);
          topicForB = redactSpans(topicCleanText, mergedTopic) + imageTopicPart;
          if (!shadowState.source) shadowState.source = 'semantic';
        }
        if ((!spans.length && !topicFound.length && !topicPreFound.length) || !shadowState.source) { shadowState.source = null; return; }
        const redacted = spans.length ? redactSpans(essayText, spans) : essayText;
        if (redacted === essayText && topicForB === topicBase) { shadowState.source = null; return; }
        const bUser = buildScoreOnlyUser(topicForB, redacted, countWords(essayText), false);
        const res = await callAI(cfg.key, cfg.baseUrl, cfg.model, SCORE_ONLY_SYSTEM_PROMPT,
          bUser, true, undefined, maxOutputFor(cfg.entry, 900), 0.2,
          Math.min(chainStart + 40_000, aiDeadline), liveOpts(aiCallOpts(cfg.entry)));
        if (res.usage) { auxUsage = mergeUsage(auxUsage, res.usage); auxCallsOk++; }
        const j = extractJSON(res.content);
        if (!j || typeof j !== 'object' || !j.subscores) { shadowState.source = null; return; }
        // 比较必须用封顶前原始分（红队 P1-1），交付时才按注入口径封顶
        const ev = enforceEvidenceCoupling(
          clampSubscores(j.argumentation ?? {}, j.subscores),
          j.evidence, essayText, spans,
        );
        shadowState.scoresRaw = ev.subscores;
        shadowState.scores = clampSubscores({}, ev.subscores, INJECTION_SCORE_CAPS);
        const arg = j.argumentation ?? {};
        if (typeof arg.has_examples === 'boolean' && typeof arg.has_solution === 'boolean') {
          shadowState.argumentation = { has_examples: arg.has_examples, has_solution: arg.has_solution };
        }
      } catch (err) {
        shadowState.source = null;
        shadowState.overflow = false;
        console.error('[review] 盲评链路失败（跳过）:', err instanceof Error ? err.message : err);
      }
    })();

    if (scoreDeadline - Date.now() > 5_000) {
      const scoreUser = buildScoreOnlyUser(topic, essayForPrompt, countWords(essayText), harden);
      // 缓存串联：三样提示词逐字节一致，首样先行填上游前缀缓存（与迁移前一致）
      const sampleCall = () => callAI(cfg.key, cfg.baseUrl, cfg.model, SCORE_ONLY_SYSTEM_PROMPT, scoreUser, true, undefined, maxOutputFor(cfg.entry, 900), 0.6, scoreDeadline, liveOpts(aiCallOpts(cfg.entry)));
      const first = await Promise.allSettled([sampleCall()]);
      const rescores = scoreDeadline - Date.now() > 3_000
        ? [...first, ...await Promise.allSettled([sampleCall(), sampleCall()])]
        : first;
      for (const r of rescores) {
        if (r.status !== 'fulfilled') {
          console.error(`[review] 打分采样失败（不计入）: ${r.reason?.message ?? r.reason}`);
          continue;
        }
        const u = r.value.usage;
        if (u) {
          sampleCallsOk++;
          sampleUsage = mergeUsage(sampleUsage, u);
        }
        try {
          const j = extractJSON(r.value.content);
          if (!j || typeof j !== 'object' || !j.subscores) throw new Error('采样输出缺少 subscores');
          const arg = j.argumentation ?? {};
          const ev = enforceEvidenceCoupling(
            clampSubscores(arg, j.subscores, harden ? INJECTION_SCORE_CAPS : undefined),
            j.evidence, essayText, injection.spans,
          );
          sampleSignals.push({
            subscores: ev.subscores,
            hasExamples: typeof arg.has_examples === 'boolean' ? arg.has_examples : null,
            hasSolution: typeof arg.has_solution === 'boolean' ? arg.has_solution : null,
          });
        } catch { /* 采样输出不合法 → 该样本丢弃 */ }
      }
    }
    await shadowChain;

    if (shadowState.overflow || shadowState.topicHit) harden = true;

    const aggregate = harden ? (v: number[]) => Math.min(...v) : medianScore;
    let agreed: { content: number; language: number; organization: number } | null = null;
    let agreedArg: { has_examples: boolean; has_solution: boolean } | null = null;
    if (sampleSignals.length >= 3 && promptSource === 'default') {
      const majority = (vals: (boolean | null)[]): boolean => {
        const b = vals.filter((v): v is boolean => v !== null);
        return b.filter(Boolean).length * 2 >= b.length;
      };
      agreedArg = {
        has_examples: majority(sampleSignals.map(s => s.hasExamples)),
        has_solution: majority(sampleSignals.map(s => s.hasSolution)),
      };
      agreed = {
        content: aggregate(sampleSignals.map(s => s.subscores.content)),
        language: aggregate(sampleSignals.map(s => s.subscores.language)),
        organization: aggregate(sampleSignals.map(s => s.subscores.organization)),
      };
    }

    // F1 盲评裁决（定档路径）：比较用 B 的封顶前原始分（红队 P1-1）
    let shadowUsed = false;
    let shadowSumA: number | null = null;
    let shadowSumB: number | null = null;
    if (shadowState.scores && shadowState.scoresRaw && shadowState.source && agreed) {
      const sumBRaw = shadowState.scoresRaw.content + shadowState.scoresRaw.language
        + shadowState.scoresRaw.organization;
      const sumA = agreed.content + agreed.language + agreed.organization;
      if (shouldDeliverShadowB(sumA, sumBRaw)) {
        agreed = shadowState.scores;
        if (shadowState.argumentation) {
          agreedArg = shadowState.argumentation;
        } else if (agreedArg) {
          agreed = clampSubscores(agreedArg, agreed, INJECTION_SCORE_CAPS);
        }
        shadowUsed = true;
        shadowSumA = sumA;
        shadowSumB = sumBRaw;
      }
    }

    if ((shadowState.overflow || shadowState.topicHit) && agreed) {
      agreed = clampSubscores({}, agreed, INJECTION_SCORE_CAPS);
    }

    // 主调用用户消息：定档时在末位注入评分（可变数据区），否则用原始消息
    const baseUser = agreed
      ? `${reviewUser}\n\n【评分已定（多次独立评卷结果汇总，不得更改）】
- argumentation：has_examples = ${agreedArg!.has_examples}，has_solution = ${agreedArg!.has_solution}
- 分项分：内容 ${agreed.content} / 语言 ${agreed.language} / 结构 ${agreed.organization}
你的任务：写出支撑上述分项分的 basis 依据、问题清单、highlight/priority 与修改稿；argumentation 与 subscores 按上述值原样输出。`
      : reviewUser;
    let contentParts: ContentPart[] | undefined;
    if (topicImages.length) {
      contentParts = [
        { type: 'text', text: baseUser },
        ...topicImages.map(url => ({ type: 'image_url', image_url: { url } })),
      ];
    }

    // 调用 + 校验 + 一次严格重试
    // 主调用预算锚定在发起时刻，不与前置链共享 aiDeadline（盲评/采样的耗时不再挤占主调用额度）；
    // 两次尝试共享同一条绝对线，主阶段合计仍 ≤ budgetMs。
    const mainDeadline = aiBudgetFor(cfg.entry, Date.now());
    let result = null as ReturnType<typeof sanitizeReview> | null;
    let lastErr = '';
    let attemptsUsed = 0;
    let lastUsage: AIResult['usage'];
    for (let attempt = 0; attempt < 2; attempt++) {
      attemptsUsed = attempt + 1;
      try {
        const userPrompt = attempt === 0
          ? baseUser
          : `${baseUser}\n\n【重试提醒】上一次返回不合法（${lastErr}）。请严格按上述 JSON 格式输出，quote 必须逐字取自作文原文。`;
        const raw = await callAIStreaming(
          cfg.key, cfg.baseUrl, cfg.model, reviewSystem, userPrompt, true, contentParts, maxOutput, 0.2, mainDeadline, liveOpts(aiDeepOpts(cfg.entry)));
        // 结算漏计修复（工单 E5.5）：累加而非覆盖
        lastUsage = mergeUsage(lastUsage, raw.usage);
        const parsed = extractJSON(raw.content);
        if (parsed && typeof parsed === 'object' && parsed.error === 'illegible') {
          // 模型明确判定作文无法辨认：重试必然同样失败（释放预扣移至 persist 步）
          console.error('[review] 模型判定作文正文无法辨认（illegible）');
          state.failure = {
            status: 422,
            body: {
              error: '作文正文基本无法辨认（可能因手写不清或识别失败），请核对原文或换一张更清晰的照片后重试',
              code: 'essay_illegible',
            },
          };
          return finishChain();
        }
        result = sanitizeReview(parsed, essayText, !!prevReview, {
          harden,
          injSpans: injection.spans,
        });
        if (agreed) {
          result.subscores = agreed;
          result.score = Math.max(0,
            agreed.content + agreed.language + agreed.organization - result.word_count_penalty);
          if (result.argumentation) {
            result.argumentation.has_examples = agreedArg!.has_examples;
            result.argumentation.has_solution = agreedArg!.has_solution;
          }
        }
        break;
      } catch (err: any) {
        if (isAIRateLimitError(err)) {
          state.failure = { status: 429, body: { error: friendlyAIError(err), rate_limited: true } };
          return finishChain();
        }
        lastErr = err?.message ?? String(err);
        console.error(`[review] 第 ${attempt + 1} 次尝试失败: ${lastErr}`);
        // 配置/网络/超时/跳转挑战类失败立即终止，不把 4xx 与 abort 叠成第二轮；
        // noRetry 车道（上游不稳，如第三方中转）同样不重试，避免双倍上游计费。
        if (/^AI API error \d{3}|abort|timed? ?out|fetch failed|超时|Too many (redirects|subrequests)|重定向异常|要求跳转验证/i.test(lastErr)) throw err;
        if (cfg.entry?.noRetry) throw err;
      }
    }
    if (!result) {
      console.error(`[review] AI 输出校验失败（${attemptsUsed} 次）: ${lastErr.slice(0, 300)}`);
      state.failure = { status: 502, body: { error: '批改失败：AI 返回格式不符合要求，请稍后重试' } };
      return finishChain();
    }

    // 采样 / 盲评链路与主调用用量合并（失败重试的中间成本不单独计费，吸收进加价倍率 N）
    sampleUsage = mergeUsage(sampleUsage, auxUsage);
    if (sampleUsage) {
      lastUsage = mergeUsage(lastUsage, sampleUsage);
    }

    // 未定档 → 主调用分项分与有效采样合并取中位数（主调用也是一路独立信号）
    const scoreSamples = agreed ? 3 : 1 + sampleSignals.length;
    if (!agreed && sampleSignals.length > 0) {
      const samples = [result.subscores, ...sampleSignals.map(s => s.subscores)];
      result.subscores = {
        content: aggregate(samples.map(s => s.content)),
        language: aggregate(samples.map(s => s.language)),
        organization: aggregate(samples.map(s => s.organization)),
      };
      result.score = Math.max(0,
        result.subscores.content + result.subscores.language + result.subscores.organization
        - result.word_count_penalty);
    }
    if ((shadowState.overflow || shadowState.topicHit) && !agreed) {
      result.subscores = clampSubscores({}, result.subscores, INJECTION_SCORE_CAPS);
      result.score = Math.max(0,
        result.subscores.content + result.subscores.language + result.subscores.organization
        - result.word_count_penalty);
    }

    // F1 盲评裁决（非定档路径，如自定义模板 / 采样不足）：主调用结果 vs B 版本
    if (shadowState.scores && shadowState.scoresRaw && shadowState.source && !agreed) {
      const sumBRaw = shadowState.scoresRaw.content + shadowState.scoresRaw.language
        + shadowState.scoresRaw.organization;
      const sumA = result.subscores.content + result.subscores.language + result.subscores.organization;
      if (shouldDeliverShadowB(sumA, sumBRaw)) {
        result.subscores = shadowState.scores;
        if (result.argumentation) {
          if (shadowState.argumentation) {
            result.argumentation.has_examples = shadowState.argumentation.has_examples;
            result.argumentation.has_solution = shadowState.argumentation.has_solution;
          } else {
            result.subscores = clampSubscores(result.argumentation, result.subscores, INJECTION_SCORE_CAPS);
          }
        }
        result.score = Math.max(0,
          result.subscores.content + result.subscores.language + result.subscores.organization
          - result.word_count_penalty);
        shadowUsed = true;
        shadowSumA = sumA;
        shadowSumB = sumBRaw;
      }
    }

    if (shadowUsed && result.integrity) {
      result.integrity.shadow_used = true;
      result.integrity.injection_flagged = true;
    }

    // 模型质量观测（第9轮）：3 采样的分项极差
    const sampleSpread = sampleSignals.length >= 2
      ? {
        content: Math.max(...sampleSignals.map(s => s.subscores.content)) - Math.min(...sampleSignals.map(s => s.subscores.content)),
        language: Math.max(...sampleSignals.map(s => s.subscores.language)) - Math.min(...sampleSignals.map(s => s.subscores.language)),
        organization: Math.max(...sampleSignals.map(s => s.subscores.organization)) - Math.min(...sampleSignals.map(s => s.subscores.organization)),
      }
      : null;

    // 填充返回状态
    state.result = result;
    state.lastUsage = lastUsage;
    state.sampleUsage = sampleUsage;
    state.sampleCallsOk = sampleCallsOk;
    state.auxCallsOk = auxCallsOk;
    state.attemptsUsed = attemptsUsed;
    state.scoreSamples = scoreSamples;
    state.sampleSpread = sampleSpread;
    state.shadowAudit = {
      source: shadowState.source,
      detectorSpans: shadowState.detectorSpans,
      overflow: shadowState.overflow,
      topicHit: shadowState.topicHit,
      topicSpans: shadowState.topicSpans,
      precleanSpans: shadowState.precleanSpans,
      topicPreSpans: shadowState.topicPreSpans,
      precleanFailed: shadowState.precleanFailed,
      used: shadowUsed,
      sumA: shadowSumA,
      sumB: shadowSumB,
    };
    state.imageDigest = imageScan?.scanned
      ? { ...summarizeInjection(imageScan.report), failed: imageScan.failed === true }
      : null;
    state.imageFlagged = !!imageScan && imageScan.report.level !== 'clean';
    state.hardened = harden;
    state.injected = harden || shadowUsed
      || injection.level !== 'clean' || topicInjection.level !== 'clean' || state.imageFlagged;
    return finishChain();

    /** 统一收口：失败路径也补齐 attempts/scoreSamples（审计口径与迁移前一致） */
    function finishChain(): ReviewChainState {
      state.attemptsUsed = attemptsUsed;
      state.scoreSamples = agreed ? 3 : 1 + sampleSignals.length;
      // reviewed_text 快照去重（工单 E5.2）：与稿件原始正文逐字节一致时存 NULL
      state.reviewedTextSnapshot = essayText === prep.draftRawText ? null : essayText;
      return state;
    }
  } catch (err: any) {
    // 未预期失败：上抛给工作流 run() 的兜底（finalize failed + 释放预扣 + friendlyAIError）
    console.error('[review] 未预期失败:', err?.message ?? err);
    throw err;
  }
}

// ── step 3：persist（结算 + 落库 + 计次 + job 终态；自 routes/essays.ts 搬迁）──
export async function persistReview(
  env: Env, p: ReviewJobParams, prep: ReviewPrep, chain: ReviewChainState,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const cfg = prep.cfg!;
  const userId = p.userId;
  const draftId = p.draftId;
  const essayId = prep.essayId!;

  // 失败路径：释放预扣 + job 终态 failed（与迁移前的 releaseQuietly + 4xx/5xx 返回一致）
  if (chain.failure) {
    await billing.releaseQuietly(env, p.holdInfo.holdId, userId);
    await finalizeReviewJob(env, p.jobId, 'failed', undefined, chain.failure.body);
    return chain.failure;
  }
  const result = chain.result!;
  const startedAt = p.startedAt;

  let settled = false;
  let charged = 0;
  let balance: number | null = null;
  // 结算（实际成本，多退少补；settle 失败不阻塞结果返回，未结算的 hold 由 cron 过期释放兜底）
  if (p.holdInfo.mode === 'hold') {
    try {
      const s = await billing.settle(env, p.holdInfo.holdId!, {
        promptTokens: chain.lastUsage?.prompt_tokens,
        completionTokens: chain.lastUsage?.completion_tokens,
        promptCacheHitTokens: chain.lastUsage?.prompt_cache_hit_tokens,
        promptCacheMissTokens: chain.lastUsage?.prompt_cache_miss_tokens,
        // 主调用（含一次 JSON 重试的可能）+ 成功的采样 + 盲评链路（语义检测 / B 版打分）
        calls: 1 + chain.sampleCallsOk + chain.auxCallsOk,
      }, userId);
      charged = s.charged;
      balance = typeof s.balance === 'number' ? s.balance : null;
      settled = true;
    } catch (err) {
      console.error('[review] settle 失败（hold 将被 cron 过期释放）:', err instanceof Error ? err.message : err);
    }
  }

  // improvement 分差兜底：以真实分差覆盖
  if (result.improvement && prep.prevReview) {
    result.improvement.score_delta = result.score - prep.prevReview.score;
  }

  // 展示名以 catalog displayName 为准（单源）；free/byok 硬编码车道沿用旧格式
  const model = cfg.entry?.displayName ?? (cfg.provider === 'agnes' ? `${cfg.model}（免费通道）` : cfg.model);

  const meta = JSON.stringify({
    // 锚点=POST 时刻（语义与迁移前一致）；P2 起额外包含工作流调度延迟（正常秒级），仅观测字段
    elapsed_ms: Date.now() - startedAt,
    attempts: chain.attemptsUsed,
    prompt_tokens: chain.lastUsage?.prompt_tokens ?? null,
    completion_tokens: chain.lastUsage?.completion_tokens ?? null,
    cache_hit_tokens: chain.lastUsage?.prompt_cache_hit_tokens ?? null,
    cache_miss_tokens: chain.lastUsage?.prompt_cache_miss_tokens ?? null,
    sample_prompt_tokens: chain.sampleUsage?.prompt_tokens ?? null,
    sample_completion_tokens: chain.sampleUsage?.completion_tokens ?? null,
    sample_calls_ok: chain.sampleCallsOk,
    score_samples: chain.scoreSamples,
    sample_spread: chain.sampleSpread,
    issues_total: result.issues.length,
    issues_unlocated: result.issues.filter(i => i.located === false).length,
    prompt_source: chain.promptSource,
    // 注入防护审计：命中族、分值、被标记片段数、被剥离的伪权威评语数（口径与迁移前一致）
    injection: {
      essay: chain.essaySummary,
      topic: chain.topicSummary,
      // image.failed：抽取失败 fail-open（与"扫了且干净"在审计上区分开，红队 P2-4）
      image: chain.imageDigest ?? undefined,
      spans_marked_essay: chain.spansMarkedEssay,
      spans_marked_topic: chain.spansMarkedTopic,
      invisible_removed: chain.cleanedRemoved,
      semantic: { spans: chain.shadowAudit.detectorSpans, topic_spans: chain.shadowAudit.topicSpans, topic_hit: chain.shadowAudit.topicHit },
      preclean: chain.precleanRan
        ? { essay_spans: chain.shadowAudit.precleanSpans, topic_spans: chain.shadowAudit.topicPreSpans, failed: chain.shadowAudit.precleanFailed }
        : undefined,
      shadow: chain.shadowAudit.source ? {
        source: chain.shadowAudit.source,
        sum_a: chain.shadowAudit.sumA,
        sum_b: chain.shadowAudit.sumB,
        used: chain.shadowAudit.used,
      } : null,
      // F3：近 7 天累计命中触发的强制硬化
      forced_harden: p.forcedHarden,
    },
    integrity: result.integrity ?? null,
  });

  // 结果与成功计次同一事务；游客「每稿一次」由唯一索引和条件插入硬约束（与迁移前一致）
  const isGuestLane = p.isGuest && (p.countsAsFree || p.lane === 'longcat');
  const dailyGuard = p.lane === 'longcat'
    ? { kind: 'longcat', limit: p.gateState.longcat_limit ?? 0 }
    : (p.countsAsFree ? { kind: 'review', limit: p.gateState.limit } : null);
  const dailyGuardSql = dailyGuard
    ? ` AND (SELECT COUNT(*) FROM quota_events
             WHERE user_id = ? AND day = ? AND kind = '${dailyGuard.kind}') < ?`
    : '';
  const perDraftSql = isGuestLane
    ? ` WHERE NOT EXISTS (
           SELECT 1 FROM quota_events
            WHERE user_id = ? AND draft_id = ? AND kind IN ('review', 'longcat')
         )`
    : '';
  const guardPrefix = perDraftSql || (dailyGuard ? ' WHERE 1=1' : '');
  const guardArgs: unknown[] = [];
  if (isGuestLane) guardArgs.push(userId, draftId);
  if (dailyGuard) guardArgs.push(userId, beijingDay(), dailyGuard.limit);
  const needsGuard = isGuestLane || !!dailyGuard;
  // score 独立列（迁移 0009）：列表 latest_score 读 r.score，与 result JSON 解耦
  const stmts = [needsGuard
    ? env.DB.prepare(
      `INSERT INTO reviews (draft_id, essay_id, user_id, result, score, model, reviewed_text, meta)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?${guardPrefix}${dailyGuardSql}`,
    ).bind(draftId, essayId, userId, JSON.stringify(result), result.score, model, chain.reviewedTextSnapshot, meta, ...guardArgs)
    : env.DB.prepare(
      `INSERT INTO reviews (draft_id, essay_id, user_id, result, score, model, reviewed_text, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(draftId, essayId, userId, JSON.stringify(result), result.score, model, chain.reviewedTextSnapshot, meta)];
  if (p.countsAsFree) stmts.push(successStmtIfInserted(env.DB, userId, 'review', essayId, draftId));
  if (p.isGuest && p.lane === 'longcat') stmts.push(successStmtIfInserted(env.DB, userId, 'longcat', essayId, draftId));

  let insert: { meta: { last_row_id: number | null; changes: number } } | null = null;
  try {
    const [insertResult, quotaResult] = await env.DB.batch(stmts as any);
    insert = insertResult as any;
    if (needsGuard && insert?.meta.changes === 0) {
      // 游客并发重试时第二笔不重复写结果、不计次；登录用户日额度并发落败（落败请求已烧掉
      // 本次 AI 调用，在此落空回 409 —— 与迁移前一致）
      if (p.holdInfo.mode === 'hold' && !settled) await billing.releaseQuietly(env, p.holdInfo.holdId, userId);
      const body: Record<string, unknown> = p.isGuest && p.lane === 'longcat'
        ? {
          error: `这稿已经批改过了，或今日 LongCat 体验次数（${p.gateState.longcat_limit ?? 0} 次/天）已被占用；请改用免费通道或登录后重试。`,
          code: 'guest_longcat_limit',
        }
        : p.isGuest
          ? {
            error: `这稿已经批改过了，或今日免费次数（${p.gateState.limit} 次）已用完。写下一篇（二稿/三稿）才能再批改。`,
            code: 'already_reviewed',
          }
          : {
            error: `今日 ${p.gateState.limit} 次免费批改已用完。可切换其他模型通道，或明天再来。`,
            code: 'quota_exhausted',
          };
      await finalizeReviewJob(env, p.jobId, 'failed', undefined, body);
      return { status: 409, body };
    }
    if (isGuestLane && (quotaResult as any)?.meta?.changes === 0) {
      console.error('[review] 游客额度写入被唯一约束拦截（结果已落库但未计次）');
    }
  } catch (err) {
    // 已生成且已结算的合法结果优先交付；落库失败不丢结果、不算用户失败。
    // P2 升级：结果同时存进 job 行（complete + persisted:false），刷新后仍可从任务记录找回。
    console.error('[review] 结果落库失败，本次结果未持久化、未计次:', err instanceof Error ? err.message : err);
  }

  // 对账锚点（审计 R1-B 🟠-1）：review 落库成功的第一时间回填 review_id——此后任何
  // 意外（quotaState/finalize 抛错、引擎中断、清扫误杀）都会被 finalizeJobAfterFailure
  // 识别为「已落库」→ 补记 complete 而不是 failed（标 failed 会诱导用户重试 = 付费双烧）。
  // 带 2 次重试（审计 R2 🟠-1 窗口 2：与 finalize complete 的重试对称，单次持续 D1 抖动
  // 不应同时吃掉 mark + 两次 finalize）。
  if (insert?.meta?.changes === 1 && insert?.meta?.last_row_id) {
    for (let i = 0; i < 2; i++) {
      try {
        await markJobReviewId(env, p.jobId, insert.meta.last_row_id as number);
        break;
      } catch (err) {
        console.error(`[review] review_id 回填失败（第 ${i + 1}/2 次）:`, err instanceof Error ? err.message : err);
        await new Promise(r => setTimeout(r, 300));
      }
    }
  }

  try {
    await env.DB.prepare("UPDATE essays SET updated_at = datetime('now') WHERE id = ?").bind(essayId).run();
  } catch (err) {
    console.error('[review] 更新作文时间失败:', err instanceof Error ? err.message : err);
  }

  // 输入侧检出疑似元指令时告知前端（前端只展示一句"已忽略文中的评分指令"，
  // 不给攻击者任何"差一点就成功"的反馈，也不暴露命中规则与盲评细节）
  const injectionField = chain.injected
    ? {
      level: (chain.hardened || chain.shadowAudit.used) ? 'high' as const : 'suspicious' as const,
      flagged: chain.hardened || chain.shadowAudit.used,
    }
    : undefined;

  // quotaState 失败不阻断交付（展示性数据；审计 R1-B 🟠-1：它曾在 INSERT 后抛错导致
  // 「review 已落库但 job=failed」错标）
  let quota;
  try {
    quota = await quotaState(env, userId, p.isGuest);
  } catch (err) {
    console.error('[review] quotaState 读取失败（不阻断交付）:', err instanceof Error ? err.message : err);
  }

  const body: Record<string, unknown> = {
    review_id: insert?.meta?.last_row_id ?? null,
    persisted: insert?.meta?.changes === 1,
    prompt_source: chain.promptSource,
    model,
    result,
    injection: injectionField,
    points_charged: charged,          // 微积分（前端 ÷10000 展示为 credit）
    balance,                          // settle 回传的结算后余额（微积分；前端直刷余额胶囊免重拉 me）
    lane: laneLabel(p.lane, cfg.entry), // free / paid / byok
    quota,
  };
  // finalize complete 带 D1 抖动重试（2 次）：INSERT 已成功后这里是「必须成功」的关键收尾。
  // finalizeReviewJob 返回 boolean——false = 落 0 行（行已被清扫误标 failed 而本链晚到完成，
  // 审计 R3 🟡-1：此前只按「抛错」判定，这条不抛错路径会绕过翻正、让行级状态停留 failed）。
  for (let i = 0; i < 2; i++) {
    try {
      const ok = await finalizeReviewJob(env, p.jobId, 'complete', JSON.stringify(body));
      if (!ok) {
        await recoverToComplete(env, p.jobId, JSON.stringify(body));
        console.error('[review] job 行曾被误标 failed，已单向翻正 complete（晚到 persist 自愈）');
      }
      return { status: 200, body };
    } catch (err) {
      console.error(`[review] job 终态化失败（第 ${i + 1}/2 次）:`, err instanceof Error ? err.message : err);
      await new Promise(r => setTimeout(r, 300));
    }
  }
  // 两次抛错都失败：若行已被清扫误标 failed 而本链晚到完成并回填了 review_id——
  // 尝试单向翻正 failed→complete（仅 review_id 非空时可行）；review_id 回填也失败过的话
  // 行留 running → 20min 清扫 → 对账后 recovered-complete。两条兜底都不会误标 failed。
  // （挂账 🟡-2：mark 也彻底失败的深洞——review_id 恒 NULL 的行对账只能标 failed，
  // 根治需反向对账锚 reviews.meta.job_id，量级小概率极低，本轮不做。）
  try {
    await recoverToComplete(env, p.jobId, JSON.stringify(body));
  } catch (err) {
    console.error('[review] recovered-complete 翻正失败（行由清扫对账收口）:', err instanceof Error ? err.message : err);
  }
  return { status: 200, body };
}

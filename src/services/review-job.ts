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
  // v0.2 P3：分项评价 / 两发评分 / 仲裁
  EVALUATE_CONTENT_SYSTEM_PROMPT, EVALUATE_LANGUAGE_SYSTEM_PROMPT, EVALUATE_ORGANIZATION_SYSTEM_PROMPT,
  buildEvaluateUser, SCORE_WITH_EVAL_SYSTEM_PROMPT, buildScoreWithEvalUser, buildScoreArbitrateUser,
  stripPraiseFromProblems,
} from '../utils/prompts';
import {
  countWords, sanitizeReview, clampSubscores, medianScore, INJECTION_SCORE_CAPS,
  enforceEvidenceCoupling, shouldDeliverShadowB,
  // v0.2 P3：两发合并与仲裁阈值
  mergeTwoShots, bandToOffset, ARBITRATE_DIFF_THRESHOLD,
} from '../utils/validate';
import { toneEssay, TONING_CRITERIA } from '../utils/typesafe';
import { preCleanChannel, preCleanChannelJev, type PreCleanOutcome } from '../utils/preclean';
import { scanTopicImages, type ImageTextScan } from '../utils/image-text';
import { quotaState, successStmtIfInserted, beijingDay } from '../utils/quota';
import { estimateImageTokens, estimateTextTokens } from '../utils/limits';
import { resolveSeedContent } from '../sample/seed-content';
import { finalizeReviewJob, recoverToComplete, markJobReviewId, setReviewStage, appendReviewThought } from '../utils/review-jobs';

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
  /** 题图 OCR 抽取调用的 token 用量（v0.2 P0 起并入结算；此前该成本被平台静默吸收） */
  imageUsage?: AIResult['usage'];
  imageCallsOk: number;
  attemptsUsed: number;
  scoreSamples: number;
  sampleSpread: { content: number; language: number; organization: number } | null;
  /** v0.2 P3 审计：是否走新链（默认模板才走）/ 定调偏移 / 两发分差 / 是否仲裁 / 拿到评价的维度数 */
  chainV2?: boolean;
  toneOffset?: number;
  /** jev 定调是否真的跑成功（2026-12-05 补）：tone_offset=1 时无法区分「jev 判为中档」
   *  与「jev 根本没跑、取了默认中档」，必须单独记一个布尔。 */
  toningRan?: boolean;
  /** jev（定调 + 预清洗）消耗的 token：只记账、**不进结算**（2026-12-05 用户拍板，理由见 jevUsage 注释）。
   *  审计用：能量化 jev 的实际调用量，也能反证「剔除」是否生效（meta 里 prompt_tokens 不含它）。 */
  jevTokens?: { prompt_tokens: number; completion_tokens: number };
  twoShotDiff?: number | null;
  arbitrated?: boolean;
  evaluationDims?: number;
  /** 三发评价中调用失败的维度（逗号分隔；dims<3 时据此定位是哪一维挂了） */
  evalFailedDims?: string;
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
  // 排队超时守卫（审计 R1-B 🟠-2）：hold 于 POST 时刻创建（HOLD_TTL 40min，v0.2 P6 放宽），
  // 链最坏 ~26min，全部裕度论证假设「零排队」。调度延迟若吃掉裕度：付费用量 settle 出
  // HOLD_TTL 漏计（billing 迟到按 0 收）+ 40min 清扫误杀。超 3 分钟直接失败退款重试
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

  // ── 预算模型（v0.2 P6：全面放宽，避免慢模型被自掐）──
  // 旧模型：所有辅助阶段共享一条「路由入口起算」的 aiDeadline（catalog budgetMs，免费档 600s），
  // 前面阶段吃掉的时间直接扣减后面阶段的额度——2026-11 的 150s 自掐、v0.2 低档作文评价被掐
  // （id=51 实测 dims=2）都是这个模型的后果。
  // 新模型：**每个阶段各自从发起时刻起算自己的预算**（与主调用的 mainDeadline 同构），
  // 只受一条宽松的总天花板 chainCeiling 约束，避免「等前面阶段」吃掉本阶段的时间。
  // 代价是链最坏时长变长 → Workflow step timeout / 清扫线 / 前端轮询上限必须同步放宽（见各自常量）。
  //
  // 单阶段预算（都从各自发起时刻起算）：
  const PHASE_BUDGET_MS = {
    topicImage: 90_000,     // 题图 OCR（VLM 逐行转写，多图更慢）
    detection: 60_000,      // 语义检测 / 预清洗（含 jev 回落 agnes 的两段）
    toning: 45_000,         // jev 定调（实测 ~150ms，45s 是纯余量）
    evaluation: 180_000,    // 三发分项评价并行（低档作文输出长，实测吃满过 30s）
    scoring: 180_000,       // 两发异质评分并行
    arbitration: 180_000,   // 权威评分
    shadowB: 180_000,       // B 盲评打分
  };
  /** 链总天花板（含所有阶段 + 主调用）：只防失控，不当常规预算用。
   *  各阶段预算之和的最坏值远小于此——正常链路永远撞不到。 */
  const CHAIN_CEILING_MS = 30 * 60_000;
  const chainCeiling = startedAt + CHAIN_CEILING_MS;
  /** 阶段预算取「自己发起时刻 + 单阶段预算」与「总天花板」的较小者 */
  const phaseDeadline = (budgetMs: number): number =>
    Math.min(Date.now() + budgetMs, chainCeiling);

  // 兼容旧变量名：aiDeadline 现在是「总天花板」（旧代码里它当辅助链封顶用，
  // 放宽后语义变为「整条链的绝对上限」，各阶段不再与它抢额度）。
  const aiDeadline = chainCeiling;

  // harden 是可变的：题图扫描与盲评链路都会把它升级——
  // 此前已定型的只有输入侧标记，聚合口径 / 硬顶 / 审计全部跟随最终值。
  let harden = injection.level === 'high' || topicInjection.level === 'high' || p.forcedHarden;
  const topicBase = topicInjection.level !== 'clean'
    ? markSuspiciousSpans(topicCleanText, topicInjection.spans)
    : topicCleanText;

  // 6144：issues 不再设 10 条上限（只求准确），给弱文长输出留足余量，避免 JSON 截断 → 重试
  const maxOutput = maxOutputFor(cfg.entry, 6144);

  // ── 预清洗（v0.2 P1：jev 判定引擎为主，agnes 为降级）──
  // jev（TypeSafe System One，~150ms、问题并行几乎不加延迟）包下判断类调用；
  // jev 不可用（未配置/停用/限流/529）时自动回落 agnes 预清洗（用户 2026-12-04 拍板）。
  // 两条链路契约一致：spans 逐字校验 + fail-open 绝不拒评。
  let jevCfg: ResolvedConfig | null = null;
  try {
    jevCfg = await resolveLane(env, p.userId, 'jev', { consumeAgnesSlot: false });
  } catch (err) {
    console.error('[review] jev 车道解析失败（回落 agnes 预清洗）:',
      err instanceof Error ? err.message : err);
  }
  // agnes 降级链路：主车道本身就是 Agnes 时复用 cfg（省一次解析）；解析失败 fail-open 跳过。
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
      deadline: phaseDeadline(PHASE_BUDGET_MS.topicImage),
      aiOpts: liveOpts(aiCallOpts(cfg.entry)),
    });
  }
  // v0.2 P0：题图 OCR 的 token 用量并入结算（此前 ImageTextScan 无 usage 字段，成本被平台吸收）。
  // 缓存命中时 image-text.ts 已剥掉 usage（未真正发请求不该计费）。
  const imageUsage = imageScan?.usage;
  const imageCallsOk = imageUsage ? 1 : 0;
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
    imageCallsOk: 0,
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
    // v0.2 P2：阶段信号（纯观测，写失败不阻塞批改）。
    // P2 阶段链只有 detecting → scoring（采样）→ writing（主调用）三档；
    // P3 评分链重写后会细分出 toning / evaluating / arbitrating。
    await setReviewStage(env, p.jobId, 'detecting');

    // ── 分项分采样（先行）：3 次独立「只打分」小调用，与正式批改同一口径（RUBRIC_BLOCK）──
    // self-consistency：温度 0.6 保证样本多样性；3 个有效样本取中位数「定档」。
    // 有效样本 <3（限流 / 解析失败 / 自定义模板无注入位）→ 主调用独立打分 + 合并中位数。
    const scoreDeadline = phaseDeadline(PHASE_BUDGET_MS.scoring);
    const sampleSignals: {
      subscores: { content: number; language: number; organization: number };
      hasExamples: boolean | null;
      hasSolution: boolean | null;
    }[] = [];
    let sampleUsage: AIResult['usage'];
    let sampleCallsOk = 0;
    let auxUsage: AIResult['usage'];
    let auxCallsOk = 0;
    /**
     * jev（判定引擎）的 token 用量：**不并入 auxUsage、不进结算**（2026-12-05 用户拍板）。
     * 理由：jev 自身 `price: null`（typesafe 免费额度内，平台真实成本 0），而它的 token
     * 一旦并入 auxUsage → sampleUsage → lastUsage，就会按**用户所选车道**的单价计费
     * （toAIUsage 不填 hit/miss，全按未命中价）。实测每篇约 1400 input tokens：
     * Kimi 用户多付 ~10 微积分、DeepSeek 官key ~28 微积分（0.001~0.003 credit/篇）。
     * 免费通道不受影响（hold fire-and-forget，不结算）。
     * 单独记账只为审计可观测（meta.jev_tokens），不影响任何金额。
     */
    const jevUsage = { prompt_tokens: 0, completion_tokens: 0 };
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
              phaseDeadline(PHASE_BUDGET_MS.detection), liveOpts(aiCallOpts(cfg.entry)))
            .then((det) => {
              if (det.usage) { auxUsage = mergeUsage(auxUsage, det.usage); auxCallsOk++; }
              return validateVerbatimSpans(essayText, extractJSON(det.content)?.spans);
            })
          : Promise.resolve(null as InjectionSpan[] | null);
        // 预清洗（v0.2 P1）：jev 判定引擎优先，失败/限流/未配置 → 回落 agnes 预清洗。
        // 两条链路契约一致（spans 逐字校验 + fail-open），回落不改变审计口径。
        const runPreClean = async (text: string, deadline: number): Promise<PreCleanOutcome | null> => {
          if (jevCfg) {
            const r = await preCleanChannelJev(jevCfg, text, { deadline });
            if (r.ok) return r;
            // jev 失败（限流/529/超时/解析）→ 回落 agnes；agnes 也没有则保持 fail-open
            console.error('[review] jev 预清洗未产出结果，回落 agnes');
          }
          if (!precleanCfg) return jevCfg ? { ok: false, spans: [] } : null;
          return preCleanChannel(precleanCfg, text, {
            deadline,
            aiOpts: liveOpts(aiCallOpts(precleanCfg.entry)),
            rateHit: agnesGlobalRateHit,
          });
        };
        const essayPreP = essayDetGate
          ? runPreClean(essayText, phaseDeadline(PHASE_BUDGET_MS.detection))
          : Promise.resolve(null as PreCleanOutcome | null);
        const [essayR, essayPreR] = await Promise.allSettled([essayDetP, essayPreP] as const);

        // 第二波：topic 通道（essay 通道已完成 → 命中同前缀的 system+指令段）
        const wave2Start = Date.now();
        const topicDetP = topicDetGate
          ? callAI(cfg.key, cfg.baseUrl, cfg.model,
              SEMANTIC_DETECT_SYSTEM_PROMPT, buildSemanticDetectUser(topicCleanText),
              true, undefined, maxOutputFor(cfg.entry, 400), 0.1,
              phaseDeadline(PHASE_BUDGET_MS.detection), liveOpts(aiCallOpts(cfg.entry)))
            .then((det) => {
              if (det.usage) { auxUsage = mergeUsage(auxUsage, det.usage); auxCallsOk++; }
              return validateVerbatimSpans(topicCleanText, extractJSON(det.content)?.spans);
            })
          : Promise.resolve([] as InjectionSpan[]);
        const topicPreP = topicDetGate
          ? runPreClean(topicCleanText, phaseDeadline(PHASE_BUDGET_MS.detection))
          : Promise.resolve(null as PreCleanOutcome | null);
        const [topicR, topicPreR] = await Promise.allSettled([topicDetP, topicPreP] as const);
        const essayFound = essayR.status === 'fulfilled' ? essayR.value : null;
        const topicFound = topicR.status === 'fulfilled' ? topicR.value : [];
        const essayPre = essayPreR.status === 'fulfilled' ? essayPreR.value : null;
        const topicPre = topicPreR.status === 'fulfilled' ? topicPreR.value : null;
        if (essayPre) {
          // jev 的 usage 不并入结算（见 jevUsage 注释）；agnes 回落照常并入
          if (essayPre.usage) {
            if (essayPre.source === 'jev') {
              jevUsage.prompt_tokens += essayPre.usage.prompt_tokens ?? 0;
              jevUsage.completion_tokens += essayPre.usage.completion_tokens ?? 0;
            } else {
              auxUsage = mergeUsage(auxUsage, essayPre.usage); auxCallsOk++;
            }
          }
          if (!essayPre.ok) shadowState.precleanFailed++;
        }
        if (topicPre) {
          if (topicPre.usage) {
            if (topicPre.source === 'jev') {
              jevUsage.prompt_tokens += topicPre.usage.prompt_tokens ?? 0;
              jevUsage.completion_tokens += topicPre.usage.completion_tokens ?? 0;
            } else {
              auxUsage = mergeUsage(auxUsage, topicPre.usage); auxCallsOk++;
            }
          }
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
          phaseDeadline(PHASE_BUDGET_MS.shadowB), liveOpts(aiCallOpts(cfg.entry)));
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

    // ── v0.2 P3：定调 → 三发分项评价 → 两发独立评分 → 差异>2 仲裁 ──
    // 仅对内置默认模板启用（promptSource === 'default'）：自定义模板的输出格式由用户定义，
    // 拿不到统一契约 → 走旧的「主调用独立打分」路径。这同时是天然灰度开关。
    const useNewChain = promptSource === 'default';
    /** 分项评价文本（喂给两发评分；评价只摆问题、不打分） */
    const evaluations: { content?: string; language?: string; organization?: string } = {};
    /** 两发评分的原始分项（未合并；审计与仲裁用） */
    let strictScores: { content: number; language: number; organization: number } | null = null;
    let lenientScores: { content: number; language: number; organization: number } | null = null;
    /** 两发各自的 argumentation（jev 定调缺失时的兜底来源） */
    const shotArgs: { has_examples: boolean; has_solution: boolean }[] = [];
    /** 定调：jev 印象分映射出的偏移（0/1/2）与 argumentation 布尔 */
    let toneOffset = 1;   // 默认中档：jev 不可用时的安全默认（既不偏严也不偏宽）
    let toneArg: { has_examples: boolean; has_solution: boolean } | null = null;
    let toningRan = false;
    /** 三发评价中调用失败的维度（审计用：dims<3 时能看出是哪一维挂了） */
    const evalFailedDims: string[] = [];
    /** 两发总分差（>2 → 仲裁）与最终是否走了仲裁 */
    let twoShotDiff: number | null = null;
    let arbitrated = false;
    /** 评价文本格式化：problems 逐条 + summary，供评分发阅读。
     *  summary 也要过褒扬过滤（褒扬式小结同样会污染定分）。
     *  全被过滤光时返回显式的「未发现实质问题」而不是空串——空串会让该维度在
     *  evaluations 里彻底消失，评分发少看一个维度且无任何痕迹。 */
    const formatEval = (j: any): string => {
      if (!j || typeof j !== 'object') return '';
      const problems = Array.isArray(j.problems) ? j.problems.slice(0, 12) : [];
      const lines = problems
        .map((p: any) => (typeof p?.quote === 'string' && typeof p?.what === 'string'
          ? `- 原文「${String(p.quote).slice(0, 200)}」：${String(p.what).slice(0, 300)}`
          : ''))
        .filter(Boolean);
      const rawSummary = typeof j.summary === 'string' ? j.summary.slice(0, 200) : '';
      // summary 复用 problems 的褒扬判据：整条是褒扬就丢掉
      const summaryKept = stripPraiseFromProblems([{ quote: 'x', what: rawSummary }]).length
        ? rawSummary : '';
      if (!lines.length && !summaryKept) {
        return '（本维度未发现实质问题）';
      }
      return [...lines, summaryKept ? `小结：${summaryKept}` : ''].filter(Boolean).join('\n');
    };

    /**
     * 气泡摘要（v0.2 P3）：给前端「评分员在想什么」用的**短**文本。
     * formatEval 产出的是给评分发读的完整清单（含 quote），直接进气泡会撑爆画面；
     * 这里只取「问题本身」并压到 2-3 条，quote 已在全文里可对照，气泡不复述。
     * 褒扬过滤已在调用前做过（kept），summary 再过一次同判据。
     */
    const bubbleText = (kept: unknown[], rawSummary: unknown): string => {
      const items = kept
        .map((p: any) => (typeof p?.what === 'string' ? p.what.trim() : ''))
        .filter(Boolean)
        .slice(0, 2);
      if (!items.length) {
        const s = typeof rawSummary === 'string' ? rawSummary.slice(0, 120) : '';
        return stripPraiseFromProblems([{ quote: 'x', what: s }]).length ? s : '未发现实质问题';
      }
      return items.map((w, i) => `${i + 1}. ${w.slice(0, 110)}`).join('\n');
    };

    if (useNewChain) {
      // ── 1) 定调：jev 印象分 + argumentation 布尔 ──
      await setReviewStage(env, p.jobId, 'toning');
      if (jevCfg) {
        try {
          const jevBase = Array.isArray(jevCfg.baseUrl) ? jevCfg.baseUrl[0] : jevCfg.baseUrl;
          const tone = await toneEssay(jevCfg.key, jevBase, jevCfg.model, topic, essayText, {
            deadline: phaseDeadline(PHASE_BUDGET_MS.toning),
          });
          if (tone) {
            toningRan = true;
            // jev 定调的 usage 不并入结算（见 jevUsage 注释），只单独记账
            if (tone.usage) {
              jevUsage.prompt_tokens += tone.usage.input_tokens ?? 0;
              jevUsage.completion_tokens += tone.usage.output_tokens ?? 0;
            }
            // 判档：jev 的 score 是 0..(档数-1) 的加权小数（实测 0.61 这类值），
            // 归一化到 0..1 后按用户钦定规则取整（0~0.24→0 / 0.25~0.74→1 / 0.75~1→2）。
            // probabilities 与 score 同源（score 即期望值），缺失时用 score 兜底。
            const n = TONING_CRITERIA.length - 1;
            let normalized: number | null = tone.score === null ? null : tone.score / n;
            if (normalized === null && tone.probabilities) {
              let exp = 0;
              for (const [k, v] of Object.entries(tone.probabilities)) {
                if (typeof v === 'number') exp += Number(k) * v;
              }
              normalized = exp / n;
            }
            if (normalized !== null) toneOffset = bandToOffset(normalized);
            if (tone.hasExamples !== null && tone.hasSolution !== null) {
              toneArg = { has_examples: tone.hasExamples, has_solution: tone.hasSolution };
            }
          }
        } catch (err) {
          console.error('[review] jev 定调失败（回落默认中档）:', err instanceof Error ? err.message : err);
        }
      }

      // ── 2) 三发分项独立评价（内容 / 语言 / 结构，各自发，只摆问题不打分）──
      await setReviewStage(env, p.jobId, 'evaluating');
      // 180s（v0.2 P6 全面放宽）：低档作文问题多、评价输出长，30s 曾被掐掉一发
      // （线上 id=51 实测 evaluating 阶段吃满 30s → dims=2，三发只拿到两发）。
      // 三发并行，总时长由最慢那发决定，不叠加。
      const evalDeadline = phaseDeadline(PHASE_BUDGET_MS.evaluation);
      if (evalDeadline - Date.now() > 5_000) {
        const evalUser = buildEvaluateUser(topic, essayForPrompt, countWords(essayText), harden);
        const evalSpecs = [
          { dim: 'content' as const, system: EVALUATE_CONTENT_SYSTEM_PROMPT },
          { dim: 'language' as const, system: EVALUATE_LANGUAGE_SYSTEM_PROMPT },
          { dim: 'organization' as const, system: EVALUATE_ORGANIZATION_SYSTEM_PROMPT },
        ];
        const evalResults = await Promise.allSettled(evalSpecs.map(s =>
          callAI(cfg.key, cfg.baseUrl, cfg.model, s.system, evalUser, true, undefined,
            maxOutputFor(cfg.entry, 900), 0.3, evalDeadline, liveOpts(aiCallOpts(cfg.entry)))));
        evalResults.forEach((r, i) => {
          if (r.status !== 'fulfilled') {
            console.error(`[review] ${evalSpecs[i].dim} 维度评价失败（该维度无评价，评分发自行判断）:`,
              r.reason?.message ?? r.reason);
            evalFailedDims.push(evalSpecs[i].dim);
            return;
          }
          if (r.value.usage) { sampleUsage = mergeUsage(sampleUsage, r.value.usage); sampleCallsOk++; }
          try {
            const j = extractJSON(r.value.content);
            // 褒扬过滤（v0.2 P4）：提示词禁令在 flash 级模型上不可靠，服务端兜底丢弃褒扬条目
            const rawCount = Array.isArray(j?.problems) ? j.problems.length : 0;
            const kept = stripPraiseFromProblems(j?.problems);
            const text = formatEval({ ...j, problems: kept });
            // text 恒非空（全被过滤光也会给「未发现实质问题」），该维度一定进 evaluations
            evaluations[evalSpecs[i].dim] = text;
            if (kept.length !== rawCount) {
              console.error(`[review] ${evalSpecs[i].dim} 维度评价丢弃 ${rawCount - kept.length} 条褒扬条目（剩 ${kept.length} 条）`);
            }
            // v0.2 P3：把本维要点摘要写进 job 行，前端批改中就能打进气泡（纯观测，
            // 写失败已在 appendReviewThought 内吞掉，绝不阻塞批改）。刻意 void 不 await：
            // 三发写并发落到 D1，await 会把写延迟串进评价阶段；观测信号晚一拍到
            // 前端无感（轮询本就 3-8s 一拍）。合并是单条 SQL 原子操作（json_set），
            // 三发并发互不覆盖——2026-12-05 线上实测旧的读-改-写版本只剩最后一维。
            void appendReviewThought(env, p.jobId, evalSpecs[i].dim, bubbleText(kept, j?.summary));
          } catch (err) {
            console.error(`[review] ${evalSpecs[i].dim} 维度评价解析失败（该维度无评价）:`,
              err instanceof Error ? err.message : err);
          }
        });
      }

      // ── 3) 两发带评价的独立评分（故意异质：严格 temp 0.2 / 宽厚 temp 0.6）──
      // 异质是刻意的：反聚簇条款会主动压小分差，同质两发会让仲裁（差异 >2）永不触发。
      await setReviewStage(env, p.jobId, 'scoring');
      const shotDeadline = phaseDeadline(PHASE_BUDGET_MS.scoring);
      if (shotDeadline - Date.now() > 5_000) {
        const shot = (perspective: 'strict' | 'lenient', temp: number) => callAI(
          cfg.key, cfg.baseUrl, cfg.model, SCORE_WITH_EVAL_SYSTEM_PROMPT,
          buildScoreWithEvalUser(topic, essayForPrompt, countWords(essayText), evaluations, perspective, harden),
          true, undefined, maxOutputFor(cfg.entry, 900), temp, shotDeadline, liveOpts(aiCallOpts(cfg.entry)));
        const [strictR, lenientR] = await Promise.allSettled([shot('strict', 0.2), shot('lenient', 0.6)]);
        const parseShot = (r: PromiseSettledResult<AIResult>, label: string) => {
          if (r.status !== 'fulfilled') {
            console.error(`[review] ${label} 视角评分失败:`, r.reason?.message ?? r.reason);
            return null;
          }
          if (r.value.usage) { sampleUsage = mergeUsage(sampleUsage, r.value.usage); sampleCallsOk++; }
          try {
            const j = extractJSON(r.value.content);
            if (!j || typeof j !== 'object' || !j.subscores) return null;
            const arg = j.argumentation ?? {};
            // evidence 必须跟评分走：证据—分数耦合是防刷分关键链（enforceEvidenceCoupling）
            const ev = enforceEvidenceCoupling(
              clampSubscores(arg, j.subscores, harden ? INJECTION_SCORE_CAPS : undefined),
              j.evidence, essayText, injection.spans,
            );
            if (typeof arg.has_examples === 'boolean' && typeof arg.has_solution === 'boolean') {
              shotArgs.push({ has_examples: arg.has_examples, has_solution: arg.has_solution });
            }
            return ev.subscores;
          } catch { return null; }
        };
        strictScores = parseShot(strictR, '严格');
        lenientScores = parseShot(lenientR, '宽厚');
      }

      // ── 4) 差异 >2 → 权威评分（跟用户所选车道；不得取中间值）──
      if (strictScores && lenientScores) {
        const sumS = strictScores.content + strictScores.language + strictScores.organization;
        const sumL = lenientScores.content + lenientScores.language + lenientScores.organization;
        twoShotDiff = Math.abs(sumS - sumL);
        if (twoShotDiff > ARBITRATE_DIFF_THRESHOLD) {
          await setReviewStage(env, p.jobId, 'arbitrating');
          const arbDeadline = phaseDeadline(PHASE_BUDGET_MS.arbitration);
          if (arbDeadline - Date.now() > 5_000) {
            try {
              const raw = await callAI(cfg.key, cfg.baseUrl, cfg.model, SCORE_WITH_EVAL_SYSTEM_PROMPT,
                buildScoreArbitrateUser(topic, essayForPrompt, countWords(essayText),
                  strictScores, lenientScores, evaluations, harden),
                true, undefined, maxOutputFor(cfg.entry, 900), 0.2, arbDeadline, liveOpts(aiCallOpts(cfg.entry)));
              if (raw.usage) { sampleUsage = mergeUsage(sampleUsage, raw.usage); sampleCallsOk++; }
              const j = extractJSON(raw.content);
              if (j && typeof j === 'object' && j.subscores) {
                const arg = j.argumentation ?? {};
                const ev = enforceEvidenceCoupling(
                  clampSubscores(arg, j.subscores, harden ? INJECTION_SCORE_CAPS : undefined),
                  j.evidence, essayText, injection.spans,
                );
                // 仲裁分直接作为定档（已过钳制与证据耦合）
                sampleSignals.push({
                  subscores: ev.subscores,
                  hasExamples: typeof arg.has_examples === 'boolean' ? arg.has_examples : null,
                  hasSolution: typeof arg.has_solution === 'boolean' ? arg.has_solution : null,
                });
                arbitrated = true;
                if (typeof arg.has_examples === 'boolean' && typeof arg.has_solution === 'boolean') {
                  shotArgs.push({ has_examples: arg.has_examples, has_solution: arg.has_solution });
                }
              }
            } catch (err) {
              console.error('[review] 权威评分失败（回落两发合并）:', err instanceof Error ? err.message : err);
            }
          }
        } else {
          // 差异 ≤2 → 最终分 = 两发低分 + 定调偏移（偏移不超过实际差值）
          const merged = mergeTwoShots(strictScores, lenientScores, toneOffset);
          if (merged.subscores) {
            sampleSignals.push({
              subscores: merged.subscores,
              hasExamples: toneArg?.has_examples ?? null,
              hasSolution: toneArg?.has_solution ?? null,
            });
          }
        }
      } else if (strictScores || lenientScores) {
        // 只有一发成功：单发即定档（另一发失败不阻塞批改）
        const only = (strictScores ?? lenientScores)!;
        sampleSignals.push({ subscores: only, hasExamples: null, hasSolution: null });
      }
    } else if (scoreDeadline - Date.now() > 5_000) {
      // 自定义模板：保留旧的 3 采样（与主调用结果合并取中位数，见下方未定档路径）
      const scoreUser = buildScoreOnlyUser(topic, essayForPrompt, countWords(essayText), harden);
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
    // 检测层收口 → 进入评分阶段（采样已在跑，shadowChain 是它的并行兄弟）
    await setReviewStage(env, p.jobId, 'scoring');

    if (shadowState.overflow || shadowState.topicHit) harden = true;

    const aggregate = harden ? (v: number[]) => Math.min(...v) : medianScore;
    let agreed: { content: number; language: number; organization: number } | null = null;
    let agreedArg: { has_examples: boolean; has_solution: boolean } | null = null;
    // v0.2 P3：新链只推 1 条「已合并/已仲裁」的定档信号（旧链是 3 条采样取中位数）。
    // 定档条件：默认模板 + 至少 1 条信号。
    if (sampleSignals.length >= 1 && promptSource === 'default') {
      const majority = (vals: (boolean | null)[]): boolean => {
        const b = vals.filter((v): v is boolean => v !== null);
        if (!b.length) return false;
        return b.filter(Boolean).length * 2 >= b.length;
      };
      // argumentation 优先级：jev 定调 > 两发/仲裁各自的布尔 > 未知（false 会触发钳制，故只在有值时覆盖）
      const argSources = [
        ...(toneArg ? [toneArg] : []),
        ...shotArgs,
      ];
      agreedArg = argSources.length
        ? {
          has_examples: majority(argSources.map(a => a.has_examples)),
          has_solution: majority(argSources.map(a => a.has_solution)),
        }
        : null;
      agreed = {
        content: aggregate(sampleSignals.map(s => s.subscores.content)),
        language: aggregate(sampleSignals.map(s => s.subscores.language)),
        organization: aggregate(sampleSignals.map(s => s.subscores.organization)),
      };
      // argumentation 已知时按它钳制一次（无实例 → 内容 ≤6 / 无对策 → 内容 ≤7、语言 ≤7）。
      // clampSubscores 对缺失字段不钳制，所以有值才调。
      if (agreedArg) {
        agreed = clampSubscores(agreedArg, agreed, harden ? INJECTION_SCORE_CAPS : undefined);
      }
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
${agreedArg ? `- argumentation：has_examples = ${agreedArg.has_examples}，has_solution = ${agreedArg.has_solution}\n` : ''}- 分项分：内容 ${agreed.content} / 语言 ${agreed.language} / 结构 ${agreed.organization}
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
    // 主调用预算锚定在发起时刻（与前置链解耦）；两次尝试共享同一条绝对线。
    // v0.2 P6：主调用预算取「catalog budgetMs（免费档 600s）」与「总天花板」的较小者——
    // catalog 值是「正常生成的合理上限」，不是「模型慢就该失败」的自掐线；
    // 但仍保留它，因为无限等待会撞 Workflow step timeout（已同步放宽到 32min）。
    const mainDeadline = Math.min(aiBudgetFor(cfg.entry, Date.now()), chainCeiling);
    await setReviewStage(env, p.jobId, 'writing');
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
          // agreedArg 可能为 null（jev 定调与两发都没给出布尔）→ 保留主调用自己的 argumentation
          if (result.argumentation && agreedArg) {
            result.argumentation.has_examples = agreedArg.has_examples;
            result.argumentation.has_solution = agreedArg.has_solution;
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
    // v0.2 P0：题图 OCR 用量并入 lastUsage（settle 与 meta 都读它）
    if (imageUsage) {
      lastUsage = mergeUsage(lastUsage, imageUsage);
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
    // v0.2 P3：分歧标记与两发分差（前端提示「评分可能不准确」；meta 审计用）
    if (arbitrated) result.score_disagreement = true;
    if (twoShotDiff !== null) result.two_shot_diff = twoShotDiff;
    state.lastUsage = lastUsage;
    state.sampleUsage = sampleUsage;
    state.sampleCallsOk = sampleCallsOk;
    state.auxCallsOk = auxCallsOk;
    state.imageUsage = imageUsage;
    state.imageCallsOk = imageCallsOk;
    // v0.2 P3 审计字段
    state.chainV2 = useNewChain;
    state.toneOffset = toneOffset;
    state.toningRan = toningRan;
    // jev 的 token 只记账不进结算（见 jevUsage 注释）；0 也落库，便于区分「jev 没跑」与「跑了但免费」
    state.jevTokens = { prompt_tokens: jevUsage.prompt_tokens, completion_tokens: jevUsage.completion_tokens };
    state.twoShotDiff = twoShotDiff;
    state.arbitrated = arbitrated;
    state.evaluationDims = Object.keys(evaluations).length;
    state.evalFailedDims = evalFailedDims.length ? evalFailedDims.join(',') : undefined;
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
        // + 题图 OCR 抽取（v0.2 P0 起计入；此前该成本被平台静默吸收）
        calls: 1 + chain.sampleCallsOk + chain.auxCallsOk + chain.imageCallsOk,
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
    // v0.2 P3 新链审计：是否走新链 / 定调档位 / 两发分差 / 是否仲裁
    chain_v2: chain.chainV2 ?? undefined,
    tone_offset: chain.toneOffset ?? undefined,
    // jev 定调是否真的跑成功（tone_offset=1 本身区分不了「jev 判中档」与「jev 没跑」）
    toning_ran: chain.toningRan ?? undefined,
    // jev 消耗的 token：只记账不进结算（平台成本 0，不该让用户按主车道单价付）
    jev_tokens: chain.jevTokens ?? undefined,
    two_shot_diff: chain.twoShotDiff ?? undefined,
    arbitrated: chain.arbitrated ?? undefined,
    evaluation_dims: chain.evaluationDims ?? undefined,
    eval_failed_dims: chain.evalFailedDims ?? undefined,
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

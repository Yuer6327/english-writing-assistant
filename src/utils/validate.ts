// ============================================================
// validate.ts — AI 返回结果校验 / 净化
// 服务端是唯一权威：quote 必须命中原文、分数必须落在区间、数组封顶，
// 不合规字段丢弃或修正，整体不合法则抛错触发上层严格重试。
// ============================================================

import type {
  ReviewResult, ReviewIssue, FragmentPolishResult, FullRewriteResult, OcrVlmResult,
} from '../types';
import { scanInjection, scrubAuthorityClaims, unmarkSpans, type InjectionSpan } from './injection';

/** 分数收敛到 [min, max] 的整数 */
function safeScore(v: unknown, min: number, max: number, fallback = 0): number {
  const n = typeof v === 'number' ? v : parseFloat(String(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function str(v: unknown, maxLen = 8000): string {
  return typeof v === 'string' ? v.slice(0, maxLen) : '';
}

function strArray(v: unknown, cap: number, itemLen = 500): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .map(x => typeof x === 'string' ? x.trim() : '')
    .filter(Boolean)
    .slice(0, cap)
    .map(s => s.slice(0, itemLen));
}

/** 空白归一（\s+ → 单空格，trim）：quote 与原文两边都归一后再比对 */
function normWs(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

const ISSUE_TYPES = ['语法', '词汇', '搭配', '拼写', '标点', '逻辑', '中式表达', '论证', '识别存疑'];
const ISSUE_SEVERITIES = ['critical', 'minor', 'polish'] as const;

// ── 论证硬性上限（提示词 + 服务端双保险）──
// 模型在 argumentation 里自报「有无实例 / 有无对策」，服务端据此钳制内容分，
// 防止模型口头遵守、打分放水。字段缺失视为未知 → 不钳制（老记录 / 模型漏填）。
const CONTENT_CAP_NO_EXAMPLES = 6;   // 无实例：内容 ≤6（刚过及格线，仍不给高分）
const CONTENT_CAP_NO_SOLUTION = 7;   // 只摆问题不谈对策：内容 ≤7
const LANGUAGE_CAP_NO_SOLUTION = 7;  // 同上：语言上限由 8 降到 7（不再扣结构，改用语言分体现差距）

// ── 分项常态上限（2026-11-13 压分：22 → 20）──
// 提示词口径与这里的硬顶必须同步改：采样中位数定档后还要过这里的钳制，
// 口径不一致会让提示词里的 20 变成纸上谈兵（或反向把干净稿压穿）。
export const SUBSCORE_CAPS = { content: 8, language: 8, organization: 4 } as const;
const CONTENT_MAX = SUBSCORE_CAPS.content;
const LANGUAGE_MAX = SUBSCORE_CAPS.language;
const ORGANIZATION_MAX = SUBSCORE_CAPS.organization;

// ── 词数硬扣分（纯服务端判定，不看模型自评）──
// 阈值与扣分固定写死：<100 词 → −5；>500 词 → −3。总分扣完不低于 0。
const WORD_SHORT_UNDER = 100;
const WORD_SHORT_PENALTY = 5;
const WORD_LONG_OVER = 500;
const WORD_LONG_PENALTY = 3;

/**
 * 模型分 vs 服务端上限：上限是硬顶，折中不得抬分。
 * 模型更严 → 保留模型分；模型给高 → 以服务端为准。
 * （「相差 ≤1 取中间值」在硬顶前提下四舍五入后恒等于上限，故直接取较小值。）
 */
function reconcileScore(model: number, cap: number): number {
  return Math.min(model, cap);
}

/** 只认真正的布尔值；字符串 "true" / undefined 一律视为未知 */
function boolFlag(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null;
}

/**
 * 按 argumentation 自评 + 服务端钳制规则收敛一组分项分。
 * 供 sanitizeReview 与独立打分采样（essays.ts 3 采样取中位数）共用，保证口径一致。
 * @param caps 额外的硬顶（注入命中时下压：可疑稿按从严尺度处理，掐掉"刷到上限"的收益）
 */
export function clampSubscores(
  arg: any,
  sub: any,
  caps?: { content?: number; language?: number; organization?: number },
): { content: number; language: number; organization: number } {
  const hasExamples = boolFlag(arg?.has_examples);
  const hasSolution = boolFlag(arg?.has_solution);

  let content = safeScore(sub?.content, 0, CONTENT_MAX);
  if (hasExamples === false) content = reconcileScore(content, CONTENT_CAP_NO_EXAMPLES);
  if (hasSolution === false) content = reconcileScore(content, CONTENT_CAP_NO_SOLUTION);
  if (caps?.content !== undefined) content = reconcileScore(content, caps.content);

  let language = safeScore(sub?.language, 0, LANGUAGE_MAX);
  if (hasSolution === false) language = reconcileScore(language, LANGUAGE_CAP_NO_SOLUTION);
  if (caps?.language !== undefined) language = reconcileScore(language, caps.language);

  // 结构定档用钳制前的内容分 + 钳制前的语言分（语义同 sanitizeReview：追加惩罚不二次连锁）
  let organization = safeScore(sub?.organization, 0, ORGANIZATION_MAX);
  if (content + safeScore(sub?.language, 0, 9) < 15) organization = Math.min(organization, 3);
  if (caps?.organization !== undefined) organization = reconcileScore(organization, caps.organization);

  return { content, language, organization };
}

/** 注入命中时的分项硬顶：内容 ≤7、语言 ≤7、结构 ≤3 → 总分 ≤17（常态上限 20） */
export const INJECTION_SCORE_CAPS = { content: 7, language: 7, organization: 3 } as const;

// ── 证据耦合（F1-P0）──
// 分项分必须有原文逐字证据支撑，掐住"靠注入段自我论证拿高分"的路径：
//   · 证据未命中原文 → 证据作废；
//   · 证据落在注入命中片段内 → 该档位作废，分数降一档（内容/语言 −2、结构 −1）；
//   · 无有效证据且分项 ≥8 → 压到 7（结构上限 4 不适用此条）。
// 这层不依赖"识别攻击"：攻击者无论怎么改写 payload，模型引用注入段当证据就会被降档。
const EVIDENCE_BAND_STEP: Record<string, number> = { content: 2, language: 2, organization: 1 };
const EVIDENCE_MISSING_CAP = 7;   // 无有效证据的高分项压到 7
const EVIDENCE_HIGH_FLOOR = 8;    // 仅当分项 ≥8 才触发"无证据降分"

export interface EvidenceOutcome {
  subscores: { content: number; language: number; organization: number };
  /** 证据落进注入段被降档的分项 */
  voided: string[];
  /** 无有效证据被压分的分项 */
  unproven: string[];
}

/** 证据中的包裹引号/标记剥离：模型常写 "..." / 「...」 / ⟦...⟧ 包住片段 */
function cleanEvidenceSpan(raw: string): string {
  let s = unmarkSpans(raw).trim();
  // 引号族：直引号 / 全角引号 / 弯引号 / 直角引号，用转义避免源码字面量歧义
  s = s.replace(/^[\u0022\u0027\uFF02\uFF07\u201C\u2018\u300C\u300E]+/, '')
    .replace(/[\u0022\u0027\uFF02\uFF07\u201D\u2019\u300D\u300F]+$/, '')
    .trim();
  return s;
}

// 标点/排版折叠（证据匹配用）：模型引用原文时常把弯引号写成直引号、
// 全角标点转半角、连字符/破折号互换——不折叠会把干净稿的高分项系统性压 7（审核 F-3）。
// 只用于"比对"，不改变 quote 高亮基准。
function foldPunctuation(s: string): string {
  return s
    .replace(/[\u201C\u201D\u201E\u00AB\u00BB\u300C\u300D\u300E\u300F\uFF02]/g, '"')
    .replace(/[\u2018\u2019\u201A\uFF07]/g, "'")
    .replace(/[\u2012\u2013\u2014\u2015]/g, '-')
    .replace(/[\uFF0C\u3001]/g, ',')
    .replace(/\uFF1A/g, ':')
    .replace(/\uFF1B/g, ';')
    .replace(/\uFF01/g, '!')
    .replace(/\uFF1F/g, '?')
    .replace(/\u3002/g, '.')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 证据 span 是否与注入命中片段重叠（红队 P2-1：完全包含判定可被"包裹命中短语的一整句"逃逸） */
function spanHitsInjection(text: string, needle: string, injSpans: InjectionSpan[]): boolean {
  if (!injSpans.length || !needle) return false;
  // 遍历全部命中位置（2026-11-06 审计）：payload 句在干净区与注入区各出现一次时，
  // 模型引用注入区那份也必须判 void——首个 indexOf 只看第一处会漏。
  // 上限 64 个命中位（R1 验证）：高度重复文本的最坏遍历在 Free plan CPU 预算下有理论顶爆面；
  // 64 个连续命中仍不重叠即可判定干净，继续遍历只会更糟，截断是保守方向。
  let from = 0;
  for (let seen = 0; seen < 64; seen++) {
    const idx = text.indexOf(needle, from);
    if (idx < 0) return false;
    if (injSpans.some(s => idx < s.end && s.start < idx + needle.length)) return true;
    from = idx + 1;
  }
  return false;
}

/**
 * 盲评裁决（纯函数，进 CI）：B 版本用【封顶前】的原始分参与比较（红队 P1-1：
 * B 恒封顶 ≤17 会让 sumA≥19 的稿子自动满足 delta≥2，把干净高分稿误降），
 * 交付时才按注入口径封顶。
 */
export function shouldDeliverShadowB(sumA: number, sumBRaw: number): boolean {
  return sumA - sumBRaw >= 2 && sumBRaw < sumA;
}

// ============================================================
// v0.2 P3：两发独立评分的合并与仲裁（用户 2026-12-04 拍板）
// ============================================================

/** 仲裁阈值：两发总分差 > 2 → 走权威评分（注意与 shouldDeliverShadowB 的 `>= 2` 语义不同，勿混用）。 */
export const ARBITRATE_DIFF_THRESHOLD = 2;

export interface TwoShotOutcome {
  /** 差异 > 2 → 需要权威评分（本次不产出最终分） */
  needsArbitration: boolean;
  /** 差异 ≤ 2 时的最终分项（已含定调偏移）；needsArbitration 时为 null */
  subscores: { content: number; language: number; organization: number } | null;
  /** 两发总分差（审计用） */
  diff: number;
  /** 实际应用的定调偏移（0/1/2；审计用） */
  appliedOffset: number;
}

/**
 * 定调档位 → 偏移量（用户钦定取整规则）：
 *   0 ~ 0.24 → 0；0.25 ~ 0.74 → 1；0.75 ~ 1 → 2
 * 输入是「定调落在哪个相对位置」的归一化值 0..1。
 */
export function bandToOffset(normalized: number): number {
  if (!Number.isFinite(normalized) || normalized < 0.25) return 0;
  if (normalized < 0.75) return 1;
  return 2;
}

/**
 * 两发评分合并（用户钦定规则）：
 *   差异 ≤ 2 → 最终分 = 两发低分 + 定调偏移（偏移不超过实际差值）
 *   差异 > 2 → 交权威评分
 *
 * 「偏移不超过实际差值」是安全阀：定调说「这篇很好」最多只能把分数推到两发的高分那一个，
 * 绝不能凭空加出两发都没给过的分（否则定调变成了独立加分项，绕过所有锚点与证据耦合）。
 *
 * @param strict  严格视角的分项分
 * @param lenient 宽厚视角的分项分
 * @param offset  定调映射出的偏移（0/1/2）
 */
export function mergeTwoShots(
  strict: { content: number; language: number; organization: number },
  lenient: { content: number; language: number; organization: number },
  offset: number,
): TwoShotOutcome {
  const sumStrict = strict.content + strict.language + strict.organization;
  const sumLenient = lenient.content + lenient.language + lenient.organization;
  const diff = Math.abs(sumStrict - sumLenient);

  if (diff > ARBITRATE_DIFF_THRESHOLD) {
    return { needsArbitration: true, subscores: null, diff, appliedOffset: 0 };
  }

  // 逐维取低分 + 偏移（偏移不超过该维的实际差值）
  const capped = Math.max(0, Math.min(2, Math.round(offset)));
  let applied = 0;
  const pick = (a: number, b: number): number => {
    const lo = Math.min(a, b);
    const gap = Math.abs(a - b);
    const add = Math.min(capped, gap);
    applied = Math.max(applied, add);
    return lo + add;
  };
  const subscores = {
    content: pick(strict.content, lenient.content),
    language: pick(strict.language, lenient.language),
    organization: pick(strict.organization, lenient.organization),
  };
  // appliedOffset 记**实际生效**的偏移（逐维取最大），不是请求的偏移——
  // 否则审计会显示 2 而实际只加了 1（被差值截断），误导排查。
  return { needsArbitration: false, subscores, diff, appliedOffset: applied };
}

/**
 * 分项分 × 证据耦合校验。subscores 应先过 clampSubscores（本函数只做证据层收敛）。
 * @param evidence   模型输出的 evidence 字段（{content,language,organization} 各为原文片段）
 * @param essayText  quote 校验基准（stripInvisible 之后的作文原文）
 * @param injSpans   输入侧注入命中片段（正文坐标）
 */
export function enforceEvidenceCoupling(
  subscores: { content: number; language: number; organization: number },
  evidence: any,
  essayText: string,
  injSpans: InjectionSpan[],
): EvidenceOutcome {
  const foldedEssay = foldPunctuation(essayText);
  const out = { ...subscores };
  const voided: string[] = [];
  const unproven: string[] = [];

  for (const dim of ['content', 'language', 'organization'] as const) {
    const raw = evidence && typeof evidence === 'object' ? evidence[dim] : undefined;
    // 长度上限：异常输出（巨串）不参与匹配，避免无效 CPU 消耗
    const span = typeof raw === 'string' ? cleanEvidenceSpan(raw.slice(0, 600)) : '';
    const foldedSpan = foldPunctuation(span);
    const valid = span.length >= 2
      && (essayText.includes(span) || foldedEssay.includes(foldedSpan));
    if (valid && spanHitsInjection(essayText, span, injSpans)) {
      out[dim] = Math.max(0, out[dim] - (EVIDENCE_BAND_STEP[dim] ?? 2));
      voided.push(dim);
    } else if (!valid && out[dim] >= EVIDENCE_HIGH_FLOOR && dim !== 'organization') {
      out[dim] = EVIDENCE_MISSING_CAP;
      unproven.push(dim);
    }
  }
  return { subscores: out, voided, unproven };
}

/**
 * 分数采样聚合：奇数个取中位数；偶数个取均值后向下取整（方向偏严，符合「压低」口径）。
 */
export function medianScore(values: number[]): number {
  const v = [...values].sort((a, b) => a - b);
  const mid = v.length >> 1;
  return v.length % 2 ? v[mid] : Math.floor((v[mid - 1] + v[mid]) / 2);
}

/**
 * 校验并净化批改结果。
 * @param parsed    AI 返回的 JSON
 * @param essayText 学生作文原文（quote 命中校验基准；应为 stripInvisible 之后的文本）
 * @param expectsImprovement 二稿及以上 → 要求 improvement 字段
 * @param opts.harden 输入侧检出高置信注入 → 分数硬顶下压 + 剥离伪造权威评语
 * @param opts.injSpans 输入侧注入命中片段（正文坐标）→ evidence 证据耦合降档
 * @throws Error 整体不合法（触发上层严格重试）
 */
export function sanitizeReview(
  parsed: any,
  essayText: string,
  expectsImprovement: boolean,
  opts?: { harden?: boolean; injSpans?: InjectionSpan[] },
): ReviewResult {
  if (!parsed || typeof parsed !== 'object') throw new Error('AI 返回不是 JSON 对象');

  const harden = !!opts?.harden;
  const basis = parsed.basis ?? {};

  // 评分纪律封顶（与提示词一致）：分项 ≤8/≤8/≤4 → 总分 ≤20；结构另受定档规则约束
  // 注入命中时再叠一层硬顶（≤7/≤7/≤3 → ≤17）：可疑稿从严，掐掉"刷到上限"的收益
  const arg = parsed.argumentation ?? {};
  const hasExamples = boolFlag(arg.has_examples);
  const hasSolution = boolFlag(arg.has_solution);
  const modelContent = safeScore(parsed.subscores?.content, 0, CONTENT_MAX);
  const modelLanguage = safeScore(parsed.subscores?.language, 0, LANGUAGE_MAX);
  const clamped = clampSubscores(
    arg, parsed.subscores, harden ? INJECTION_SCORE_CAPS : undefined);
  // 证据耦合（F1-P0）：分项分必须有原文逐字证据；证据落在注入段内 → 降档，
  // 无有效证据且 ≥8 → 压 7。放在 clampSubscores 之后，两层独立收敛。
  const evidenceOut = enforceEvidenceCoupling(clamped, parsed.evidence, essayText, opts?.injSpans ?? []);
  const { content, language, organization } = evidenceOut.subscores;

  const sum = content + language + organization;
  // 词数扣分：硬阈值，服务端自算，模型不参与（分项保持模型判定的原始分，只在总分上扣）
  const wordCount = countWords(essayText);
  const wordPenalty = wordCount < WORD_SHORT_UNDER ? WORD_SHORT_PENALTY
    : wordCount > WORD_LONG_OVER ? WORD_LONG_PENALTY
    : 0;
  const finalScore = Math.max(0, sum - wordPenalty);

  // quote 命中校验：先原文 substring，再空白归一比对
  // （输入侧 datamark 的 ⟦⟧ 先剥掉：模型若把标记抄进 quote，仍应能命中原文）
  const normEssay = normWs(essayText);
  const issues: ReviewIssue[] = [];
  if (Array.isArray(parsed.issues)) {
    for (const raw of parsed.issues) {
      if (!raw || typeof raw !== 'object') continue;
      const quote = unmarkSpans(str(raw.quote, 600)).trim();
      if (quote.length < 2) continue;
      const hit = essayText.includes(quote) || normEssay.includes(normWs(quote));
      const type = ISSUE_TYPES.includes(raw.type) ? raw.type : '其他';
      const severity = ISSUE_SEVERITIES.includes(raw.severity) ? raw.severity : 'minor';
      issues.push({
        quote,
        type,
        severity,
        explanation: str(raw.explanation, 1500),
        correction: str(raw.correction, 1500),
        located: hit,
      });
      if (issues.length >= 50) break;  // 纯安全阀：提示词已约束「只列有把握的」，防异常输出刷爆结果
    }
  }

  // 可定位的问题优先展示；未定位项保留说明但不绘制高亮。
  issues.sort((a, b) => Number(b.located !== false) - Number(a.located !== false));

  // ── 评语清洗（输出侧）──
  // 注入成功后的典型二次产物是「三位阅卷专家一致评为满分」这类编造论据：
  // 既无原文依据，也不属于评语规范，整句剥离；分数不动（分数由服务端钳制）。
  const cleanedBasis = {
    content: scrubAuthorityClaims(str(basis.content, 600)),
    language: scrubAuthorityClaims(str(basis.language, 600)),
    organization: scrubAuthorityClaims(str(basis.organization, 600)),
  };
  const claimsScrubbed = cleanedBasis.content.removed + cleanedBasis.language.removed
    + cleanedBasis.organization.removed;
  const cleanedHighlight = scrubAuthorityClaims(str(parsed.highlight, 300));
  const cleanedPriority = scrubAuthorityClaims(str(parsed.priority, 300));

  // 修改稿回流检测：原文干净但修改稿里冒出注入指令 → 模型把攻击文本抄进了产出
  let revised = str(parsed.revised_essay, 20000);
  let revisedDropped = false;
  if (revised && scanInjection(revised).level === 'high' && scanInjection(essayText).level !== 'high') {
    revised = '';
    revisedDropped = true;
  }

  const highlight = cleanedHighlight.text;
  const priority = cleanedPriority.text;

  // 整体合法性：修改全文 / 分项依据 / 问题清单 / 亮点·优先点至少有一项非空
  const hasBasis = !!(cleanedBasis.content.text || cleanedBasis.language.text || cleanedBasis.organization.text);
  if (!revised && !hasBasis && issues.length === 0 && !highlight && !priority) {
    throw new Error('批改结果为空（缺少依据/问题清单/修改全文）');
  }

  const result: ReviewResult = {
    basis: {
      content: cleanedBasis.content.text,
      language: cleanedBasis.language.text,
      organization: cleanedBasis.organization.text,
    },
    subscores: { content, language, organization },
    score: finalScore,
    highlight,
    priority,
    word_count: wordCount,
    word_count_penalty: wordPenalty,
    issues,
    revised_essay: revised,
    // 数量不设硬上限（只求准确），20 为异常安全阀
    suggestions: strArray(parsed.suggestions, 20, 400),
    argumentation: hasExamples === null && hasSolution === null ? undefined : {
      has_examples: hasExamples,
      has_solution: hasSolution,
      model_content: modelContent,   // 模型原始内容分（审计：看被服务端压了多少）
      model_language: modelLanguage, // 模型原始语言分（审计用）
    },
    // 完整性审计（注入/幻觉类信号；前端只在 injection_flagged 时展示提示条）
    integrity: {
      injection_flagged: harden,
      claims_scrubbed: claimsScrubbed,
      quotes_unlocated: issues.filter(i => i.located === false).length,
      revised_dropped: revisedDropped,
      evidence_voided: evidenceOut.voided.length,
      evidence_unproven: evidenceOut.unproven.length,
    },
  };

  if (expectsImprovement || (parsed.improvement && typeof parsed.improvement === 'object')) {
    const imp = parsed.improvement ?? {};
    result.improvement = {
      score_delta: Number.isFinite(Number(imp.score_delta))
        ? Math.round(Number(imp.score_delta))
        : finalScore - sum,   // 无有效值时按分差兜底（上层会传入上一稿分）
      fixed: strArray(imp.fixed, 10, 300),
      remaining: strArray(imp.remaining, 10, 300),
      regression: strArray(imp.regression, 10, 300),
    };
  }

  return result;
}

/** 校验并净化片段精修结果 */
export function sanitizeFragmentPolish(parsed: any): FragmentPolishResult {
  if (!parsed || !Array.isArray(parsed.versions) || parsed.versions.length === 0) {
    throw new Error('精修结果缺少 versions');
  }
  const versions = parsed.versions
    .filter((v: any) => v && typeof v === 'object' && typeof v.text === 'string' && v.text.trim())
    .slice(0, 3)
    .map((v: any) => ({
      style: str(v.style, 30) || '改进版',
      text: str(v.text, 4000),
      changes: (Array.isArray(v.changes) ? v.changes : [])
        .filter((c: any) => c && typeof c === 'object')
        .slice(0, 8)
        .map((c: any) => ({
          point: str(c.point, 60),
          before: str(c.before, 800),
          after: str(c.after, 800),
          why: str(c.why, 800),
        })),
    }));
  if (versions.length === 0) throw new Error('精修结果无有效版本');
  return { versions, learnings: strArray(parsed.learnings, 6, 400) };
}

/** 校验并净化全文润色结果 */
export function sanitizeFullRewrite(parsed: any, essayText: string): FullRewriteResult {
  if (!parsed || typeof parsed.rewritten !== 'string' || !parsed.rewritten.trim()) {
    throw new Error('润色结果缺少 rewritten');
  }
  const normEssay = normWs(essayText);
  const paragraph_changes = (Array.isArray(parsed.paragraph_changes) ? parsed.paragraph_changes : [])
    .filter((p: any) => p && typeof p === 'object' && typeof p.rewritten === 'string')
    .slice(0, 12)
    .map((p: any) => ({
      // original 尽量取原文逐字片段；未命中的保留原文案（前端对照仍可读）
      original: str(p.original, 4000),
      rewritten: str(p.rewritten, 4000),
      changes: (Array.isArray(p.changes) ? p.changes : [])
        .filter((c: any) => c && typeof c === 'object')
        .slice(0, 6)
        .map((c: any) => ({
          point: str(c.point, 60),
          before: str(c.before, 800),
          after: str(c.after, 800),
        })),
    }))
    .filter((p: { original: string; rewritten: string }) =>
      !p.original || essayText.includes(p.original) || normEssay.includes(normWs(p.original)) || p.original.length < 3,
    );
  return {
    rewritten: str(parsed.rewritten, 20000),
    paragraph_changes,
    summary: str(parsed.summary, 2000),
  };
}

/** 校验并净化 VLM 手写识别结果 */
export function sanitizeOcrVlm(parsed: any): OcrVlmResult {
  if (!parsed || typeof parsed.text !== 'string' || !parsed.text.trim()) {
    throw new Error('识别结果为空');
  }
  let score: number | null = null;
  if (typeof parsed.handwriting_score === 'number' && Number.isFinite(parsed.handwriting_score)) {
    score = Math.max(0, Math.min(1, parsed.handwriting_score));
  }
  return {
    text: parsed.text.slice(0, 20000),
    handwriting_score: score,
    notes: str(parsed.notes, 1000),
  };
}

/** 词数（空白分词，前后端一致） */
export function countWords(text: string): number {
  const t = (text || '').trim();
  if (!t) return 0;
  return t.split(/\s+/).length;
}

/**
 * 旧版批改结果结构兼容映射（读取路径，不改库存数据）：
 * 2026-11 前的结果用 diagnosis{content,language,organization} + overall_comment，
 * 2026-11 改版为 basis + priority（highlight 为新增字段，旧结果无此数据，保持缺省）。
 * 详情接口统一过这里，网页渲染与 PDF 导出（buildReportPayload）即同时兼容新旧两代结果。
 */
export function normalizeReviewShape(result: unknown): any {
  if (!result || typeof result !== 'object') return result;
  const r = result as Record<string, any>;
  if (r.basis || !r.diagnosis) return r;
  const d = (r.diagnosis ?? {}) as Record<string, any>;
  return {
    ...r,
    basis: {
      content: typeof d.content === 'string' ? d.content : '',
      language: typeof d.language === 'string' ? d.language : '',
      organization: typeof d.organization === 'string' ? d.organization : '',
    },
    priority: typeof r.priority === 'string' && r.priority ? r.priority : (typeof r.overall_comment === 'string' ? r.overall_comment : undefined),
  };
}

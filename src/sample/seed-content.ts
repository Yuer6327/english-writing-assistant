// ============================================================
// seed-content.ts — 种子正文常量单源 + content_key 解析器（2026-11-28 工单【D】）
// 目标形态：不共享「行」，只共享「内容」。种子行只存骨架 + content_key，正文在常量里；
// 用户一编辑即 copy-on-write 落真实正文（PUT /drafts/:id 置 content_key=NULL）。
// 收益：每用户种子正文 12,816B → 骨架 ~830B（-94%）。
// ⚠️ 铁律（工单 §6.4）：旧世代常量必须永久保留——线上存量行按 content_key 引用它们，
//    删掉任何一个 key，对应已种用户的正文会解析为空（resolveSeedContent 回退空串不抛错）。
// ⚠️ 版本漂移：生产实测种子存在四个世代（详见 seed-content-v1.ts 头注）。确需更新种子
//    内容时，新起 'seed:v3:*' key，v2 常量原样保留，勿原地改写。
// ============================================================

import type { ReviewResult } from '../types';
import {
  V1_DRAFT_1, V1_DRAFT_2,
  V1_REVIEW_1_TEXT, V1_REVIEW_2_TEXT,
  V1X_REVIEW_1_TEXT, V1X_REVIEW_2_TEXT,
  V2X_REVIEW_2_TEXT,
} from './seed-content-v1';

// ── v2 世代（当前代码）：从 seed.ts 原样迁入（模板字符串与对象字面量逐字节不变——
// JSON.stringify 的键序 = 字面量键序，必须与旧 INSERT 产出的 reviews.result 字节一致，
// 已由 scripts/seed-content-test.mjs 对照生产库 sha 指纹校验）──
export const V2_TOPIC_TEXT = `Directions: Write an English composition in 200-500 words on the topic "The Power of Habits". Your school newspaper is inviting students to share their views on how good habits shape our lives. Include specific examples from your own experience or observations.`;

export const V2_DRAFT_1 = `Good habits are very important in our life. As a student, I have deep experience about it.

Two years ago, I was used to staying up late to play mobile phone. So I always felt tired in class and my grade dropped quickly. My teacher talked with me and suggested me to make a study plan. Since then, I go to bed before 11 o'clock and read English every morning. Gradually, my spirit becomes better and I make a great progress in study. Besides, I started to review my notes for twenty minutes before dinner and kept my phone in another room while studying. At first, I found it difficult to sit still, but after a month I could finish my homework earlier and even had time to read a short English story. These small changes taught me that a habit is not a sudden decision but a daily choice, and real progress comes from repeating that choice even when I do not feel like it.

In conclude, good habits can help us become a better person. It is never too late to start a good habit. If we keep doing small things every day, we will success one day.`;

export const V2_REVIEW_1: ReviewResult = {
  basis: {
    content: '有实例（个人经历：熬夜→上课疲惫→成绩下滑→制定计划后的转变），有对策（制定学习计划、睡前复习、手机放另一个房间）；但论据只覆盖学习一个维度，展开不够充分 → 定档 6。',
    language: '不影响理解的错误约 6 处（was used to / suggested me to / a great progress / In conclude / will success / experience about），无影响理解的错误；词汇停留在初中层（important / good / better 反复出现）→ 定档 6。',
    organization: '三段完整、有 Since then / Gradually / In conclusion 等过渡 → 3（衔接手段仍偏单一）。',
  },
  subscores: { content: 6, language: 6, organization: 3 },
  score: 15,
  highlight: '第二段 "a habit is not a sudden decision but a daily choice" 的抽象-具象对照是全文最亮的一句，保留这种表达意识。',
  priority: '先清零 will success、In conclude 这类语法硬伤——阅卷中它们直接压档，比词汇升级更急。',
  word_count: 200,
  word_count_penalty: 0,
  issues: [
    {
      quote: 'I was used to staying up late to play mobile phone',
      type: '语法',
      severity: 'minor',
      explanation: '"was used to doing" 意为"已习惯于做某事"（状态），表达"过去常常做"应用 "used to do"；"play mobile phone" 是中式直译。',
      correction: 'I used to stay up late scrolling on my phone.',
    },
    {
      quote: 'suggested me to make a study plan',
      type: '搭配',
      severity: 'minor',
      explanation: 'suggest 不接 "sb to do" 结构，应用 "suggest that sb (should) do"，或直接改用 advise。',
      correction: 'My teacher advised me to make a study plan.',
    },
    {
      quote: 'I make a great progress in study',
      type: '语法',
      severity: 'minor',
      explanation: 'progress 是不可数名词，不能用 "a" 修饰；"in study" 生硬，常用 "in my studies"。',
      correction: 'I have made great progress in my studies.',
    },
    {
      quote: 'In conclude',
      type: '词汇',
      severity: 'minor',
      explanation: 'conclude 是动词，"总之"应为介词短语 "In conclusion"。',
      correction: 'In conclusion, good habits can help us become better people.',
    },
    {
      quote: 'we will success one day',
      type: '语法',
      severity: 'minor',
      explanation: 'success 是名词，作谓语应用动词 succeed，或改写为 "success will come"。',
      correction: 'we will succeed one day.',
    },
    {
      quote: 'I have deep experience about it',
      type: '搭配',
      severity: 'minor',
      explanation: '"experience about" 搭配不当，且"深有体会"直译痕迹重。',
      correction: 'I have learned this from my own experience.',
    },
  ],
  revised_essay: `Good habits **play a significant role in shaping our lives**, and my own experience **is a good case in point**.

Two years ago, I **used to stay up late scrolling on my phone**, which **left me exhausted in class and caused my grades to decline**. After a talk with my teacher, I **made a study plan and stuck to it**: going to bed before 11 and reading English every morning. Gradually, **not only did I become more energetic, but I also made great progress in my studies**. **Besides, I set aside twenty minutes before dinner to review my notes and kept my phone out of reach while working.** **At first, sitting still felt unbearable, but within a month I was finishing my homework earlier and even had time to read a short English story.** **These small changes taught me that a habit is not a sudden decision but a daily choice, and that real progress comes from repeating that choice even when motivation fades.**

**In conclusion**, good habits are the **stepping stones to a better self**. It is never too late to start. **As long as we keep doing small things consistently**, we will **succeed** one day.`,
  suggestions: [
    '词汇升级：把 important/good/better 替换为四级词汇，如 significant / beneficial / rewarding。',
    '句式多样化：至少一处倒装（Not only did I ...）加一处非谓语（..., which left me ...）。',
    '消灭硬伤：used to do / succeed（动词）/ In conclusion 三个考点整理进错题本。',
  ],
};

export const V2_DRAFT_2 = `Good habits play a significant role in shaping our lives, and my own experience is a good case in point.

Two years ago, I used to stay up late scrolling on my phone, which left me exhausted in class and caused my grades to decline. After a talk with my teacher, I made a study plan and stuck to it: going to bed before 11 and reading English every morning. Gradually, not only did I become more energetic, but I also made great progress in my studies. Besides, I set aside twenty minutes before dinner to review my notes and kept my phone out of reach while working. At first, sitting still felt unbearable, but within a month I was finishing my homework earlier and even had time to read an English novel. That simple routine slowly became almost automatic. These small changes taught me that a habit is not a sudden decision but a daily choice, and real progress comes from repeating that choice even when motivation fades.

In conclusion, good habits are the stepping stones to a better self. It is never too late to start. If we keep doing small things every day, success will come naturally.`;

export const V2_REVIEW_2: ReviewResult = {
  basis: {
    content: '有实例（熬夜→成绩下滑→制定计划→转变的完整因果链），有对策（学习计划、睡前复习、手机管理）；仍缺一个非学习维度的例证 → 定档 8。',
    language: '不影响理解的错误 0 处，不影响理解的润色级建议 2 处；词汇升级到四级+（significant / decline / energetic），倒装与非谓语运用自然 → 定档 7。',
    organization: '三段完整、衔接得当、结尾呼应主题 → 4。',
  },
  subscores: { content: 8, language: 7, organization: 4 },
  score: 19,
  highlight: '"not only did I become more energetic" 的倒装用得准确自然，句式意识已经上线。',
  priority: '补一个非学习维度的例证（运动、阅读均可），让论证不再单一。',
  word_count: 200,
  word_count_penalty: 0,
  issues: [
    {
      quote: 'If we keep doing small things every day, success will come naturally.',
      type: '句式',
      severity: 'polish',
      explanation: '表达正确，但作为全文结尾可再凝练有力，例如用 As long as 收束。',
      correction: 'As long as we keep doing small things consistently, we will naturally succeed one day.',
    },
    {
      quote: 'a good case in point',
      type: '词汇',
      severity: 'polish',
      explanation: '使用得当；可去掉 good 避免语义重复，直接用 is a case in point 作表语。',
      correction: '...and my own experience is a case in point.',
    },
  ],
  revised_essay: `Good habits **play a significant role in shaping our lives**, and my own experience is **a case in point**.

Two years ago, I **used to stay up late scrolling on my phone**, which left me exhausted in class and caused my grades to decline. After a talk with my teacher, I made a study plan and **stuck to it**: going to bed before 11 and reading English every morning. Gradually, **not only did I become more energetic, but I also made great progress in my studies**. **Beyond academics, a habit of jogging every weekend has kept me both healthy and refreshed.** **Meanwhile, I set aside twenty minutes before dinner to review my notes and kept my phone out of reach while working.** **At first, sitting still felt unbearable, but within a month I was finishing my homework earlier and even had time to read an English novel.** **That simple routine slowly became almost automatic, and these small changes taught me that real progress comes from repeating a daily choice even when motivation fades.**

**In conclusion**, good habits are the **stepping stones to a better self**. It is never too late to start. **As long as we keep doing small things consistently, we will naturally succeed one day.**`,
  suggestions: [
    '补充一个非学习维度例证（运动/阅读/时间管理），体现习惯对生活整体的塑造。',
    '结尾句用 As long as ... 收束，比 if 条件句更有力量。',
    '保持已掌握的倒装、非谓语结构，考场上先写对再写难。',
  ],
  improvement: {
    score_delta: 4,
    fixed: [
      'used to do 与 was used to doing 的混用已纠正',
      'suggest / advise 搭配错误已清除',
      'progress 不可数、In conclusion、succeed 动词用法均已修正',
    ],
    remaining: ['内容仍集中在学习维度，缺少第二角度例证'],
    regression: [],
  },
};

// ── content_key → 正文。全部世代并存（见各世代来源说明）。 ──
export const SEED_CONTENT: Record<string, string> = {
  // drafts（v1 = 最老世代 605/623B；v2 = 当前代码 1045/1097B）
  'seed:v1:draft:1': V1_DRAFT_1,
  'seed:v1:draft:2': V1_DRAFT_2,
  'seed:v2:draft:1': V2_DRAFT_1,
  'seed:v2:draft:2': V2_DRAFT_2,
  // reviews（result 列的原始字节；v2 世代 = JSON.stringify(对象)，键序随字面量，与旧 INSERT 一致）
  'seed:v1:review:1': V1_REVIEW_1_TEXT,
  'seed:v1:review:2': V1_REVIEW_2_TEXT,
  'seed:v1x:review:1': V1X_REVIEW_1_TEXT,
  'seed:v1x:review:2': V1X_REVIEW_2_TEXT,
  'seed:v2:review:1': JSON.stringify(V2_REVIEW_1),
  'seed:v2:review:2': JSON.stringify(V2_REVIEW_2),
  'seed:v2x:review:2': V2X_REVIEW_2_TEXT,
};

/** reviews.result 哨兵（合法 JSON，绝不写空串——json_extract 对非法 JSON 是抛错不是 NULL） */
export function seedReviewRef(key: string): string {
  return JSON.stringify({ __seed_ref: key });
}

/** content_key 单一解析入口（工单 §6.6：全部读点必须走它）。
 *  有 key → 查常量表；未知 key（世代常量被删/改名）回退空串 + console.error，绝不抛
 *  （抛错会把整篇详情打成 500；显示为空只是降级）。无 key → 原样返回行内正文。 */
export function resolveSeedContent(contentKey: string | null | undefined, inline: string | null | undefined): string {
  if (contentKey) {
    const v = SEED_CONTENT[contentKey];
    if (v !== undefined) return v;
    console.error('[seed-content] 未知的 content_key:', contentKey);
    return '';
  }
  return inline ?? '';
}

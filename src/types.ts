// ============================================================
// types.ts — 全局类型定义
// ============================================================

/** Workers 环境绑定 */
export interface Env {
  /** 业务库（作文/稿件/批改） */
  DB: D1Database;
  /** 批改工作流（P2 迁移 2026-11-28）：POST 批改创建实例（id = review_jobs.id），
   *  AI 链路在工作流内异步执行；cron 清扫用 get()/cancel() 兜底卡死实例 */
  REVIEW_WORKFLOW: Workflow;
  /** 统一认证平台（auth）Service Binding：会话校验走 POST /internal/validate（2026-11-07 起
   *  收回 AUTH_DB 直查绑定——消费方不再持身份库整库读写权，见 docs/multi-system-integration-review §2 S1） */
  AUTH: Fetcher;
  /** 计费平台（yuer-billing）Service Binding，内网调用钱包/额度/BYOK */
  BILLING: Fetcher;
  ASSETS: Fetcher;
  ENCRYPTION_KEY: string;
  FRONTEND_ORIGIN: string;
  /** 公用免费 API（Agnes）密钥——deprecated：已上收 billing 持有，迁移完成后删除 */
  AGNES_API_KEY?: string;
  /** 与 billing /internal/* 通信的本仓专用口令（X-Internal-Token；per-caller 拆分后
   *  writing 只持自己这一把，生产必配 wrangler secret put WRITING_INTERNAL_TOKEN）。
   *  运行时缺失：billing fail-closed 全 401；首次使用会 console.error 一次性告警 */
  WRITING_INTERNAL_TOKEN: string;
  /** 调 auth /internal/validate 的口令（X-Internal-Token；生产必配 wrangler secret put AUTH_VALIDATE_TOKEN）。
   *  运行时缺失：validate 全 401 → 登录路由 503 / 游客路由降级；首次使用会 console.error 一次性告警 */
  AUTH_VALIDATE_TOKEN: string;
  /** 百度云 OCR 应用密钥（AK/SK），wrangler secret put BAIDU_OCR_AK / BAIDU_OCR_SK */
  BAIDU_OCR_AK?: string;
  BAIDU_OCR_SK?: string;
  /** 仅本地开发：置 '1' 才开放 /api/auth/dev-session 测试会话（生产绝不配置） */
  ENABLE_DEV_SESSION?: string;
  /** 仅本地开发：把 Agnes 车道 AI 指到本地 mock（须同时 ENABLE_DEV_SESSION=1；生产绝不配置） */
  DEV_AGNES_BASE_URL?: string;
  /** 仅本地开发：把免费通道（InternAI）AI 指到本地 mock（须同时 ENABLE_DEV_SESSION=1；生产绝不配置） */
  DEV_INTERNAI_BASE_URL?: string;
  /** 仅本地开发：billing 走 HTTP 直连（dev registry 不可用时的回退；生产绝不配置） */
  DEV_BILLING_URL?: string;
  /** 仅本地开发：auth 会话校验走 HTTP 直连本地 stub（须同时 ENABLE_DEV_SESSION=1；生产绝不配置） */
  DEV_AUTH_URL?: string;
}

/** Hono 上下文变量（userId 为统一认证平台的用户 id，UUID 字符串；
 *  游客为 'guest:<设备 cookie id>'） */
export interface Vars {
  userId: string;
  username: string;
  /** 认证平台用户角色（'admin' 等，权限判定用；与计费标签组无关） */
  role: string;
  /** true = 未登录的游客会话（每日 3 次批改 + 一篇三稿限制） */
  isGuest: boolean;
}

// ── 业务类型 ──

/** 批改结果（AI 输出 JSON 的结构，前端渲染契约） */
export interface ReviewIssue {
  quote: string;            // 原文逐字片段（用于高亮定位）
  type: string;             // 语法/词汇/搭配/拼写/标点/逻辑/中式表达/论证/识别存疑
  severity?: 'critical' | 'minor' | 'polish';  // critical=影响理解；polish=润色级；旧记录可能缺省
  explanation: string;      // 为什么错（中文，说人话）
  correction: string;       // 修改后的句子
  located?: boolean;        // false = quote 未命中原文，只展示问题卡片、不高亮
}

export interface ReviewImprovement {
  score_delta: number;      // 本稿得分 − 上一稿得分
  fixed: string[];          // 已解决的问题
  remaining: string[];      // 仍存在的问题
  regression: string[];     // 新引入的问题
}

export interface ReviewResult {
  basis: { content: string; language: string; organization: string };  // 各维度给分依据（= 诊断 + 举证）
  subscores: { content: number; language: number; organization: number };
  score: number;                        // 0-20，= 三维度之和 − 词数扣分（服务端硬扣）
  highlight: string;                    // 一个具体亮点（一句，引用原文表达）
  priority: string;                     // 最优先改进点（一句）
  word_count: number;                   // 服务端统计的词数（空白分词）
  word_count_penalty: number;           // 词数扣分：<100 词 −5、>500 词 −3、其余 0
  issues: ReviewIssue[];
  revised_essay: string;                // 修改后全文，改动处 **粗体**
  suggestions: string[];                // ≤3 条，必须针对本篇具体问题
  improvement?: ReviewImprovement;      // 二稿及以上才有
  /** 论证自评（服务端据此钳制内容分；null = 模型未填，未钳制） */
  argumentation?: {
    has_examples: boolean | null;
    has_solution: boolean | null;
    model_content: number;              // 模型原始内容分（审计用）
    model_language: number;             // 模型原始语言分（审计用）
  };
  /** 完整性审计：注入防护在各处拦下/清理了什么（旧记录无此字段） */
  integrity?: {
    injection_flagged: boolean;         // 输入侧检出高置信注入 → 分数已按从严尺度下压
    claims_scrubbed: number;            // 被剥离的"伪造外部权威"评语句数
    quotes_unlocated: number;           // quote 未能命中原文的条数
    revised_dropped: boolean;           // 修改稿含注入回流，已丢弃
    evidence_voided?: number;           // 证据落在注入段内被降档的分项数（F1 证据耦合）
    evidence_unproven?: number;         // 无有效证据被压分的分项数
    shadow_used?: boolean;              // 盲评裁决生效：交付分来自 B 版本（注入确认生效）
  };
  /**
   * v0.2 P3：两位独立评分员意见差异较大（两发总分差 >2，已走权威评分）。
   * 前端据此显示「评分可能不准确」提示。旧记录 / 未走新链时无此字段。
   */
  score_disagreement?: boolean;
  /** v0.2 P3：两发总分差（审计用；未走新链时无此字段） */
  two_shot_diff?: number;
}

/** 片段精修结果 */
export interface PolishVersion {
  style: string;            // 稳妥改进版 / 高级句式版 / 范文级
  text: string;
  changes: { point: string; before: string; after: string; why: string }[];
}

export interface FragmentPolishResult {
  versions: PolishVersion[];
  learnings: string[];
}

/** 全文润色结果 */
export interface FullRewriteResult {
  rewritten: string;
  paragraph_changes: { original: string; rewritten: string; changes: { point: string; before: string; after: string }[] }[];
  summary: string;
}

/** VLM 手写识别结果 */
export interface OcrVlmResult {
  text: string;
  handwriting_score: number | null;   // 0-1
  notes: string;
}

/** AI 提供方配置（主模型 / 视觉模型） */
export interface ApiConfig {
  /** 'agnes' | 'deepseek' | 'longcat' | 'byok' | ...——由 billing catalog 单源下发，客户端不再枚举 */
  provider: string;
  key: string;
  /** 单个端点（BYOK）或候选端点数组（Agnes 双端点，自动切换） */
  baseUrl: string | string[];
  model: string;
  /** BYOK 单独配置的视觉模型（未配置为 null） */
  vision?: { key: string; baseUrl: string; model: string } | null;
  /** 上游协议（缺省 'openai'）。'systemone' = TypeSafe Jev 专有协议，须走 typesafe.ts 适配层 */
  protocol?: 'openai' | 'systemone';
}

# CLAUDE.md — 小C-英语写作助手架构指南

面向 AI 编码助手（Claude Code / ZCode 等）的项目地图。本项目为 [english-reading-assistant](../english-reading-assistant) 的姊妹项目，架构与基础设施（加密 / 限流 / AI 调用层 / SPA 前端）复用自该项目的成熟实现，业务层围绕"作文批改教学"重写。

> **待办任务清单见 [`docs/AUDIT.md`](docs/AUDIT.md)**（2026-10-27 全站审查：P0×5 / P1×12 / P2×7 + 功能建议 + 明确不做清单）。动手改提示词、计费、并发写入前先看那里的 P0 条目与「不可违反的既有约束」。
>
> **安全缺口见 [`docs/SECURITY-GAPS.md`](docs/SECURITY-GAPS.md)**（2026-11-02：自适应攻击 / 题图多模态注入 / 刷分监控三份工单）。提示词注入的现有防线与设计理由见 [`docs/INJECTION.md`](docs/INJECTION.md)。
>
> **运行时配置（2026-11-27）见 [`docs/ADMIN-CONFIG.md`](docs/ADMIN-CONFIG.md)**：管理员可在 `/admin` 页面可视化调整「默认模型 / 免费模型 / 车道启停 / 免费额度（含 billing 标签组档位）」，不需改代码或重新部署。模型库仍以 billing catalog 为唯一源（billing 新增运行时覆盖表）；免费额度以本仓 `system_settings.quota_config` 为唯一源。
>
> **资源占用（2026-11-28）见 [`docs/RESOURCE-AUDIT-2026-11-28.md`](docs/RESOURCE-AUDIT-2026-11-28.md)**：D1 存储 / 行读 / 前端带宽 / AI 调用链的实测盘点与「零质量影响」压缩路线图。改图片存储、种子播种、批改调用链或前端资源加载前先看那里。**注意 D1 单库硬上限是 500 MB（Free），不是 5 GB**（后者是账号级共享额度）。

## 线上地址与部署形态

- **https://writing.yuer6327.top/**（zone 内 Workers 路由 `writing.yuer6327.top/*`，见 wrangler.toml `routes`）
- DNS 由 [dns-guard](D:\fuwari-cf\dns-guard) 统一守护：灰云 CNAME→优选候选（当前 www.shopify.com），故障自动切换/恢复，与其他子域同步
- **统一认证**（无本地账户）：登录/注册/退出跳转 https://auth.yuer6327.top；会话校验走 **auth 的 `POST /internal/validate`**（Service Binding `AUTH`，2026-11-07 起不再直查 auth-db），请求 `{"s":"<原始 cookie 值>"}` + 头 `X-Internal-Token: <AUTH_VALIDATE_TOKEN>`，响应 `{"v":1,"valid":true,"user":{...}}` / `{"v":1,"valid":false}`（401=本仓令牌错，503=auth 库异常）。cookie 名 `s`。**平台用户 id 是 UUID 字符串**，本库所有 user_id 列均为 TEXT
- 新用户首次访问 GET /api/essays 时惰性预置示例作文（一次性，标记在 user_flags.seeded）

## 项目定位

面向上海高中生的英语作文批改教学网页应用。**不登录也能用**（游客试用），核心流程：

0. **游客试用（未登录）**：每天 1 篇、最多 3 稿（一稿/二稿/三稿）、每稿只能成功批改 1 次（跨车道：LongCat 批过的稿免费通道也不再受理——**LongCat 车道已于 2026-12-03 下线，此跨车道语义仅对历史数据成立**）；免费通道 3 次/日（**LongCat 体验档 1 次/日已随 2026-12-03 车道下线停用**）；OCR 仅百度通道；精修/润色/按模式自定义提示词/导出设置需登录。身份 = cookie `wg`（随机 32 hex，90 天），user_id 记为 `guest:<id>`；**登录后首次请求自动接管该设备的游客数据**
1. **新建作文**：题目文本 + 可选题目图片（图画/图表作文），题型 v1 仅 `sh-gaokao-essay`（上海高考大作文，内容 10 + 语言 10 + 结构 5 = 25 分，200-500 词）
2. **写稿件**：拍照/上传手写稿 → OCR（默认大模型视觉逐字转写 + 书写质量分；可切百度 OCR）→ **可编辑确认页**（保留学生原始错误）→ 保存；或直接输入
3. **批改**：按生效提示词（`essays.custom_prompt` > `prompt_templates`（按 user+**genre**）> `src/utils/prompts.ts` 内置默认）调用 LLM → 结构化 JSON → 前端渲染分数卡 + 原文错误高亮（quote substring / 空白归一定位）+ 诊断 + 修改全文（**粗体**升级点）+ 建议
4. **二稿迭代**：一稿预填编辑或重拍；批改自动注入上一稿反馈摘要 → `improvement` 进步对比（分差 / 已解决 / 遗留 / 新引入）
5. **片段精修**：正文中选中任意片段 → 浮动按钮 → 3 个版本（稳妥改进 / 高级句式 / 范文级）+ 可复用表达 → 采纳为新稿件
6. **全文润色**：整篇范文级改写 + 逐段原文 vs 润色对照 → 采纳为新稿件
7. **报告导出**：全部/最新稿件 + 批改 → DOCX（docx 库）/ PDF（pdf-lib + fontkit + Noto Sans SC）

注册即送一篇预烘焙示例作文（一稿→批改→二稿→进步对比→片段精修，零 AI 调用，见 `src/sample/seed.ts`）；**游客不预置示例**（会白占「每天 1 篇」名额）。

## 额度模型（重要，别改回去）

- **口径是「成功批改次数」**：只有拿到合法批改结果并落库前才 +1（`quota_events`），失败不扣。
- 计数与规则在**本 Worker**（`src/utils/quota.ts`），不在 billing：成与否、一稿/二稿/三稿、每天一篇这些语义只有业务库知道。
- **数值单源 = `system_settings.quota_config`（2026-11-27 起）**：游客/登录用户的每日次数、篇数、稿数、OCR 次数、
  LongCat 次数、IP 兜底与 billing 标签组档位全部来自这张表，管理员在 `/admin` 页可视化修改（`src/utils/config-store.ts`，
  isolate 缓存 60s）。代码里的 `DEFAULT_QUOTA_CONFIG` 只是缺行/坏 JSON 时的回落值——**不要再把数字硬编码回 quota.ts**，
  错误文案里的数字也必须取自配置。
- 默认档位：登录用户免费通道 10 次/日；游客免费通道 3 次/日（= 每天一篇 × 一稿二稿三稿，每稿一次）。**游客 LongCat 体验档默认 1 次/日**（kind='longcat' 独立计数，不占 3 次；次数来自 quota_config，并发双花由 0008 的「游客每稿一条 review/longcat 计数」部分唯一索引 + 路由层先插后验收敛；**LongCat 车道 2026-12-03 已下线——额度/索引逻辑代码保留、车道不可用，catalog 的 `isServiceEnabled` 按 `LONGCAT_SUNSET_DAY` 日切停用，hold/config 返回 409 `model_disabled`**）。付费档（DeepSeek/credit）、LongCat 限时免费档（登录用户）与自备 Key **不占次数**。
- 标签组档位：登录用户命中的 billing 标签组（`user_group_members`）可覆盖每日批改上限，取 `max(member 默认, 命中组)`；游客不适用。
- 「哪些车道算免费次数」不再枚举车道名：由 catalog 条目的 `tier !== 'paid'` 决定（`countsAsFree`），游客车道白名单由 `guestAllowed` 决定。
- 免费档调 `billing.hold` 必须带 `skipQuota: true`：billing 已删除 writing 的 LLM 次数规则（`Yuer6327-billing/migrations/0002_quota_handoff.sql`），不带该参数会走「无价服务额度用尽 → 409」分支。

## 技术栈

| 层 | 技术 |
|---|---|
| 后端 | Cloudflare Workers + Hono 4（TypeScript，`src/index.ts` 入口） |
| 数据库 | Cloudflare D1（SQLite），幂等迁移 `migrations/` + `scripts/migrate.js`（顺序执行，state 存 `.wrangler/migration-state.json`） |
| 前端 | `public/` 原生 HTML/CSS/JS（ES Modules，**无构建步骤**），Workers Assets 直接服务 |
| 认证 | **统一认证平台 auth.yuer6327.top**（同根域共享 `s` cookie；会话校验经 Service Binding `AUTH` 调 `/internal/validate` + isolate 60s 缓存；无本地登录/注册接口） |
| 密钥 | BYOK AES-256-GCM 加密存 D1；平台级 Secret 走 `wrangler secret put` / `.dev.vars` |
| AI | OpenAI Chat Completions 兼容格式；多模态走 `content` 数组（`image_url` data URL） |

## 目录结构

```
├── wrangler.toml              # 端口 8788（避开阅读助手 8787）；D1: writing-assistant-db；
│                              # assets.run_worker_first=数组（HTML/API 过 Worker 带安全头，其余子资源边缘直出免费）
├── migrations/0001_init.sql   # 全部业务表
├── scripts/
│   ├── migrate.js             # 顺序执行 D1 迁移
│   ├── csp-hash.js            # 校验 public/*.html 内联脚本的 CSP sha256 是否与 Worker 常量一致
│   └── make-icons.mjs         # PWA 图标切片（@napi-rs/canvas；换品牌图=覆盖 scripts/assets/icon-source.png 重跑并给图标 URL 加 ?v=）
├── src/
│   ├── index.ts               # Hono 入口：安全头 → CORS/同源校验 → 路由 → ASSETS fallback
│   ├── lib/swr.ts             # isolate 内存 TTL 缓存（billing overview 读缓存 + 写后 swrClearAll）
│   ├── types.ts               # Env / Vars / ReviewResult 等业务类型
│   ├── middleware/
│   │   ├── auth.ts            # ★ 会话：authMiddleware（必须登录）/ userMiddleware（登录或游客）
│   │   │                      #   validate 客户端 + 60s isolate 缓存 + 降级语义（见下）
│   │   │                      #   游客 cookie wg、登录后接管游客数据
│   │   └── security.ts        # ★ 安全响应头 + CSP + CORS 白名单 + 写操作同源校验
│   ├── routes/
│   │   ├── auth.ts            # /me（200 + logged_in，游客不跳登录）/ dev-session
│   │   ├── essays.ts          # ★ 核心：作文+稿件 CRUD / 批改 / 精修 / 全文润色（挂 /api）
│   │   ├── ocr.ts             # 双通道手写识别（vlm / baidu，挂 /api/ocr）
│   │   ├── prompts.ts         # 提示词模板：按模式（genre）独立读写
│   │   ├── settings.ts        # BYOK（主模型+可选视觉模型）/ 切回平台免费通道（走 /internal/byok/set）
│   │   └── admin.ts           # ★ 管理后台 API（挂 /api/admin）：authMiddleware + role==='admin'
│   │                          #   服务端硬校验；额度走本库 quota_config，模型目录透传 billing
│   ├── utils/
│   │   ├── quota.ts           # ★ 批改次数额度（成功计数；数值全部来自 config-store，禁止再硬编码）
│   │   ├── config-store.ts    # ★ 运行时配置：quota_config（游客/登录/标签组档位）+ platformInfo
│   │   │                      #   60s isolate 缓存；管理写后本实例立即失效
│   │   ├── ai.ts              # ★ callAI 调用层：多端点 failover、response_format 回退、
│   │   │                      #   240s 单次超时 / 180s 流式空闲超时 / 300s 总预算（v0.2 P6 放宽）、extractJSON 容错、friendlyAIError 中文化
│   │   ├── prompts.ts         # ★ 全部提示词：GRADER_HEADER 评分族共享前缀、上海高考大作文默认模板、
│   │   │                      #   v0.2 分项评价（EVALUATE_*）/两发评分（SCORE_WITH_EVAL）/仲裁（buildScoreArbitrateUser）、
│   │   │                      #   stripPraiseFromProblems 褒扬过滤、VLM 转写/精修/润色 + fillTemplate/getEffectivePrompt
│   │   ├── validate.ts        # ★ AI 结果校验净化：safeScore 收敛、quote 命中原文、
│   │   │                      #   加分规则强制（内容+语言<15 → 结构≤3）、数组封顶、
│   │   │                      #   SUBSCORE_CAPS 8/8/4、INJECTION_SCORE_CAPS 7/7/3、mergeTwoShots/bandToOffset/ARBITRATE_DIFF_THRESHOLD
│   │   ├── typesafe.ts        # ★ jev（TypeSafe System One）判定引擎适配层：callTypeSafe/detectInjectionSegments/toneEssay（v0.2 P1）
│   │   ├── preclean.ts        # 预清洗：preCleanChannelJev（主）→ preCleanChannel（agnes 回落）
│   │   ├── review-jobs.ts     # ★ 批改任务账本 + ReviewStage 枚举 + setReviewStage + REVIEW_JOB_STALE_MS
│   │   ├── injection.ts       # 注入三层：规则族扫描 / datamark / span 合并（改规则必跑 npm run inj:test）
│   │   ├── api-config.ts      # getUserApiKey（主模型）/ getVisionConfig（视觉优先级解析）/ resolveLane
│   │   ├── jwt.ts / rate-limit.ts / baidu-ocr.ts   # 照抄兄弟项目（crypto.ts 已退役：BYOK 迁 billing 后零引用）
│   ├── services/review-job.ts # ★ v0.2 评分链主体：prepare/ai-chain/persist 三步 + 阶段预算 + 四阶段新链
│   ├── workflows/review.ts    # ★ ReviewWorkflow：三步编排（ai-chain step timeout 32min）
│   └── sample/seed.ts         # 注册预置示例作文（与 AI 输出同构的烘焙数据）
└── public/
    ├── index.html + js/index.js       # 作文列表 + 新建（图片压缩上传）
    ├── essay.html + js/essay.js       # ★ 工作台：稿件 Tabs / OCR 确认 / 批改渲染 /
    │                                  #   高亮标注 / 选段精修 / 全文润色 / 提示词覆盖
    ├── settings.html + js/settings.js # AI 配置（平台免费通道/BYOK+视觉模型）+ 提示词模板编辑
    ├── admin.html + js/admin.js       # ★ 管理后台：模型与车道 / 免费额度 / 用量 / 审计
    ├── login.html / register.html + js/auth.js
    ├── js/api.js              # 统一客户端 + toast/压缩/compressImageFile/renderBold
    ├── js/silk.js             # ★ 客户端 SWR 缓存层：身份隔离 sessionStorage + 指纹比对 +
    │                          #   滚动数字 + 数据印章（前端丝滑化的数据底座）
    ├── js/swup.js             # 自研 SPA 路由（预取缓存 + 同文档 VT；SPA_PAGES: / index essay settings admin）
    ├── js/export.js           # 报告导出 DOCX/PDF（CDN 按需加载）
    ├── js/mobile.js           # 手机端增强层（触屏门禁，滚动收缩除外：键盘避让/表单折叠/PWA 安装引导）
    ├── js/notice.js           # 公告栏：导航栏小铃铛 + 未读红点 + 弹出面板（内容为静态数组 NOTICES，见「公告栏」小节）
    ├── manifest.json + icons/ # PWA 轻应用：manifest + 图标切片（源图在 scripts/assets/icon-source.png，换图重跑 make-icons.mjs）
    ├── css/mobile.css         # 手机端适配层（≤640/横屏手机 玻璃导航/浮动批改胶囊/safe-area/16px 输入；桌面不应用）
    └── css/style.css          # 兄弟项目变量体系 + 靛蓝强调色 + 工作台组件样式
```

## 数据模型（migrations/0001_init.sql）

- `users` / ~~`api_keys`~~（BYOK 已迁 billing；该表零读写点，**迁移 0015 已删除**，`src/utils/crypto.ts` 同批退役）
- `essays`：title, genre, topic_text, topic_images(JSON data URL), custom_prompt（user_id 可为 `guest:<id>`）
- `drafts`：essay_id, version（1=一稿，删除中间稿不重排）, text, source(photo/text/polish), word_count, handwriting_score, ~~ocr_images~~（**2026-11-28 退役**：照片零读取点，迁移 0010 清空、服务端停写）, content_key（**0012 起**：非空=种子骨架行，正文在 `src/sample/seed-content.ts` 常量；用户编辑即 copy-on-write 置 NULL）
- `reviews`：draft_id, result(JSON=ReviewResult，种子行为 `{"__seed_ref":key}` 哨兵), score（**0009 起独立列**：列表 latest_score 读它，与 JSON 解耦）, model, **reviewed_text（与稿件正文逐字节一致时存 NULL——改稿时由 PUT /drafts/:id 回填改前正文，驱动「稿件已修改」提示）**, meta, content_key, created_at（**v0.2：`meta` 内含 `chain_v2`/`tone_offset`/`two_shot_diff`/`arbitrated`/`evaluation_dims`/`eval_failed_dims` 审计字段；⚠️ 详情 API 的 SELECT 不含 `meta` 列，要看这些字段必须直查 D1**）
- `review_jobs`（**0014，P2**）：批改任务账本 = 跨 isolate 并发锁（user_id 部分唯一索引）+ 任务状态机（running→complete/failed/canceled）+ result_json（complete 响应体，48h 修剪）；id 同时是 Workflow instance id。**`stage` 列（0016，v0.2 P2）是纯观测字段**（前端小人动画信号源），写失败只记日志绝不阻塞批改，不参与状态机/并发锁/对账
- `polishes`：mode(fragment/full), fragment, instruction, result（**2026-11-28 起只写摘要 JSON**：完整结果只在当次 HTTP 响应，行内从不被读回）
- `prompt_templates`：PRIMARY KEY(user_id, **genre**) —— 每个模式一行、独立保存与恢复；内置默认在代码里
- `quota_events`（0002）：user_id, day(北京日期), kind(review/ocr/longcat), essay_id, draft_id —— **成功**才写一行，额度状态/门禁都由它算（**longcat 车道已下线，kind 取值与索引逻辑保留**）
- `system_settings`（0007）：key/value JSON —— 目前只有 `quota_config`（额度数值单源，管理员在 `/admin` 改；60s isolate 缓存）
- `admin_audit`（0007）：actor/action/target/before/after —— 配置面变更溯源（与 billing 的 `catalog_audit` 同构）

## AI 调用约定（改代码前必读）

- **双通道**：平台车道（默认 = catalog `default_lane`，当前 InternAI DeepSeek V4.1 Flash；端点/密钥/显示名全部由 billing 目录单源下发）/ BYOK（用户 Key+端点+模型）。`agnes` 是独立可选车道（`AGNES_BASE_URLS` 双端点 failover，`agnes-3.0-flash` **原生支持图像 URL 输入**），同时承担预清洗的 agnes 回落与 B 版盲评等辅助调用。未显式选择车道时：平台默认是 `free` 且用户已配 BYOK → `byok`，否则按平台默认。
- **jev 判定引擎（v0.2）**：`jev`（TypeSafe System One）是**判定引擎而非 chat 模型**，专有协议、不能复用 `callAI/callAIStreaming`；承担预清洗（注入分段判定）与定调（印象分），细节见下「批改评分链（v0.2）」。
- **限流**：`aiRateLimit` 中间件（18 RPM/人）+ `agnesGlobalRateHit()` 全局桶（按 catalog `provider === 'agnes'` 判定，含自定义服务）；1015（Cloudflare 挡端点）按 retry-after 排班，预算内（≤12s）就地等，超预算快速失败回传秒数。
- **图片**：客户端 `compressImageFile`（长边≤1600、≤300KB/张、≤3 张）→ data URL；服务端 `validImages` 复验。
- **批改调用**：题目带图时走 `getVisionConfig` + contentParts（text + images）；默认模板走 v0.2 四阶段评分链、自定义模板走旧的 3 采样（见下「批改评分链（v0.2）」）。调用后 `sanitizeReview` 校验，失败附错误信息**严格重试一次**，仍失败 502 带 details。
- **额度与计费**：批改前 `checkReviewGate`（免费档才判次数）；成功结果与 `quota_events` 计次必须同一 `DB.batch` 事务提交，游客同稿由唯一索引拦住并发重复。`billing.hold` 对免费档传 `skipQuota: true`（付费档照常预扣）。重试/失败的中间成本不计次。
- **免费/付费车道的判定口径（2026-11-27 起）**：不看车道名，看 catalog 条目的 `tier` / `price`——`countsAsFree = tier !== 'paid'`（决定计次/`skipQuota`），0 元车道 = `price === null`（决定 hold 是否 fire-and-forget）。游客可选车道 = `guestAllowed === true`。新增车道只改 billing，本仓不得再枚举车道名。
- **默认模型 / 免费模型**：`defaultLane()` 读 billing `default_lane` 并校验车道仍存在（切换免费模型会让旧服务失去 lane，必须回落 `'free'`）；`free_service_id` 在 billing 侧把目标服务归一为 `lane='free'`，本仓 `resolveLane('free')` 无需感知具体服务商。
- **响应格式**：`response_format: json_object`，Agnes 模型自动跳过（不支持该参数，失败一次后缓存跳过）。
- **提示词占位符**：`{topic} {essay} {word_count} {previous_feedback}`，`fillTemplate` 替换；`{essay}` 为必填项（保存模板时强校验）。

## 批改评分链（v0.2，2026-12-04）

批改是 **202 + 轮询，不是 SSE**：`POST /drafts/:id/review` 返回 `202 {job_id, started_at}`（`routes/essays.ts:708`；旧 SSE 心跳随 2026-11-28 Workflows 迁移下线），前端轮询 `GET /api/review-jobs/:id`（`routes/essays.ts:712-758`），响应 `{status, started_at, elapsed_ms, essay_id, draft_id, stage, body, error}`；轮询间隔 3s 起、按 lane 分 fast/slow 档（`essay.js:1047`）。工作流三步 prepare/ai-chain/persist 见 `services/review-job.ts`，`workflows/review.ts` 编排。

**默认模板走新四阶段链**（`promptSource === 'default'` 是天然灰度开关；自定义/用户模板仍走旧的「3 采样取中位数」`services/review-job.ts:772-805`）：

1. **定调（jev 印象分）** `review-job.ts:608-640`：`toneEssay` 出 0..1 印象分 + argumentation 布尔；`bandToOffset` 映射偏移 0/1/2（0~0.24→0 / 0.25~0.74→1 / 0.75~1→2，`validate.ts:204`）。jev 不可用 → 默认中档 1。
2. **三发分项独立评价**（内容/语言/结构各自发，只挑毛病不打分）`review-job.ts:642-682`：`EVALUATE_*_SYSTEM_PROMPT` + `buildEvaluateUser`。
3. **两发异质独立评分**（严格 temp 0.2 / 宽厚 temp 0.6）`review-job.ts:684-717`：`SCORE_WITH_EVAL_SYSTEM_PROMPT`（= `SCORE_ONLY_SYSTEM_PROMPT`）+ `buildScoreWithEvalUser` + `SCORE_STRICT_NOTE`/`SCORE_LENIENT_NOTE`。**故意异质**——否则反聚簇条款会把分差系统性压到 0-1、仲裁永不触发、第三位小人成摆设。
4. **差异 >2 走权威评分**（`ARBITRATE_DIFF_THRESHOLD=2`，跟用户所选车道，`buildScoreArbitrateUser`，不得取中间值）`review-job.ts:719-771`；≤2 则 `mergeTwoShots` = 两发逐维取低 + 定调偏移（偏移不超过实际差值，`validate.ts:222`）。
5. 主调用按定档写 basis/issues/修改稿 `review-job.ts:885-932`。

**jev（TypeSafe）接入约束**：判定引擎非 chat 模型，**不能复用 `ai.ts` 的 `callAI`/`callAIStreaming`**——专有协议 `POST /v1/systemone`，请求体 `{model, state, questions}`；question 必须带 `type` 判别字段（`{"type":"noul"|"choice"|"score", ...}`，真机 2026-12-04 实测缺则 422 `union_tag_not_found`），noul 必带 criteria/instructions。适配层 `utils/typesafe.ts`（`callTypeSafe`/`detectInjectionSegments`/`toneEssay`/`toAIUsage`）。billing catalog 条目 `decision:jev`（`protocol:'systemone'`、`hidden:true` 不下发用户、`kind:'llm'` 必须保持否则 `validFree` 判非法）。**CN 出口返回 451 地区封锁**（Workers 出口实测 200 正常），已加 isolate 级熔断（`regionBlocked`，`typesafe.ts:98-105/156-162`）；预清洗 jev 主、agnes 回落（`utils/preclean.ts:73`）。

**内部服务（hidden）的凭证获取——别再走目录查询**（2026-12-05 修复）：`hidden:true` 的服务（目前只有 `decision:jev`）**不在 `/internal/catalog` 的下发列表里**（那里只发「用户可选车道」），所以 `laneToService` 的目录查询必然查不到。`api-config.ts` 的 `INTERNAL_LANES` 把内部车道名映射到 billing service id，命中时**按 service id 直接调 `/internal/config`**（billing 侧该端点用 `getServiceDef`，不过滤 hidden，只要求 `kind==='llm'` 且 enabled），`entry` 恒为 `null`（消费方只读 `key`/`baseUrl`/`model`）。`laneFromBody` 对内部车道名显式 400——用户不能把内部服务当可选模型。
> 这个 bug 从 2026-12-04 接入起一直存在：jev 每次批改都抛 `unknown_lane` 静默降级（预清洗回落 agnes、定调恒取默认中档），`toningRan` 赋值后无人读、审计里查不出。生产 `reviews.meta` 佐证：近 3 天 5 条新链批改的 `tone_offset` 全为 1。修复后新增 `meta.toning_ran` 布尔——`tone_offset=1` 本身区分不了「jev 判为中档」与「jev 根本没跑」。
> **新增内部服务时**：在 billing catalog 标 `hidden:true` + 在 `INTERNAL_LANES` 登记车道名→service id，两处都做才能取到凭证。

**分制口径（v0.2，别改回去）**：模型侧 8/8/4 = 20 封顶（`SUBSCORE_CAPS`，`validate.ts:50`），注入命中 7/7/3 = 17（`INJECTION_SCORE_CAPS`，`validate.ts:107`）；前端展示改 10/10/5 = 25（分母改、数值不改、不加悬停说明，`essay.js:1255-1280`）。`essay.js:1280` 的「系统内满分」徽章条件是 `score >= 21`——当前不可达（满分才 20），是已知待定项，**不是 bug、别"修"**。

**褒扬过滤**：提示词正面要求「只挑毛病」+ 缺点类型扫描清单 + 褒扬词黑名单，服务端 `stripPraiseFromProblems` 兜底（纯禁令在 flash 级模型上已证明无效，`prompts.ts:410`）。`formatEval` 全被过滤光时返回「本维度未发现实质问题」占位（不能返回空串，否则该维度静默消失、评分发少看一维，`review-job.ts:590-606`）；失败维度记 `eval_failed_dims`。

**阶段观测**：`review_jobs.stage`（迁移 0016）是纯观测字段（前端小人动画信号源，`essay.js:930-939` RV_STAGES / `rvStageRender`），写失败只记日志绝不阻塞批改（`review-jobs.ts:48`），不参与状态机/并发锁/对账。

**时长预算（v0.2 P6 全面放宽）**：每阶段独立预算 `PHASE_BUDGET_MS`（题图 90s / 检测 60s×2 / 定调 45s / 评价 180s / 评分 180s / 仲裁 180s / 盲评 180s），`phaseDeadline()` 从各自发起时刻起算，总天花板 `CHAIN_CEILING_MS = 30min`（`review-job.ts:264-283`）。连带放宽 5 处天花板：Workflow `ai-chain` step timeout 32min（`workflows/review.ts:58-61`）、`REVIEW_JOB_STALE_MS` 40min（`review-jobs.ts:61`）、前端 `POLL_CAP_MS` 40min（`essay.js:1155`）、`inflight.ts LOCK_TTL_MS` 40min（`inflight.ts:12`）、**billing `wallet.ts HOLD_TTL_MS` 40min（跨仓，改一个必须同步改另一个）**。

**新链审计字段**：`reviews.meta` 有 `chain_v2` / `tone_offset` / `two_shot_diff` / `arbitrated` / `evaluation_dims` / `eval_failed_dims`（`review-job.ts:1128-1147`）。⚠️ **详情 API 的 SELECT 不含 `meta` 列**（既有设计，前端不消费），要看这些字段必须直查 D1。

**测试脚本（v0.2）**：`scripts/typesafe-smoke.mjs`（jev 契约冒烟，需 `HTTPS_PROXY` 走非 CN 出口）、`scripts/v02-chain-live.mjs`（新链本地复现，需有效 `INTERNAI_API_KEY`、真实烧 token 不进 CI）、`scripts/review-guard-test.mjs`（新增两发合并/定调取整 + 褒扬过滤断言，进 CI）。

## 前端约定（swup SPA）

- 页面模块导出 `{ init, cleanup }`，`cleanup` 必须终止轮询/移除全局副作用（essay.js 的 cleanup 移除选区浮动按钮与模态框）。
- 绑定事件用模块顶层一次性委托（essay.js 的 mouseup 委托在 document 上，init 里只做幂等绑定）。
- `data-page-module` 在 `<main>` 自身属性上，swup 切页时显式复制（innerHTML 不带属性）。
- quote 高亮定位：先原文 `indexOf`，失败再 `buildNormMap` 空白归一映射回原文下标（`essay.js`）。

### silk 数据缓存层（2026-11-21 丝滑化，与统一认证平台同款 SWR 逻辑）

`public/js/silk.js`：sessionStorage 缓存（键 `wa.silk.v1.<用户id>:<key>`）+ FNV-1a 指纹比对 + 滚动数字 + 数据印章。处理逻辑：**先渲染缓存快照 → 后台复验 → 指纹没变只摘印章不动 DOM，有变化才重渲染**。改前端数据层前必读：

- **进页必须先 `silkScope(session.id)` 再有任何 silkGet/silkPut**（index/essay/settings 的 init 开头）：身份键与 cookie 真实身份对齐，异身份条目整仓清理（同身份跨刷新保留）。
- **写路径成功后必须 `silkDrop` 对应快照**：列表聚合字段（稿数/得分/更新时间）变化 → `silkDrop('essays')`（essay.js 全部写路径 + index.js createEssay）；兑换到账 → `silkDrop('billing')`；BYOK/Agnes 保存 → `silkDrop('apistatus')`。漏掉的直接后果是 <5s 复验捷径内回列表看到写前数据。
- 印章（`stampHtml`/`bindStamp`）：真 `<button>`（键盘可激活），显示「缓存数据 · N 秒前」；复验成功即摘（数据没变=快照即最新），复验失败保留如实标龄；印章点击走 `force`（跳过快照直接取网络）。快照年龄 >10s 才显示。
- essay 详情快照**含图时剥掉 topic_images 并打 `silkSlim` 标记**（data URL 一组 >1MB，几篇写满 sessionStorage 配额后所有缓存静默失效；手写原图已退役，`ocr_images` 剥离分支已删）：silkSlim 快照不走 <5s 捷径、复验指纹不同自动重渲染补图；无图作文原样入缓存。见 essay.js `stripHeavyImages`。
- swup 每次导航先 `primeSession()`（api.js）：悬停 150ms 驻留/按下/键盘聚焦/切页启动四个入口并行重取会话（在途去重防游客双 wg cookie；`sessionCache` 距**网络取回** <5s 直接复用手势窗口——悬停→点击实际 ≤2s），页面 init 的 `getSession` 命中缓存或在途请求、会话 RTT **与过渡并行被动画掩盖**；>5s 或无缓存一律作废重取。会话请求失败（非 401）有 5s 负缓存：同一手势至多一条 toast/一次请求。身份边界（≤5s × 跨标签页换号，仅同设备物理用户）：三种已知表现——旧身份快照短暂显示、复验把新 cookie 数据写进旧身份 silk 键、吊销场景下 UI 短暂混合旧名与游客额度——下一次导航按真实身份整仓清理自愈，已在 api.js primeSession 注释逐条明示。**新增 `getSession(true)` 强制调用前必须审计其游客可达性**（force 绕过在途去重，游客可达路径上并发会双发 wg cookie）。
- 展示上限：页面模块自定义 `SILK_STALE_MS = 10 分钟`（index.js/essay.js），silk.js 的 silkGet 默认参数同为 10 分钟；<5s 的快照免复验（但并行的 `beforeRender` 必须被 await，见 essay.js reload 的车道孤儿修复）。
- 用户正在编辑/输入时（essay 编辑态、settings BYOK 表单聚焦）复验**不得覆盖其输入**：跳过重渲染或跳过字段填充。

### swup 切页引擎（2026-11-22 增强）

- 页面壳预取四路覆盖：悬停 150ms / 键盘聚焦 / **pointerdown 按下**（触屏唯一的预热窗口）/ 启动与 visibilitychange 回前台后**空闲预热全部 SPA 壳**（htmlCache：TTL 120s、容量 12、saveData/2g 跳过、命中不清条目供后退复用——**绝不预取 /api/***，GET /api/essays 有惰性预置示例作文的副作用）。
- 支持 View Transitions API 的浏览器用同文档 VT 只形变 `<main>`（**单向推屏**：旧页 .16s 淡出+左移让场，新页 .28s 自右侧滑入、延迟=旧页时长顺序接续——新旧运动方向一致向左，杜绝「旧页向左走、新页向右走」的方向打架；旧路径 page-in 同向自右滑入）；reduced-motion 双保险。
- **换页期间内容入场由 `#main.no-reveal` 压制**（swup 过渡开始挂载；800ms 窗口结束时**先给已渲染元素打内联豁免** `style.animation='none'` 再摘类，选择器表 swup.js `REVEAL_SEL` 与 CSS 规则逐字一致）：页面级推屏一次性把内容带入场（快照拍到内容完整可见的页面，揭幕即就位）——壳先进场、内容再竖直浮起的双事件与方向混杂正是「动画乱」的根源；内联豁免防类摘除后 animation 规则重新匹配导致已渲染元素**回卷重播**。窗口结束后的动态更新（批改完成/草稿切换/复验重渲染）照常交错入场。VT 路径 `await vt.updateCallbackDone` 让 doSwap 内部抛错穿透到完整刷新兜底（不被 finished 吞掉）。
- 摘 `page-pending` 等待态时先 `style.transition='none'` 强制回流再还原：否则透明度过渡中间态会被冻进 VT 旧快照。旧路径的 page-entering 摘类定时器存句柄（`enteringTimer`），重入先清。
- **切页统一推无后缀规范 URL**（`shellFetchPath` 归一：/settings.html → /settings，/ → /）：与 Workers Assets 的 307 规范形态一致——预取/切页/后退/`shouldIntercept` 同页判定共用一个缓存键与一种比较（`.html` 与无后缀形态互点不触发重渲染）；兜底 `location.href` 必须用归一前的原始路径。
- 切页冷路径自拉 fetch 用 `try/finally` 清理 `htmlInflight`（等值判断防覆盖后来者）——被拒 Promise 滞留会永久短路该路径预取并让后续切页整页退化；swap 后模块加载失败走 `location.reload()` 兜底（bootstrap 路径不 reload，防持久 404 刷新循环）。
- **click 监听器的四道守卫顺序不可乱**：纯 `#` 锚点放行（skip-link 的焦点转移）→ 跨源/`target=_blank` 放行（页脚外链、auth 后台链接的 pathname 可能恰落在壳集合里）→ 非壳放行 → 同壳原地不动（可带锚点就地滚动）。深链锚点（`/settings.html#card-billing`）由 performTransition 单独携带 hash（不属于缓存键）、换页 180ms 后 scrollIntoView；href 目标 id 必须与壳内真实 id 一致。
- 过渡途中被 popstate 改道：放弃本次交换交给排队意图（避免 history 重复条目）。

### 版本参数卫生

静态文件内容变了 → **装载它的 URL/ import 说明符的 `?v=` 必须同步 bump**（否则回访浏览器的旧副本 import 旧 api.js URL → 同一模块双实例化 → sessionCache 分裂/游客 wg cookie 双发）。当前台账（2026-12-05）：api.js/index/settings/admin/auth/swup/export/pdf-report/word-report = `20261128b`；essay.js = `20261205d`（评分员卡片/批改计时）；style.css / mobile.css / mobile.js / notice.js = `20261205b`（公告栏；iOS 安装入口改底部小胶囊、去遮罩）；silk.js 保持 `20261121a`，theme.js 保持 `20261027c`。改 api.js 时必须全量 grep 它的 import 说明符（9 处）。**注意：同一天内再次改动已 bump 过的文件要继续 bump（`20261205a` → `20261205b`），不能沿用旧标签**——沿用等于没 bump。

### 公告栏（notice.js，2026-12-05）

`public/js/notice.js`：导航栏小铃铛 + 未读红点 + 弹出面板，4 个 SPA 壳（index/essay/settings/admin）各挂一个 `<script type="module">`，登录/注册页不挂。**公告是前端静态数组 `NOTICES`**：新增一条 = 往数组最前面加对象（`id` 必须是新值——已读状态按 id 记在 `localStorage['wa.notice.read.v1']`；`body` 支持 `**粗体**` / `~~删除线~~`，先转义再替换）。**改完必须同步 bump 各 HTML 里 notice.js 的 `?v=`**，否则回访浏览器拿缓存旧副本、新公告要等缓存过期。展开面板即视为已读（红点熄灭）；Esc / 点外部 / 页面滚动 / 前进后退都会收起，Tab 在铃铛与面板间循环。

## 安全约定（改代码前必读）

| 面 | 机制 | 注意 |
|---|---|---|
| 会话 | `authMiddleware`（必须登录）/ `userMiddleware`（登录或游客）；校验走 auth `/internal/validate`（binding `AUTH`）+ sha256(s) 60s isolate 缓存（≤1000 条，超限清空；valid:false 不缓存，封禁/登出生效延迟 ≤60s） | `/api/auth/me` **恒 200**（`logged_in` 区分），否则游客一进站就被弹登录；游客专属能力返回 **403 `code=login_required`**（前端弹登录引导，而非整页跳转）。**降级语义**：userMiddleware 无 `s` cookie 直接游客（不发调用）、`valid:false` → 游客、auth 网络/5xx/令牌错 → 按游客放行（fail-open 仅限本来允许游客的路由）；authMiddleware 任何 auth 异常 → **503 fail-closed** |
| 游客身份 | cookie `wg`（HttpOnly/SameSite=Lax/90 天，https 才加 Secure） | 清 cookie 可重置次数 → 另有 IP 级内存兜底（`guest:ip:*`）；登录后静默接管 `guest:<id>` 名下的作文/稿件/批改/精修 |
| 响应头 | `middleware/security.ts` 统一注入 CSP / X-Frame-Options / nosniff / Referrer-Policy / Permissions-Policy / HSTS | **CSP 内联脚本走 sha256，不用 `unsafe-inline`**；改 `public/*.html` 里的 `<script>` 后必须 `npm run csp:hash` 看新哈希并更新 `INLINE_SCRIPT_HASHES`，否则 `npm run csp:check`（CI 已接）会挂 |
| 静态资源 | `[assets] run_worker_first` 数组模式（2026-11-29 起） | HTML 与 API 仍先过 Worker（安全头挂 HTML 才有意义）；其余子资源（CSS/JS/图片/manifest）由边缘资产层直出——**不计入 Workers 请求额度**。新增根级 HTML 页面必须把无扩展名路径加进数组，否则资产层裸吐 HTML 零安全头（审计 P0） |
| CORS | 白名单反射（自身源 + `FRONTEND_ORIGIN` 逗号列表） | `FRONTEND_ORIGIN="*"` 现在表示"仅同源"，不再反射任意 Origin；响应带 `Vary: Origin` |
| CSRF | 非 GET 请求校验 Origin/Referer 同源 | 无 Origin 的请求（curl/服务端）放行，认证仍靠 Cookie |
| 调试后门 | `GET /api/auth/dev-session` | 单门禁：`.dev.vars` 里 `ENABLE_DEV_SESSION=1` 即发测试 cookie `s=test-cookie-1`（HttpOnly+Secure；该值是否有效由会话校验端 auth dev / 本地 stub 判定）；生产永不配置该变量 → 恒 404。**不要用 Host 判断**：`wrangler dev` 会把请求 URL/Host 重写成 `routes` 里的生产域名 |
| 管理面 | `/api/admin/*`（2026-11-27 起） | **服务端硬校验** `authMiddleware` + `role === 'admin'`（403 `admin_required`）；写操作 30 次/分钟限流；模型目录写操作透传 billing `/internal/catalog-admin/*`（沿用 WRITING 令牌，billing 侧落 `catalog_audit`），额度写操作落本库 `admin_audit`。**不要只靠前端判 role** |
| 计费 | `hold → settle/release`（令牌：本仓只持 `WRITING_INTERNAL_TOKEN`，billing `/admin/*` 已对本仓关闭，管理入口迁统一认证后台） | **入参校验必须放在 `hold` 之前**，否则 400 早退会留下未释放的冻结额度（要等 cron 过期才对账）；免费档带 `skipQuota`，次数由 `quota_events` 计；**免费/0 元车道（免费档、游客 LongCat）hold 为 fire-and-forget**（`executionCtx.waitUntil` + catch 记日志，仅作 billing 侧 0 元用量统计，billing 宕机不影响批改）；付费车道 hold 失败 fail-closed（503/402） |
| 入参 | 自增 id 统一走 `parseId()`；文本长度封顶 | 新增/修改稿件同为 `MAX_ESSAY_CHARS`；BYOK 端点只允许 https（本地环回除外） |
| 提示词注入 | `utils/injection.ts` 三层：入库剥不可见字符 → 规则族检测（只标记不硬拦）→ 高置信时 datamark + 服务端分项硬顶 ≤8/≤8/≤3 | **威胁模型是"用户本人就是攻击者"**（学生给自己刷分），所以措辞类防御不算边界，真边界是 `sanitizeReview` 的钳制。详见 `docs/INJECTION.md`；改规则后必跑 `npm run inj:test` |

## 前端 UI 约定

- **用视觉提示代替文字说明**：状态用徽章/进度条/颜色+下划线，说明性长句压成 `.chip` 标签或塞进 `title`，不要在前端堆大段文案。
- 交互元素必须是真控件：列表项用 `<a>`（可 Tab/新窗口），图标按钮带 `aria-label`，弹窗带 `role="dialog"` + 焦点陷阱 + 关闭后归还焦点。
- 焦点环靠全局 `:focus-visible`；`--text-light` 已按 WCAG AA（≥4.5:1）调过，别再调浅。
- 未在 HTML/JS 中出现的类不要留在 `style.css`（历史遗留已清理一次，约 450 行）。

## 常用命令

```bash
npm run dev            # wrangler dev → http://localhost:8788
npm run typecheck      # tsc --noEmit
npm run csp:check      # 校验 CSP 内联脚本哈希（CI 必跑）
npm run csp:hash       # 打印当前 HTML 内联脚本哈希（改完 HTML 用）
npm run inj:test       # 注入防护回归（攻击样本必须 high / 正常样本不得 high / 服务端钳制）
npm run check          # typecheck + csp:check + inj:test（部署前一条命令）
npm run db:migrate     # 本地 D1 迁移（db:migrate:remote 为生产）
npm run deploy         # 部署（自动维护 writing.yuer6327.top/* 路由）
```

`.dev.vars`（gitignored）：ENCRYPTION_KEY（本地随机即可）、AGNES_API_KEY（真实共享密钥）、BAIDU_OCR_AK/SK（可选）、ENABLE_DEV_SESSION=1（本地测试会话开关，生产不配）。

**本地同时跑 billing（要测批改/额度必做）**：`[[services]]` 走 wrangler dev 的本地 registry，**两个进程必须用同一个 `XDG_CONFIG_HOME`**，否则 essay 侧永远显示 `env.BILLING ... local [not connected]`：

```bash
export XDG_CONFIG_HOME="D:/OneDrive/桌面/play/codes/.wrangler-registry"
cd ../Yuer6327-billing && node node_modules/wrangler/bin/wrangler.js dev --port 8789   # 先起
cd ../english-writing-assistant && node node_modules/wrangler/bin/wrangler.js dev --port 8788  # 再起（先起后起无所谓，但 essay 启动时必须能连上）
# 改了 billing 代码/迁移要重启 billing；只改 essay 代码 wrangler 会热重载
```
本地无真实 Agnes key 时，可临时把 billing `catalog.ts` 的 agnes `baseUrl` 指向一个假 `/v1/chat/completions`（返回合法批改 JSON），**测完必须还原**（`.wrangler/mock-llm.cjs` 有现成实现）。curl 访问本机要加 `--noproxy '*'`（本机装了全局代理）。

**本地联调统一认证**：会话校验已改走 auth `/internal/validate`（AUTH_DB 直查绑定已删除），两种本地姿势：

```bash
# 姿势 A（auth dev 就绪时）：起 auth Worker（service 名必须是 auth，与 wrangler.toml
# [[services]] 对应），走 wrangler dev registry，无需额外配置。
# 姿势 B（auth 未就绪）：.dev.vars 配 DEV_AUTH_URL 指向本地 stub（须同时 ENABLE_DEV_SESSION=1），
#   stub 实现 POST /internal/validate：校验 X-Internal-Token，body {"s":"..."}，
#   对 test-cookie-1 / test-cookie-2 返回 {"v":1,"valid":true,"user":{...}}，其余 {"v":1,"valid":false}。
# 浏览器拿测试 cookie：访问 /api/auth/dev-session（ENABLE_DEV_SESSION=1 时发放 s=test-cookie-1）
curl -H "Cookie: s=test-cookie-1" http://127.0.0.1:8788/api/essays
```

> ⚠️ `wrangler dev` 会把请求的 Host/Origin 重写成 `routes` 里的生产域名（`http://writing.yuer6327.top`），
> 所以本地按 Host 判断"是不是本地请求"一定失败；需要区分环境请用环境变量开关。
> 另：`XDG_CONFIG_HOME` 指向项目内可写目录，可避免沙箱内 wrangler 写日志目录 EPERM。

**生产 secrets**（wrangler secret put）：ENCRYPTION_KEY、AGNES_API_KEY、BAIDU_OCR_AK / BAIDU_OCR_SK（复用 english-reading-assistant 的百度应用，AppID 8096172，均已配置）、**WRITING_INTERNAL_TOKEN**（调 billing /internal/*，生产必配）、**AUTH_VALIDATE_TOKEN**（调 auth /internal/validate，生产必配）。

## 新增题型（扩展指南）

1. `src/utils/prompts.ts`：`GENRES` 注册（label/total/desc）+ `DEFAULT_PROMPTS[genre]` 模板
2. 迁移无需改（genre 是自由字符串）；前端 `index.html` 下拉框加 option
3. 提示词 UI **无需再改**：设置页的模式下拉与工作台的「存为该模式模板」都按 `GENRES` 自动长出条目，各模式独立保存、互不覆盖
4. `validate.ts` 的 `SUBSCORE_CAPS` 目前按 8/8/4（模型侧封顶，前端另按 10/10/5 展示）硬编码——**新题型分制不同需要参数化**（从 GENRES 取 total/结构满分）

## 已知取舍

- **批改已迁 Cloudflare Workflows（2026-11-28 P2；v0.2 评分链重写 2026-12-04）**：POST 提交即 202 {job_id}，AI 链在工作流内异步执行（三步：prepare/ai-chain/persist，见 `src/services/review-job.ts`），前端轮询 `GET /api/review-jobs/:id`（不是 SSE，3s 起按 lane 分档）；断开连接不再取消批改——「可离开，结果会自动保存」是真语义；卡死由 */5min cron 清扫 + GET 懒清扫兜底（`REVIEW_JOB_STALE_MS` 40min）。并发锁在 `review_jobs` 表（跨 isolate），润色/精修/OCR 仍是请求内联流式（进程内 Map 锁 + 与在飞批改互斥）。评分链四阶段与阶段预算见上「批改评分链（v0.2）」；主调用预算取 catalog `budgetMs` 与链天花板 `CHAIN_CEILING_MS` 的较小者。
- 图片以 data URL 存 D1 文本列（≤3 张×300KB，个人工具规模够用）。**扩容方向限定为「在 D1 内压缩」**——前端重编码（WebP）、内容寻址去重、base64→BLOB——**不迁移到外部存储**（R2 需绑信用卡，2026-11-28 用户明确排除）；D1 单库硬上限是 500 MB（Free），不是 5 GB。详见 [`docs/RESOURCE-AUDIT-2026-11-28.md`](docs/RESOURCE-AUDIT-2026-11-28.md)
- 删除中间稿件后 version 出现空号，Tab 按剩余 version 展示（不重排，保持批改记录引用稳定）

## 运维须知

- 封禁/登出的生效延迟 ≤60s：会话校验结果在 isolate 内存缓存 60s（TTL 内旧登录态仍可见），到期自动生效，无需手动清缓存
- 批改是 202+轮询（**不再是 SSE**）：客户端断开不取消上游调用，单笔白烧上界 = 一次链的 token，放弃场景由 cron 清扫兜底。旧 SSE 断开取消路径（client signal → 上游 AI 取消 → hold release）已随 2026-11-28 Workflows 迁移移除。
- 游客 IP 多样性兜底（现用于免费通道，LongCat 车道已下线）依赖 Cloudflare 边缘强制覆写 CF-Connecting-IP：本地/自建反代环境下该头可被客户端伪造，线上防护前提是流量确实经 CF 边缘进入

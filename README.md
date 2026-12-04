# 小C — 英语写作助手

[![License: PolyForm Strict 1.0.0](https://img.shields.io/badge/License-PolyForm%20Strict-ff6960.svg)](./LICENSE)

**线上地址：https://writing.yuer6327.top/**

## 为什么叫「小C」

小C，小思（Si）的同族元素。C 代表碳元素——人类最早用于写作的工具之一（铅笔芯），正如小思（硅）是这代 AI 的底色。同属IVA族的碳与硅，一个写在纸上，一个跑在硅片里。

## 这是什么

一台**专为自己提升英语写作**用的批改工作台，面向上海高考英语大作文（内容 10 + 语言 10 + 结构 5 = 25 分，200–500 词）。它不是「写完判个分」的一次性工具，而是围绕**二稿、三稿、多稿打磨**设计的：每一稿批改都带着上一稿的账——分差、已解决、仍存在、新引入，直到把一篇作文真正磨到位。

### 项目特色

- **专注多稿迭代**：一稿批改 → 对照修改 → 二稿再批，自动对比得分变化与问题清单（已解决 / 仍存在 / 新引入）。进步看得见，而不是每次都从零开始
- **两位评分员 + 一位主审**：批改时两位独立评分员各自看同一篇作文（一个只挑毛病、一个看亮点），分歧大时自动请第三位主审裁决——评分过程看得见，而不是一个黑盒给一个数
- **不留情面的评分**：按上海高考阅卷口径举证打分——每个分项都要有原文证据支撑，模型侧 20 分封顶须有范文级表现；提示词完全开放可改（全局模板 + 单篇覆盖）
- **只说缺点**：评价环节由三位「只挑毛病」的阅卷人分项出具（内容 / 语言 / 结构），不褒扬、不打分，扣分点全部写在前面
- **原文错误高亮**：批改结果直接标注在你自己的原文上，点击跳转问题卡片（类型 / 分析 / 修改句）；修改后全文以粗体标出升级点
- **拍照即转文字**：手写稿拍照上传（≤3 张），大模型视觉逐字转写（保留原始错误，不擅自纠错）+ 书写质量评分，转写结果可编辑确认后再批改；图画/图表作文可看图批改
- **片段精修 / 全文润色**：选中任意句子给三个升级版本（稳妥改进 / 高级句式 / 范文级）；整篇范文级改写逐段对照，均可采纳为新稿件继续磨
- **游客零门槛**：不登录即可试用——免费通道每日 3 次（一稿/二稿/三稿各一次），仅拍照识别受限；额度与模型均可在 `/admin` 调整
- **报告导出**：Word（.docx）/ PDF，含全部稿件、批改详情与进步对比
- **注册即送一篇完整示例**：预烘焙的一稿 → 批改 → 二稿 → 进步对比 → 精修样例，零 AI 调用看懂全流程

---

# AI Agent 指南

> 本节写给在本仓库工作的 AI 编码代理（Claude Code / ZCode 等）。**完整架构指南以 [CLAUDE.md](./CLAUDE.md) 为准**——数据模型、AI 调用约定、SPA 前端约定、扩展指南都在那里，动手前必读。历史审计与安全文档：[docs/AUDIT.md](docs/AUDIT.md)、[docs/SECURITY-GAPS.md](docs/SECURITY-GAPS.md)、[docs/INJECTION.md](docs/INJECTION.md)、[docs/SECURITY.md](docs/SECURITY.md)。

## 架构速览

| 层 | 技术 |
|---|---|
| 后端 | Cloudflare Workers + Hono 4（TypeScript，入口 `src/index.ts`） |
| 批改编排 | Cloudflare Workflows（`src/workflows/review.ts`，三步 prepare → ai-chain → persist） |
| 数据库 | Cloudflare D1（SQLite），幂等迁移 `migrations/` + `scripts/migrate.js` |
| 前端 | `public/` 原生 HTML/CSS/JS（ES Modules，**无构建步骤**），自研 swup SPA 路由 |
| 认证 | 统一认证平台 auth.yuer6327.top（同根域共享 `s` cookie；会话校验走 Service Binding `AUTH` 的 `POST /internal/validate`；**无本地登录接口**） |
| 计费/模型库 | 独立仓库 `Yuer6327-billing`（Service Binding `BILLING`），本仓库钱包/预扣费/模型目录全部经它 |
| AI（文本） | OpenAI Chat Completions 兼容；车道（lane）模型——`free`（默认免费通道：InternAI DeepSeek V4.1 Flash）/ `agnes`（Agnes 3.0 Flash）/ `deepseek` / `byok` |
| AI（判定） | TypeSafe Jev 判定引擎（**非 chat 模型**，专有协议 `/v1/systemone`）——注入检测与定调，适配层 `src/utils/typesafe.ts` |

核心业务流：作文（essays）→ 稿件（drafts，version 1/2/3…）→ 批改（reviews）→ 精修/润色（polishes）→ 导出。游客身份 = cookie `wg`（`user_id = guest:<id>`），登录后自动接管游客数据。

### 批改链（v0.2，2026-12-04）

`POST /drafts/:id/review` 立即返回 `202 {job_id}`，工作流异步执行，前端轮询 `GET /api/review-jobs/:id`（`{status, elapsed_ms, stage, body, error}`）。**不是 SSE**——旧流式心跳机制随 2026-11-28 Workflows 迁移下线。

```
prepare（纯读，可重试）
  ↓
ai-chain（retries=0，禁 step 级重试防双烧）
  ├─ 检测层    规则扫描（本地）+ 语义检测（主车道）+ 预清洗（jev 优先 → agnes 回落）
  ├─ 定调      jev 印象分（3 档）→ 偏移 {0,1,2} + argumentation 布尔
  ├─ 分项评价  内容 / 语言 / 结构 三发并行，只挑毛病、不打分
  ├─ 两发评分  严格（temp 0.2）/ 宽厚（temp 0.6）故意异质
  ├─ 仲裁      差异 >2 时请第三位主审（跟用户所选车道，不得取中间值）
  └─ 主调用    评分已定，只写 basis / issues / 修改稿
  ↓
persist（结算 + 落库 + 计次 + job 终态）
```

**最终分 = 两发低分 + 定调偏移（偏移不超过实际差值）**；差异 >2 时弃用该规则，走权威评分并在前端提示「两位独立评分员意见差异较大，评分可能不准确」。

自定义提示词模板（`promptSource !== 'default'`）仍走旧的「3 采样取中位数 + 主调用独立打分」路径——这同时是天然灰度开关。

## 改码必守的约定（违反即事故）

1. **北京时间（UTC+8）**：一切业务日期用 `beijingDay()`（`Asia/Shanghai`）归日；SQL 归日一律 `date(created_at, '+8 hours')`。禁纯 UTC 日期。
2. **额度口径是「成功批改次数」**：只有拿到合法批改结果并落库的**同一 `DB.batch` 事务**里才写 `quota_events`（`src/utils/quota.ts`）；失败路径绝不计次。游客「每稿一次」靠唯一索引 + 条件插入硬约束，不靠先查后写。
3. **billing.hold 前必须完成全部入参校验**：hold 之后的早退会留下未释放冻结额度（等 cron 对账才回滚）。免费档传 `skipQuota: true`；付费车道 hold 失败 fail-closed。
4. **模型库单源 = billing catalog**（`/internal/catalog` 下发）：加模型只改 billing 仓库 `catalog.ts` 一处。本仓库 `HARDCODED_LANES` 只剩 `byok`；`free` 是稳定车道契约（前端 value / 游客车道 / 次数门禁），具体服务商由 catalog 里 `lane='free'` 的条目决定（当前 = `llm:internai-flash`），换服务商不改本仓代码。禁在本仓库枚举车道表。
5. **CSP 内联脚本走 sha256 白名单**：改了 `public/*.html` 里的 `<script>` 必须先 `npm run csp:hash` 更新 `src/middleware/security.ts` 的 `INLINE_SCRIPT_HASHES`，否则 `npm run csp:check`（CI 已接）必挂。只改文本/标签不影响哈希。
6. **静态资源必须过 Worker**：`wrangler.toml` 的 `[assets] run_worker_first` 数组不能删，否则安全头对 HTML 全部失效。新增根级 HTML 页面必须把无扩展名路径加进数组。
7. **提示词注入的真边界是 `sanitizeReview`**（`src/utils/validate.ts`）：威胁模型是「学生本人给自己刷分」，措辞类防御只标记不硬拦；改注入规则后必跑 `npm run inj:test`。**证据必须跟评分走**——`enforceEvidenceCoupling` 是防刷分关键链，评价发不带 evidence。
8. **jev 不是 chat 模型**：专有协议 `POST /v1/systemone`，question 必须带 `type` 判别字段（`{"type":"noul"|"choice"|"score", ...}`），**不能复用 `ai.ts` 的 `callAI`/`callAIStreaming`**。它只覆盖判断类调用（注入检测 / 定调 / argumentation 布尔），写文本的活（评价 / 评分 / 主调用）必须留在文本模型。typesafe 对 CN 出口返回 **451 地区封锁**（Workers 出口实测 200），适配层已加 isolate 级熔断。
9. **时长预算联动**：各阶段独立预算 `PHASE_BUDGET_MS`（`review-job.ts`）+ 链总天花板 30min。**放宽任何单阶段预算都必须同步 5 处天花板**：Workflow `ai-chain` step timeout（32min）/ `REVIEW_JOB_STALE_MS`（40min）/ 前端 `POLL_CAP_MS`（40min）/ `inflight.ts LOCK_TTL_MS`（40min）/ **billing `wallet.ts HOLD_TTL_MS`（40min，跨仓）**。最易漏的是跨仓的 billing hold TTL——漏了会导致长链跑到一半预扣被 cron 释放 → 迟到 settle 白嫖。
10. **`stage` 是纯观测**：`review_jobs.stage`（迁移 0016）只驱动前端动画，写失败只记日志、绝不阻塞批改；不参与状态机 / 并发锁 / 对账。
11. **BYOK 端点只允许 https**（本地环回除外）；密钥一律 AES-256-GCM，托管在 billing。
12. **游客一律 `guest:` 前缀 user_id**，游客专属能力被拒时返回 403 `code=login_required`（前端弹登录引导，而非整页跳转）；`/api/auth/me` 恒 200。

## 评分口径（两套数字，刻意分离，不是 bug）

| 位置 | 口径 |
|---|---|
| 模型侧硬顶 / 服务端钳制 | 内容 ≤8、语言 ≤8、结构 ≤4，**总分 ≤20**（`validate.ts` `SUBSCORE_CAPS`） |
| 注入命中时 | 内容 ≤7、语言 ≤7、结构 ≤3，**总分 ≤17**（`INJECTION_SCORE_CAPS`） |
| 前端展示 / 导出报告 | 分母 **10/10/5 = 25**，**分数值一律保持模型原始分、不做等比换算** |

前端会出现「内容 8/10」「总分 15/25」这类看似丢分的显示——这是刻意的分母/数值分离。**不要"修"它**，也不要把分数等比放大。

「系统内满分」徽章条件是 `score >= 21`，在 20 分硬顶下**当前不可达**（已知待定项，勿擅自改阈值）。

## 本地开发

```bash
npm install
npm run db:migrate   # 初始化本地 D1（迁移状态存 .wrangler/migration-state.json，勿用 wrangler migrations）
npm run dev          # http://localhost:8788
```

`.dev.vars`（gitignored）模板：

```ini
ENCRYPTION_KEY=<本地随机 32+ 字符>
INTERNAI_API_KEY=<免费通道密钥，可选；留空则免费通道不可用>
JEV_API_KEY=<TypeSafe 密钥，可选；留空则预清洗回落 agnes>
AGNES_API_KEY=<真实共享密钥，可选>
BAIDU_OCR_AK=<可选，复用 english-reading-assistant 的百度应用（AppID 8096172）>
BAIDU_OCR_SK=<同上>
ENABLE_DEV_SESSION=1   # 本地测试会话开关；生产永不配置
```

**要测批改/额度，必须同时本地起 billing**（Service Binding 走 wrangler dev 本地 registry，两个进程共用同一 `XDG_CONFIG_HOME`）：

```bash
export XDG_CONFIG_HOME="D:/OneDrive/桌面/play/codes/.wrangler-registry"
cd ../Yuer6327-billing && node node_modules/wrangler/bin/wrangler.js dev --port 8789   # 先起
cd ../english-writing-assistant && node node_modules/wrangler/bin/wrangler.js dev --port 8788
```

curl 访问本机加 `--noproxy '*'`（本机有全局代理）。

**登录联调**：配好 `ENABLE_DEV_SESSION=1` 后浏览器访问 `/api/auth/dev-session` 拿 `s=test-cookie-1`；会话校验走 auth Worker（本地 wrangler dev registry，service 名必须是 `auth`），auth 未就绪时用 `.dev.vars` 的 `DEV_AUTH_URL` 指向本地 stub（实现 `POST /internal/validate`，见 CLAUDE.md「本地联调统一认证」）。注意 `wrangler dev` 会把请求 Host/Origin 重写成生产域名——按 Host 判断环境必失败，用环境变量开关。

**本地跑不了真实链路时**：typesafe 对 CN 出口 451，jev 相关脚本必须挂代理；`INTERNAI_API_KEY` 失效时直接走线上实测（游客每日 3 次免费额度够用）。

## 常用命令

```bash
npm run check          # typecheck + csp:check + inj:test + seed:test（部署前一条命令全过）
npm run typecheck      # tsc --noEmit
npm run csp:hash       # 打印当前 HTML 内联脚本哈希（改完 HTML 里的 <script> 用）
npm run inj:test       # 注入防护 + 评分数学回归（两发合并 / 定调取整 / 褒扬过滤 / 证据耦合）
npm run db:migrate     # 本地 D1 迁移；db:migrate:remote 为生产
npm run deploy         # 部署（自动维护 writing.yuer6327.top/* 路由）
```

真实调用冒烟（不进 CI，会烧 token）：

```bash
HTTPS_PROXY=http://127.0.0.1:10808 node scripts/typesafe-smoke.mjs   # jev 契约冒烟（CN 出口需代理）
node scripts/v02-chain-live.mjs 3                                      # 新链四阶段本地复现（需有效 INTERNAI_API_KEY）
```

## 平台 API 速览（挂 `/api`，认证靠 Cookie）

| 端点 | 说明 |
|---|---|
| `GET /auth/me` | 会话 + 额度 + `platform`（默认车道 / 免费车道名 / 游客可用车道）；恒 200 |
| `GET/POST /essays` | 作文列表（注册用户首访惰性预置示例；游客不预置）/ 新建（篇数上限见 `quota_config`） |
| `POST /essays/:id/drafts` | 建稿（每篇稿数上限见 `quota_config`）；`PUT/DELETE /drafts/:id` |
| `POST /drafts/:id/review` | 提交批改，**返回 `202 {job_id, started_at}`**；请求体 `model_id`：`free`/目录短名/`byok`，缺省取平台默认车道；游客仅 `platform.guest_lanes` 内的车道 |
| `GET /review-jobs/:id` | 轮询批改任务：`{status, started_at, elapsed_ms, essay_id, draft_id, stage, body, error}`；`complete` 时 `body` 是完整批改响应 |
| `POST /essays/:id/polish` | 精修（fragment）/全文润色（full），需登录 |
| `POST /ocr` | 手写识别：`mode='vlm'`（需登录）/'baidu'（游客次数见 `quota_config`） |
| `/prompts` `/settings` | 提示词模板（按题型 genre 独立）/ BYOK 配置 |
| `/billing/*` | 余额/兑换/用量（管理入口统一在 `/admin` 与统一认证后台） |
| `/admin/*` | 管理后台（服务端 `role==='admin'` 硬校验）：模型/车道/默认模型/免费模型/免费额度/审计 |

## 扩展指南

- **新增题型（genre）**：`src/utils/prompts.ts` 注册 `GENRES` + `DEFAULT_PROMPTS[genre]` → 前端下拉加 option。注意 `validate.ts` 分项区间目前按 8/8/4 硬编码，新分制需参数化。
- **新增模型车道**：在 `/admin` 页可视化新增（写入 billing `custom_services`），或改 billing 仓库 `catalog.ts`（price/thinkingBudget/maxOutputFactor/budgetMs/protocol 等全部单源），本仓库零改动；`DISABLED_SERVICES` 仍可强制停用。
- **调整评分链**：`review-job.ts` 的 `useNewChain` 判定是灰度开关；改提示词必须保 `GRADER_HEADER` 逐字节稳定（`prompts.ts`，共享前缀 2094 字符），差异契约只放 `DATA_BOUNDARY` 之后，否则上游前缀缓存全灭。
- **游客/登录额度调整**：`/admin` 页「免费额度」可视化修改（`system_settings.quota_config`，60s isolate 缓存），含标签组档位；代码里的 `DEFAULT_QUOTA_CONFIG` 只是缺行时的回落值，不要再把数字硬编码回 `src/utils/quota.ts`。

## 部署

已上线 https://writing.yuer6327.top/ 。推送到 `main` 即自动：GitHub Actions 执行类型检查 → 远程迁移 → 部署（需 `CLOUDFLARE_API_TOKEN` secret）。本地手动三连：`npm run check && npm run db:migrate:remote && npm run deploy`。

**部署顺序**：迁移先于 deploy（`review_jobs` 表不存在时批改会 500，且付费 hold 已先扣）。billing 与 writing 的部署顺序是 **billing 先**（模型库单源 + hold TTL，writing 依赖它）。

DNS 由 [dns-guard](D:\fuwari-cf\dns-guard) 统一守护（灰云 CNAME → 优选候选，故障自动切换）；secrets 走 `wrangler secret put`（ENCRYPTION_KEY / INTERNAI_API_KEY / JEV_API_KEY / AGNES_API_KEY / BAIDU_OCR_AK / BAIDU_OCR_SK）。

## 许可证

[PolyForm Strict 1.0.0](./LICENSE) © 2026 Yuer6327——可以阅读、学习、在非商业场景使用，但**不允许分发副本、不允许修改或基于本作品创作新作品**；任何部署请保留本署名。需要其他授权请联系作者。

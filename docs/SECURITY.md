# SECURITY.md — 攻防对抗审计报告（2026-10-30/31）

> **2026-11-07 更新**：内部令牌已拆分为 per-caller（`WRITING_INTERNAL_TOKEN` / `AUTH_INTERNAL_TOKEN` / `AUTH_VALIDATE_TOKEN`，旧共享 `INTERNAL_TOKEN` 退役），本文以下涉及共享 `INTERNAL_TOKEN` 的段落为历史记录，现行口径以各仓源码与 `docs/billing-handoff.md` §3.7 为准。

> 本轮以攻击者视角对 **english-writing-assistant** 与 **Yuer6327-billing** 做了全面攻防演练：
> 全程在本地 wrangler dev + 本地 D1 + 本地 mock AI 上进行，**零真实上游调用**
> （Agnes / DeepSeek / 百度 OCR 的密钥全部替换为占位符，演练后已还原）。
> 攻击套件保留在仓库中，可随时复跑作为安全回归：
>
> ```bash
> node scripts/security/mock-ai.mjs &                 # 本地 mock AI（:9101）
> node scripts/security/attack-writing.mjs            # writing 全套件（:8788）
> node scripts/security/attack-billing.mjs            # billing 资金套件（:8789）
> ```
>
> 最终结果：**writing 37 PASS / 0 FAIL · billing 23 PASS / 0 FAIL**

---

## 一、攻击面与守住的部分（无需修改）

| 攻击面 | 攻击方式 | 结果 |
|---|---|---|
| 横向越权 | 双账号互访 essay/draft/review/images/polish | 全部 404/403，数据未破坏 |
| 游客访问登录专属能力 | polish/prompts/settings/billing/redeem | 401/403 正确分流 |
| 伪造会话 | 猜测/伪造 `s` cookie | 回落游客态，不 500 |
| admin 越权 | 普通用户打 admin 接口 | 403（role 来自统一认证） |
| 非法路径参数 | NaN/负数/超大/小数/十六进制/科学计数 | 全部 4xx，无 5xx |
| SQL 注入 | UNION/条件探针走路径与表单 | 参数化挡下，无 5xx |
| 存储型 XSS | 标题/题目/稿件注入 HTML | 服务端原样存储 + 前端全部 `escapeHtml` + CSP（无 `unsafe-inline` 脚本）双保险（渲染路径逐个核对过） |
| AI 输出投毒 | mock 返回 HTML/越界分/50 条超长 issue | `sanitizeReview` 钳制 8/8/4、总分≤20（注入命中 ≤7/≤7/≤3=17）、问题条数安全阀 50、长度截断（**v0.2 口径**；2026-10 本轮实测时为 9/9/4、≤22、10 条） |
| 提示词注入 | 自定义提示词缺 `{essay}`、作文内嵌 `{essay}` 字面量 | 保存 400；`fillTemplate` 单遍替换不展开 |
| BYOK 密钥泄漏 | status/billing/me 响应找明文 Key | 均不回吐；上游报错也只给分类文案 |
| BYOK 端点滥用 | file:// / 带凭据 / 非 https / 超长 | 全部 400 |
| CORS / CSRF | 任意 Origin 反射、跨源写 | 不发 ACAO；写请求 403 |
| 兑换码 | 重放、跨用户、爆破 30 次 | 单次核销；409；无 5xx |
| 游客同稿并发批改 | 双并发 review | 恰好一次（唯一索引/NOT EXISTS/并发锁） |
| 游客并发建稿 | ×5 并发 | ≤3 稿、版本唯一 |
| 会员日额度 | 11 连批 | 第 11 次 409 |

## 二、本轮发现并已修复的漏洞

### F1【严重·资金】billing `release()` 无认领守卫 → 并发双重退款
- **实测**：12 笔 hold 并发 settle×2 + release×2，受击用户余额**凭空增加**（12 笔净额全为正）。
- **根因**：`release` 先 SELECT 看状态再无条件 `UPDATE status='released'` + 退款；两个并发 release（或 release 与 settle/cron 交错）都读到 `active`、各自退一次。
- **修复**（Yuer6327-billing/src/wallet.ts）：release 改为先认领 `UPDATE holds SET status='released' WHERE id=? AND status='active' RETURNING frozen`，没抢到的一律走幂等语义零退款；退款 batch 失败时把 hold 还原回 `active` 交给 cron 兜底。

### F2【中·健壮】billing 数值入口不设防
- 负数/NaN/Infinity/1e15 的 `estInputTokens / maxOutputTokens / calls` 直接进定价与 SQL。
- **修复**：`/internal/hold` 边界校验（负数与非有限值 400）；`estimateHoldCost` / `actualCostMicro` / wallet `calls` 全部钳制（token≤1e6、calls≤100、非有限→默认/0），上游 usage 异常值无法炸 SQL 或算出 NaN 账目。

### F3【中·滥用】游客建作文/OCR 无 IP 级兜底
- 清 cookie 即新身份，`guest:ip` 计数原来只挂在批改上；实测同一 IP 轮换 cookie 连建 20 篇（每篇可带 3×400KB 图片），可无限消耗 D1 存储与百度 OCR 免费额度。
- **修复**（writing）：建作文、OCR 均挂 `guestIpLimitHit`（15 次/日、10 次/日），与批改同口径。

### F4【中·限流绕过】`clientIp()` 回落 X-Forwarded-For 首跳
- XFF 首跳是客户端可伪造的头；一旦被采信，`guest:ip` 限流按假 IP 分桶，轮换即失效。
- **修复**（writing/src/utils/rate-limit.ts）：只信 Cloudflare 注入的 `CF-Connecting-IP`（边缘会覆盖客户端伪造值）；取不到统一落 `unknown` 单桶。

### F5【中·TOCTOU】游客并发建作文可超每日 1 篇
- 门禁「先 count 后 insert」无互斥；同一游客 cookie 并发 3 请求实测建出 3 篇。
- **修复**（writing/src/routes/essays.ts）：插入后回收——查今日名下全部作文，只保留 id 最小的一篇，其余由各自请求自删并回 403（确定性收敛，无二次竞态）。

### F6【低·信息泄漏】上游原始报文透传
- `ocr.ts` 的 `details: lastErr.slice(0,300)`、`aiConfigFail` 的 `details: err.message` 会把内部/上游报文（可能含端点、路径线索）回给前端。
- **修复**：响应只留分类文案，原文仅进日志（与 ocr.ts 既有的「不透传上游报文」原则对齐）。

### F7【低·输入面】data URL MIME 收紧
- 旧校验接受 `data:image/svg+xml`。SVG 内可携带脚本（`<img>` 引用虽不执行，仍属可少收的输入面）。
- **修复**：`validImages` / OCR `parseDataUrl` 均改为位图白名单（png/jpeg/webp/gif/bmp/heic/heif/avif）。

### F8【低·计费精度】免费档中文 token 低估 → 系统性少冻结
- `chars/3` 对中文低估约 2 倍（DeepSeek 中文 ≈0.6 token/字），结算走「补扣」让余额变负，平台默默吃亏。
- **修复**（writing/src/utils/limits.ts）：新增 `estimateTextTokens`（CJK 0.6 token/字 + 其他 0.25/字符），批改/润色/OCR 三处统一换用；高估部分 settle 自动退差。

### F9【基础设施·本地联调】dev registry 不可靠的回退
- Windows 下 wrangler 多 worker dev registry 偶发 `Network connection lost`。
- **修复**：新增两个**仅本地生效**（生产绝不配置，`ENABLE_DEV_SESSION=1` 同款门禁）的变量：
  - `DEV_AGNES_BASE_URL`：Agnes 车道 AI 指向本地 mock（`agnesBaseUrls(env)`，须 `ENABLE_DEV_SESSION=1`）；
  - `DEV_INTERNAI_BASE_URL`：免费通道（InternAI）AI 指向本地 mock（`internaiBaseUrl`，同一门禁）；
  - `DEV_BILLING_URL`：billing 客户端改走 HTTP 直连，绕开 dev registry。

## 三、测试自身的教训（已固化进套件）

1. **不带 cookie 的并发请求各自是新游客**——「同游客并发」必须先领 cookie 再并发（B3 踩过）。
2. **mock 模式文件跨轮残留**——套件启动时强制复位 `mock-mode.json`（byok 组的 401 模式污染过 quota 组）。
3. **内存限流桶跨轮残留**——每轮套件用随机 `CF-Connecting-IP` 隔离 IP 桶；AI 调用间 3.5s 节流避免撞 18 RPM。
4. **账本口径**——hold 的冻结扣款行 `ref_id` 为 NULL，按 ref_id 聚合净额会漏掉扣款；资金不变量应查「每笔 hold 的 refund 行 ≤1」。

## 四、遗留风险与上线检查清单

| 项 | 状态 | 说明 |
|---|---|---|
| `INTERNAL_TOKEN` 生产必须配置 | ⚠️ 需人工确认 | billing `/internal/*` `/admin/*` 与 essay→billing 调用共享口令；本地未配置属预期 |
| billing 无公网入口 | ✅ 已确认 | `workers_dev = false` + `preview_urls = false` + 无 routes；部署后可 `curl https://<workers.dev>/health` 应 4xx |
| `/api/auth/dev-session` | ✅ 双门禁 | `ENABLE_DEV_SESSION=1` + AUTH_DB 存在测试会话行；生产两条件均不满足。仍建议部署后抽查 404 |
| 限流计数在内存（多 isolate 各一份） | 已知取舍 | AUDIT P1-7（落 D1）仍未做；本轮修复不依赖它 |
| `takeoverGuestData` | 安全 | 游客 id 为 128-bit 随机，不可枚举 |
| BYOK baseUrl 允许 loopback http | 安全 | Workers 运行时无 loopback 网络可打；仅本地联调用 |

## 五、本轮不改动但值得后续做的（接 AUDIT.md）

- P1-7：限流计数落 D1（多 isolate 下内存桶是近似保护）。
- P2-5：统一 429 语义（`code` + `retry_after`），前端可倒计时。
- billing `redeem`：核销（guarded UPDATE）与入账（credit+order）分两批，中间崩溃会「码烧了钱没到」；可合并进一个 batch（先 claim 后，同批写入）。
- `expireHolds` 认领与退款 batch 之间崩溃会留下「expired 未退款」的 hold；可加对账查询兜底。

---

## 六、第 2-7 轮子代理攻防循环（2026-10-31，收敛记录）

按「每轮修改后由独立 subagent 审计/攻击，直到无子代理能挖出漏洞」的流程又跑了六轮，发现数逐轮收敛：**13 → 4 → 3 → 2 → 1 → 0**。

| 轮次 | 角色 | 发现 | 修复 |
|---|---|---|---|
| R1（2 名独立审计员） | writing 权限视角 + billing 资金视角 | P1×5（admin 资金操作无 operator 溯源、settle 崩溃窗口资金卡死、debit 非原子、浮点资金、internal fail-open）+ P2×8 + P3×10+ | 全部修复（billing 28942fb / writing 874ff9d）：fail-closed、operator 列（0005 迁移）、对账 cron、幂等如实返回、金额钳制、redeem 孤儿码对账、恒时比较、写路径限流、SRI、会话解析 last-wins、DEV 双门禁、CJK token 估算 |
| R2（对抗验证员） | 逐项攻击 15 项修复 | 14/15 成立；4 P2（chunked 绕过 body 闸门、billing LIMIT 负数直穿、写限流覆盖缺口、cron 用例空断言） | 修复（45341db / cb5696c） |
| R3（终局狩猎员） | HTTP 语义/类型混淆/资源边界等 14 角度 | 3 P3（类型混淆 500、prompts/settings 限流缺口、≥100 稿 D1 bind 悬崖） | 修复（586cfbc） |
| R4（收敛判定员） | R3 修复验证 + 自由狩猎 | 2 P3（null body 500、GENRES 原型键混淆持久自伤） | 修复（4ccfea4） |
| R5（收敛终判） | R4 验证 + 存量数据/SPA 竞态 | billing null body 漏网（11 处）+ getEffectivePrompt 存量原型键 + swup stale-init | 修复（5a9f97d / 304f0e9） |
| R6（终判） | R5 验证 + 全域抽查 | 3 P3（settle null body 漏网、byok/tags 错型、swup 窄竞态） | 修复（d9ae016 / 8b11714） |
| R7（最终确认） | R6 验证 + 双套件 + 5 攻击面复测 | **无新发现** | —（判「收敛成立，可以上线」） |

权限体系独立评审结论（R2 并行的架构评审）：**「基本达标，可以上线，但有条件」**——条件为 INTERNAL_TOKEN 生产配置（✅ 已配两 Worker 并实测确认存在）、账实漂移告警出网（✅ ALERT_WEBHOOK 已实现）、admin 2FA（auth 平台侧人工确认项）、billing 无公网入口实测（✅ workers_dev=false + preview_urls=false）。评审列出的路线图项：管理面/业务面双令牌拆分（G1，一周内）、免费车道 polish/ocr 计次（G6）、AUTH_DB 绑定改会话验证接口（G5，中期）。

### 运行套件

```bash
node scripts/security/mock-ai.mjs &        # 本地 mock AI（:9101）
node scripts/security/attack-writing.mjs   # writing 37 用例（:8788）
node scripts/security/attack-billing.mjs   # billing 23 用例（:8789，需 --test-scheduled 启动 cron 用例）
```
### 生产上线记录（2026-10-31）

- 两仓库 push → CI 绿（自动远程迁移 + 部署），部署顺序 billing → writing。
- 生产探针：`/api/health` ok；游客态配额按北京日正确；chunked 大请求被边缘归一化后仍被业务 400 拒；`dev-session` 生产 404；`yuer-billing.<subdomain>.workers.dev` 不可达（公网入口关闭实测）；生产两 Worker `INTERNAL_TOKEN` 已配置（`wrangler secret list` 确认）。
- 已知边缘行为：生产静态页 `X-Frame-Options: SAMEORIGIN` 来自 zone 级边缘注入（Worker 层已强制 DENY，被边缘覆盖；SAMEORIGIN 同样阻断第三方嵌入，属可接受取值，如需 DENY 须在 Cloudflare Zone Transform Rule 调整）。
- 用户侧待办：auth 平台 admin 账号开启 2FA + 短会话（评审 G4，无法从代码侧核实）；可选配 `ALERT_WEBHOOK` secret 让资金对账告警推到手机。

## 七、第 8 轮攻防（2026-11-06，LongCat 接入后全量复扫 + 修复）

4 路进攻 subagent（跨服务信任边界 / billing 资金业务 / 应用面含注入纵深 / 新增改动回归）+ 双仓回归套件。修复明细：

**billing（资金安全）**
- [P1] 对账毒丸：无钱包行的 broken hold 使 reconcile 整体崩溃静默失效 → ensureWallet + COALESCE + 单行容错（失败计 alert）。
- [P2] settle/release 退款 batch 缺 NOT EXISTS 守卫 × cron 补退 = 双退款竞态（实测复现余额凭空 +frozen）→ 与 expireHolds 同款守卫。
- [P2] gift 日限 check-then-act 可并发打穿（实测 8 并发铸 150 credit）→ 守卫内联进资金 batch（原子）；/admin/recharge、/admin/balance/set、/admin/codes 全部强制 operator（此前账本可匿名入账，且 auth 扣减功能因缺 operator 实际坏损）。
- [P2] 兑换码单批面值总额无上限（200×100万）→ 钉 1000 credit/批 + operator。
- [P3] HOLD_TTL 5min == relay/longcat budgetMs 300s → 迟到 settle 白嫖 → TTL 提到 10min（**v0.2 2026-12-04 再放宽到 40min**：各阶段独立预算后批改链最坏 ~32min，`HOLD_TTL` 必须 ≥ 链最坏时长，否则 Workflow 迟到 settle 时 hold 已过期、按 0 计费 = 白嫖；见跨仓 `Yuer6327-billing/src/wallet.ts: HOLD_TTL_MS = 40 * 60 * 1000`）；webhook 口令不再回退 INTERNAL_TOKEN；孤儿补入加幂等守卫；hold 数值入参必须 number 类型；actualCostMicro 改 ceil（对齐"成本向上取整"口径）；settle/release 支持可选 userId 归属校验（essay 侧已传）；BYOK baseUrl 校验下沉 byok.set；0006 迁移为 llm:longcat 种 50/日保险丝。

**writing（应用面）**
- [P1] 题目通道只有规则层：topic 进全部评分通道但语义检测/盲评/证据耦合均不覆盖 → 正文与题目语义检测并行；B 版本题目按合并 span redact；topic 语义命中 → 强制硬化（≤8/≤8/≤3）。
- [P2] SSE 客户端断开不取消上游（断连白烧 ~6 次调用/次）→ c.req.raw.signal 经 AICallOpts.signal 桥接全部 AI fetch（批改/润色/OCR）。**（v0.2 2026-12-04 已变）**：批改迁 Cloudflare Workflows，`POST /api/review-jobs` 返回 **202**、前端轮询 `GET /api/review-jobs/:id`；Workflow 内执行，客户端断开**不影响**上游（job 行是权威状态，`REVIEW_JOB_STALE_MS=40min` 的 cron/懒清扫兜底，"可离开、结果自动保存"成为真语义）。signal 桥接如今只覆盖仍在请求内的**润色/OCR**；批改侧不再注入 abort signal（`review-job.ts:251-253`）
- [P2] `<topic>/<essay>` 数据区可被正文闭合逃逸 → neutralizeDataClosers 主链路统一中和。
- [P2] 题图抽取 fail-open 后图内指令直达评分模型 → failed 时升级硬化（降级设防）。
- [P3] 流式 usage 丢缓存拆分 → deepseek/relay 系统性多扣费（N=1 违约）→ 流式/非流式共用 parseUsage（hit/miss 双形状）；全文/片段润色改流式 + catalog 预算（75s 死线掐死 LongCat 思考）；noRetry 车道真正被 ai.ts 消费；HARDCODED_LANES 原型链（constructor）改 Object.hasOwn；getCatalog 形状校验防毒缓存；laneFromBody 对显式目录车道在 billing 抖动/停用时显式报错（不再静默降级扣免费次数）；evidence 重叠判定遍历全部命中位；规则窗口换行归一扫描；stripInvisible 补 VS 补充区/1D173/1BCA0；essays 图片 base64 字符集校验；admin limit 下限钳制；escapeHtml 补 '；takeover 迁移 user_flags（F3 标记不丢失）。

**auth**：gift/setBalance/createCodes 传 operator（actor.id），修复后台扣减功能坏损。

**接受风险（记录不修，路线图）**：共享 INTERNAL_TOKEN = 全站 BYOK 明文密钥单点（结构性，缓解方向 = 密钥不出 billing / per-caller 令牌）；游客 wg cookie 客户端自选（128-bit 熵 + guest:ip 日限兜底）；dev-session 常量测试令牌（双门禁 + 生产 404）；限流 per-isolate（Free plan 无 DO/WAF 配置，靠 CF 平台层）。

**套件适配**：attack-billing.mjs 补 operator + cron 端点改 `/cdn-cgi/local/scheduled`（wrangler 4.x）。回归：billing 23/23 PASS；writing 37 用例重跑见下。

## 八、v0.2 架构变更（2026-12-04，安全相关）

本节只记与安全/计费边界相关的 v0.2 变化；注入防线的分层与残余风险以 [`docs/INJECTION.md`](./INJECTION.md) 为准。

| 项 | v0.2 变化 | 安全语义 / 理由 |
|---|---|---|
| 批改执行模型 | SSE 心跳保活 → **Cloudflare Workflows** 三步（prepare / ai-chain / persist）；`POST /api/review-jobs` 返回 **202**，前端轮询 `GET /api/review-jobs/:id` | 客户端断开**不再影响**上游（"可离开，结果自动保存"）；job 行是权威状态；`REVIEW_JOB_STALE_MS=40min` 的 cron + GET 懒清扫兜底；`persist` 独立成步保证不重复 INSERT（`review-job.ts:5-16`、`workflows/review.ts`） |
| 预清洗主路径 | agnes 第二意见 → **TypeSafe Jev 判定引擎**（`preclean.ts: preCleanChannelJev`），agnes 降级 | jev 只返回概率 → 「分段编号 + 逐段 `noul`」+ `validateVerbatimSpans` 逐字校验；待检正文放 `state` 不放 `instructions`/`criteria`；451 出口封锁 isolate 熔断；失败链 jev→agnes→fail-open，绝不拒评（`typesafe.ts:19-27/100/250`） |
| 评分链 | 3 次独立采样 → 默认模板「三发评价 → 两发异质评分 → 差>2 仲裁 + jev 定调」；自定义模板保留 3 采样 | **注入语义未变**：`enforceEvidenceCoupling` 仍作用于两发评分与仲裁；`harden` 时聚合取 **min** + 分项硬顶 `7/7/3=17`；shadow B 裁决 `shouldDeliverShadowB` 仍为 `delta≥2`（封顶前原始分比较） |
| 褒扬过滤 | `prompts.ts: stripPraiseFromProblems` 服务端丢弃褒扬条目（含评价 summary） | **非安全边界、是评分质量措施**：提示词禁令在 flash 级模型上无效（先扬后抑先验），褒扬混入评价会抬高定分；丢弃不影响证据耦合/硬顶 |
| 超时与天花板 | `PHASE_BUDGET_MS` 各阶段独立预算 + `CHAIN_CEILING_MS=30min`；`AI_TIMEOUT_MS` 240s / `STREAM_IDLE_TIMEOUT_MS` 180s / `AI_TOTAL_BUDGET_MS` 300s | 旧「路由入口起算共享 deadline」会自掐慢模型；连带 5 处同步放宽：Workflow `ai-chain` step **32min**、`REVIEW_JOB_STALE_MS` **40min**、前端轮询 **40min**、`LOCK_TTL_MS` **40min**、billing `HOLD_TTL_MS` **40min**（跨仓）。`HOLD_TTL` 必须 ≥ 链最坏时长，否则迟到 settle 按 0 计费 = 白嫖 |
| 分制 | **未变** | 常态 `8/8/4=20`、注入命中 `7/7/3=17`；`validate.ts: SUBSCORE_CAPS` / `INJECTION_SCORE_CAPS` |
| LongCat | **2026-12-03 下线** | billing catalog 按 `LONGCAT_SUNSET_DAY='2026-12-03'`（北京日）日切停用：catalog 下发 `enabled:false`，hold/config 返回 409（`Yuer6327-billing/src/catalog.ts:319`）。注入防线不依赖 LongCat |
| 任务阶段列 | `migrations/0016_review_jobs_stage.sql` 新增 `stage` | **纯观测字段**：不参与状态机/并发锁/settle/对账，写失败不阻塞批改（前端"评分员小人"动画信号源） |

# ADMIN-CONFIG.md — 运行时服务商 / 模型 / 免费额度配置

> 生成：2026-11-27。目标：管理员在 `/admin` 页面可视化调整「默认模型、免费模型、车道启停、
> 免费额度（含 billing 标签组档位）」，**不改代码、不重新部署**。
>
> 涉及两个仓库：
> - `Yuer6327-billing`（模型库单源；新增运行时覆盖表 + 自定义服务表 + 管理端点）
> - `english-writing-assistant`（免费额度单源；新增配置表 + `/api/admin/*` + 管理页 UI）
>
> 本文件是实现的**唯一契约**。任何一方偏离以下字段名/语义，视为 bug。

---

## 0. 不可违反的既有约束（来自 CLAUDE.md / AUDIT.md）

| 约束 | 说明 |
|---|---|
| 模型库单源 = billing catalog | writing 不得自建服务商表；新增服务商只写 billing |
| 免费档调 `billing.hold` 必须带 `skipQuota: true` | billing 侧 `skipQuota && !service.price` 才走免费直通 |
| **免费模型必须是 `price === null`** | 否则游客/免费通道批改会走付费冻结（静默扣钱）。保存时服务端强校验 |
| 批改次数归 writing（`quota_events`） | billing 只管钱；本次不把次数逻辑挪回 billing |
| 入参校验必须前置于 `billing.hold` | 避免 400 早退留下未释放冻结额度 |
| `/api/auth/me` 恒 200 | 用 `logged_in` 区分；新增字段只增不改 |
| 游客受限能力返 403 `code=login_required` | 前端弹登录引导，不整页跳转 |
| `run_worker_first = true` 不能关 | 安全头依赖它 |
| 改 HTML 内联脚本 → `npm run csp:hash` | 本次不新增内联脚本，理论上无需改哈希，但必须跑 `npm run csp:check` 确认 |
| 前端版本参数卫生 | 改动任一 `public/js/*.js` → 其 `?v=` 与所有 import 说明符同步 bump |

### 0.1 部署顺序（2026-11-27 定稿）

1. **先迁移，后部署**（推荐）：billing 先跑 `0009_runtime_catalog.sql`，writing 先跑 `0007_admin_config.sql` 与 `0008_guest_longcat_quota.sql`，再分别部署两个 Worker。
2. 反序也安全：billing `catalog-store.ts` 对三张运行时表逐表容错（表不存在按空表 → 回落代码内置目录）。
   writing `getQuotaConfig` 对缺表按默认额度回落；只有 `/api/admin` 的保存操作需要 0007 已就绪。
3. 无新增 secret：billing 侧沿用 `WRITING_INTERNAL_TOKEN`；管理身份由 writing 的 auth 会话判定。
4. 本地迁移可重放：`npm run db:migrate` 执行两次不报错（`CREATE TABLE IF NOT EXISTS` + `INSERT OR IGNORE`）。

---

## 1. 数据模型

### 1.1 billing：`migrations/0009_runtime_catalog.sql`

```sql
-- 内置服务的运行时覆盖（code 里的 SERVICES 仍是默认值；本表只存「被改过」的字段）
CREATE TABLE IF NOT EXISTS service_config (
  service_id   TEXT PRIMARY KEY,
  enabled      INTEGER,          -- NULL = 跟随代码默认；0/1 = 强制
  display_name TEXT,             -- NULL = 跟随代码
  hint         TEXT,
  tier         TEXT,             -- NULL | 'free' | 'free-quota' | 'paid'
  sort_order   INTEGER,
  guest_allowed INTEGER,         -- NULL = 跟随代码；0/1 = 游客是否可用该车道
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 运行时新增的服务商/模型（内置表里没有的）
CREATE TABLE IF NOT EXISTS custom_services (
  id                    TEXT PRIMARY KEY,       -- 'llm:<slug>'
  lane                  TEXT NOT NULL UNIQUE,   -- 对外车道短名（不可为 'free'/'byok'）
  provider              TEXT NOT NULL,
  tier                  TEXT NOT NULL,          -- 'free' | 'free-quota' | 'paid'
  enabled               INTEGER NOT NULL DEFAULT 1,
  display_name          TEXT NOT NULL,
  hint                  TEXT,
  base_url              TEXT NOT NULL,
  upstream_model        TEXT NOT NULL,
  encrypted_key         TEXT,                   -- AES-GCM（billing ENCRYPTION_KEY）；空 = 无 Key
  vision                INTEGER NOT NULL DEFAULT 0,
  json_mode             INTEGER NOT NULL DEFAULT 1,
  stream_only           INTEGER NOT NULL DEFAULT 0,
  no_retry              INTEGER NOT NULL DEFAULT 0,
  max_output_factor     INTEGER NOT NULL DEFAULT 1,
  max_output_min        INTEGER,
  budget_ms             INTEGER,
  thinking_budget       INTEGER,
  reasoning_effort      TEXT,                   -- low/high/xhigh/max
  image_token_estimate  INTEGER,
  guest_allowed         INTEGER NOT NULL DEFAULT 0,
  sort_order            INTEGER NOT NULL DEFAULT 1000,
  price_hit_per1k       INTEGER,                -- 微积分/1k；三档全空 = 免费
  price_miss_per1k      INTEGER,
  price_output_per1k    INTEGER,
  created_at            TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at            TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 平台级开关
CREATE TABLE IF NOT EXISTS platform_settings (
  key        TEXT PRIMARY KEY,   -- 'default_lane' | 'free_service_id' | 'paid_default_lane'
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 管理操作审计（配置面可发放免费容量，必须可溯源）
CREATE TABLE IF NOT EXISTS catalog_audit (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  actor      TEXT NOT NULL,        -- 管理员 userId（由 writing 注入）
  actor_name TEXT,
  action     TEXT NOT NULL,        -- service.update / service.create / service.delete / defaults.update
  target     TEXT,
  before     TEXT,
  after      TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO platform_settings (key, value) VALUES ('default_lane', 'free');
INSERT OR IGNORE INTO platform_settings (key, value) VALUES ('free_service_id', 'llm:internai-flash');
```

### 1.1.1 billing：`migrations/0010_paid_default_lane.sql`（2026-12-05）

新增一个平台设置项（幂等，仅一行 INSERT）：

```sql
INSERT OR IGNORE INTO platform_settings (key, value) VALUES ('paid_default_lane', 'kimi');
```

**语义**：余额大于 0 的登录用户，在**没有显式选择模型**时，默认走这条车道（当前 = `kimi`）。
它**不替代** `default_lane`：余额为 0 / 查不到余额 / 游客 / 已配置 BYOK 的用户仍按原规则
（`default_lane`，当前 `free`）。值为空串 = 关闭该规则（所有人按 `default_lane`）。

**为什么独立成项而不是直接把 `default_lane` 设成 kimi**：`default_lane` 是全局单值，设成付费车道会让
余额为 0 的用户与已配 BYOK 的用户也被推去付费车道（前者必然 402，后者违背「自带 Key 不计次」）。
`paid_default_lane` 只在「有余额」这个条件下生效，两类用户都不受影响。

**读时复核**（billing `catalog-store.ts`）：值必须是某条 `enabled` 且 effective lane 非空的付费车道，
否则回落空串（不下发）。管理员停用/删除该车道后不会留下悬空值。

**writing 侧生效点**（三处，缺一不可）：
1. 服务端 `laneFromBody`：**仅当 `model_id` 缺省**时走 `defaultReviewLane()`（登录 + 未配 BYOK +
   余额>0 + `paid_default_lane` 有效 → 该车道；否则原 `defaultLane()`）。显式传 `model_id` 一律尊重用户选择。
2. `/api/auth/me` 的 `platform` 增 `paid_default_lane`（经 `/internal/catalog` 的 `defaults` 下发；
   旧 billing 不下发该字段时回落空串）。
3. 前端 `essay.js` 的 `defaultLane()`：未记忆选择时按同一规则选中，保证下拉框显示与服务端实际一致。

**余额口径**：服务端用 `billing.wallet()` 实时查（hold 冻结后的可用余额，权威）；前端用
`/api/billing/me` 的 `balance`（45s 读缓存，展示级）。两边短暂不一致由 billing `hold` 的
402 兜底——前端对「默认解析出的付费车道」402 时自动改用免费通道重试并提示；
**用户显式选择的付费车道 402 仍然报错**，绝不静默换道。

**OCR 不受影响**：拍照 OCR（`routes/ocr.ts`）继续用 `defaultLane()`，恒走免费通道，不计费。

### 1.1.2 Kimi 条目与 temperature 约束（2026-12-05）

`llm:kimi-k3.1-pro`（lane `kimi`，provider `internai`，tier `paid`）：

| 项 | 值 | 依据 |
|---|---|---|
| 上游模型 | `kimi-k3.1-pro` | InternAI `/v1/models` 实测存在，status active，1M 上下文 |
| vision / jsonMode | true / true | 元数据含 image（url/base64）；`response_format` json_object 实测 200 |
| reasoningEffort | `low` | 主调用开思考 low；常规调用由 writing 显式关思考 |
| maxOutputFactor / min | 2 / 8192 | 同 InternAI 免费档（reasoning 计入 completion） |
| budgetMs | 600000 | 同 InternAI 免费档 |
| imageTokenEstimate | 1024 | 与其它车道同口径 |
| guestAllowed | false | 付费车道不开游客（服务端强校验） |
| price（微积分/1k） | hit 0.65 / miss 6.5 / out 34 | 官方价 ¥13 / ¥68 / ¥1.30 每百万 × 0.05（¥0.65 / ¥3.40 / ¥0.065 每百万） |

**价格单位换算**：1 元/M = 10 微积分/1k。官方「缓存写入 5min ¥13 / 1h ¥26」billing 没有对应档位，
缓存写入按未命中价计（settle 的口径是「未命中 = 输入总量 − 命中」）。

**内置服务的 price 允许小数**：`llm:kimi-k3.1-pro` 的 0.65 / 6.5 是小数，而 `isCompletePositivePrice`
（付费档门槛）历史上要求正整数——管理员在 `/admin` 保存任何 Kimi 字段都会触发该校验。
2026-12-05 起该校验放宽为「正有限数」，`parsePrice` 同步允许小数（自定义服务同样受益）。
结算/预扣本来就是按小数算（`Math.ceil` 到微积分），无精度损失。

**temperature 约束（关键）**：上游对 `kimi-k3.1-pro` 只接受 `temperature` ∈ {0, 0.6, 1}，
其余值一律 400（`` `temperature` only N is allowed for this model ``）。该白名单**与思考开关无关**
（思考开 / 关 / 不传三种情况下合法集合相同）。writing 侧 v0.2 评分链用了 0.1 / 0.2 / 0.3 / 0.6，
OCR 用 0.1、精修润色用 0.4——除 0.6 外全部会被拒。

解决：catalog 条目下发 `fixedTemperature: 0.6`（新增可选字段），writing 的 `callAI` /
`callAIStreaming` 在该字段存在时**用它覆盖请求里的 temperature**（所有调用点统一 0.6）。
不配该字段的模型行为完全不变（免费通道仍是 0.2 / 0.6 异质两档）。

**已知取舍**：Kimi 上严格档与宽厚档同为 0.6，两发异质性改由提示词（`SCORE_STRICT_NOTE` /
`SCORE_LENIENT_NOTE`）承担。是否仍能触发仲裁（差异 >2）需要上线后实测——若分差被压到 0-1，
第三位小人（仲裁）会成摆设，届时再议。

### 1.2 writing：`migrations/0007_admin_config.sql`

```sql
CREATE TABLE IF NOT EXISTS system_settings (
  key        TEXT PRIMARY KEY,          -- 'quota_config'
  value      TEXT NOT NULL,             -- JSON
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS admin_audit (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  actor      TEXT NOT NULL,
  actor_name TEXT,
  action     TEXT NOT NULL,             -- quota.update
  target     TEXT,
  before     TEXT,
  after      TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
```

`system_settings['quota_config']` 的 JSON 形状（缺字段回落代码默认）：

```json
{
  "guest":  { "reviews": 3, "essays": 1, "drafts": 3, "ocr": 3, "longcat": 1,
              "ipReview": 15, "ipEssay": 15, "ipOcr": 10, "ipLongcat": 3 },
  "member": { "reviews": 10 },
  "groups": { "vip": { "reviews": 30 } },
  "allowGuestLongcat": true
}
```

**`ip*` 四项的 0 值语义**：填 0 = **关闭该 IP 兜底**（不是「额度为 0」）。`rateLimitHit` 在 `limit=0` 时恒命中，
所以 `guestIpLimitHit` 显式跳过 `limit <= 0`；要整体关闭游客，正确旋钮是 `guest.reviews = 0`（及 `guest.essays`）。

### 1.3 writing：`migrations/0008_guest_longcat_quota.sql`

0006 的 `uq_quota_guest_longcat_day`（`(user_id, day) WHERE kind='longcat'`）把游客 LongCat 硬钉在 1 次/天——
`guest.longcat` 调到 2 以上会静默无效。0008 DROP 该索引，改为
`uq_quota_guest_draft_lane ON quota_events(user_id, draft_id) WHERE user_id LIKE 'guest:%' AND kind IN ('review','longcat')`
（游客同一稿最多一条「占次数」计数，跨车道每稿一次），每日次数改由 `checkReviewGate` 预检 +
`runReview` 的「先插后验」守卫执行：`reviews` 的条件 INSERT 内联日计数子查询
（`kind='longcat'` 对 `guest.longcat`；`kind='review'` 对生效上限——游客 `guest.reviews`、登录用户含标签组档位），
计次语句用 `successStmtIfInserted`（`WHERE (SELECT changes())=1`）绑定到「结果真的落库」，
并发落败请求既不超发日额度、也不留下无批改的计次行。游客百度 OCR 用同构的原子条件计次（`recordGuestOcr`）。

**已知语义（有意接受，非 bug）**：游客「每日篇数」按当日存活作文行计数，删掉今天的作文可再建一篇。
这不放大 AI 成本——真正的成本闸是 `quota_events` 的每日批改次数（不随删作文回退）。

---

## 2. billing 有效目录解析（`src/catalog-store.ts`）

```ts
export interface EffectiveCatalog {
  services: ServiceDef[];                 // 已合并覆盖/自定义、已按 sortOrder 排序
  defaults: { defaultLane: string; freeServiceId: string; paidDefaultLane: string };
}

/** isolate 缓存 30s；管理写成功后调用 invalidateCatalogCache() */
export async function loadEffectiveCatalog(env: Env): Promise<EffectiveCatalog>;
export async function getServiceDef(env: Env, id: string): Promise<ServiceDef | null>;
export function invalidateCatalogCache(): void;
```

合并规则（顺序即优先级）：

1. 基础集合 = 代码 `SERVICES` 的深拷贝（`custom: false`）+ `custom_services` 行（`custom: true`）。
2. `service_config` 覆盖：非 NULL 字段覆盖基础值；`enabled` 覆盖值优先于一切启停判定。
3. `enabled` 最终值 = `service_config.enabled`（非 NULL 时）否则 `代码 enabled && 未到 LONGCAT_SUNSET_DAY && 不在 DISABLED_SERVICES`。
4. `free_service_id` 决定车道：`id === freeServiceId` → `lane = 'free'`；
   其余服务的代码/自定义 `lane === 'free'` → **effective lane = null（不下发、不可选）**。
5. `guest_allowed` 最终值 = 覆盖值 ?? 代码值 ?? `false`（`free` / `longcat` 代码默认为 `true`）。
6. `paid_default_lane`（2026-12-05）：读时复核——必须指向某条 `enabled`、effective lane 非空、
   `tier === 'paid'` 的车道，否则回落空串（不下发，writing 侧按「无此规则」处理）。

> 关键：`/internal/catalog` 只下发 effective lane 非 null 的 llm 服务；`free` 车道永远指向
> `free_service_id` 那条。writing 侧 `laneToService('free')` 因此无需改动（按 lane 命中）。

### 2.1 服务定义扩展

```ts
export interface ServiceDef {
  // …既有字段…
  /** 来自 custom_services（可删除；密钥在 encryptedKey） */
  custom?: boolean;
  /** 自定义服务的密钥密文（仅 billing 内部解密，绝不下发） */
  encryptedKey?: string;
  /** 游客是否可用（catalog 下发） */
  guestAllowed?: boolean;
  /** 排序（越小越前） */
  sortOrder?: number;
}
```

`byok.ts` 导出 `encryptSecret(plain, envKey)` / `decryptSecret(cipher, envKey)`（现 `encrypt`/`decrypt` 改名导出，内部调用同步更新）。

---

## 3. billing HTTP 契约

### 3.1 `/internal/catalog`（既有端点，扩展）

```json
{
  "services": [ { ...既有 CatalogEntry 字段..., "guestAllowed": true, "sortOrder": 10 } ],
  "defaults": { "defaultLane": "free", "freeServiceId": "llm:internai-flash", "paidDefaultLane": "kimi" }
}
```

`paidDefaultLane`（2026-12-05）= 余额>0 的登录用户在未显式选择模型时的默认车道；空串 = 无此规则。
旧版 billing 不下发该字段，writing 侧按空串处理（可选字段，不得因此报错）。
服务条目新增可选 `fixedTemperature: number`（见 §1.1.2）。

writing 侧 `CatalogEntry` 增加 `guestAllowed: boolean`、`sortOrder: number`；`getCatalog()` 返回 services，
新增 `getCatalogDefaults(env)` 返回 defaults（同一份 5min isolate 缓存）。

### 3.2 管理端点（`/internal/catalog-admin/*`，沿用 `/internal/*` 的 WRITING 令牌守卫）

> 信任边界说明：`/internal/*` 本就允许 WRITING 令牌，而该令牌已可调 `/internal/config/*` 取平台
> **明文 Key**，因此把配置面并入 `/internal/*` 不扩大实质暴露面；管理身份由 writing 侧的
> auth 会话 `role === 'admin'` 判定，billing 只信任 writing 注入的 `actor`。所有写操作落 `catalog_audit`。

```
GET  /internal/catalog-admin            // 默认走 30s 目录缓存
GET  /internal/catalog-admin?fresh=1    // 击穿本 isolate 缓存（写后 / 需要真值时用）
  → { services: AdminServiceView[], defaults, groups: [{group_key,name,members}] }

AdminServiceView = {
  id, lane, provider, tier, enabled, builtin, custom,
  heavy, vision, jsonMode, displayName, hint, streamOnly,
  maxOutputFactor, maxOutputMin, budgetMs, thinkingBudget, reasoningEffort,
  imageTokenEstimate, noRetry, guestAllowed, sortOrder,
  price: {inputHitPer1k,inputMissPer1k,outputPer1k} | null,
  hasKey: boolean, secretName: string | null,
  baseUrl?: string, upstreamModel?: string,   // 仅 custom 下发（编辑用）
  overridden: string[]                        // 来自 service_config 的字段名
}

PUT  /internal/catalog-admin/services/:id
  body: { actor, actorName?, enabled?, displayName?, hint?, tier?, sortOrder?, guestAllowed?,
          baseUrl?, upstreamModel?, apiKey?, price?, vision?, jsonMode?, streamOnly?, noRetry?,
          maxOutputFactor?, maxOutputMin?, budgetMs?, thinkingBudget?, reasoningEffort?,
          imageTokenEstimate? }
  → { ok: true }
  规则：
   - 内置服务只接受 enabled/displayName/hint/tier/sortOrder/guestAllowed（其余字段 400）
   - enabled/guestAllowed 与代码默认一致时写 NULL（等价于「跟随代码默认」），只有真的不同才记覆盖——
     否则管理页每次保存都会把开关永久钉死，LongCat 日落/`DISABLED_SERVICES` 熔断就再也传不下来
   - 日落日与 `DISABLED_SERVICES` 是权威闸：任何运行时 enabled 覆盖都不能推翻（运维语义）
   - 自定义服务全部字段可改；`apiKey` 传空串 = 清除，省略 = 保留
   - `tier='paid'` 且 `price` 缺失 → 400（避免「标称付费却零价」）
   - 变更后若该服务是 free_service_id 且 tier/price 变得不合法 → 400 拒绝
   - 该服务是 free_service_id 时清空 apiKey → 400（免费通道无 Key = 全线 503）
   - 自定义服务由有价改为 price=null 且存在 active holds → 409 service_in_use
     （settle 按当前目录算账，否则改价窗口内的任务被按冻结额全额扣款）
   - `resetOverrides: true`（仅内置服务）：删除该服务在 `service_config` 的全部覆盖，回到代码默认；
     自定义服务 → 400。还原后若该服务是 free_service_id 且代码默认失效（停用/有价/付费档）→ 400
     `free_service_invalid`；若是默认车道且代码默认停用 → 409 `service_in_use`。审计 action = `service.reset`

POST /internal/catalog-admin/services
  body: { actor, actorName?, id, lane, provider, displayName, baseUrl, upstreamModel, tier,
          apiKey?, hint?, vision?, jsonMode?, streamOnly?, noRetry?, maxOutputFactor?,
          maxOutputMin?, budgetMs?, thinkingBudget?, reasoningEffort?, imageTokenEstimate?,
          guestAllowed?, price?, sortOrder? }
  → { ok: true, id }
  校验：id 形如 `llm:[a-z0-9][a-z0-9_-]{0,40}`；lane `^[a-z][a-z0-9-]{0,31}$` 且非 free/byok 且不重名；
        baseUrl 必须 https（本地环回 http 除外）；upstreamModel 非空；tier 合法；
        tier='paid' 必须带完整 price 三档且均为正整数。

DELETE /internal/catalog-admin/services/:id   （仅 custom）
  → { ok: true }
  守卫：被 free_service_id 引用 → 409 service_in_use；有 active holds → 409 service_in_use；
        若被删服务正是 default_lane 指向的车道 → 同一 batch 把 default_lane 回落 'free'
        （否则目录里留下指向不存在车道的脏值）。

PUT /internal/catalog-admin/defaults
  body: { actor, actorName?, defaultLane?, freeServiceId? }
  → { ok: true, defaults }
  校验：
   - freeServiceId 必须存在、kind='llm'、enabled、price === null、tier !== 'paid'，
     且**已配置 Key**（custom 看 encrypted_key，内置看 env[secretName]）——否则免费链路全线 503 secret_missing
   - defaultLane 必须是 'free'/'byok' 或某条 enabled 车道
   - 正在作为 freeServiceId 的服务：不允许把 price 改回 null 之外的值、不允许清空 Key（400 free_service_invalid）
   - 自定义服务 price 由「有价」改为 null 时，若有 active holds → 409 service_in_use
     （settle 按当前目录算账，改价窗口内会把冻结额全额扣掉而不是按实际用量）

GET  /internal/catalog-admin/audit?limit=50
  → { audit: [{ id, actor, actor_name, action, target, before, after, created_at }] }

GET  /internal/groups/:userId
  → { groups: string[] }        // 复用 quota.userGroupKeys；供 writing 的标签组额度档位使用
```

---

## 4. writing 后端

### 4.1 `src/utils/config-store.ts`（新建）

```ts
export interface QuotaConfig {
  guest: { reviews: number; essays: number; drafts: number; ocr: number; longcat: number;
           ipReview: number; ipEssay: number; ipOcr: number; ipLongcat: number };
  member: { reviews: number };
  groups: Record<string, { reviews: number }>;
  allowGuestLongcat: boolean;
}
export const DEFAULT_QUOTA_CONFIG: QuotaConfig;
/** isolate 缓存 60s；缺行/坏 JSON 回落默认并记日志 */
export async function getQuotaConfig(env: Env): Promise<QuotaConfig>;
export function invalidateQuotaConfig(): void;
/** 保存：与 admin_audit 同一 batch；校验钳制后写库 */
export async function saveQuotaConfig(env: Env, cfg: QuotaConfig, actor: string, actorName?: string): Promise<QuotaConfig>;
```

**`groups` 键的校验口径**：billing 的 `user_groups.group_key` 只做 trim（管理员可建 `vip.2026`、`高三 组` 这类键），
所以 writing 侧 `clampQuotaConfig` **不按 slug 收紧**——只拒绝控制字符、首尾空白、超 64 字符，以及
`__proto__`/`constructor`/`prototype`（JSON 原型链污染）。收紧成 `[a-z0-9_-]` 会让管理员建的组在保存时被静默丢弃
（返回成功但档位永不生效）。`default` 组由 `member.reviews` 基线表达，覆盖项直接丢弃。组数上限 100（读路径要解析这份 JSON）。

**数值钳制口径**：空串/空白串 = 未提供（回落 base），有限数值取整后**钳到 [0,200]**（250→200，不会静默变回默认值），
非数值回落 base。**`saveQuotaConfig` 的 base = 当前已存配置**——部分提交（如只给 `guest.reviews`）不会把未提及的
字段重置成默认（否则一次部分 PUT 会抹掉标签组档位和游客 LongCat 开关）；`groups` 显式提供则整体替换（`{}` = 清空），
未提供则沿用 base。

### 4.2 标签组档位解析

`src/utils/quota.ts` 新增：

```ts
/** 用户标签组 → 批改上限 + 命中的最高档位组（guest 忽略 groups；member 取 max(基线, 命中组)）。
 *  billing 查询 60s isolate 缓存；billing 不可用回落 member.reviews（fail-open，免费额度非资金面）。 */
export async function resolveReviewLimit(
  env: Env, userId: string, isGuest: boolean, cfg: QuotaConfig,
): Promise<{ limit: number; group: string | null }>;
```

`quotaState` / `checkReviewGate` / `checkEssayGate` / `checkDraftGate` / `checkGuestOcrGate` 全部改为接收 `env: Env`
（内部取 `env.DB`），并从 `getQuotaConfig(env)` 取数值。所有错误文案里的数字必须来自配置。

**去硬编码车道判定**：`checkReviewGate` 不再按 `lane === 'free' || lane === 'agnes'` 判断，改为调用方
传入 `countsAsFree: boolean`（= 该车道的 catalog `tier !== 'paid'`，由 `essays.ts` 从 `cfg.entry` 算出；
`longcat` 仍先于它单独处理）。所有「免费次数」分支（门禁、`successStmt('review')`、事务守卫
`isGuestLane`）统一用 `countsAsFree`，不再枚举车道名。同理游客车道白名单改判
`entry.guestAllowed === true`，`LONGCAT_SUNSET_DAY` 常量删除（由 billing 的 effective `enabled` 承担）。

`QuotaState` 增加字段（只增不改）：
`member_limit: number | null`（游客视图也返回，供「登录后每天 N 次」文案）、
`ocr_limit: number | null`（游客每日 OCR）、`guest_limit: number | null`。

### 4.3 `/api/auth/me` 增加 `platform`

```json
{
  "platform": {
    "default_lane": "free",
    "free_lane_name": "DeepSeek V4.1 Flash（免费）",
    "guest_lanes": ["free", "longcat"],
    "guest_lane_options": [
      { "lane": "free", "display_name": "DeepSeek V4.1 Flash（免费）", "hint": null },
      { "lane": "longcat", "display_name": "LongCat（免费）", "hint": "…" }
    ]
  }
}
```

来源：`getCatalog(env)` + `getCatalogDefaults(env)` + `getQuotaConfig(env)`（`allowGuestLongcat=false`
时 longcat 不入列表）；异常时回落 `{default_lane:'free', free_lane_name:'免费通道', guest_lanes:['free'], guest_lane_options:[…]}`，绝不让 `/me` 失败。

### 4.4 `/api/admin/*`（新建 `src/routes/admin.ts`）

中间件：`authMiddleware` + `role === 'admin'` 服务端硬校验（403 `admin_required`）+ 写限流。

```
GET    /api/admin/overview            → { quota, defaults, services, groups, audit, platform }
GET    /api/admin/services            → { services, defaults, groups }      // 透传 billing；?fresh=1 仅写后局部刷新携带
PUT    /api/admin/services/:id        → 透传
POST   /api/admin/services            → 透传
DELETE /api/admin/services/:id        → 透传
PUT    /api/admin/defaults            → 透传
PUT    /api/admin/quota               → { ok, quota }
GET    /api/admin/audit?limit=50      → { audit: [ ...writing 的 admin_audit, ...billing 的 catalog_audit（source 字段区分） ] }
```

透传实现放 `src/utils/billing.ts`（新增 6 个函数），`actor` 由路由注入（`c.get('userId')` / `username`）。

### 4.5 `api-config.ts` 去硬编码

- `defaultLane(env, userId)` 读 `getCatalogDefaults(env).defaultLane`（失败回落 `'free'`）；
  当平台默认是 `'free'`（即未显式配置其他车道）时保留旧语义：已配置 BYOK 的用户默认 `'byok'`
  （BYOK 不计次，不能把他们静默切到免费通道吃每日次数）；管理员显式设成其他车道时以其为准。
- 游客车道白名单改由 catalog 的 `guestAllowed` 决定：`runReview` 不再硬编码 `'free' | 'longcat'`，
  改为「catalog 中该 lane 的 `guestAllowed === true`」；`LONGCAT_SUNSET_DAY` 常量与 essay.js 的副本删除
  （启停统一由 billing 的 effective enabled 决定，游客请求已停用车道时 `resolveLane` 返回 409）。
  **例外（有意保留）**：`free` 车道恒对游客开放——`runReview` 对 `model_id='free'`/缺省直接走免费通道，
  `platformInfo` 的 `guest_lanes` 也硬编码含 `'free'`，不查该条目的 `guestAllowed`。要关游客请调
  「免费额度」的 `guest.reviews`，不要指望在模型表里取消 free 的「游客可用」（UI 已把该框设为禁用+勾选）。
- `getCatalog` 缓存改存 `{ services, defaults }`；`invalidateCatalogCache()` 供管理写后调用。

---

## 5. writing 前端

### 5.1 `public/admin.html` + `public/js/admin.js`（重写）

区块（用 `.card`，交互控件必须真 `<button>/<input>/<select>`，带 `aria-label`）：

1. **模型与车道**
   - 表格：显示名（可编辑）、lane、provider、tier 徽章、启停开关、游客可用开关、当前 Key 状态、操作（↑/↓、设为默认、设为免费、删除〔仅自定义〕）。
   - 「新增服务商/模型」`<details>` 内联表单（id/lane/provider/baseUrl/model/tier/key/vision/jsonMode…）。
   - 顶部徽章：当前默认模型 / 当前免费模型。
2. **免费额度**
   - 游客：每日批改 / 每日篇数 / 每篇稿数 / OCR 次数 / LongCat 次数 / IP 兜底四项。
   - 登录用户：每日批改次数。
   - 标签组档位：列出 billing 组（含成员数），每组一个「每日批改次数」输入（空 = 不覆盖）。
   - 保存按钮；保存成功 `toast` + 显示生效提示（≤60s 内全实例生效）。
3. **本账号用量（只读）**：保留现有实现。
4. **审计日志**：最近 50 条（来源徽章：额度 / 模型）。

所有写操作后 `silkDrop` 相关快照（admin 页无 silk 数据，可忽略）；失败用 `toast(err,'error')`。

### 5.2 去硬编码文案

| 位置 | 改法 |
|---|---|
| `index.js` `renderBanner` / `quotaChips` | 「登录（每天 N 次）」用 `quota.member_limit` |
| `essay.js` `modelSelectHtml` / `renderSessionBanner` / `openDraftModal` | 游客次数用 `quota.limit`/`quota.ocr_limit`；登录 CTA 用 `quota.member_limit`；免费车道名用 `platform.free_lane_name` |
| `essay.js` `longcatAvailable()` / `LONGCAT_SUNSET_DAY` | 删本地日切常量；可用性 = `platform.guest_lanes.includes('longcat')`（游客）或 catalog 条目 enabled（登录） |
| `essay.js` `defaultLane()` | 返回 `platform.default_lane`（缺省 `'free'`）；平台默认是 free 且已配 BYOK 时回落 `'byok'`（与后端同口径） |
| `settings.js` `renderQuotaRows` 游客说明 | 用 `quota.essay_limit` / `quota.member_limit` |
| `index.html` 新建页 | 不涉及额度，保持 |

`api.js`：新增 `admin: { overview, services, updateService, createService, deleteService, updateDefaults, saveQuota, audit }`；
bump 版本号并同步所有 import 说明符（9 处）。

---

## 6. 缓存与生效延迟（必须在 UI 与注释中如实标注）

| 层 | TTL | 写后失效 |
|---|---|---|
| billing effective catalog | 30s isolate | 同 isolate 立即 `invalidateCatalogCache()` |
| billing `platform_settings` | 随目录 | 同上 |
| writing catalog（`getCatalog`） | 5min isolate；刷新失败回落 ≤10min 旧快照；失败本身 30s 负缓存 | 管理写后 `invalidateCatalogCache()`（本 isolate） |
| writing 服务凭证（`g:<serviceId>`：key/baseUrl/model） | 5min isolate | 目录写后 `invalidateServiceConfig(id)` / 换免费模型后清全部 `g:`（本 isolate） |
| writing quota config | 60s isolate | 保存后 `invalidateQuotaConfig()`（本 isolate） |
| writing 用户标签组 | 60s isolate（失败也负缓存 60s，避免 billing 抖动时每请求等满超时） | 无（等 TTL） |
| `/api/auth/me` 的 `platform` | 复用上面两个缓存，另有 1.2s 预算 | 同上 |

**对用户承诺**：配置保存后 ≤5 分钟内全站生效（最坏 = writing catalog 5min 缓存）。UI 文案写
「已保存 · 约 1 分钟内本实例生效，全站 ≤5 分钟」，不承诺即时。

---

## 7. 验收清单

- [ ] `cd Yuer6327-billing && npm run typecheck` 通过
- [ ] `cd english-writing-assistant && npm run check` 通过（tsc + csp + inj）
- [ ] 迁移本地可重放（`npm run db:migrate` 两次不报错）
- [ ] 游客额度、登录额度、组档位改后 `/api/auth/me` 与批改门禁同步变化
- [ ] 把免费模型指向非免费服务被服务端 400 拒绝
- [ ] 停用车道后该车道 `hold/config` 返回 409 `model_disabled`
- [ ] 非 admin 用户访问 `/api/admin/*` 一律 403 `admin_required`（未登录/游客先由 `authMiddleware` 返 401 `login_required`——认证先于授权，属预期顺序）
- [ ] 审计表有 before/after 记录（且变更与审计同 batch——审计写失败即整体回滚）
- [ ] 并发超发：游客/登录用户并发批改不同稿件时，当日 `kind='review'` 计数不超过生效上限，且落败请求不留无批改的计数行
- [ ] 游客百度 OCR 并发不超过 `guest.ocr`
- [ ] 内置服务「还原默认」清除 `service_config` 覆盖；正作免费通道/默认车道且还原后会失效时被 400/409 拒绝

---

## 8. 日常使用（管理员操作手册）

打开 `https://writing.yuer6327.top/admin`（需登录且 `role === 'admin'`，否则页面显示「无权限」、接口 403）。

| 想做的事 | 操作 |
|---|---|
| 换默认模型 | 「模型与车道」表里点目标行的「设为默认」（车道必须已启用） |
| 换免费模型 | 目标行点「设为免费」——只允许启用中、`price` 为空、非付费档的服务 |
| 临时停用某车道 | 取消该行「启用」勾选 → 保存 |
| 放开/收回游客某车道 | 勾/取消该行「游客可用」（付费档不可勾；**免费通道那一行恒为勾选且禁用**——`free` 在游客白名单里是硬编码的，关掉它没有意义，要关游客请调「免费额度」） |
| 调整模型顺序 | ↑/↓（相邻交换 sortOrder） |
| 改显示名 / 提示 | 直接改「显示名」输入框 → 保存（提示在自定义行的 hint 里） |
| 撤销内置服务的改动 | 该行出现「还原默认」按钮时点它（清除 `service_config` 里这条服务的全部覆盖，回到 `catalog.ts` 代码默认）；若该服务正作为免费通道/默认车道且还原后会失效，服务端会 400/409 拒绝——先切换免费模型/默认模型 |
| 新增服务商/模型 | 展开「新增服务商 / 模型」：id 形如 `llm:my-model`、lane 短名不可重复、https 地址、上游模型名、按档位填价 |
| 改免费额度 | 「免费额度」卡片：游客（批改/篇数/稿数/OCR/LongCat/IP 兜底）、登录用户批改次数、各标签组档位（留空 = 不覆盖）→ 保存额度。数值清空 = 保持当前值（只有显式填 0 才是「关闭」）；标签组档位与登录基线取**较大者**，填小于基线的值不生效 |
| 查改动记录 | 「审计日志」→ 加载最近 50 条（徽章区分「额度」/「模型」） |

生效时间：本实例保存后立即生效；其它实例最坏 = 目录 5 分钟 / 额度 60 秒。
免费额度的改动只影响**之后**的请求，已发生的批改记录不变。

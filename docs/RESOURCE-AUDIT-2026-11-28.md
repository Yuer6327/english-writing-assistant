# 资源占用审计 · 2026-11-28

> 起因：新用户注册即预置一篇「示例作文」，内容完全相同却在 D1 里逐用户复制 —— 能否合并？
> 本文给出实测数据、可行性结论，以及一份「零服务质量下降」的压缩路线图。
> **约束（用户 2026-11-28 中途追加）**：只做压缩 / 去重 / 不再无谓写入，**不做「迁移到外部存储」**
> （R2 等需绑信用卡的方案一律排除）。图片压缩只允许在现有 D1 内做（前端重编码 / 内容寻址去重 / BLOB）。
>
> 相关文档：[`AUDIT.md`](AUDIT.md)（2026-10-27 全站审查，本文是其「存储/成本」维度的续篇，
> §① 与其 P1-4 直接相关）、[`ADMIN-CONFIG.md`](ADMIN-CONFIG.md)（额度数值单源）、[`INJECTION.md`](INJECTION.md)（注入防线）。
>
> **📌 范围边界（2026-11-28）**：**批改超时 / 524 / 429 / 队列化 / 重试退避已由另一个 agent 专项处理**
> （commits `ff3ac9f`、`97a41ca`），本文**不重复**该方向，只在与本文结论有交叉处标注
> （§4 采样死线、§5.2 轮询上限）。本文只管**存储字节 / D1 查询 / 前端带宽 / 上游调用次数**。
> 本文的所有行号引用均按**上述两个 commit 之后**的代码核对（54 处引用已机器逐条验证）。

---

## 0. 计量口径（先说清，否则数字全是错的）

| 项 | 口径 |
|---|---|
| 字节 | `LENGTH(CAST(x AS BLOB))` —— SQLite 的 `LENGTH(text)` 取的是**字符数**，中文会低估 3 倍 |
| 数据源 | 生产库 `writing-assistant-db`（`d764c512-…`），2026-11-28 实测 |
| 库体积 | 2.22 MB（`wrangler d1 info`），12 张表，13 个索引 |
| 流量 | 24h：~305 读查询 / 22 写查询 / 4,639 行读 / 80 行写 |
| 快照 | 本文列数据字节为 2026-11-28 20:20 的一次快照（合计 **2,035,381 B ≈ 1.94 MB**，23 篇作文 / 33 条批改）；审计期间线上有新增行，故与 §2 首版读数有 ~0.7% 差异，比例结论不变 |

### ⚠️ D1 限额更正（此前普遍搞错）

- **单库硬上限：Free 500 MB / Paid 10 GB**（[官方 limits](https://developers.cloudflare.com/d1/platform/limits/)）
- 「5 GB」是**账号级存储计费额度**（所有 D1 库共享），不是单库上限
- 账号级额度：5 GB 存储 / 500 万行读·日 / 10 万行写·日；**单行上限 2,000,000 B**（TEXT/BLOB 同限）

> 本库 2.22 MB / 500 MB = **0.44%**。存量毫无压力；但外推时撞的是 **500 MB**，不是 5 GB。

---

## 1. 直接回答：种子示例作文能不能「合并」？

### 1.1 结论

**不能合并成「一份共享数据行」；但可以合并「正文内容」（content_key + 列级 copy-on-write）。**
前者在语义上不成立；后者成立，但必须补 `reviews.score` 列并改写 9~10 个读点（见 §3 Tier 3 ⑦）。

### 1.2 为什么「共享数据行」不可行

`essays.user_id` 就是授权边界，共享模板行会同时破坏 6 条既有语义：

| 语义 | 共享行下的后果 |
|---|---|
| 用户可编辑/删除自己的示例 | `DELETE FROM essays WHERE id=? AND user_id=?` 匹配不到共享行 → 用户删不掉；改写成 `user_id='shared'` 则任何人可删所有人的模板 |
| 游客→登录接管（`auth.ts:213-218`） | `UPDATE … SET user_id=? WHERE user_id='guest:x'` 漏掉共享行 → 游客期的示例永久留在共享态，跨用户可见 |
| `ON DELETE CASCADE`（0001:56/69/83） | 删一篇作文连带删掉全局模板 |
| `uq_drafts_version(essay_id, version)`（0003） | 共享 essay 下所有用户的 version 1/2 撞唯一索引 |
| `quota_events.draft_id` 引用 | 每稿一次的计数必须指向用户自己的 draft 行 |
| 排序 / 聚合 | `updated_at DESC`、`draft_count`、`latest_score` 都按行算，共享行会把所有用户的示例混进彼此的列表 |

前端还证实示例作文**没有任何特殊处理**：`public/js/essay.js` 里 grep「示例 / sample / isSample」零命中，
它就是一个普通作文卡片（列表页仅有一行文案 `public/js/index.js:176`）。

### 1.3 但「合并」这个诉求本身是对的 —— 数字上确实浪费

实测（字节口径）种子 6 个用户共 **76,894 B = 12,816 B/用户**：

| 部分 | 字节/用户 | 占比 |
|---|---:|---:|
| `reviews.result`（两份批改 JSON） | 9,009 | 70% |
| `polishes.result`（润色 JSON） | 1,906 | 15% |
| `drafts.text`（两稿正文） | 1,685 | 13% |
| `essays.topic_text` + `title` | 289 | 2% |
| **合计** | **12,816** | 全库 3.8% |

> 📌 **用词精确化**：种子不是「反复写入」，而是**每新用户一次性写 6 行**（1 essay + 2 drafts +
> 2 reviews + 1 polish）+ 1 行 `user_flags`，整个过程在**一个 `db.batch` 事务**里
> （`seed.ts:188`），且由 `user_flags.seeded` 一次性认领（`essays.ts:231-236`，`INSERT OR IGNORE`
> 看 `meta.changes`）→ **同一用户不会重复灌**。
> 所以「重复写入浪费资源」这个直觉在**存量**上成立（每用户一份同内容副本），
> 但它**不是随流量增长的开销**。真正随用量线性增长的是：
> `reviews.result`（5.6 KB/次）+ `reviewed_text`（1.3 KB/次）+ `ocr_images`（525 KB/拍照稿）
> + `polishes.result`（1.8 KB/次）—— 见 §2、§3。

**规模外推（对 500 MB 单库上限）**：

| 用户数 | 种子占用 | 占 500 MB | 图片占用（按 143 KB/用户） | 占 500 MB |
|---:|---:|---:|---:|---:|
| 100 | 1.2 MB | 0.2% | 14 MB | 3% |
| 1,000 | 12 MB | 2.4% | 143 MB | 29% |
| 10,000 | 122 MB | 24% | 1.4 GB | **超限** |
| 40,700 | 500 MB | **触顶** | — | — |

> **种子不是瓶颈**：图片比种子早约 **12 倍**撞上限（~3,500 用户 vs ~40,700 用户）。
> 结论是「种子值得优化，但不是资源大头」—— 大头是图片（84%）和 AI 调用链。

---

## 2. 全库 1.94 MB 到底花在哪（字节口径）

| 列 | 字节 | 占比 | 读/写行为 |
|---|---:|---:|---|
| **图片合计** | **1,718,223** | **84.4%** | `topic_images` 668,349 + `ocr_images` 1,049,874 |
| `reviews.result` | 185,034 | 9.1% | 报告本体，必读 |
| `drafts.text` | 47,284 | 2.3% | 正文本体，必读 |
| `reviews.reviewed_text` | 44,401 | 2.2% | **与 `drafts.text` 逐字节相同（33/33）** |
| `polishes.result` | 21,842 | 1.1% | **只写不读** |
| `reviews.meta` | 13,226 | 0.6% | 审计用 |
| `essays.topic_text` | 5,371 | 0.3% | 题目本体，必读 |

三个「零信息但占字节」的洞：

1. **`reviews.reviewed_text`** — 实测 33/33 条与对应 `drafts.text` **逐字节相同**。它是「批改时的正文快照」，
   而正文就在 `drafts.text` 里，白存了一份。
2. **`polishes.result`** — 全仓 grep：只 INSERT，从不 SELECT、从不被 JSON.parse。
   `GET /api/essays/:id` 只取 `id, draft_id, mode, created_at`；前端 `state.polishes` 从不渲染；
   导出载荷 `buildReportPayload`（`essay.js:1693-1732`）不含 polishes。
   润色结果是在**当次 HTTP 响应**里直接返回给前端的（`essay.js:1345` 用 `res.result`）。
3. **`drafts.ocr_images`（手写原图）** — 1.05 MB，**全库最大的一块**。见 §3.1。

---

## 3. 压缩路线图（按「节省量 × 零影响 × 难度」排序）

### Tier 1 —— 立刻可做，零风险

#### ① 停写 `drafts.ocr_images`（手写原图）—— 最大的单点

- **现状**：1,049,874 B（占图片 61%、全库 51.6%）。每篇拍照稿 2 张 ≈ 525 KB。
- **证据（已逐条核对）**：
  - `GET /api/drafts/:id/images`（`essays.ts:325-333`）**前端从未调用** —— `grep -rn "/images" public/js/` 零命中
  - `ocr_image_count`（`essays.ts:314`）服务端算出后**前端从不渲染**
  - 导出报告只含 `topic_images`（`essay.js:1703`），**不含** `ocr_images`
  - OCR 链路不碰 D1：`src/routes/ocr.ts` 全文件无 `DB.` 调用 —— 图片直送 OCR API，结果在 HTTP 响应里返回
  - `handwriting_score` 是**独立列**，不依赖图片
- **改法**：`POST /essays/:id/drafts`（`essays.ts:423/445`）不再写 `ocr_images`。
  `source='photo'` 的标签与书写质量分照常保留。
  ⚠️ 实现细节：`ocr_image_count`（`essays.ts:314`）是**从该列算出来的**
  （`parseJsonField<string[]>(d.ocr_images, []).length`），停写后它会变成 0 ——
  这是**预期行为**（该字段前端从不渲染，见上），但若将来要加「查看原图」UI，
  计数与原图得从别处取（R2 key 或新的 images 表）。
- **🔴 与一条「计划中的功能」冲突（不是质量回归，但是真的依赖）**：
  `docs/SECURITY-GAPS.md:222` 的 **P2 · 图片指纹**（同一账号反复上传同一张图 → 疑似固定套路，
  刷分监控）明确写着「**需存图 hash，可用 `drafts.ocr_images` 现成字段的 sha256，不需要新列**」。
  → 停写 `ocr_images` 会**拆掉这个 P2 工单假定的数据来源**。
  这项功能尚未实现，所以**当下不损失任何能力**；但若近期要开工 P2，
  得改成「上传时在内存算 sha256 并落到独立小表/列」，**别让两个工单互相踩**。
- **节省**：存量 -1.05 MB；**每次拍照建稿少落 525 KB**（增长止血）；每次载入该作文详情少读 525 KB。
- **⚠️ 残余取舍**：以后就**看不到自己上传的那张手写稿原图了**。当前 UI 本来就不显示它，
  但「将来想加「对照原图」功能」这个可能性会消失 —— 属产品取舍，不是技术障碍。
- **📎 历史沿革**：`docs/AUDIT.md` 的 **P1-4**（已标记完成）当年就是为了「详情响应别再带 3.6 MB 原图」
  才拆出了 `GET /api/drafts/:id/images` 端点，并写明「前端『查看原图』时按需拉」——
  但**这个「查看原图」UI 至今没做**（`grep -rn "/images" public/js/` 零命中）。
  也就是说：该端点是为一个从未上线的功能预留的，**照片存了 3 个月、读了 0 次**。
  → 本次要做的只是「不再写入」，端点保留（万一以后补 UI），存量删除单独拍板。
- **历史数据删除属不可逆操作**，需单独拍板（见 §6）。

#### ①-b 详情接口的 `SELECT d.*` 会把整列图片拖进 Worker 再丢弃（**与①正交，可独立先做**）

- **现状**：`GET /api/essays/:id` 的稿件查询（`essays.ts:278`）是 `SELECT d.*, …`，
  **把每稿的 `ocr_images` 整列拉进 Worker**，而响应里只用它的 `.length` 算 `ocr_image_count`（`:307`）。
  生产实测：`essay 20`（draft 31）与 `essay 24`（draft 32）是仅有的两个 `source='photo'` 稿，
  各 510,681 / 539,193 B → **每次打开这两篇作文详情，就白白从 D1 搬 ~525 KB 进 Worker 再扔掉**。
- **改法**：改成显式列清单 + `json_array_length(ocr_images)` 在 SQL 侧算个数。
  响应体字段与数值**完全不变**（前端无任何读取点）。
- **节省**：每次载入带照片的作文详情少读 ~525 KB（**这是 D1→Worker 的字节，不是用户下行**），
  D1 行读计费同步下降。**即使不停写、存量照片还在，这条也立刻生效** → 可以先于①落地。
- **同类问题**：`runReview` 的 `SELECT * FROM drafts`（`:581`）与 `SELECT * FROM essays`（`:586`、`:1455`）
  同样会把 `ocr_images` / `topic_images` 整列拖进 Worker：
  `essay 3/8/13/16/17/20/24` 的题图合计 668,349 B，每次批改/精修都要搬一遍。
  → 这三处一并改成显式列清单。

#### ② `reviews.reviewed_text` 相等时置 NULL

- **现状**：44,401 B，**33/33 与 `drafts.text` 逐字节相同**。
- **改法（两处，缺一不可）**：
  - 写入：`essays.ts:1345/1349` 的绑定值改为 `essayText === draft.text ? null : essayText`
  - 改稿：`PUT /drafts/:id`（`essays.ts:491-493`）**在同一 batch 里先回填快照再改正文**：
    ```sql
    UPDATE reviews SET reviewed_text = (SELECT text FROM drafts WHERE id = ?)
     WHERE draft_id = ? AND reviewed_text IS NULL;
    ```
- **为什么必须回填**：`essay.js:612` 的 `stale = rv && rv.reviewed_text && rv.reviewed_text !== d.text`
  靠这个字段显示「稿件已修改，建议重新批改」。若一律存 NULL，这个提示**永久消失**（静默 UX 回归）。
  回填后：稿件一被改，NULL 的那行立刻拿到**改稿前**的正文 → 提示照常出现，语义与今天完全一致。
- **节省**：存量 -44.4 KB；**每次批改少存 ~1.3 KB**；**每次 `GET /api/essays/:id` 少下发该篇全部批改的 reviewed_text**
  （当前全库量 44 KB，单篇按其批改条数计）→ 同时瘦身 silk 的 sessionStorage 快照，
  5 MB 配额下多篇作文不会被静默挤掉。
- **注意**：写路径的 `stripInvisible` 先跑、`.replace(/\r\n/g,'\n').trim()` 后跑，
  批改时再跑一次 `stripInvisible` 结果**可能**与库里的 `drafts.text` 有空白差异 ——
  所以判断必须用 `===` 实比，不能假定相等。差异时走 else 分支存快照（正确）。

#### ③ `polishes.result` 只写不读 → 存摘要

- **现状**：21,842 B（种子 6 行 10,998 B，每行 1,833 B；另有 1 条真实「全文润色」10,844 B）。每条润色 ~1.8 KB，无回收。
- **改法**：写入时改成摘要对象（保留 `mode`/`fragment`/`instruction`/时间戳/版本号等元信息，去掉三个版本的
  长文本与 `learnings`）。`result` 列是 `NOT NULL`（0001:81），摘要必须是**合法 JSON**。
- **证据**：全仓 `grep "FROM polishes"` 只有 `essays.ts:295`（只取 4 列，不含 result）；
  `grep -rn "polishes" src/` 里带 result 的全是 INSERT。**没有任何读点**。
- **节省**：存量 -21.8 KB；**每次润色少存 1.8 KB**；**消除唯一无界增长的业务表之一**。
- **取舍**：润色记录从此只剩摘要，不能再回看完整的三版改写。当前无 UI 用它。
- **⚠️ 顺带发现一处文档与实现不符**：`CLAUDE.md:31` 写「注册即送一篇预烘焙示例作文（一稿→批改→二稿→
  进步对比→**片段精修**，零 AI 调用）」，但**种子里的「片段精修」演示其实用户看不到** ——
  片段精修结果只在**当场调 API 的响应**里渲染（`essay.js:1345` 用 `res.result`），
  而种子预置的 `polishes` 行全仓无读取点 → 前端从不显示它。
  实际用户能看到的是「一稿 → 批改 → 二稿 → 进步对比」（`improvement` 字段确有渲染，`essay.js:1014`）。
  → 停写 `polishes.result` **不损失任何现有可见能力**；但若想让示例真的演示片段精修，
  需要另外做「读出历史精修结果并渲染」的功能（属于功能新增，不是资源压缩）。

### Tier 2 —— 值得做，需小改

#### ④ 图片内容寻址去重（D1 内 `images` 表，sha256）—— **当前规模建议暂不做**

- **现状**：实测 essay 16 / 17 存了**逐字节相同**的 128,199 B 载荷，重复一份。
- **改法**：新建 `images(hash PK, bytes, mime, w, h)`；`essays.topic_images` / `drafts.ocr_images` 存引用。
- **代价**：读路径要 JOIN + 重组 data URL → **增加 D1 行读与 CPU**（D1 按行读计费）。
- **判断**：现网只省 128 KB，**收益 < 成本**（每篇带图作文每次载入多一次 JOIN + 重组）。
  → **暂不做**。真正的价值场景是「同一张题图被多篇作文反复引用」（如学校统一发题图），
  那时再上；届时可顺带把 base64 膨胀一并解决（见 ⑤）。

#### ⑤ base64 → BLOB（去掉 33% 编码膨胀）

- **现状**：图片以 data URL（base64）存 TEXT，**比二进制大 33.3%**。1.72 MB 图片里有 ~430 KB 是纯编码开销。
- **可行性**：**D1 原生支持 BLOB**（已在生产库实测 `SELECT typeof(x'0102FF'), length(x'0102FF')` → `blob, 3`）。
- **代价**：前端要 data URL 渲染（`essay.js:559` 直接 `src="${u}"`），读时需重组；
  导出侧（`word-report.js:64` / `pdf-report.js:66`）已能处理任意 MIME，**不受影响**。
- **节省**：图片字节 -25%（约 -430 KB），且不再随 base64 边界浪费。

#### ⑥ 索引清理（省写放大，不省字节）

生产库共 13 个索引，其中 3 个可判定为冗余（已用 `EXPLAIN QUERY PLAN` 逐条核对）：

| 索引 | 判定 | 依据 |
|---|---|---|
| `idx_drafts_essay(essay_id)` | **冗余** | `uq_drafts_version(essay_id, version)` 的左前缀相同且是覆盖索引；`EXPLAIN` 显示 `SELECT COUNT(*) FROM drafts WHERE essay_id=?` 走的是 `SEARCH drafts USING COVERING INDEX uq_drafts_version (essay_id=?)` |
| `idx_reviews_essay(essay_id)` | **未被使用** | 全仓 grep 无任何 `WHERE essay_id` 的 reviews 查询（列表子查询走 `drafts.essay_id → reviews.draft_id`） |
| `uq_quota_guest_draft(user_id, draft_id, kind)`（0003） | **被 0008 取代** | 0008 的 `uq_quota_guest_draft_lane(user_id, draft_id)` 谓词更窄（`kind IN ('review','longcat')`），但游客 `kind='ocr'` 行**恒为 `draft_id IS NULL`**（`quota.ts:324`）→ 被两个索引同时排除。0003 覆盖到的行集合 ⊆ 0008 的集合，故其唯一性约束已完全被 0008 提供 |

⚠️ 删索引前必须确认没有隐式依赖 —— SQLite 的查询计划会随数据量变化，
当前 2 MB 小库上的计划不等于大库上的计划；建议先在预发用 `EXPLAIN` 复核，并保留回滚语句（`CREATE INDEX` 重建即可）。

### Tier 3 —— 有质量/工程代价，需拍板

#### ⑦ 种子正文常量化（content_key + 列级 copy-on-write）—— 这才是「合并」的正确形态

**思路**：不共享**行**，只共享**内容**。每用户仍持有自己的 6 行（归属、删除、计数、排序全部照旧），
正文列改为存 `content_key`，实际内容放代码常量；用户一旦编辑，copy-on-write 落真实正文。

- **收益**：每用户正文 12,816 B → 骨架 ~830 B（省 ~94%）。1 万用户时 123 MB → 7.9 MB（500 MB 上限的 1.6%）。
- **🔴 致命坑（已在生产 D1 实测确认，必须避让）**：
  SQLite 的 `json_extract()` 遇到**非法 JSON 会抛错，不是返回 NULL**：
  ```sql
  SELECT json_extract(CAST(x'5e' AS TEXT),'$.score');  -- ERROR malformed JSON [code 7500]
  SELECT json_extract('notjson','$.score');             -- ERROR malformed JSON [code 7500]
  ```
  而 `GET /api/essays` 的列表查询（`essays.ts:244-250`）内含
  `(SELECT json_extract(r.result,'$.score') FROM reviews r JOIN drafts d …)`，
  对**该用户全部 essay 的每条 review** 求值。
  **只要任意一行 `reviews.result` 是空串，整个列表查询就报错 → 该用户的作文列表整个打不开（500）。**
  即便改写成合法 JSON 哨兵（如 `{"__seed_ref":"…"}`），`json_extract(...,'$.score')` 返回 NULL →
  `latest_score` 变 null → **示例作文在列表里没有分数徽章**（用户可见变化，`index.js:182+` 用
  `gradeFor(e.latest_score)` 渲染）。
- **正确形态**：
  1. 新增 `reviews.score INTEGER` 列（4 B/行）→ 列表子查询改读 `reviews.score`，与 JSON 解耦。
     写入时与 `result.score` 同步；列表的「最新一条」判定**仍是 `ORDER BY r.id DESC LIMIT 1`**
     （按插入序而非 `created_at`，语义与今天完全一致）→ 实测 6 个种子用户当前都显示 19 分，改后不变。
  2. `reviews.result` 写**合法 JSON**（`{"__seed_ref":"seed:v2:review:1"}`），绝不写空串
  3. 正文常量**带版本号**（线上是 v1、代码是 v2 —— 已存在版本漂移），旧版本常量必须保留在代码里
  4. 解析收敛为单一函数 `resolveContent(row)`，**全部读点强制走它**
- **读点清单（实测穷举，9~10 处，比初版提案说的 4 处多一倍）**：

  | 列 | 位置 | 用途 |
  |---|---|---|
  | `essays.topic_text` | `essays.ts:269-275` | 详情响应 |
  | | `essays.ts:590-595` | runReview 送模 + 注入扫描基准 |
  | | `essays.ts:1462-1464` | 精修/润色 `fillTemplate` |
  | `drafts.text` | `essays.ts:308` | 详情响应 |
  | | `essays.ts:667` | runReview `stripInvisible` → 送模正文 + quote 基准 |
  | | `essays.ts:1476,1482` | 精修 `contextText` |
  | `reviews.result` | **`essays.ts:247`** | **列表 `json_extract` score → 致命点** |
  | | `essays.ts:314` | 详情响应 `normalizeReviewShape` |
  | | `essays.ts:634` | `prevReview` → 二稿注入 + improvement 对比 |

  （`src/utils/audit.ts:23` 读的是 `meta` 列而非 `result`，不受影响；种子不写 `meta`。）
- **残余风险**：今后新增读 `drafts.text` / `reviews.result` 的代码若绕过解析器，
  示例正文会**静默显示为空**（不报错，更难发现）。`npm run check`（typecheck + csp:check + inj:test）
  **覆盖不到**这类漏解析 → 必须自建断言测试（可仿 `scripts/review-guard-test.mjs`：
  断言「`content_key` 非空的行解析后 `text` 非空」）。
- **不受影响的既有机制**（已逐条核对）：silk 的 SWR 指纹 `fpData` 取自**API 响应**而非 DB
  （`essay.js:336/429/467`）→ 常量化后响应逐字节相同，指纹不变；
  `updated_at` / `draft_count` / `latest_score` 全按**行**算，骨架行照常参与；
  `ON DELETE CASCADE`、`uq_drafts_version`、`quota_events.draft_id`、
  游客接管的 `UPDATE … WHERE user_id='guest:x'` 都作用在**每用户自己的行**上，不受 content_key 影响。
- **建议**：先做 Tier 1 三条（当场省 55%，零读点风险），常量化等规模到 1 万用户再上。

#### ⑧ 题目语义检测按 topic 文本缓存（isolate 内存）—— 命中即省 2 次上游调用

- **现状**：每次批改，题目通道要发 **2 次**上游调用（`essays.ts:890` 语义检测走主模型 +
  `essays.ts:901` 预清洗走 agnes），题目文本本身**逐字相同**（同一份题、同一批学生）。
  生产实测：**23 篇作文只有 15 个不同题目** → **35% 的批改在重复检测同一个题目**。
- **改法**：按题目文本的 hash 在 isolate 内存里缓存检测结果（TTL 与现有 catalog 缓存同量级，
  例如 5~10 分钟）。命中则跳过题目通道的两次调用。
  （同一个模式在 `docs/SECURITY-GAPS.md:144` 已经提过：**「缓存：按图片 data URL 的 sha256 记忆 10 分钟
  （isolate 内存即可），避免同题多稿重复扫」** —— 那里是针对**题图扫描**的同一诉求。）
- **节省**：命中时 **8 次上游调用 → 6 次（−25%）**，外加对应 token。
- **⚠️ 安全口径要一起想清楚**：题目检测的产物喂给 `topicHit → 强制硬化`（`essays.ts:1040`）——
  这是**防线的一部分**，不是普通读缓存。缓存必须**按题目原文精确 hash**（不能模糊匹配、
  不能跨用户共享可变状态），且 TTL 不宜过长；缓存的应是「这段题目的检测结论」而不是「这篇作文的结论」。
  另：缓存命中率随**站点题目重复度**变化 —— 学生各写各的题时几乎不命中，
  命中率高的是「统一发题/同一考题反复练」的场景（实测 35%）。
- **✅ 可缓存的前提已核实**：`buildSemanticDetectUser(text)`（`prompts.ts:251-260`）的输入
  **只有题目原文**（外加 `</text>` 逃逸中和），**不含任何用户/稿件上下文**
  → 检测结论与用户无关，跨用户复用同一题目结果是安全的。
  但注意它**会 neutralize `</text>` 逃逸**，所以缓存键必须用**中和后的文本**（或原始文本 + 同一套中和逻辑），
  否则「同一段文字、不同中和结果」会串。

#### ⑨ 题目图前端重编码 WebP

- **可行性**：服务端 `validImages` 的正则**已放行 webp**（`essays.ts:87`）；OpenAI 兼容视觉与 DeepSeek 视觉
  都接受 webp；PDF/DOCX 导出侧已能处理任意 MIME（非 png/jpeg 会走 canvas 转 PNG）。
- **收益（已实测，比估算好）**：用生产真实的 11 张图（7 张题图 + 4 张手写稿）逐张重编码，
  **WebP q82 对题图 −36%~−44%**（例：`essay 3` 的 121,163 B → 74,426 B，−38.6%；
  `essay 16/17` 的 96,129 B → 50,318 B，−47.7%）。题图总量 668,349 B → 约 400,000 B（−40%）。
- **✅ 质量判据用「笔画掩码 Dice」而不是转写文本 A/B** —— 这是本次最硬的一条证据：
  笔画掩码 Dice（手写识别真正依赖的墨迹结构）在**生产真实图**上：
  | 编码 | 笔画 Dice |
  |---|---|
  | **WebP q82** | **0.988 ~ 0.996** |
  | JPEG q0.7 | 0.941 ~ 0.982 |
  | JPEG q0.5 | 0.914 ~ 0.972 |
  → **WebP 比当前存的 JPEG 更保真，而且更小**。原因：JPEG 的 DCT 块效应在笔画边缘留下振铃伪影，
  二值化后仍存活；WebP 的 VP8 帧内编码保边更好。
  Dice ≥ 0.988 意味着**只有约 1.2% 的墨迹像素有差异** → 对手写识别的质量影响可视为零。
- **⚠️ 反过来，「转写文本 A/B」这条判据本身不可用** —— 它**被模型自身的不确定性淹没**：
  同一张 JPEG 用 Agnes 3.0 Flash 重复 3 次，字符级 Levenshtein 差异就有 4 / 7 / 9 个字符（噪声底）；
  JPEG vs WebP 的差异（5~43 字符）落在同一量级 → **信号无法分离**。
  DeepSeek 上更糟：9 个同格式配对里 4 个差异高达 477~482 字符（原因是输出被 `max_tokens` 截断：
  长度 415 vs 881）。
  → **结论：不要用转写文本相似度来判定图片格式的质量影响**（噪声太大）；用笔画 Dice。
  若还要更强证据，需要固定截断、扩大样本的对照实验。
- **🔴 AVIF 直接排除（实测上游硬拒）+ 顺带发现一个潜在 bug**：真实调用上游的 MIME 接受矩阵
  （2026-11-28 实测）：

  | 车道 | jpeg | webp | png | gif | **avif** |
  |---|---|---|---|---|---|
  | LongCat | ✓ | ✓ | ✓ | ✓ | **✗ HTTP 400** |
  | DeepSeek（官方） | ✓ | ✓ | ✓ | ✓ | ✓ |
  | Agnes 3.0 Flash | ✓ | ✓ | ✓ | ✓ | ✓ |

  LongCat 的错误信息：`Unable to recognize image content. Supported formats: [bmp, gif, jpeg, png, tiff, webp]`。
  → **潜在 bug**：`validImages`（`essays.ts:87`）的白名单**放行 avif/heic/heif**，
  但 LongCat 不认 avif → **用户上传 AVIF + 选中 LongCat 车道 → 必然 attach 失败（400）**。
  这与「是否上 WebP」无关，**现在就该把白名单收紧**到实测支持的集合
  （heic/heif 三家的接受度本次完全未验证 —— 测试环境根本生成不出这两个格式）。
- **其他风险**：① 改的是**送给 VLM 的输入**；② `canvas.toDataURL('image/webp', q)`
  在不支持的浏览器上会**静默回落 PNG（更大）** —— 必须 feature-detect（检查返回值前缀）
  ③ 百度 OCR 侧按魔数推断格式，webp 支持不确定 → **手写稿照片保持 JPEG，只对题目图用 WebP**。
- **其他风险**：① 改的是**送给 VLM 的输入**；② `canvas.toDataURL('image/webp', q)`
  在不支持的浏览器上会**静默回落 PNG（更大）** —— 必须 feature-detect（检查返回值前缀）
  ③ 百度 OCR 侧按魔数推断格式，webp 支持不确定 → **手写稿照片保持 JPEG，只对题目图用 WebP**。
- **📎 澄清一个常见误解**：图片压缩**一分 AI token 都不省** ——
  `estimateImageTokens`（`src/utils/limits.ts:12-23`）是**按张计价**（DeepSeek 1024/张、通用 1600/张），
  与字节数无关。省的是 D1 存储与下行带宽；降 token 只能动调用链本身（§4）。
- **📎 也已排除**：把客户端 ≤300KB/张 压到 ≤150KB —— 生产实测 4 张手写稿原图本身就有
  190,209 / 189,449 / 209,219 / 195,135 B（二进制）≈ 253K~279K base64 字符，
  远超 150KB 预算；要压到 150KB 需 q≈0.55~0.6，此时笔画掩码 Dice 掉到 0.968~0.973（质量真降）。

---

## 4. AI 调用链（真正的持续成本大头）

一次正常批改 = **8 次上游调用**：主调用 1 + 采样 3 + 语义检测 2（正文/题目）+ 预清洗 2（正文/题目）+ B 版盲评 0~1。

实测（`reviews.meta`，13 条 3 采样样本均值）：**输入 11,256 token / 输出 7,696 token / 耗时 105 s**，
其中**采样占输入的 66%**（7,420 token）。

各车道的**实测耗时分布**（生产 `reviews.meta` 的 `elapsed_ms`，非估算）：

| 车道 | 条数 | 最小 | 均值 | 最大 |
|---|---:|---:|---:|---:|
| agnes-3.0-flash（免费通道） | 1 | 27.6 s | — | — |
| DeepSeek V4.1 Flash（免费） | 6 | 44.0 s | 70.7 s | 122.2 s |
| DeepSeek（credit / 按量计费） | 5+1 | 50.3 s | ~80 s | 118.4 s |
| LongCat-2.5（限时免费） | 5 | 82.0 s | 166.2 s | **262.6 s** |

> ⚠️ `CLAUDE.md:246` 写的「免费通道实测 18-75 秒」**已经过时**（那是更早期的样本）——
> 当前免费档实测 **44~122 s**，LongCat 最慢到 **262 s**。
> 前端**运行中**会显示真实秒数（`essay.js:846-849` 的 SSE 心跳更新 `busy-time` 为
> `NNs · 可离开，结果会自动保存`），所以只有**开始前**那句静态提示「约 1 分钟」偏乐观 —— 可校准文案，
> 不影响功能。

| 提案 | 收益 | 判定 |
|---|---|---|
| **自适应采样**（两样全等则跳过第三样） | 省 1/8 调用、~22% 输入 token | **需修正后才成立**：`median({a,a,x}) ≡ a` 可证，但 (a) `majority` 在 `b1===b2===null` 时**不等价**（`majority([null,null])===true` 而 `majority([null,null,false])===false`）；(b) `essays.ts:1047` 门槛是 `sampleSignals.length >= 3`，2 样会落回「未定档」分支、**交付分数口径改变**；(c) `harden` 路径用 `Math.min` 聚合，`min([6,6])=6 ≠ min([6,6,4])=4` —— **跳过第三样会抬高被注入污染稿的交付分**，必须保留 3 样；(d) `harden` 在 `essays.ts:1040` 才可能升级为 true，**采样发起时还看不到**；(e) 采样是「先 1 后 2」两波，改成自适应要重排波次，会损失上游前缀缓存命中（实测 cache_hit 占输入 30~84%） |
| **辅助链路压成单波并发** | p95 延迟 −1 RTT | 请求体逐字节相同，语义零变化；但会失去 topic 检测的同前缀缓存命中。<br>📌 **时间预算已由「超时问题」的另一个 agent 大幅拉高**（2026-11-28，commits `ff3ac9f` / `97a41ca`）：· catalog `budgetMs` 免费档 **300s**（`billing/src/catalog.ts:121`）；· **未配 `budgetMs` 的车道兜底从 180s 提到 600s**（`essays.ts:64`）；· 主调用 deadline 改为**发起时刻**起算（两次严格重试共享同一条绝对线），辅助链仍受路由入口 `aiDeadline` 封顶；· 并发锁 TTL 6→9→**15 min**（联动 billing `HOLD_TTL_MS`，两仓须同批发布）。起因正是生产实测：2 条批改超过旧的 180s（row 23 = 262.6 s、row 31 = 189.7 s）。<br>→ **采样段的 20s 死线（`:799` `scoreDeadline = min(now+20s, aiDeadline)`）是独立于总预算的**，压成单波并发时不必动它；但自适应采样若要重排波次（见上），必须先确认 20s 内还能跑完「2 样并行 + 条件第 3 样」，否则会因采样不足落回「未定档」分支。 |
| **付费档辅助调用关思考** | 付费批改 −16~18% 成本 | `api-config.ts:365` 只在目录条目带 `thinkingBudget`/`reasoningEffort` 时才 `thinking:'off'`；`llm:deepseek-flash` **两个字段都没有** → 3 采样每次烧 ~1,100 token 纯 reasoning。免费档 `llm:internai-flash` 已有 `reasoningEffort:'low'`。**有质量影响（采样离散度可能变），需拍板** |
| **每个批改都在「解析 agnes 车道」时消耗一个全局限流槽** | 不省 token，但**把闸门挪到真正使用时，能少占共享桶** | `essays.ts:743` 为拿「预清洗」的第二意见配置，**每次批改都 `resolveLane(c.env, userId, 'agnes')` 一次**；而 `api-config.ts:296` 在 `resolveLane` 内调 `agnesGlobalRateHit()` —— **18 次/分钟、全站所有用户共享**的桶（`rate-limit.ts:79`）。<br>⚠️ 精确机制（已核对）：**桶只在「解析车道」时扣，而预清洗的实际上游调用（`preclean.ts:46` 的 `callAI`）不经过 `resolveLane`、不再扣桶**。也就是说：**槽位被「只解析不调用」的路径消耗掉了** —— 而真正在跑预清洗的那 2 次调用**没被计入**。<br>后果：桶满时 `resolveLane` 抛 `AgnesRateLimitError` → 被 `essays.ts:745` catch → `precleanCfg` 保持 null → **预清洗整条跳过**（少一道注入防线）。<br>→ **改法**：把 `agnesGlobalRateHit()` 从「解析车道时」挪到「**真正要发预清洗请求时**」，或让 `resolveLane` 支持「只取配置、不过闸门」参数 —— 这样桶才真正对应**实际共享 key 的消耗**。<br>⚠️ **与注入防线有关**：预清洗是第 9 轮注入纵深的一环（`preclean.ts` 头注：单检测器漏检 = 零响应）。**这是「让闸门只在真用时消耗」，不是「去掉闸门」** —— 挪过去之后，预清洗的实际调用反而会被正确计入限流（现在的口径是「解析即扣、调用不扣」，两头都不准）。 |
| **付费档主调用思考预算封顶** | 单次 −33~49% 成本 | **明确有质量影响**（basis 论证密度 / issues 召回），免费档已经是 `low` 基线 |

> 📎 **自适应采样若要做，正确的形态是**（把上面 (a)(b) 一起修掉）：
> 1. 采样改成**先并发 2 样**，若 `c1===c2` **且两个 boolean 都非 null 且相等**（避开 (a) 的 null 陷阱），
>    则认定「中位数 ≡ c1、多数票 ≡ b1」→ **不再发第 3 样**；
> 2. 同时把 `essays.ts:1047` 的门槛从 `sampleSignals.length >= 3` 改为
>    `>= 2 && 两样全等` 时同样走定档路径（否则 (b) 会让分数口径漂到「未定档」分支）；
> 3. `harden` 路径**无条件保留 3 样**（(c)(d)：`Math.min` 不由两样决定，且 harden 在采样后才可能升级）；
> 4. `meta` 里把 `sample_calls_ok` / `score_samples` 如实记为 2（审计口径要跟着变）。
> → 这套改完才是**分布严格等价**（不是「近似」）。不做这四步的版本会**静默改变交付分数**。
| **🔴 结算漏计** | 不是省钱，是**平台少收钱** | `essays.ts:1123` 是 `lastUsage = raw.usage`（**覆盖不是累加**）→ 第 1 次尝试失败烧掉的 token 从不进结算。**已核对 billing 侧**（`Yuer6327-billing/src/catalog.ts:354-380` 的 `actualCostMicro`）：token 计价服务的收费额**只由 `promptTokens`/`completionTokens` 决定**（`calls` 仅用于 usage_logs 记账与 per-call 计价），所以漏掉的 token 是**真的少收了钱**。<br>`calls: 1 + sampleCallsOk + auxCallsOk` 也把重试的主调用算成 1 次。生产 32 条里有 1 条 `attempts=2`（row 27：`ms=118,431`，meta 只记了第 2 次的 6,941 输入 token）。**零质量影响，纯口径修正** |

> 📎 **关于 traces 采样（可选，非省钱）**：把 `traces.head_sampling_rate` 从 1 降到 0.1，
> 代价只是**部分请求没有链路 trace**（可从 logs 的 invocation_log 补出 method/path/status/耗时），
> 运行时行为零变化。当前账单本来就是 $0，降采样不省钱 —— 它的唯一价值是
> **为流量增长买保险**（静态资源请求也会各产生一条 trace，而它们诊断价值≈0；
> 若调用量涨 20 倍，traces 会先撞额度/开始产生费用）。**logs 必须保持 100%**（见 §5.4 的机制说明）。

---

## 5. 前端 / 基础设施

### 5.1 工作台首屏白下载 30 KB

`essay.js` → `export.js` → `word-report.js` + `pdf-report.js` 是**静态 import 链**，
导出模块只有点「导出」才需要。实测传输量（brotli/gzip 后）：

| 文件 | 传输 |
|---|---:|
| essay.js | 26,482 B |
| swup.js | 12,227 B |
| style.css | 10,953 B |
| api.js | 9,335 B |
| silk.js | 3,190 B |
| export.js | 2,524 B |
| theme.js | 912 B |
| **word-report.js** | **13,796 B** |
| **pdf-report.js** | **16,217 B** |
| **合计** | **95,636 B** |

→ 改 `import()` 动态加载，**首屏少 30,025 B（占 31%）**。注意 swup 的 SPA 切页要能动态加载模块
（`swup.js:108-118` 已有 `import()` + Promise 缓存的现成模式），且 CLAUDE.md 的 `?v=` 版本卫生要同步 bump。

### 5.2 批改中轮询重复下载题图（轮询次数已被超时 agent 拉高到 200 次）

`essay.js:324-338`：每 3 s 拉一次 `GET /api/essays/:id`。
⚠️ **轮询上限已被「超时问题」的另一个 agent 从 60 次（180 s）改成 200 次（10 min）**
（commit `97a41ca`「恢复轮询覆盖 10min」，为覆盖拉高后的批改链最坏时长）→
**这条的浪费被放大了 3.3 倍**：有题图的作文在批改期间会重复下载同一张图 **最多 200 次**
（128 KB 题图 ≈ **24 MB 下行**；原 60 次时约 7 MB）。

该响应**含完整题图 data URL** → 加一个只回批改 id 的轻量端点即可，
或让轮询走 `?fields=reviews` 之类的窄投影。
（`silk.js` 的 `stripHeavyImages` 只保护 sessionStorage，保护不了网络传输。）

> 📎 **与超时工作流的交叉点**：轮询上限、批改时长预算、并发锁 TTL 现在是**同一个问题域**。
> 若那边还要继续调 3 s × N 的轮询节奏，**这个轻量端点就更值得先做** ——
> 否则每次调 N 都要同步调这条的下行量。

> 📎 顺带证实「手写原图从来没到过客户端」：`essay.js:391-406` 的 `stripHeavyImages` 里有
> `drafts[].ocr_images` 的剥离分支，但详情接口只返回 `ocr_image_count`、**不返回 `ocr_images`**
> → 该分支恒为假，一直是死代码。这与 §3 ① 的结论互相印证：**照片存了 3 个月、从未流向任何客户端**。

### 5.3 静态资源缓存头

实测 `Cache-Control: public, max-age=0, must-revalidate` —— 每次回访都要 304 往返。
可改 `immutable`（配合 `?v=` 版本号），但**漏 bump `?v=` 会让用户最长 TTL 拿不到新代码**，
建议先 7 天并加 CI 守卫。
⚠️ **`public/_headers` 是 Pages/Netlify 特性，Workers Static Assets 不支持**（本仓也无此文件）；
头要靠 Worker 响应头或 wrangler 配置出，且 `withSecurityHeaders` 重建 Response 时
必须改**原始** `res.headers`，否则会被资产自带的头覆盖。

### 5.4 被验证推翻的几条（不要做）

| 提案 | 为什么不做 |
|---|---|
| `GET /api/essays` 的 0 行写查询 | D1 按**行**写计费，0 行写**不计费**；现在全库 22 次写查询/天，可忽略 |
| 降 traces 采样率 | 收益不成立（**为增长买保险**而非省钱）：当前流量占免费额度 0.27%，账单本来就是 $0。<br>**但降 logs 采样率是真实质量回归 —— 见下方机制说明** |
| **降 logs 的 `head_sampling_rate`** | 🔴 **`head_sampling_rate` 采样的是「请求」不是「日志行」**（[官方文档](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)）：被采样的请求其上下文内**全部**日志都会被收集；**未被采样的请求，其 `console.error` 整体丢失**。Workers Logs **没有** tail sampling /「只留错误」旋钮 → 降采样 = 直接丢生产排障入口。<br>本仓的 `console.error` 是生产排障的唯一入口（`src/index.ts:63` 的 `[unhandled]`、`auth.ts` 的令牌缺失/契约漂移告警、`billing.ts:43` 的 `WRITING_INTERNAL_TOKEN` 缺失告警）→ **logs 必须保持 100%**。<br>（Free 额度：200,000 日志事件/日；2026-12-01 起改按 GB 计费，Free 0.5 GB/日摄入 + 7 天留存） |
| `run_worker_first` 改数组 | schema 支持，但漏掉任一 HTML 路由 → 该页**丢失 CSP**（安全头对 HTML 是命门）。除非逐一枚举 + 逐条测 CSP，否则不做 |
| 删 `quota_events` 的游客行 | `draftReviewed()`（`quota.ts:84-89`）**没有 day 过滤** + `uq_quota_guest_draft_lane`（0008）靠行存在 → 删行会让游客「每稿一次」**永久失效**且并发可双评。**只能删 member 行与 `draft_id IS NULL` 的游客 ocr 行**（见 §5.6 的更精确判据） |
| 把 quota 清理挂在读路径上 | `getQuotaConfig` 是**每请求都会走**的读路径，还有「每调用 50 查询」上限；每个 isolate 各扫一次 → 可能打爆 D1 免费档 500 万行读/日。应改用 `wrangler.toml` 的 `[triggers] crons`（免费档支持 cron）定时清理 |
| 迁 R2 / 外部存储 | 用户明确拒绝（要压缩不要搬运） |
| 用 `public/_headers` 设缓存 | Workers Static Assets 不支持该文件 |

### 5.5 零星

- `GET /api/auth/me` 的 `wallet()`（`billing.ts:126`）**无缓存** —— 每次会话预热都打一次 billing。
- `defaultLane()` → `billing.byokStatus()`（`api-config.ts:242`）**无缓存** —— 每次成员请求都打。
- `rate-limit.ts` 的 `gc()` 在 `buckets.size >= 500` 后**每次请求都做全表 O(n) 扫描**；`guest:ip:*` 键随 IP 增长。
- **结构性无界的表**（行数随用量线性增长，与「浪费」不同 —— 批改记录本身就是业务数据）：
  `reviews`（最重，5.6 KB/行）、`polishes`（停写 result 后 ≈180 B/行）、`quota_events`（≈70 B/行）。
  `essays`/`drafts` 随写作量增长属业务本身。真正要治的是**每行的字节数**（见 §3 ①②③），
  而不是删行 —— `quota_events` 的安全回收判据见 §5.6。
- `idx_reviews_user_created` / `idx_reviews_essay` 覆盖情况已用 `EXPLAIN QUERY PLAN` 逐条核对。
- `api_keys` 表（BYOK 迁 billing 前的遗留）**全仓已无任何读写点** ——
  `src/routes/settings.ts:4` 明确写着「不再读写本地 api_keys 表」。实测还留着 1 行
  （`provider='agnes'`、`encrypted_key` 41 B、2026-10-25 建）—— 一个**再也不会被使用的加密密钥**。
  字节数可忽略，但属于该清的历史遗留（删除需用户拍板，且属不可逆）。
- 同源的还有 `src/utils/crypto.ts`：**全仓零 import**（`assertStrongSecret` / `hashPassword` /
  `verifyPassword` / `encryptApiKey` / `decryptApiKey` 全部无调用方），
  以及生产环境里的 `ENCRYPTION_KEY` secret —— 统一认证接管账号体系后这套本地凭据设施已整体退役。

### 5.6 `quota_events` 的安全回收判据（比「按 day 删」更精确）

`quota_events` 的 5 个读点已逐个穷举：`usedCount`（`quota.ts:70`，**永远带 `day` 过滤**）、
`draftReviewed`（`quota.ts:86`，**不带 day**，但只在 `isGuest` 分支被调）、
`recordGuestOcr`（`:325`，带 day）、路由层日额度守卫（`essays.ts:1320-1322`，带 day）、
路由层每稿守卫（`essays.ts:1324-1329`，仅 `isGuestLane`）。
→ **唯一不能按时间删的是游客的 review/longcat 计数行**（`draftReviewed` 无时间窗 +
`uq_quota_guest_draft_lane` 靠行存在提供并发硬约束）。

但「游客行一律不能删」又太粗 —— 下面两类游客行**已经是死重**，可以安全回收：

1. **稿已删的行**：`drafts.id` 是 `AUTOINCREMENT`（`0001_init.sql:46`），删稿后 id 不复用
   → 指向已删稿的计数行，其 `draft_id` 再也不会被 `draftReviewed` 命中（该稿不存在了），
   唯一索引里那一条也失去意义。
2. **接管后失效的行**：`takeoverGuestData`（`auth.ts:205-219`）只 UPDATE
   `essays/drafts/reviews/polishes`，**不改 `quota_events`** →
   游客登录后，那行计数仍是 `user_id='guest:xxx'`，而它指向的稿已变成会员的稿
   → `draftReviewed` 用会员 id 查不到它 → 约束已随接管易主而失效，行成为死重。

**实现要点**（两条都容易踩坑）：

- **别挂在读路径上**：`getQuotaConfig` 是每个请求都会走的读路径，还有「每调用 50 查询」上限；
  每个 isolate 各扫一次会打爆 D1 免费档的行读预算 → 用 `wrangler.toml` 的
  `[triggers] crons`（免费档支持 cron）+ `export default { fetch: app.fetch, scheduled }`。
- **别按 `day` 扫**：`quota_events` 没有 `day` 索引，`DELETE … WHERE day < ?` 的计划是
  **全表 SCAN**（`EXPLAIN` 实测），随表增长会撞单查询行读上限。
  → 改按 `id`（AUTOINCREMENT 单调递增，旧行 id 小）划区间，且**分批 LIMIT 2000**
  （批量删除接近容量上限时 D1 会报 limit-exceeded）。

---

## 6. 需要你拍板的三件事

0. **🔴 一个现存缺陷（不是节省项，但建议顺手修）**：图片 MIME 白名单放行了 `avif`，
   而 LongCat 实测硬拒（`Supported formats: [bmp, gif, jpeg, png, tiff, webp]`）→
   用户上传 AVIF + 选中 LongCat 车道 = 必然 400。
   涉及 `src/routes/essays.ts:87` 与 `src/routes/ocr.ts:41/172` 的正则。
   → 收紧到实测支持的集合即可（heic/heif 三家接受度未验证）。
1. **历史 `ocr_images`（1.05 MB）删不删？** 停写是零影响；删除是不可逆的。当前 UI 不显示原图，
   但删了就再也拿不回来 —— 建议先只停写，历史数据留到确认不再需要「对照原图」功能时再清。
   ⚠️ 另注：`docs/SECURITY-GAPS.md:222` 的 P2 图片指纹工单**计划用这一列的 sha256**，
   若近期要开工 P2，两边得一起设计（见 §3 ①）。
2. **题目图要不要上 WebP？** 收益实测 **−36%~−44%**（题图 668 KB → 约 400 KB），
   质量判据用**笔画掩码 Dice**：WebP q82 = **0.988~0.996** vs 当前 JPEG q0.7 = 0.941~0.982
   → **WebP 更保真且更小**，对识别质量影响可视为零。
   （注意：别用「转写文本 A/B」判定 —— 那个噪声太大、已被实测证伪。）
   🔴 **AVIF 直接排除**（见第 0 条）。
   手写稿照片建议保持 JPEG（百度 OCR 侧不冒险）。
3. **种子正文常量化现在做还是等规模？** 现在做收益 12.8 KB/用户（当下 6 个用户 = 77 KB），
   1 万用户时才值 123 MB；但它要动 4 张表 + 9~10 个读点 + 新增 `reviews.score` 列，
   且漏解析会**静默显示空正文**。建议等 Tier 1 三条落地、规模逼近 1 万用户再做。

---

## 7. 如果只做一件事

**① 停写 `drafts.ocr_images`。**

- 单点省下 1.05 MB —— **全库 51.6%**，比种子 + reviewed_text + polishes 三项加起来还多；
- **同时止住增长**：每篇拍照稿少落 525 KB，这是随用量线性增长的最大口子；
- **附带收益**：每次载入该作文详情少读 525 KB（行读计费），轮询期间少传 8 MB；
- **零读点风险**：全仓 grep 证实前端无任何读取点，OCR 链路不碰 D1，导出不含它；
- 改动量：一个写点 + 一个入参字段（`essays.ts:423/445`）。

**若想要「零数据丢失」的第一步**：先做 **①-b**（`SELECT d.*` → 显式列清单）。
它不改任何数据，只是别把图片整列搬进 Worker —— 改完立刻省下每次详情/批改的 ~525 KB 读放大，
存量照片原封不动，随时可以再决定要不要清。

其余各条按 §3 顺序跟上即可。

---

## 附：节省量速查（字节口径，全库 2,035,381 B）

| 阶段 | 内容 | 节省 | 占全库 |
|---|---|---:|---:|
| **Tier 1** | ① 停写 `ocr_images` 1,049,874 + ② `reviewed_text` 归零 44,401 + ③ `polishes` 摘要 21,842 | **1,116,117 B (1.06 MB)** | **55%** |
| Tier 2 | ⑤ base64 → BLOB（图片字节的 25%） | ~430,000 B | +21% |
| Tier 2 | ⑥ 删 3 个冗余索引 | 少量字节，写放大↓ | — |
| Tier 3 | ⑨ 题目图 WebP（实测 −36%~−44%） | ~260,000 B | +13% |
| Tier 3 | ⑧ 题目检测缓存（**不占 D1**，省上游调用） | 命中时 8 → 6 次调用（−25%） | 题目重复率 35% |
| Tier 3 | ⑦ 种子常量化（1 万用户时） | 12.8 KB/用户 | 规模相关 |

**增长的止血点**（比存量更重要，因为它们随用量线性增长）：

| 每次操作 | 现在落库 | 改后 |
|---|---:|---:|
| 拍照建稿（2 张） | ~525 KB | **0** |
| 成功批改 | result 5.6 KB + reviewed_text 1.3 KB | 5.6 KB |
| 一次润色 | ~1.8 KB | ~0.2 KB |

前端的 30 KB 首屏白下载（§5.1）与轮询重复传图（§5.2）不占 D1，但直接吃用户带宽与 Worker 请求数。

---

## 8. 执行记录（2026-11-28/29，工单 HANDOFF-RESOURCE-2026-11-28 全项落地）

| 工单项 | commit | 结果与实测偏差 |
|---|---|---|
| 【A】拒收 AVIF | `f0c75b7` | `limits.ts` 单源 `ALLOWED_IMAGE_RE`（png/jpe?g/webp/gif/bmp），essays/ocr 三处正则收敛，文案列明支持格式 |
| 【B】删历史手写照片 | `f0c75b7` | 停写停读删死端点 + 迁移 0010 清存量 2 行 1,049,874B；删除前全库备份（backup-pre-resource-2026-11-28.sql） |
| 【E】五件套 | `207ac1d` | SELECT 列清单×4 / reviewed_text 相等置 NULL（迁移守卫式）/ polishes 摘要化 / 3 冗余索引 / **结算漏计 mergeUsage**；迁移 0011 |
| 【C】题目图 WebP | `ec4620a` | `compressImageFile` 分档 + feature-detect；手写稿保持 JPEG（百度 OCR 魔数口径） |
| 【D】种子常量化 | `855e379` | **对工单 §6.8 的关键修订**：生产实测种子存在**四个世代**（6 用户三批次、review 7 种字节形态），按 title 全量回填会把 B/C 批次用户正文静默换成别的世代 = 数据损坏 → 改为**逐字节匹配回填**（0013 由生成器产出）；常量集 11 key 全世代并存，11/11 sha256 对照生产导出逐字节校验；essays.topic_text 保持写真值（§6.5 建议）；polishes 不加 content_key（E5.3 已摘要化）；0009 reviews.score 独立列前置；seed:test 并入 check |
| §5.6 agnes 共享桶 | `ec4620a` | 归属超时/限流域（本执行 agent 职责）：resolveLane `consumeAgnesSlot:false` + preCleanChannel 真正发请求时扣 |
| §9 文档 | 本 commit | CLAUDE/SECURITY-GAPS P2/AUDIT P1-4 更新；crypto.ts + api_keys 表退役（0015） |

另：本审计范围外、但与本文 §4/§5.2 交叉的超时专项已全量落地——批改迁 Cloudflare Workflows（P2，
commit `4967632`，轮询 3s×∞ 直至完成）、车道预算 600s（billing `9935829`）、并发锁 D1 化 + 429 订阅
在飞任务（P1）。§5.2 的「轮询重复下载题图」随轮询端点化自然消解（轮询只回任务状态，不再拉全量详情）。

### 8.1 审计循环 R1 修复（2026-11-29，独立子代理审计揪出）

| 发现 | 修复 |
|---|---|
| 🔴 详情响应 `drafts[].text` 未走 resolveSeedContent——种子骨架行正文全空（详情/编辑/导出） | 详情 drafts SELECT 补 `d.content_key` + `text: resolveSeedContent(...)` |
| 🔴 seed.ts 骨架 INSERT 绑定数错误（reviews 少内层 essayIdSub 一对、polishes 同）——新用户种子创建永远失败且列表加载反复重试 | 两条 reviews + polishes 绑定补齐（7/7/6 占位符），加绑定序注释 |
| 🟠 swup.js/auth.js 内容变更（api.js import 戳）但其页面装载戳漏 bump | 全站 swup/auth 戳 → 20261128b（6 个 HTML） |
| 🟡 前端拍照建稿仍上传 ocr_images 死载荷（每张 ~0.3-0.9MB） | createDraft 不再发送 + ocrImages 死变量清理 |
| 🟡 0011 polishes 摘要化漏全文润色行（无 $.versions） | 补 `$.paragraph_changes` OR 分支 |

### 8.2 审计循环 R1（P1/P2 迁移对账）修复（2026-11-29）

审计结论：迁移核心语义保真（错误码/横幅口径/meta/盲评采样链/计费口径逐项对账成立，ai-chain
仅 4 处全有注释背书的有意差异）。修复审计揪出的三个异常时序问题与外围健壮性项：

| 发现 | 修复 |
|---|---|
| 🟠-1 「review 已落库但 job=failed」错标（quotaState/finalize 在 INSERT 后抛错、清扫误杀、persist 超时三条路径）→ 用户重试 = 付费双烧 | 0014 加 `review_id` 对账列；INSERT 成功立即回填；quotaState 非阻断化；finalize complete 带 2 次重试；run() 兜底/cron/GET 懒清扫统一走 `finalizeJobAfterFailure`（review_id 非空 → 补记 recovered-complete，绝不标 failed）；清扫不再取消已落库实例 |
| 🟠-2 裕度论证漏掉 Workflow 调度延迟（hold 从 POST 起算） | prepare 步加排队守卫：`startedAt` 超 3 分钟 → 502 失败退款（尚未烧任何上游调用）；注释写明零排队前提 |
| 🟠-3 前端轮询无界（持久 5xx / job_id 缺失 → 永挂） | pollReviewJob 22min 总时长封顶 + submit 响应 job_id 存在性防御 |
| 🟡-1 createReviewJob 非 UNIQUE 错误不释放 hold | throw 前 releaseQuietly |
| 🟡-2 批改↔润色互斥不对称、注释 overclaim | 注释改为如实描述（单方向可靠，反向同 isolate 尽力）——闭合需 polish 落 D1 行，暂不做（低频短任务） |
| 🟡-3 429 订阅路径结果可能注入错稿 | pollReviewJob 返回 {body, draftId, essayId}，按 job 归属落地 |
| 🟡-4 resumePendingReview 对失败任务无收敛（10min 空转 + marker 永存） | marker 记 job_id；每 30s 查一次任务终态即清 marker 收口 |
| 🟡-5 又 5 个文件内容变、自身戳漏 bump（export/word-report/pdf-report/admin/settings） | 全部 bump，grep 校验零残留 |
| 🟡-6 Workflow run() 签名注释与文档相反 + 无形状断言 | 注释改中性（两种参数序均兼容）+ 入口 env.DB 形状断言（异常显式报错而非静默错绑） |
| 🟡-7 hold 估算丢 provider/model（byok 恒 1600/图） | 已知取舍注释（方向多估安全，settle 多退少补） |
| 🟡-8 0014 部署顺序未写进 wrangler.toml | wrangler.toml 注明「迁移先于 deploy」 |
| 🟡-9 meta.elapsed_ms 口径漂移 | 注释注明含调度延迟，仅观测字段 |

### 8.3 审计循环 R2 复审修复（2026-11-29）

R2 复审结论：R1 修复的其余维度全部核对通过（对账链/兼容层/戳/迁移幂等/依赖图），但揪出
1 🔴 + 1 🟠 + 2 🟡：

| 发现 | 修复 |
|---|---|
| 🔴 seed.ts 第二条 reviews INSERT（review:2）绑定数仍错——R1 只补了 review:1 与 polishes（该行为未改动上下文行而漏网） | 绑定补齐 7/7；**新增静态断言**（seed-content-test 对 seed.ts 全部 INSERT 做「占位符数===绑定数」扫描，含 essayIdSub/draftIdSub 内插递归展开），CI 层拦死此类缺陷 |
| 🟠-1 「review 落库绝不标 failed」不变量三个残余破口 | ① finalizeJobAfterFailure 的对账 SELECT 失败改为上抛（未知态绝不标 failed；run() catch 留 running 下轮重试、cron 逐 job 容错、GET 500 后前端轮询重试）② markJobReviewId 同款 2 次重试 ③ GET 对「failed 且 review_id 非空」自愈返回 recovered-complete；persist 尾部加 recoverToComplete（failed→complete 单向翻正）|
| 🟡-1 migrate.js 重放容错会静默跳过首条 ignorable 错误后的语句 | 0009 改单 ALTER（score 回填移至 0013 头部，哨兵替换前）；0014 三语句全 IF NOT EXISTS；0012 注明重放限制与响亮失败兜底 |
| 🟡-2 GET 懒清扫用陈旧快照判 status | finalizeJobAfterFailure 返回真实终态 {status, resultJson} |

⚪ 备忘（已核不改）：env 断言在 try 外（显式报错设计意图，job 行由清扫收尾）；canceled 无生产者；
排队守卫 ~24s 超窗 vs billing settle 赢 cron 4.6min，漏计概率可忽略。

### 8.4 审计循环 R3 复审（2026-11-29）——零阻断放行

R3 结论：**无 🔴/🟠，零阻断可发布**。静态断言有效性经独立实测证明（review:2 改回 5 参数形态
时 seed:test 必红）；finalizeJobAfterFailure 三链推演成立；迁移加固推理成立；空库部署兼容通过。
🟡-1（finalize 落 0 行不抛错的绕过路径）发布前一行修掉（persist 尾部按 boolean 分支翻正）；
🟡-2（mark 彻底失败的深洞，需反向对账锚 reviews.meta.job_id）按审计意见挂账；其余 ⚪ 备忘挂账。

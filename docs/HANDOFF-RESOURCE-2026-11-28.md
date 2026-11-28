# 交接工单 · 资源压缩四件套（2026-11-28）

> ✅ **已执行完毕（2026-11-28/29）**：A/B/C/D/E + §5.6/§9 全项落地，commits `f0c75b7` → `4967632` + docs commit。
> 对工单的两处修订见 RESOURCE-AUDIT §8 执行记录：§6.8 种子回填改**逐字节匹配**（生产实测种子存在四个世代、
> review 共 7 种字节形态，原方案的 title 全量回填会静默换掉 B/C 批次用户正文 = 数据损坏）；
> polishes / essays.topic_text 不加 content_key（前者零读点且已摘要化，后者 261B×3 读点不值得动）。


> **致执行 agent**：本文件是**完备的、可直接施工的**工单。所有数字都来自生产库实测，
> 所有行号都按**当前 HEAD**（含超时 agent 的 `ff3ac9f` / `97a41ca` 两个 commit）核对过。
> 请**逐项施工、逐项自测**，不要自行改动本工单之外的语义。
>
> **背景文档**：[`docs/RESOURCE-AUDIT-2026-11-28.md`](RESOURCE-AUDIT-2026-11-28.md)（完整审计与量化依据）。
> 本工单是它的**可执行摘要 + 施工细节**。

---

## 0. 用户已拍板的范围（照做即可，不要再问）

| # | 决策 | 状态 |
|---|---|---|
| **A** | **拒收 AVIF**（服务端白名单收紧） | 待做 |
| **B** | **删除历史手写稿照片**，**保留题目照片**；OCR 文字内容保留 | 待做 |
| **C** | **题目图上 WebP** | 待做 |
| **D** | **种子正文常量化**（content_key + 列级 copy-on-write） | 待做 |
| **E** | 顺带修 `SELECT d.*` 读放大、冗余索引、`reviewed_text` 归零、`polishes.result` 摘要 | 待做（工单 §5） |

**不属于本工单**：批改超时 / 524 / 429 / 队列化 / 重试退避 —— 已有另一个 agent 专项处理
（commits `ff3ac9f`、`97a41ca`）。**不要动** `budgetMs`、主调用 deadline、并发锁 TTL、轮询节奏。

---

## 1. 关键前置事实（务必先读，否则会做出错的实现）

### 1.1 D1 限额（此前普遍搞错）

- **单库硬上限：Free 500 MB / Paid 10 GB**（[官方 limits](https://developers.cloudflare.com/d1/platform/limits/)）
- 「5 GB」是**账号级存储计费额度**（所有 D1 库共享），**不是单库上限**
- 账号级：5 GB 存储 / 500 万行读·日 / 10 万行写·日；**单行上限 2,000,000 B**（TEXT/BLOB 同限）
- 当前本库 2.23 MB / 500 MB = **0.45%**

### 1.2 字节计量口径（用错就全错）

**必须用 `LENGTH(CAST(x AS BLOB))`**。SQLite 的 `LENGTH(text)` 返回**字符数**，中文会低估 3 倍。

### 1.3 生产库当前快照（2026-11-28 21:50 实测，`writing-assistant-db`）

| 表.列 | 字节 | 行数 |
|---|---:|---:|
| `essays.topic_images` | 668,349 | 7 篇有图 |
| `drafts.ocr_images` | **1,049,874** | **2 篇有图**（draft 31 = 510,681；draft 32 = 539,193） |
| `reviews.result` | 185,034 | 33 行 |
| `reviews.reviewed_text` | 44,401 | 33 行 |
| `drafts.text` | 47,284 | 33 行 |
| `polishes.result` | 21,842 | 7 行 |
| `reviews.meta` | 13,226 | 33 行 |
| `essays.topic_text` | 5,371 | 23 行 |
| **合计** | **2,035,381** | — |

- `topic_images` 的 7 篇：`id 3 / 8 / 13 / 16 / 17 / 20 / 24`
  （其中 **16 与 17 的载荷逐字节相同**，各 128,199 B —— 真实重复）
- `ocr_images` 的 2 篇：**essay 20**（draft 31，标题「欣赏名画」）、**essay 24**（draft 32，标题「青少年网红梦」）
- `reviews.reviewed_text` 与对应 `drafts.text`：**33/33 逐字节相同**
- 题目文本：**23 篇作文只有 15 个不同题目**（35% 重复）

### 1.4 ⚠️ 种子常量存在版本漂移（常量化必须处理）

- **线上存量**是 **v1**：`drafts.text` = 605 / 623 B，`reviews.result` = 3,815 / 2,828 B
- **当前代码** `src/sample/seed.ts` 是 **v2**：`DRAFT_1` = 1,045 B、`DRAFT_2` = 1,097 B、
  `REVIEW_1` JSON = 4,054 B、`REVIEW_2` JSON = 3,182 B
- → **v1 与 v2 内容不同**。若用 content_key 指向常量，**必须先把 v1 的原文从生产库导出来存进代码**，
  否则那 6 个已种用户的示例会被悄悄换成 v2（等于单方面改了他们的作文）。

**导出 v1 的方法**（一次性，执行时做）：
```bash
node node_modules/wrangler/bin/wrangler.js d1 execute writing-assistant-db --remote \
  --command "SELECT r.id, r.result, r.reviewed_text FROM reviews r JOIN essays e ON e.id=r.essay_id WHERE e.title='示例：The Power of Habits' ORDER BY r.id LIMIT 2;"
# drafts 同理：SELECT d.version, d.text FROM drafts d JOIN essays e ON e.id=d.essay_id WHERE e.title='示例：The Power of Habits' ORDER BY d.version LIMIT 2;
```
把 v1 的 `DRAFT_1/DRAFT_2/REVIEW_1/REVIEW_2` 完整内容**另存为 `SEED_CONTENT_V1`**，
与 v2 常量并存，key 分别带 `:v1` / `:v2` 后缀。

### 1.5 前端已有 `import()` 动态加载模式（照抄）

`public/js/swup.js:108-118` 的 `preloadModule(src)` 用 `import(src)` + Promise 缓存。
导出模块改动态加载时用同一套写法。

### 1.6 版本参数卫生（改前端必做）

CLAUDE.md 规定：静态文件内容变了 → 装载它的 URL/import 说明符的 `?v=` 必须同步 bump，
否则浏览器回访会 import 旧副本（同一模块双实例化 → `sessionCache` 分裂 / 游客 `wg` cookie 双发）。
- `api.js?v=` 共 **9 处** import 说明符（改 `api.js` 必须全量 grep）：
  `admin.js:14`、`auth.js:7`、`essay.js:10`、`export.js:10`、`pdf-report.js:27`、
  `settings.js:6`、`swup.js:464`、`word-report.js:31`、`index.js:8`
- 当前 `?v=` 值：`api.js` / `essay.js` / `export.js` / `index.js` / `settings.js` / `admin.js` /
  `auth.js` / `swup.js` / `word-report.js` / `pdf-report.js` = `20261127a`；
  `silk.js` = `20261121a`；`theme.js` = `20261027c`；`style.css` = `20261122b`

---

## 2. 【A】拒收 AVIF —— 三处白名单收紧

### 2.1 实测依据（真实调用上游，2026-11-28）

| 车道 | jpeg | webp | png | gif | **avif** |
|---|---|---|---|---|---|
| LongCat | ✓ | ✓ | ✓ | ✓ | **✗ HTTP 400** |
| DeepSeek（官方） | ✓ | ✓ | ✓ | ✓ | ✓ |
| Agnes 3.0 Flash | ✓ | ✓ | ✓ | ✓ | ✓ |

LongCat 原文：
`Unable to recognize image content. Supported formats: [bmp, gif, jpeg, png, tiff, webp]`

→ **现存缺陷**：白名单放行 avif，用户上传 AVIF + 选 LongCat 车道 = **必然 400**。
`heic`/`heif` 三家接受度**完全未验证**（测试环境生成不出这两个格式）→ 一并去掉。

### 2.2 改法（3 处，1 处正则）

`src/utils/limits.ts` 里加一个共用常量，避免三处正则继续漂移：
```ts
/** 上游实测支持的图片 MIME（2026-11-28）：
 *  longcat/deepseek/agnes 共同支持集；avif 被 longcat 硬拒（400），heic/heif 未验证。
 *  详见 docs/RESOURCE-AUDIT-2026-11-28.md §3 ⑨。 */
export const ALLOWED_IMAGE_MIME = 'png|jpe?g|webp|gif|bmp';
export const ALLOWED_IMAGE_RE = new RegExp(`^data:image/(${ALLOWED_IMAGE_MIME});base64,`, 'i');
```
然后：
- `src/routes/essays.ts:87` → 用 `ALLOWED_IMAGE_RE`
- `src/routes/ocr.ts:41` → 用 `ALLOWED_IMAGE_RE`
- `src/routes/ocr.ts:172` → 用 `ALLOWED_IMAGE_RE`

⚠️ **注意 `ocr.ts:41` 的用法不同**：它是 `dataUrl.match(...)` 取 `m[0].length` 来切掉前缀，
改写时要保证 **`m[0]` 仍是完整前缀**（含 `;base64,`），否则 base64 会被截断。

### 2.3 验收

- 上传 AVIF → 400，错误文案要说清支持哪些格式
- 上传 webp → 仍被接受
- `npm run typecheck` 通过

---

## 3. 【B】删除历史手写稿照片（保留题目照片 + OCR 文字）

### 3.1 前提：这些照片**从来没有任何读取点**（已逐条核对）

- `GET /api/drafts/:id/images`（`essays.ts:325-333`）—— 前端**从未调用**
  （`grep -rn "/images" public/js/` 零命中；`api.js` 里根本没有对应方法）
- `ocr_image_count`（`essays.ts:311`）—— 服务端算出后**前端从不渲染**
- 导出报告只含 `topic_images`（`essay.js:1703`），**不含** `ocr_images`
- OCR 链路不碰 D1：`src/routes/ocr.ts` 全文件无 `DB.` 调用 → 图片直送 OCR API，
  **返回的是纯文本**，`drafts.text` 存的是文字，**与照片无关**
- `handwriting_score` 是**独立 REAL 列**，不依赖图片
- `public/js/essay.js:391-406` 的 `stripHeavyImages` 里那个 `drafts[].ocr_images` 剥离分支
  **恒为假**（详情接口只返回 `ocr_image_count`、不返回 `ocr_images`）→ 一直是死代码

**历史沿革**：`docs/AUDIT.md` 的 P1-4（已标记完成）当年为了「详情响应别再带 3.6 MB 原图」
专门拆出了 `GET /api/drafts/:id/images`，并写明「前端『查看原图』时按需拉」——
**但那个 UI 至今没做**。照片存了 3 个月、读了 0 次。

### 3.2 改法（4 处）

**① 停写新照片** —— `src/routes/essays.ts:408` / `:423` / `:445`
```ts
// 停写 ocr_images：照片无任何读取点（详见 docs/RESOURCE-AUDIT-2026-11-28.md §3 ①）。
// OCR 文字已存在 drafts.text、书写质量在 handwriting_score 列，二者都不依赖图片。
```
- `:408` 的入参类型 `ocr_images?: string[]` —— **保留字段**（兼容旧前端），只是不再落库
- `:423` 的 `const img = validImages(body.ocr_images)` —— 保留校验（防止超大 body 混进来），
  但**不再把 `img.images` 传给 INSERT**
- `:445` 的 INSERT 列清单里去掉 `ocr_images`，改为不写（或写 NULL）

**② 停读历史照片** —— `src/routes/essays.ts:311`
```ts
ocr_image_count: 0,   // 不再持久化手写原图
```
（或保留 `json_array_length` 但结果恒为 0 —— **建议直接写 0 并加注释**，
否则 `SELECT d.*` 仍会把整列拖进 Worker，见 §5.1）

**③ 删掉那个从未被调用的端点** —— `src/routes/essays.ts:325-333`
`GET /api/drafts/:id/images` 可以**直接删掉**（无调用方）。
若想保守，保留但改为返回 `{ images: [] }`。
> ⚠️ 删之前 grep 一遍全仓（含 `scripts/`、`docs/`）确认没有别的地方引用。

**④ 删历史数据** —— 一次性迁移，`migrations/0010_drop_ocr_images.sql`
```sql
-- 2026-11-28：删除历史手写稿原图（用户已拍板）。
-- 依据：全仓零读取点 —— GET /api/drafts/:id/images 前端从未调用、ocr_image_count 从不渲染、
-- 导出只含 topic_images、OCR 链路不落库（src/routes/ocr.ts 无 DB. 调用）。
-- OCR 文字（drafts.text）与书写质量（handwriting_score）不受影响。
-- 题目照片在 essays.topic_images，不在本迁移范围内。
UPDATE drafts SET ocr_images = NULL WHERE ocr_images IS NOT NULL;
```
- ⚠️ **SQLite 的 `UPDATE` 只把页放回 freelist，不保证文件物理变小**。
  迁移后库文件大小可能不变（D1 的 VACUUM 行为未在官方文档说明）→ **跑完实测 `d1 info` 看
  `database_size` 是否真的降了**，没降也不影响正确性（空间在 D1 内部被复用）。
- ⚠️ 这是**不可逆删除**。执行前先跑一次备份导出：
  ```bash
  node node_modules/wrangler/bin/wrangler.js d1 export writing-assistant-db --remote --output backup-ocr.sql
  ```
  （或至少导出那 2 行 `SELECT id, source, ocr_images FROM drafts WHERE ocr_images IS NOT NULL`）

### 3.3 验收

- `SELECT COUNT(*) FROM drafts WHERE ocr_images IS NOT NULL` = 0
- `SELECT COUNT(*) FROM essays WHERE topic_images IS NOT NULL AND topic_images <> '[]'` = **7**（题目照片必须还在！）
- 打开那两篇有照片的作文（essay 20 / 24）：稿件文字正常、书写质量分正常、导出报告正常
- `GET /api/essays/:id` 响应体里没有手写原图

### 3.4 ⚠️ 与另一份工单的交叉（必须协调，不要各做各的）

`docs/SECURITY-GAPS.md:222` 的 **P2 · 图片指纹**（同一账号反复上传同一张图 → 疑似固定套路，
刷分监控）明确写着：

> 需存图 hash，**可用 `drafts.ocr_images` 现成字段的 sha256**，不需要新列。

→ **删除 `ocr_images` 会拆掉这个 P2 工单假定的数据来源。**
P2 尚未实现，所以当下不损失任何能力；但若近期要开工 P2，
得改成「**上传时在内存算 sha256 并落到独立小表/列**」，别让两个工单互相踩。
（同文件 `:144` 已经提过「按图片 data URL 的 sha256 记忆 10 分钟（isolate 内存即可）」的缓存思路。）

---

## 4. 【C】题目图上 WebP（手写稿照片保持 JPEG）

### 4.1 实测依据（生产真实 11 张图：7 张题图 + 4 张手写稿）

**收益**：
- WebP q82 对**题图 −36%~−44%**
  （`essay 3` 的 121,163 B → 74,426 B，−38.6%；`essay 16/17` 的 96,129 B → 50,318 B，−47.7%）
- 题图总量 668,349 B → 约 **400,000 B**（−40%）
- 对手写稿 −12%~−49%（**但手写稿本次不上 WebP**，见 §4.3）

**质量判据（关键）—— 用「笔画掩码 Dice」，不要用「转写文本 A/B」**：

| 编码 | 笔画 Dice |
|---|---|
| **WebP q82** | **0.988 ~ 0.996** |
| JPEG q0.7 | 0.941 ~ 0.982 |
| JPEG q0.5 | 0.914 ~ 0.972 |

→ **WebP 比当前存的 JPEG 更保真，而且更小**。原因：JPEG 的 DCT 块效应在笔画边缘留下振铃伪影，
二值化后仍存活；WebP 的 VP8 帧内编码保边更好。Dice ≥ 0.988 意味着**只有约 1.2% 的墨迹像素有差异**
→ 对识别质量影响可视为零。

**为什么不用转写文本 A/B**：它**被模型自身的不确定性淹没**。同一张 JPEG 用 Agnes 3.0 Flash
重复 3 次，字符级 Levenshtein 差异就有 4 / 7 / 9 个字符（噪声底）；JPEG vs WebP 的差异（5~43 字符）
落在同一量级 → **信号无法分离**。DeepSeek 上更糟：9 个同格式配对里 4 个差异高达 477~482 字符
（原因是输出被 `max_tokens` 截断：长度 415 vs 881）。**别用这个判据下结论。**

### 4.2 改法：`public/js/api.js` 的 `compressImageFile`（第 411 行）

现状（全文见 `public/js/api.js:408-439`）：最长边 ≤1600px，JPEG 质量从 0.9 逐档降到 0.5，
直到 data URL ≤300KB。

改成**按用途分档**（新增一个参数）：
```js
// 用途：'topic'（题目图，看图批改）→ WebP；'ocr'（手写稿，走百度 OCR）→ 保持 JPEG。
export async function compressImageFile(file, opts = {}) {
  const { mime = 'image/jpeg', quality = 0.9 } = opts;   // 调用方决定
  ...
  // ⚠️ canvas.toDataURL 在不支持该格式的浏览器上会「静默回落 PNG」（更大）。
  //    必须 feature-detect：检查返回值前缀是否真的以 'data:image/webp' 开头，
  //    不是就退回 JPEG 路径。
  const out = canvas.toDataURL(mime, q);
  if (mime === 'image/webp' && !out.startsWith('data:image/webp')) {
    // 不支持 WebP → 退回 JPEG
    return jpegFallback(canvas);
  }
  ...
}
```

**调用方分流**：
- `public/js/index.js:116`（**题目图**上传）→ `compressImageFile(f, { mime: 'image/webp' })`
- `public/js/essay.js:1144`（**手写稿**上传）→ `compressImageFile(f)`（保持 JPEG）

### 4.3 ⚠️ 为什么手写稿保持 JPEG

百度 OCR 侧按**魔数**推断格式（`src/routes/ocr.ts` 把 data URL 头剥掉后送纯 base64），
webp 支持**不确定** → **不冒险**。
（服务端白名单已放行 webp，且 §2 的收紧后仍保留 webp —— 所以走 VLM 的题目图用 WebP 完全没问题。）

### 4.4 验收

- 新建一篇带题目图的作文 → D1 里 `topic_images` 的 MIME 前缀是 `data:image/webp`
- 该作文详情页能正常渲染题目图（`essay.js:559` 的 `<img src="${u}">`）
- 导出 DOCX/PDF 正常 —— `public/js/word-report.js:64` 的 `ensureEmbeddableImage` 与
  `public/js/pdf-report.js:66` 的 `parseImageDataUrl` **已能处理任意 MIME**
  （非 png/jpeg 会走 canvas 解码转 PNG）
- 批改时看图正常（送 VLM 的仍是 data URL，字节等价）
- 存量题目图**不必迁移**（新旧格式服务端都认）—— 若要迁移，存量 668 KB 重编码可再省 ~260 KB，
  但那是一次性脚本 + 不可逆，**优先级低，建议不做**

### 4.5 顺带澄清（别被误解）

**图片压缩一分 AI token 都不省。** `estimateImageTokens`（`src/utils/limits.ts:12-23`）
是**按张计价**（DeepSeek 1024/张、通用 1600/张），与字节数完全无关。
省的是 D1 存储与下行带宽。

**也别把 ≤300KB/张 压到 ≤150KB**：生产实测 4 张手写稿原图本身就有
190,209 / 189,449 / 209,219 / 195,135 B（二进制）≈ 253K~279K base64 字符，
远超 150KB 预算；要压到 150KB 需 q≈0.55~0.6，此时笔画 Dice 掉到 0.968~0.973（**质量真降**）。

---

## 5. 【E】顺带四件小改（都是零质量影响，各自独立）

### 5.1 `SELECT d.*` 读放大 —— 每次详情/批改白搬 525 KB 进 Worker

**4 处**：
- `src/routes/essays.ts:278`（详情接口）— `SELECT d.*, (SELECT COUNT(*) …)` 把整列 `ocr_images` 拖进 Worker，
  而响应只用 `.length` 算个数
- `src/routes/essays.ts:585`（runReview 取 draft）— `SELECT * FROM drafts`，但只用到
  `id / essay_id / version / text` 4 列
- `src/routes/essays.ts:590`（runReview 取 essay）— `SELECT * FROM essays`，只用到
  `id / genre / topic_text / topic_images / custom_prompt`
- `src/routes/essays.ts:1462`（精修取 essay）— 同上

**改法**：改成显式列清单。例：
```ts
// essays.ts:278
`SELECT d.id, d.essay_id, d.version, d.text, d.source, d.word_count,
        d.handwriting_score, d.created_at,
        (SELECT COUNT(*) FROM reviews WHERE draft_id = d.id) AS review_count
   FROM drafts d WHERE d.essay_id = ? ORDER BY d.version ASC`
```
⚠️ 改完必须核对**响应字段一个不少**（`essays.ts:308-317` 用到：
`id / essay_id / version / text / source / word_count / handwriting_score / review_count / created_at`）。
**注意 `essay.js` 的 `stripHeavyImages` 依赖 `drafts[].ocr_images` 字段存在**
（`essay.js:391-406`）—— 那个字段本来就不在响应里（见 §3.1），所以**去掉 `ocr_images` 后
该分支恒假，本就是死代码**；若要彻底清理，把 `stripHeavyImages` 里那个分支一并删掉。

**注意 `essays.ts:1462` 那处**：它现在 `SELECT * FROM essays` 主要是为了拿 `topic_text`；
而 `topic_images` 在精修路径**完全没用到**（`grep` 确认：`1512`/`1552`/`1617` 只用 `topic_text`）→ 排除它。

### 5.2 `reviews.reviewed_text` 相等时置 NULL

**现状**：44,401 B，**33/33 条与对应 `drafts.text` 逐字节相同** —— 白存一份正文快照。

**改法（两处，缺一不可）**：

① 写入：`src/routes/essays.ts:1345` / `:1349` 的绑定值
```ts
.bind(draftId, draft.essay_id, userId, JSON.stringify(result), model,
      essayText === draft.text ? null : essayText, meta, ...guardArgs)
```
⚠️ **必须用 `===` 实比，不能假定相等**：`stripInvisible` 在入库时先跑、
`.replace(/\r\n/g,'\n').trim()` 后跑（`essays.ts:418`），批改时再跑一次 `stripInvisible`
（`essays.ts:667`）—— 空白可能不同。不同就走 else 分支存快照（正确行为）。

② 改稿：`src/routes/essays.ts:491-493`（`PUT /drafts/:id`）**在同一 batch 里先回填快照再改正文**：
```sql
UPDATE reviews SET reviewed_text = (SELECT text FROM drafts WHERE id = ?)
 WHERE draft_id = ? AND reviewed_text IS NULL;
```
**为什么必须回填**：`essay.js:612` 的
`const stale = rv && rv.reviewed_text && rv.reviewed_text !== d.text`
靠这个字段显示「稿件已修改，建议重新批改」。若一律存 NULL，这个提示**永久消失**（静默 UX 回归）。
回填后：稿件一被改，NULL 那行立刻拿到**改稿前**的正文 → 提示照常出现，语义与今天完全一致。

③ 一次性迁移（可选，存量 44 KB）：把已相等的行置 NULL。
⚠️ **置 NULL 前必须先确认 33/33 都相等**（已实测确认），否则会丢快照。

### 5.3 `polishes.result` 只写不读 → 存摘要

**现状**：21,842 B，**只 INSERT，从不 SELECT、从不被 JSON.parse**：
- `GET /api/essays/:id` 只取 `id, draft_id, mode, created_at`（`essays.ts:295-297`）
- 前端 `state.polishes`（`essay.js:15`）**从不渲染**
- 导出载荷 `buildReportPayload`（`essay.js:1693-1732`）**不含 polishes**
- 精修结果是在**当次 HTTP 响应**里直接返回给前端的（`essay.js:1345` 用 `res.result`）

**改法**：`src/routes/essays.ts:1602` / `:1668` 的 INSERT 改成摘要对象
（保留 `mode`/`fragment`/`instruction`/时间戳/版本号等元信息，去掉三个版本的长文本与 `learnings`）。
⚠️ `polishes.result` 是 `NOT NULL`（`migrations/0001_init.sql:81`），**摘要必须是合法 JSON**。

**取舍**：润色记录从此只剩摘要，不能再回看完整三版改写。当前无 UI 用它。

### 5.4 索引清理（省写放大）

生产库 13 个索引，其中 3 个可判定冗余（已用 `EXPLAIN QUERY PLAN` 逐条核对）：

| 索引 | 判定 | 依据 |
|---|---|---|
| `idx_drafts_essay(essay_id)` | **冗余** | `uq_drafts_version(essay_id, version)` 左前缀相同且是覆盖索引；`EXPLAIN` 显示 `SELECT COUNT(*) FROM drafts WHERE essay_id=?` 走 `SEARCH drafts USING COVERING INDEX uq_drafts_version (essay_id=?)` |
| `idx_reviews_essay(essay_id)` | **未被使用** | 全仓 grep 无任何 `WHERE essay_id` 的 reviews 查询（列表子查询走 `drafts.essay_id → reviews.draft_id`） |
| `uq_quota_guest_draft(user_id, draft_id, kind)`（0003） | **被 0008 取代** | 0008 的 `uq_quota_guest_draft_lane(user_id, draft_id)` 谓词更窄（`kind IN ('review','longcat')`），但游客 `kind='ocr'` 行**恒为 `draft_id IS NULL`**（`quota.ts:324`）→ 被两个索引同时排除。0003 覆盖的行集合 ⊆ 0008 的集合，唯一性约束已完全由 0008 提供 |

⚠️ **删索引前必须确认没有隐式依赖** —— SQLite 的查询计划会随数据量变化，
当前 2 MB 小库上的计划不等于大库上的计划。建议先在预发用 `EXPLAIN` 复核，保留回滚语句
（`CREATE INDEX` 重建即可）。迁移写成 `DROP INDEX IF EXISTS ...`（幂等可重跑）。

### 5.5 🔴 结算漏计（不是省钱，是**平台少收钱**）

`src/routes/essays.ts:1123` 是 `lastUsage = raw.usage`（**覆盖不是累加**）→
第 1 次尝试失败烧掉的 token 从不进结算。
**已核对 billing 侧**（`Yuer6327-billing/src/catalog.ts:354-380` 的 `actualCostMicro`）：
token 计价服务的收费额**只由 `promptTokens`/`completionTokens` 决定**（`calls` 仅用于 usage_logs
记账与 per-call 计价）→ 漏掉的 token 是**真的少收了钱**。
`calls: 1 + sampleCallsOk + auxCallsOk` 也把重试的主调用算成 1 次。
生产 33 条里有 1 条 `attempts=2`（row 27：`ms=118,431`，meta 只记了第 2 次的 6,941 输入 token）。

**改法**：改成累加 —— `lastUsage = mergeUsage(lastUsage, raw.usage)`（`mergeUsage` 已在同文件内）。
**零质量影响，纯口径修正。**

### 5.6 ⚠️ 不要动的：agnes 全局限流桶的「只解析不调用」

`src/routes/essays.ts:743` 为拿预清洗配置调 `resolveLane(env, userId, 'agnes')`，
而 `src/utils/api-config.ts:296` 在 `resolveLane` 内调 `agnesGlobalRateHit()`
（**18 次/分钟、全站共享**的桶，`src/utils/rate-limit.ts:79`）。
**精确机制**：桶只在「解析车道」时扣，而预清洗的实际上游调用（`src/utils/preclean.ts:46` 的 `callAI`）
**不经过 `resolveLane`、不再扣桶** → **槽位被「只解析不调用」的路径消耗掉了，
真正在跑预清洗的调用反而没被计入**。

理想改法是把闸门挪到「真正要发预清洗请求时」。**但这属于「超时/限流」域，
与另一个 agent 的工作可能重叠 —— 本工单不做，交由你判断。**

---

## 6. 【D】种子正文常量化（content_key + 列级 copy-on-write）

> **这是本工单技术风险最高的一项。** 前面 A/B/C/E 都是局部改动，这项要动 4 张表 + 10 个读点。
> 建议**单独一个 commit**，并且**先做 §6.4 的两个前置修复**，否则会踩到致命坑。

### 6.1 目标形态

**不共享「行」，只共享「内容」。**

每用户仍持有自己的 6 行（1 essay + 2 drafts + 2 reviews + 1 polishes）+ 1 行 `user_flags`，
归属 / 删除 / 计数 / 排序 / 导出**全部照旧**；正文列改为存 `content_key`，
实际内容放代码常量；用户一旦编辑，copy-on-write 落真实正文。

- **收益**：每用户正文 12,816 B → 骨架 ~830 B（省 ~94%）
- 1 万用户时：123 MB → 7.9 MB（500 MB 上限的 1.6%）
- 现在 6 个用户：76,894 B → ~5 KB

### 6.2 🔴🔴 致命坑（**已在生产 D1 实测确认，不先修必炸**）

**SQLite 的 `json_extract()` 遇到非法 JSON 会抛错，不是返回 NULL：**
```sql
SELECT json_extract(CAST(x'5e' AS TEXT),'$.score');  -- ERROR malformed JSON [code 7500]
SELECT json_extract('notjson','$.score');             -- ERROR malformed JSON [code 7500]
```
（`x'5e'` 是空串 `''` 的十六进制。）

而 `GET /api/essays` 的列表查询（`src/routes/essays.ts:247`）内含
```sql
(SELECT json_extract(r.result, '$.score') FROM reviews r JOIN drafts d ON r.draft_id = d.id
  WHERE d.essay_id = e.id ORDER BY r.id DESC LIMIT 1) AS latest_score
```
该相关子查询对**该用户全部 essay 的每条 review** 求值。
→ **只要任意一行 `reviews.result` 是空串，整个列表查询就报错 → 该用户的作文列表整个打不开（500）。**

即便改写成合法 JSON 哨兵（如 `{"__seed_ref":"seed:v2:review:1"}`），
`json_extract(...,'$.score')` 返回 NULL → `latest_score` 变 null →
**示例作文在列表里没有分数徽章**（用户可见变化；`public/js/index.js:196` 用
`e.latest_score !== null` 决定是否渲染分数卡片）。
实测现状：6 个种子用户当前都显示 **19 分**。

### 6.3 前置修复（**必须先做**）

**① 新增 `reviews.score` 列**（把「分数」从 JSON 里解耦出来）
```sql
-- migrations/0009_reviews_score.sql
ALTER TABLE reviews ADD COLUMN score INTEGER;
-- 回填：从现有 result 里取
UPDATE reviews SET score = json_extract(result, '$.score');
```
- `ALTER TABLE … ADD COLUMN` 在 SQLite 是 **O(1) 元数据操作，不重写表**
- 写入路径（`essays.ts:1345`/`:1349`）同步写 `score = result.score`
- 列表查询（`essays.ts:247`）改读 `r.score`：
  ```sql
  (SELECT r.score FROM reviews r JOIN drafts d ON r.draft_id = d.id
    WHERE d.essay_id = e.id ORDER BY r.id DESC LIMIT 1) AS latest_score
  ```
  → **「最新一条」判定仍是 `ORDER BY r.id DESC`（按插入序，不是 `created_at`），语义与今天完全一致**
- 回填后该子查询**不再碰 JSON**，彻底消除 `json_extract` 抛错的可能
  （即使 `result` 是哨兵对象也不会炸）

**② `reviews.result` 写合法 JSON，绝不写空串**
常量化的 review 行，`result` 写成 `{"__seed_ref":"seed:v2:review:1"}` 这样的合法 JSON 哨兵。

### 6.4 数据结构

**新增 `src/sample/content.ts`**：
```ts
// 种子正文常量（版本化）。key 格式：'seed:<version>:<kind>:<n>'
// ⚠️ 旧版本常量必须永久保留 —— 线上存量是 v1，代码是 v2，
//    删掉 v1 会让那 6 个已种用户的 content_key 解析不到。
export const SEED_CONTENT: Record<string, string> = {
  'seed:v1:topic':      V1_TOPIC_TEXT,
  'seed:v1:draft:1':    V1_DRAFT_1,
  'seed:v1:draft:2':    V1_DRAFT_2,
  'seed:v1:review:1':  JSON.stringify(V1_REVIEW_1),
  'seed:v1:review:2':  JSON.stringify(V1_REVIEW_2),
  'seed:v1:polish':    JSON.stringify(V1_POLISH_RESULT),
  'seed:v2:topic':      TOPIC_TEXT,
  'seed:v2:draft:1':    DRAFT_1,
  'seed:v2:draft:2':    DRAFT_2,
  'seed:v2:review:1':  JSON.stringify(REVIEW_1),
  'seed:v2:review:2':  JSON.stringify(REVIEW_2),
  'seed:v2:polish':    JSON.stringify(POLISH_RESULT),
};
```
（v1 内容按 §1.4 从生产库导出。`POLISH_FRAGMENT` 也需要一份，因为 `polishes.fragment` 也要常量化。）

**表结构变更** —— `migrations/0011_seed_content_key.sql`：
```sql
-- content_key：指向代码里的种子正文常量；NULL = 该行有真实正文（用户编辑过或非种子行）
ALTER TABLE essays   ADD COLUMN content_key TEXT;
ALTER TABLE drafts   ADD COLUMN content_key TEXT;
ALTER TABLE reviews  ADD COLUMN content_key TEXT;
ALTER TABLE polishes ADD COLUMN content_key TEXT;
```
SQLite 的 `ADD COLUMN` 都是 O(1) 元数据操作，不重写表。

### 6.5 写入路径（`src/sample/seed.ts`）

`seedSampleEssay`（`seed.ts:178`）的 6 条 INSERT 改成：**骨架行 + content_key**
- `essays`：`topic_text` 写 `''`（或保留 topic_text 真值、只把大块正文挪走？**见 §6.7 的取舍**），
  `content_key = 'seed:v2:topic'`
- `drafts`（×2）：`text` 写 `''`，`content_key = 'seed:v2:draft:1' / ':2'`；
  `word_count` / `source` 仍写真值（`word_count` 是**独立列**，前端要用）
- `reviews`（×2）：`result` 写**合法 JSON 哨兵** `{"__seed_ref":"seed:v2:review:1"}`，
  `score` 写真值（15 / 19），`reviewed_text` 写 NULL，`content_key = 'seed:v2:review:1' / ':2'`
- `polishes`：`result` 写**合法 JSON 哨兵**，`fragment` 写 `''`，
  `content_key = 'seed:v2:polish'`，`instruction` 写真值（'让结尾更有力量'）
- `model` 仍写 `'示例数据（注册预置）'`

⚠️ **`essays.topic_text` 是个特例**：它只有 261 B/用户（占种子正文 2%），
却牵涉 **3 个读点**（`essays.ts:271` 详情响应 / `:672` runReview 的注入扫描基准 / `:1512`、`:1552`、`:1617`
精修的 `fillTemplate`）。**建议 `essays.topic_text` 保持写真值、不常量化** ——
省 261 B 不值得动 3 个读点（含注入扫描基准，改错了有安全含义）。
`drafts.text`（1,685 B）+ `reviews.result`（9,009 B）+ `polishes.result`（1,906 B）才是主战场。

### 6.6 🔴 读点清单（**必须全部覆盖，漏一个 = 静默显示空正文**）

**共 10 处**（不是初版提案说的 4 处）：

| 列 | 位置 | 用途 | 必须解析？ |
|---|---|---|---|
| `essays.topic_text` | `essays.ts:271` | 详情响应 | ✅（若也常量化） |
| | `essays.ts:672` | runReview 的注入扫描基准 | ✅ |
| | `essays.ts:1512` | 精修 `fillTemplate` | ✅ |
| | `essays.ts:1552` / `:1617` | 精修 / 全文润色 `fillTemplate` | ✅ |
| `drafts.text` | `essays.ts:309` | 详情响应 `drafts[].text` | ✅ |
| | `essays.ts:667` | runReview `stripInvisible` → **送模正文 + quote 基准** | ✅ |
| | `essays.ts:1476` / `:1482` | 精修 `contextText` | ✅ |
| `reviews.result` | **`essays.ts:247`** | **列表 `json_extract` score → 致命点** | ✅（且需 `reviews.score` 列，见 §6.3） |
| | `essays.ts:315` | 详情响应 `normalizeReviewShape` | ✅ |
| | `essays.ts:634` | `prevReview` → 二稿注入 + improvement 对比 | ✅ |

（`src/utils/audit.ts:23` 读的是 `meta` 列而非 `result`，不受影响；种子不写 `meta`。）

**实现要求**：解析收敛为**单一函数**，全部读点强制走它。
```ts
// src/sample/content.ts
export function resolveContent(row: { content_key?: string | null; text?: string | null }): string {
  if (row.content_key) {
    const v = SEED_CONTENT[row.content_key];
    if (v !== undefined) return v;
    // ⚠️ key 解析不到（版本常量被删/改名）→ 绝不能抛 500，
    //    回退为空串并 console.error，让该行「看起来是空的」而不是整篇 500
    console.error('[seed-content] 未知的 content_key:', row.content_key);
    return '';
  }
  return row.text ?? '';
}
```
⚠️ **缺 key 时的回退**：不要抛异常（会把整篇 500）。回退空串 + `console.error` 更安全
（该行显示空，但其他功能正常）。

### 6.7 copy-on-write（用户编辑后落真实正文）

**4 个写点**：
- `PUT /drafts/:id`（`essays.ts:491-493`）→ 同一 batch 里：
  `UPDATE drafts SET text = ?, word_count = ?, content_key = NULL WHERE id = ?`
- `PUT /essays/:id`（`essays.ts:357-361`）→ 若 `topic_text` 也常量化，同理置 `content_key = NULL`
- `POST /essays/:id/drafts`（`essays.ts:445`）→ 新稿一律写真实内容，`content_key` 默认 NULL
- review / polish 的 INSERT（`essays.ts:1345`/`:1349`/`:1602`/`:1668`）→ 一律写真实内容，
  `content_key` 默认 NULL

### 6.8 存量迁移（把现有 6 个种子用户也转成 content_key）

```sql
-- migrations/0012_backfill_seed_content_key.sql
-- 把现有种子行转成 content_key 引用（content_key 非空 = 正文在代码常量里）
UPDATE essays   SET content_key = 'seed:v1:topic'     WHERE title = '示例：The Power of Habits';
UPDATE drafts   SET content_key = 'seed:v1:draft:' || version
  WHERE essay_id IN (SELECT id FROM essays WHERE title = '示例：The Power of Habits');
UPDATE reviews  SET content_key = 'seed:v1:review:' || (
    SELECT CASE d.version WHEN 1 THEN 1 ELSE 2 END
    FROM drafts d WHERE d.id = reviews.draft_id)
  WHERE essay_id IN (SELECT id FROM essays WHERE title = '示例：The Power of Habits');
UPDATE polishes SET content_key = 'seed:v1:polish'
  WHERE essay_id IN (SELECT id FROM essays WHERE title = '示例：The Power of Habits');
-- ⚠️ 顺序重要：先确认 reviews.score 已回填（§6.3），再把 result 换成哨兵
UPDATE reviews SET result = '{"__seed_ref":"seed:v1:review:1"}'
  WHERE content_key = 'seed:v1:review:1';
UPDATE reviews SET result = '{"__seed_ref":"seed:v1:review:2"}'
  WHERE content_key = 'seed:v1:review:2';
UPDATE drafts SET text = '' WHERE content_key IS NOT NULL;
```
⚠️ **迁移前必须核对 v1 常量与库里的内容逐字节一致**（用 §1.4 的导出结果比对）。
不一致就别迁那部分。

⚠️ **迁移顺序**：`reviews.score` 回填（§6.3）**必须先于**本迁移，
否则 `result` 换成哨兵后 `json_extract(result,'$.score')` 会返回 NULL → 分数徽章消失。

### 6.9 不受影响的机制（已逐条核对，施工后回归这些）

- **silk 的 SWR 指纹** `fpData` 取自 **API 响应**而非 DB（`essay.js:336`/`:429`/`:467`）
  → 常量化后响应逐字节相同，**指纹不变**
- `updated_at` / `draft_count` / `latest_score` 全按**行**算 → 骨架行照常参与
- `ON DELETE CASCADE`（`0001_init.sql:56/69/83`）→ 行还在，级联照常
- `uq_drafts_version(essay_id, version)`（0003）→ 行还在，不撞
- `quota_events.draft_id` → 每用户自己的行，引用照常
- 游客接管的 `UPDATE … WHERE user_id='guest:x'`（`auth.ts:213-218`）→ 作用在每用户自己的行上，
  `content_key` 作为列随行走 → 不受影响
- `uq_reviews_guest_draft`（0004）/ `uq_quota_guest_draft_lane`（0008）→ 不受影响
- 前端**零特殊处理**：示例作文没有专属渲染分支（`grep '示例|sample|isSample' public/js/essay.js` 零命中）

### 6.10 残余风险与必做测试

**残余风险**：今后新增读 `drafts.text` / `reviews.result` 的代码若绕过解析器，
示例正文会**静默显示为空**（不报错，更难发现）。
`npm run check`（typecheck + csp:check + inj:test）**覆盖不到**这类漏解析 → **必须自建断言测试**。

**仿 `scripts/review-guard-test.mjs` 的写法**（esbuild 打包 → node 跑，纯本地零 API 成本）：
```js
// scripts/seed-content-test.mjs
// 断言：content_key 非空的行，解析后正文非空；且与库里的原始正文一致
import { SEED_CONTENT, resolveContent } from '../src/sample/content.ts';
// 1) 每个 key 都能解析出非空字符串
for (const [k, v] of Object.entries(SEED_CONTENT)) {
  if (!v || !v.trim()) throw new Error('空常量: ' + k);
}
// 2) resolveContent 对未知 key 返回 '' 而不抛异常
if (resolveContent({ content_key: 'seed:zzz:nope', text: null }) !== '') throw new Error('未知 key 未回退');
// 3) resolveContent 对 NULL key 返回 text
if (resolveContent({ content_key: null, text: 'hello' }) !== 'hello') throw new Error('NULL key 未回落');
```
并把 `npm run inj:test` 旁边加一条 `npm run seed:test`（或并入 `check`）。
`package.json` 的 `inj:test` 脚本改成：
```
"seed:test": "esbuild scripts/seed-content-test.mjs --bundle --format=esm --platform=node --outdir=.wrangler/test --log-level=warning && node .wrangler/test/seed-content-test.js"
```
然后 `"check": "npm run typecheck && npm run csp:check && npm run inj:test && npm run seed:test"`。

### 6.11 验收

- 新注册用户 → 列表里看到「示例：The Power of Habits」**带 19 分徽章**（`index.js:196`）
- 打开示例 → 一稿/二稿正文正常、批改结果正常、进步对比正常
- 精修该示例 → `contextText` 取到正确的正文（不空）
- 导出 DOCX/PDF 正常
- 编辑示例的二稿 → 保存后正文仍是用户改的内容（copy-on-write 生效），
  且「稿件已修改，建议重新批改」提示**照常出现**
- 删除示例作文 → 级联删干净
- 游客→登录接管后示例仍归属新用户、内容不变
- `SELECT COUNT(*) FROM drafts WHERE content_key IS NOT NULL AND text <> ''` = 0（骨架行正文已清空）
- `SELECT id, score FROM reviews WHERE score IS NULL` = 0（分数列已回填）

---

## 7. 施工顺序建议

1. **【A】MIME 白名单**（最小、纯防护）→ 先做，先合
2. **【B】删历史照片 + 停写** → 第二做（含备份）
3. **【E】SELECT d.* / reviewed_text / polishes 摘要 / 索引 / 结算漏计** → 各自独立 commit
4. **【C】WebP** → 需要改前端，注意 `?v=` bump + feature-detect
5. **【D】种子常量化** → **最后做**，且必须先做 §6.3 的两个前置修复

---

## 8. 全局约束（每个改动都要遵守）

| 约束 | 出处 |
|---|---|
| 额度口径在 `src/utils/quota.ts`，**成功计数才写 `quota_events`** | CLAUDE.md |
| 免费/付费判定看 catalog 条目的 `tier !== 'paid'`，**不看车道名** | CLAUDE.md |
| 游客 `guest:<id>` 是 user_id；登录后自动接管游客数据 | CLAUDE.md |
| 提示词注入防线：规则层只标记不硬拦，**真边界是 `sanitizeReview` 的钳制** | CLAUDE.md / `docs/INJECTION.md` |
| 改 `public/*.html` 的内联脚本 → 必须跑 `npm run csp:hash` 更新 `INLINE_SCRIPT_HASHES` | CLAUDE.md |
| 改任何前端模块 → 同步 bump 装载它的 `?v=`（改 `api.js` 要 grep 全部 9 处） | CLAUDE.md |
| 部署前跑 `npm run check`（typecheck + csp:check + inj:test + seed:test） | `package.json` |
| **不要动** `budgetMs` / 主调用 deadline / 并发锁 TTL / 轮询节奏 | 另一个 agent 的工作域 |
| **不要迁到外部存储**（R2 等需绑信用卡，用户已明确排除） | 用户 2026-11-28 |
| **D1 单库上限 500 MB**，不是 5 GB | 本文 §1.1 |

---

## 8.5 施工前可复用的「已验证」结论（省得你再跑一遍）

以下都已在**生产库**实测确认，直接采信即可：

| 结论 | 实测结果 |
|---|---|
| `reviews.result` 里**每一条都有 `$.score`** → §6.3 的 `UPDATE reviews SET score = json_extract(result,'$.score')` **不会丢分数** | total=35，score_missing=**0** |
| 待删的 3 个索引在生产库**都存在**（`idx_drafts_essay` / `idx_reviews_essay` / `uq_quota_guest_draft`） | 3 个都在 |
| 线上种子行是 **v1**：drafts.text = 605/623 B，reviews.result = 3815/2828 B | 与代码里的 v2（1045/1097、4054/3182）**不同** → 必须导出 v1 常量 |
| 6 个种子用户当前 `latest_score` 都是 **19** | 常量化后**必须仍是 19**（分数徽章不能消失） |
| `reviews.reviewed_text` 与 `drafts.text` **33/33 逐字节相同** → §5.2 置 NULL 无损 | 33 |
| 题目文本 **23 篇只有 15 个不同** → 题目检测缓存的命中空间 35% | 23 / 15 |
| `ocr_images` 存量只有 **2 行**（draft 31 / draft 32） | 1,049,874 B |
| `topic_images` 存量 **7 篇**（essay 3/8/13/16/17/20/24），其中 **16 与 17 载荷逐字节相同** | 668,349 B，重复 128,199 B |

复现命令（全部只读，可直接跑）：
```bash
cd D:/OneDrive/桌面/play/codes/english-writing-assistant
node node_modules/wrangler/bin/wrangler.js d1 execute writing-assistant-db --remote --command "SELECT COUNT(*) AS total, SUM(CASE WHEN json_extract(result,'$.score') IS NULL THEN 1 ELSE 0 END) AS score_missing FROM reviews;"
node node_modules/wrangler/bin/wrangler.js d1 execute writing-assistant-db --remote --command "SELECT name FROM sqlite_master WHERE type='index' AND name IN ('idx_drafts_essay','idx_reviews_essay','uq_quota_guest_draft');"
node node_modules/wrangler/bin/wrangler.js d1 execute writing-assistant-db --remote --command "SELECT COUNT(*) AS total FROM reviews r JOIN drafts d ON d.id=r.draft_id WHERE r.reviewed_text=d.text;"
```

---

## 9. 完成后要更新的文档

- `docs/RESOURCE-AUDIT-2026-11-28.md` — 勾掉已完成的条目、补上新方案的实测数字
- `CLAUDE.md` —
  - 「已知取舍」里「图片以 data URL 存 D1 文本列…」那行（现在写的是「超出应换 R2」，
    **已被用户否决**，改成「扩容方向限定为在 D1 内压缩」）
  - 「数据模型」段：`drafts` 的 `ocr_images` 字段若已废弃 → 标注
  - `src/utils/crypto.ts` 与 `api_keys` 表**已整体退役**（零读写点），可考虑清理
    （`api_keys` 里还留着 1 行 2026-10-25 的加密 key —— 一个再也不会被使用的密钥）
- `docs/SECURITY-GAPS.md:222` — P2 图片指纹的数据来源要改（§3.4）
- `docs/AUDIT.md` — P1-4 的「查看原图」端点若删了，补一句说明

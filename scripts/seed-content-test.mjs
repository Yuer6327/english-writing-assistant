// ============================================================
// seed-content-test.mjs — 种子常量化回归（2026-11-28 工单【D】§6.10）
// npm run check 覆盖不到「新读点绕过 resolveSeedContent」这类漏解析，这里断言：
//   1) 每个 SEED_CONTENT key 都能解析出非空内容，且 review 项是合法 JSON（哨兵回退的前提）
//   2) resolveSeedContent 对未知 key 返回 '' 而不抛异常
//   3) resolveSeedContent 对 NULL key 回落行内正文
//   4) 哨兵形状与往返
//   5) v2 对象 JSON.stringify 与 SEED_CONTENT 自洽（键序=字面量键序）
//   6) 世代指纹（sha256 前 12 位，2026-11-28 生产库导出实测）——任何「顺手改了一下
//      常量内容」都会在这里爆掉：改内容 = 偷换已种用户的作文，必须新起 v3 key
// 纯本地零 API 成本（esbuild 打包 → node 直跑，与 inj:test 同套路）。
// ============================================================
import { SEED_CONTENT, resolveSeedContent, seedReviewRef, V2_REVIEW_1, V2_REVIEW_2 } from '../src/sample/seed-content.ts';
import { createHash } from 'node:crypto';

const sha = (s) => createHash('sha256').update(Buffer.from(s ?? '', 'utf8')).digest('hex').slice(0, 12);
const fail = (msg) => { console.error('FAIL ' + msg); process.exitCode = 1; };

// 1) 全 key 非空 + review 项 JSON 合法
for (const [k, v] of Object.entries(SEED_CONTENT)) {
  if (!v || !v.trim()) fail(`空常量: ${k}`);
  if (k.includes(':review:') || k.includes(':draft:')) {
    if (k.includes(':review:')) {
      try {
        const j = JSON.parse(v);
        if (typeof j.score !== 'number' && !('__seed_ref' in j)) fail(`review 常量缺 score: ${k}`);
      } catch (e) { fail(`review 常量不是合法 JSON: ${k} (${e.message})`); }
    }
  }
}

// 2) 未知 key → '' 不抛
if (resolveSeedContent('seed:zzz:nope', null) !== '') fail('未知 key 未回退空串');
let threw = false;
try { resolveSeedContent('seed:zzz:nope', 'x'); } catch { threw = true; }
if (threw) fail('未知 key 抛了异常（契约要求回退不抛）');

// 3) NULL key → 行内正文
if (resolveSeedContent(null, 'hello') !== 'hello') fail('NULL key 未回落行内正文');
if (resolveSeedContent(undefined, '') !== '') fail('undefined key 应回落空串');

// 4) 哨兵
const ref = seedReviewRef('seed:v2:review:1');
if (ref !== '{"__seed_ref":"seed:v2:review:1"}') fail(`哨兵形状异常: ${ref}`);
if (JSON.parse(ref).__seed_ref !== 'seed:v2:review:1') fail('哨兵往返失败');

// 5) v2 对象与 SEED_CONTENT 自洽
if (JSON.stringify(V2_REVIEW_1) !== SEED_CONTENT['seed:v2:review:1']) fail('V2_REVIEW_1 与 SEED_CONTENT 不自洽');
if (JSON.stringify(V2_REVIEW_2) !== SEED_CONTENT['seed:v2:review:2']) fail('V2_REVIEW_2 与 SEED_CONTENT 不自洽');

// 6) 世代指纹（改动任何一个都会失败——版本漂移防线）
const FINGERPRINTS = {
  'seed:v1:draft:1': '3a46b6f25aee', 'seed:v1:draft:2': 'b98ff872c569',
  'seed:v2:draft:1': 'ed4d76d575d6', 'seed:v2:draft:2': '388792694b41',
  'seed:v1:review:1': 'a2d1576620ab', 'seed:v1:review:2': 'd3c4046bde9f',
  'seed:v1x:review:1': '8facf0016713', 'seed:v1x:review:2': 'f8a38b85272f',
  'seed:v2:review:1': '97efcab69953', 'seed:v2:review:2': 'a4086823dd1f',
  'seed:v2x:review:2': '6ad0f9c746a7',
};
for (const [k, want] of Object.entries(FINGERPRINTS)) {
  const got = sha(SEED_CONTENT[k]);
  if (got !== want) {
    fail(`世代指纹漂移 ${k}: ${got} ≠ ${want} ——种子内容被改动；如确需更新请新起 v3 key 并保留旧常量`);
  }
}

// 种子骨架行必填字段（word_count 真值、score 真值）——常量层面可推导的断言
if (typeof V2_REVIEW_1.score !== 'number' || typeof V2_REVIEW_2.score !== 'number') fail('v2 review 对象缺 score');
if (!(V2_REVIEW_1.score === 15 && V2_REVIEW_2.score === 19)) fail('v2 分数与生产基线不符（15/19）');

// ── 静态断言：seed.ts 每条 db.prepare 的 SQL 占位符数 === .bind 参数数 ──
// 背景（审计 R2 🔴-1）：骨架 INSERT 的绑定数曾连续两轮出错（D1 抛 Error → batch 原子回滚
// → seeded 标记被清 → 新用户种子永远创建失败），check 的 typecheck/test 都拦不住。
// 这里对 seed.ts 源码做轻量扫描：占位符 = 模板串里的 `?`；绑定数 = .bind(...) 顶层逗号 + 1。
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
{
    // esbuild 打包后 import.meta.url 在 .wrangler/test/ 下：向上找 package.json 定位仓库根
    let here = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(here, 'package.json'))) here = dirname(here);
  const src = readFileSync(join(here, 'src', 'sample', 'seed.ts'), 'utf8');
  // 父行定位子查询的内插展开（占位符藏在 essayIdSub/draftIdSub 里，必须递归展开再计数）
  const essaySubLit = (src.match(/const essayIdSub = '([^']*)';/) ?? [])[1];
  const draftSubTpl = (src.match(/const draftIdSub = \(v: number\) =>\s*`([^`]*)`;/) ?? [])[1];
  if (!essaySubLit || !draftSubTpl) fail('seed.ts 的 essayIdSub/draftIdSub 定义未识别（断言自身失效）');
  const expand = (sql) => sql
    .replace(/\$\{essayIdSub\}/g, essaySubLit)
    .replace(/\$\{draftIdSub\((\d+)\)\}/g, (_, v) => draftSubTpl
      .replace(/\$\{essayIdSub\}/g, essaySubLit)
      .replace(/\$\{v\}/g, v));
  // 兼容 `模板串`,\n      ).bind( 的换行/逗号形态
  const prepareRe = /db\.prepare\(\s*`([^`]*)`\s*,?\s*\)\s*\.\s*bind\s*\(/g;
  let m;
  let checked = 0;
  while ((m = prepareRe.exec(src)) !== null) {
    const placeholders = (expand(m[1]).match(/\?/g) ?? []).length;
    // 从 .bind( 起做括号/引号感知扫描，取顶层参数个数
    let i = m.index + m[0].length;
    let depth = 1, args = 1, inStr = null;
    for (; i < src.length && depth > 0; i++) {
      const c = src[i];
      if (inStr) {
        if (c === '\\') { i++; continue; }
        if (c === inStr) inStr = null;
        continue;
      }
      if (c === "'" || c === '"' || c === '`') { inStr = c; continue; }
      if (c === '(' || c === '{' || c === '[') depth++;
      else if (c === ')' || c === '}' || c === ']') { depth--; continue; }
      if (depth === 1 && c === ',') args++;
    }
    checked++;
    if (placeholders !== args) fail(`seed.ts 第 ${checked} 条 INSERT 占位符 ${placeholders} ≠ 绑定 ${args}（D1 必抛，batch 原子回滚）`);
  }
  if (checked !== 6) fail(`seed.ts 应有 6 条骨架 INSERT（1 essay + 2 drafts + 2 reviews + 1 polishes），实扫 ${checked}`);
}

console.log(process.exitCode ? 'seed-content-test: FAIL' : 'seed-content-test: ALL PASS');

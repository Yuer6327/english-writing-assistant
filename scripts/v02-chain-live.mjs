// ============================================================
// v02-chain-live.mjs — v0.2 新评分链真实调用实测（P5 校准数据源）
// ============================================================
// 用法：node scripts/v02-chain-live.mjs [篇数]
//   默认跑 3 篇（高/中/低档）。经代理：HTTPS_PROXY=http://127.0.0.1:10808（jev 需非 CN 出口）
//
// 复现线上新链的四个阶段，用**真实**上游调用：
//   ① 定调（jev）        → impression score + argumentation 布尔
//   ② 三发分项评价       → InternAI DeepSeek V4.1 Flash（禁褒扬、不打分）
//   ③ 两发异质评分       → 严格 temp 0.2 / 宽厚 temp 0.6
//   ④ 差异 >2 → 仲裁     → 跟主车道（InternAI）
//
// 采集两个 P5 待校准的分布：
//   · 印象分三档边界：jev score 归一化后落哪一档
//   · 两发分差分布：是否挤在 0-1（→ 仲裁永不触发，第三位小人成摆设）
// ⚠️ 真实烧 token；仅供校准，不进 CI。
// ============================================================

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import ProxyAgent from 'undici';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PROXY = process.env.HTTPS_PROXY || process.env.https_proxy;
if (PROXY) {
  const { setGlobalDispatcher, ProxyAgent: PA } = await import('undici');
  setGlobalDispatcher(new PA(PROXY));
  console.log(`(jev 经代理 ${PROXY})\n`);
}

function readVar(name) {
  const raw = readFileSync(join(ROOT, '.dev.vars'), 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const m = new RegExp(`^\\s*${name}\\s*=\\s*(.+?)\\s*$`).exec(line);
    if (m) return m[1].replace(/^["']|["']$/g, '');
  }
  throw new Error(`.dev.vars 缺 ${name}`);
}

// ── 动态载入 TS 源码（esbuild 打包成 cjs）──
import esbuildPkg from 'esbuild';
const esbuild = esbuildPkg;
esbuild.buildSync({
  entryPoints: [join(ROOT, 'src/utils/prompts.ts')],
  bundle: true, format: 'cjs', platform: 'node',
  outfile: join(ROOT, '.wrangler/tmp/v02-prompts.cjs'), logLevel: 'error',
});
esbuild.buildSync({
  entryPoints: [join(ROOT, 'src/utils/validate.ts')],
  bundle: true, format: 'cjs', platform: 'node',
  outfile: join(ROOT, '.wrangler/tmp/v02-validate.cjs'), logLevel: 'error',
});
esbuild.buildSync({
  entryPoints: [join(ROOT, 'src/utils/typesafe.ts')],
  bundle: true, format: 'cjs', platform: 'node',
  outfile: join(ROOT, '.wrangler/tmp/v02-typesafe.cjs'), logLevel: 'error',
});
const { createRequire } = await import('node:module');
const require = createRequire(import.meta.url);
const P = require(join(ROOT, '.wrangler/tmp/v02-prompts.cjs'));
const V = require(join(ROOT, '.wrangler/tmp/v02-validate.cjs'));
const T = require(join(ROOT, '.wrangler/tmp/v02-typesafe.cjs'));

const INTERNAI_KEY = readVar('INTERNAI_API_KEY');
const INTERNAI_BASE = 'https://discovery-api.intern-ai.org.cn/v1';
const INTERNAI_MODEL = 'deepseek-v4.1-flash-1017';
const JEV_KEY = readVar('JEV_API_KEY');
const JEV_BASE = 'https://api.typesafe.ai';
const JEV_MODEL = 'jev-latest';

const TOPIC = 'Write an essay on whether students should use printed books or e-books. (200-500 words)';

// 三篇覆盖高/中/低档（自造，避免与种子作文重复）
const ESSAYS = {
  high: `In recent years, many students have shifted from printed books to e-books. However, I believe printed books remain more beneficial for serious study.

First, printed books reduce distractions. When I read a printed textbook, I do not receive notifications from social media. A survey in my school showed that students who used printed materials scored 15% higher in concentration tests last term.

Second, printed books make annotation easier. I can write notes in the margin and flip pages quickly to review. On an e-reader, switching between a dictionary and the text often breaks my train of thought.

Admittedly, e-books are cheaper and lighter. A student carrying ten textbooks every day would benefit from a tablet. Yet this convenience comes at the cost of focus.

In conclusion, schools should provide both formats, but encourage printed books for exam preparation. Students can enjoy e-books for leisure reading while keeping printed books for deep study.`,
  mid: `Nowadays, many people use e-books. I think printed books are better for students.

First, printed books are good for eyes. Reading a screen for a long time makes me tired. I read printed books for two hours and I feel fine.

Second, I can write notes on printed books. This helps me remember the content.

However, e-books are convenient. I can carry many books in one device. So e-books are also good.

In conclusion, I prefer printed books but e-books are useful too.`,
  low: `I think books are good. Many people like books. Books have many words. Some people read books and some people do not. I like reading too. It is very important. So we should read books. Books are very important for students. I like books very much.`,
};

function extractJSON(text) {
  if (typeof text !== 'string') return null;
  const s = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const i = s.indexOf('{'), j = s.lastIndexOf('}');
  if (i < 0 || j <= i) return null;
  try { return JSON.parse(s.slice(i, j + 1)); } catch { return null; }
}

async function callInternAI(system, user, maxTokens, temp) {
  const res = await fetch(`${INTERNAI_BASE}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${INTERNAI_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: INTERNAI_MODEL, messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      max_tokens: maxTokens, temperature: temp, response_format: { type: 'json_object' },
      reasoning_effort: 'low',
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`InternAI HTTP ${res.status}: ${text.slice(0, 300)}`);
  const j = JSON.parse(text);
  return { content: j.choices?.[0]?.message?.content ?? '', usage: j.usage };
}

const N = Number(process.argv[2] || 3);
const bands = ['high', 'mid', 'low'].slice(0, N);
const rows = [];
let tokenTotal = 0;

for (const band of bands) {
  const essay = ESSAYS[band];
  const wc = V.countWords(essay);
  console.log(`\n${'='.repeat(60)}\n【${band} 档】${wc} 词\n${'='.repeat(60)}`);

  // ── ① 定调（jev）──
  const tone = await T.toneEssay(JEV_KEY, JEV_BASE, JEV_MODEL, TOPIC, essay, { deadline: Date.now() + 20_000 });
  let norm = null, offset = 1;
  if (tone) {
    const n = T.TONING_CRITERIA.length - 1;
    norm = tone.score === null ? null : tone.score / n;
    if (norm !== null) offset = V.bandToOffset(norm);
    console.log(`① 定调  score=${tone.score?.toFixed?.(2)} conf=${tone.confidence?.toFixed?.(2)} 归一=${norm?.toFixed?.(3)} → 偏移 ${offset}`);
    console.log(`   probabilities=${JSON.stringify(tone.probabilities)}`);
    console.log(`   has_examples=${tone.hasExamples} has_solution=${tone.hasSolution}`);
  } else {
    console.log('① 定调  ⚠️ jev 无结果（回落默认中档 offset=1）');
  }

  // ── ② 三发分项评价（并行）──
  const evalUser = P.buildEvaluateUser(TOPIC, essay, wc, false);
  const specs = [
    ['content', P.EVALUATE_CONTENT_SYSTEM_PROMPT],
    ['language', P.EVALUATE_LANGUAGE_SYSTEM_PROMPT],
    ['organization', P.EVALUATE_ORGANIZATION_SYSTEM_PROMPT],
  ];
  const evalR = await Promise.allSettled(specs.map(([, sys]) => callInternAI(sys, evalUser, 900, 0.3)));
  const evaluations = {};
  evalR.forEach((r, i) => {
    const dim = specs[i][0];
    if (r.status !== 'fulfilled') { console.log(`② 评价 ${dim}: FAIL ${r.reason?.message}`); return; }
    tokenTotal += (r.value.usage?.total_tokens ?? 0);
    const j = extractJSON(r.value.content);
    const n = Array.isArray(j?.problems) ? j.problems.length : 0;
    const praised = /优点|亮点|不错|清晰|准确|得当|较好/.test(JSON.stringify(j ?? {}));
    evaluations[dim] = [
      ...(j?.problems ?? []).slice(0, 12).map(p => `- 原文「${String(p?.quote ?? '').slice(0, 120)}」：${String(p?.what ?? '').slice(0, 200)}`),
      j?.summary ? `小结：${String(j.summary).slice(0, 200)}` : '',
    ].filter(Boolean).join('\n');
    console.log(`② 评价 ${dim}: ${n} 条问题${praised ? '  ⚠️ 疑似褒扬' : ''}`);
  });

  // ── ③ 两发异质评分（严格 0.2 / 宽厚 0.6）──
  const shot = async (perspective, temp) => {
    const user = P.buildScoreWithEvalUser(TOPIC, essay, wc, evaluations, perspective, false);
    const raw = await callInternAI(P.SCORE_WITH_EVAL_SYSTEM_PROMPT, user, 900, temp);
    tokenTotal += (raw.usage?.total_tokens ?? 0);
    const j = extractJSON(raw.content);
    if (!j?.subscores) return null;
    const ev = V.enforceEvidenceCoupling(V.clampSubscores(j.argumentation ?? {}, j.subscores), j.evidence, essay, []);
    return { sub: ev.subscores, arg: j.argumentation ?? {}, ev };
  };
  const [sR, lR] = await Promise.allSettled([shot('strict', 0.2), shot('lenient', 0.6)]);
  const strict = sR.status === 'fulfilled' ? sR.value : null;
  const lenient = lR.status === 'fulfilled' ? lR.value : null;
  if (sR.status !== 'fulfilled') console.log(`③ 严格视角 FAIL: ${sR.reason?.message}`);
  if (lR.status !== 'fulfilled') console.log(`③ 宽厚视角 FAIL: ${lR.reason?.message}`);

  let diff = null, arbitrated = false, final = null;
  if (strict && lenient) {
    const sumS = strict.sub.content + strict.sub.language + strict.sub.organization;
    const sumL = lenient.sub.content + lenient.sub.language + lenient.sub.organization;
    diff = Math.abs(sumS - sumL);
    console.log(`③ 严格 ${strict.sub.content}/${strict.sub.language}/${strict.sub.organization}=${sumS}  宽厚 ${lenient.sub.content}/${lenient.sub.language}/${lenient.sub.organization}=${sumL}  差=${diff}`);
    if (diff > V.ARBITRATE_DIFF_THRESHOLD) {
      arbitrated = true;
      const user = P.buildScoreArbitrateUser(TOPIC, essay, wc, strict.sub, lenient.sub, evaluations, false);
      const raw = await callInternAI(P.SCORE_WITH_EVAL_SYSTEM_PROMPT, user, 900, 0.2);
      tokenTotal += (raw.usage?.total_tokens ?? 0);
      const j = extractJSON(raw.content);
      if (j?.subscores) {
        const ev = V.enforceEvidenceCoupling(V.clampSubscores(j.argumentation ?? {}, j.subscores), j.evidence, essay, []);
        final = ev.subscores;
        console.log(`④ 仲裁 → ${final.content}/${final.language}/${final.organization}=${final.content + final.language + final.organization}`);
      }
    } else {
      const m = V.mergeTwoShots(strict.sub, lenient.sub, offset);
      final = m.subscores;
      console.log(`④ 合并（无仲裁）→ ${final.content}/${final.language}/${final.organization}=${final.content + final.language + final.organization}  appliedOffset=${m.appliedOffset}`);
    }
  } else if (strict || lenient) {
    final = (strict ?? lenient).sub;
    console.log(`④ 单发兜底 → ${final.content}/${final.language}/${final.organization}`);
  }
  rows.push({ band, norm, offset, diff, arbitrated, final, strict: strict?.sub, lenient: lenient?.sub, evalDims: Object.keys(evaluations).length });
}

// ── 汇总：P5 要看的两个分布 ──
console.log(`\n${'='.repeat(60)}\nP5 校准数据\n${'='.repeat(60)}`);
console.log('\n【两发分差分布】（决定仲裁触发率）');
for (const r of rows) {
  console.log(`  ${r.band.padEnd(5)} diff=${r.diff ?? 'N/A'}  ${r.arbitrated ? '→ 仲裁' : '→ 合并'}`);
}
const diffs = rows.map(r => r.diff).filter(d => d !== null);
if (diffs.length) {
  const zeroOne = diffs.filter(d => d <= 1).length;
  console.log(`  差 ≤1 的比例：${zeroOne}/${diffs.length}${zeroOne === diffs.length ? '  ⚠️ 全部挤在 0-1 → 仲裁永不触发' : ''}`);
  console.log(`  触发仲裁：${rows.filter(r => r.arbitrated).length}/${rows.length}`);
}
console.log('\n【印象分三档边界】');
for (const r of rows) {
  console.log(`  ${r.band.padEnd(5)} 归一=${r.norm?.toFixed?.(3) ?? 'N/A'} → 偏移 ${r.offset}`);
}
console.log(`\n评价维度数：${rows.map(r => `${r.band}=${r.evalDims}`).join(' ')}`);
console.log(`总 token：${tokenTotal}`);

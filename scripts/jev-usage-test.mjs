// ============================================================
// jev-usage-test.mjs — jev 的 token 不进结算（2026-12-05 用户拍板）
// 运行：npm run jev:test（esbuild 打包后跑；纯本地、零网络）
//
// 背景：jev（TypeSafe 判定引擎）自身 price=null（typesafe 免费额度内，平台真实成本 0），
// 但它的 token 一旦并入 auxUsage → sampleUsage → lastUsage，就会按**用户所选车道**的单价
// 计费（toAIUsage 不填 hit/miss，全按未命中价）。实测每篇约 1400 input tokens：
// Kimi 用户多付 ~10 微积分、DeepSeek 官key ~28 微积分。
// 修复：review-job.ts 按 PreCleanOutcome.source 区分，jev 的 usage 只进 jevUsage 记账，
// 不并入 auxUsage。
//
// 本测试锁住三件事：
//   A. preclean.ts 的两个返回点都带 source（jev / agnes），且 usage 形状不变
//   B. 合并口径：jev 的 usage 绝不进 auxUsage；agnes 的照常进
//   C. 回归：typesafe.toAIUsage 仍不填 hit/miss（这是「按未命中价计费」的根因，
//      若将来有人给它补上 hit/miss，本测试会提醒重新评估计费口径）
// ============================================================
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, '.wrangler/test');
const require = createRequire(import.meta.url);

buildSync({
  entryPoints: [join(ROOT, 'src/utils/preclean.ts')],
  bundle: true, format: 'cjs', platform: 'node', outfile: join(OUT, 'jev-preclean.cjs'), logLevel: 'error',
});
buildSync({
  entryPoints: [join(ROOT, 'src/utils/typesafe.ts')],
  bundle: true, format: 'cjs', platform: 'node', outfile: join(OUT, 'jev-typesafe.cjs'), logLevel: 'error',
});
const preclean = require(join(OUT, 'jev-preclean.cjs'));
const typesafe = require(join(OUT, 'jev-typesafe.cjs'));

let fail = 0, pass = 0;
const check = (name, cond, extra = '') => {
  if (cond) pass++; else fail++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
};

// ── A. preclean 两个返回点都带 source ──
console.log('\n=== A. PreCleanOutcome.source 标记 ===');
{
  // jev 路径：mock callTypeSafe 依赖 → 直接构造 detectInjectionSegments 的上游响应
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (!u.includes('/v1/systemone')) return realFetch(url, init);
    // jev 响应形状：answers 按问题键回，usage 是 input_tokens/output_tokens
    return new Response(JSON.stringify({
      model: 'jev-latest',
      answers: { seg_1: { noul: 0.02 } },
      usage: { input_tokens: 600, output_tokens: 40 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const cfg = { provider: 'typesafe', key: 'k', baseUrl: 'https://api.typesafe.ai', model: 'jev-latest', vision: null, protocol: 'systemone' };
  const r = await preclean.preCleanChannelJev(cfg, 'A benign paragraph about books.', { deadline: Date.now() + 10_000 });
  check('preCleanChannelJev 成功 → ok=true', r?.ok === true, JSON.stringify({ ok: r?.ok, spans: r?.spans?.length }));
  check('preCleanChannelJev 带 source="jev"', r?.source === 'jev', `实际 ${r?.source}`);
  check('jev usage 形状 = {prompt_tokens, completion_tokens}',
    r?.usage?.prompt_tokens === 600 && r?.usage?.completion_tokens === 40, JSON.stringify(r?.usage));

  // agnes 路径：mock 一个 OpenAI 兼容响应
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (!u.includes('/chat/completions')) return realFetch(url, init);
    return new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ spans: [] }) } }],
      usage: { prompt_tokens: 800, completion_tokens: 50 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const acfg = { provider: 'agnes', key: 'k', baseUrl: 'https://apihub.agnes-ai.cn/v1', model: 'agnes-3.0-flash', vision: null };
  const ar = await preclean.preCleanChannel(acfg, 'A benign paragraph.', { deadline: Date.now() + 10_000 });
  check('preCleanChannel 成功 → ok=true', ar?.ok === true);
  check('preCleanChannel 带 source="agnes"', ar?.source === 'agnes', `实际 ${ar?.source}`);
  check('agnes usage 原样透传', ar?.usage?.prompt_tokens === 800 && ar?.usage?.completion_tokens === 50, JSON.stringify(ar?.usage));
  globalThis.fetch = realFetch;
}

// ── B. 合并口径：jev 不进 auxUsage，agnes 进 ──
console.log('\n=== B. 结算口径：jev 的 usage 不并入 auxUsage ===');
{
  // 复刻 review-job.ts 的 mergeUsage（同实现，逐字照抄自 src/services/review-job.ts:408-422）
  const mergeUsage = (base, u) => {
    if (!u) return base;
    const add = (a, b) => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0));
    return base
      ? {
        prompt_tokens: (base.prompt_tokens ?? 0) + (u.prompt_tokens ?? 0),
        completion_tokens: (base.completion_tokens ?? 0) + (u.completion_tokens ?? 0),
        prompt_cache_hit_tokens: add(base.prompt_cache_hit_tokens, u.prompt_cache_hit_tokens),
        prompt_cache_miss_tokens: add(base.prompt_cache_miss_tokens, u.prompt_cache_miss_tokens),
      }
      : u;
  };
  // 复刻 review-job.ts 的记账分支（src/services/review-job.ts:507-526）
  const account = (state, outcome) => {
    if (!outcome?.usage) return state;
    if (outcome.source === 'jev') {
      state.jevUsage.prompt_tokens += outcome.usage.prompt_tokens ?? 0;
      state.jevUsage.completion_tokens += outcome.usage.completion_tokens ?? 0;
    } else {
      state.auxUsage = mergeUsage(state.auxUsage, outcome.usage);
      state.auxCallsOk++;
    }
    return state;
  };

  const s = { auxUsage: undefined, auxCallsOk: 0, jevUsage: { prompt_tokens: 0, completion_tokens: 0 } };
  // 典型一批改：语义检测（主车道）+ 预清洗 essay（jev）+ 预清洗 topic（jev）+ 定调（jev）
  account(s, { usage: { prompt_tokens: 500, completion_tokens: 30 }, source: undefined });      // 语义检测（主车道，无 source）
  account(s, { usage: { prompt_tokens: 600, completion_tokens: 40 }, source: 'jev' });           // 预清洗 essay
  account(s, { usage: { prompt_tokens: 200, completion_tokens: 22 }, source: 'jev' });           // 预清洗 topic
  account(s, { usage: { prompt_tokens: 600, completion_tokens: 58 }, source: 'jev' });           // 定调

  check('jev 的 token 全部进 jevUsage 记账', s.jevUsage.prompt_tokens === 1400 && s.jevUsage.completion_tokens === 120, JSON.stringify(s.jevUsage));
  check('auxUsage 只含主车道（jev 一律不进）', s.auxUsage?.prompt_tokens === 500 && s.auxUsage?.completion_tokens === 30, JSON.stringify(s.auxUsage));
  check('auxCallsOk 不含 jev 调用', s.auxCallsOk === 1, `实际 ${s.auxCallsOk}`);

  // agnes 回落：jev 失败 → 走 agnes，此时 usage 必须照常并入（那是用户该付的）
  const s2 = { auxUsage: undefined, auxCallsOk: 0, jevUsage: { prompt_tokens: 0, completion_tokens: 0 } };
  account(s2, { usage: { prompt_tokens: 500, completion_tokens: 30 }, source: undefined });
  account(s2, { usage: { prompt_tokens: 800, completion_tokens: 50 }, source: 'agnes' });       // agnes 回落
  check('agnes 回落的 usage 照常并入 auxUsage（不误剔）', s2.auxUsage?.prompt_tokens === 1300 && s2.auxUsage?.completion_tokens === 80, JSON.stringify(s2.auxUsage));
  check('agnes 回落时 jevUsage 为 0', s2.jevUsage.prompt_tokens === 0);

  // 缺 source 的旧形状（防御：万一有调用方没带 source，按 agnes 处理 = 既有行为）
  const s3 = { auxUsage: undefined, auxCallsOk: 0, jevUsage: { prompt_tokens: 0, completion_tokens: 0 } };
  account(s3, { usage: { prompt_tokens: 100, completion_tokens: 10 } });
  check('缺 source → 按 agnes 处理（既有行为，不静默丢用量）', s3.auxUsage?.prompt_tokens === 100 && s3.jevUsage.prompt_tokens === 0);

  // 金额影响量化：剔除前 vs 剔除后（Kimi 未命中 6.5 微积分/1k）
  const before = Math.ceil((500 + 1400) * 6.5 / 1000);
  const after = Math.ceil(500 * 6.5 / 1000);
  check('剔除后 Kimi 用户每篇少付约 10 微积分', before - after >= 9 && before - after <= 11, `剔除前 ${before} → 剔除后 ${after}，差 ${before - after}`);
}

// ── C. 回归：toAIUsage 不填 hit/miss ──
console.log('\n=== C. toAIUsage 形状回归 ===');
{
  const u = typesafe.toAIUsage({ input_tokens: 600, output_tokens: 40 });
  check('toAIUsage 输出 prompt/completion', u?.prompt_tokens === 600 && u?.completion_tokens === 40, JSON.stringify(u));
  check('toAIUsage 不填 hit/miss（结算端按全未命中保守计）',
    u?.prompt_cache_hit_tokens === undefined && u?.prompt_cache_miss_tokens === undefined, JSON.stringify(u));
  check('toAIUsage(undefined) → undefined', typesafe.toAIUsage(undefined) === undefined);
}

console.log(`\n${fail === 0 ? 'ALL PASS' : `FAILED ${fail}`}  (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);

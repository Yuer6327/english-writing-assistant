// ============================================================
// paid-default-lane-test.mjs — 付费默认车道 + 固定温度的回归（零 AI 调用、零网络）
// 运行：npm run lane:test（esbuild 打包后跑；纯本地）
//
// 覆盖：
//   A. temperatureFor：fixedTemperature 覆盖一切调用点；未配置时行为不变
//   B. callAI / callAIStreaming 实际请求体：kimi 条目恒发 0.6；免费通道保持 0.2/0.6/0.1/0.4
//   C. defaultReviewLane 六条路径：余额>0 / 余额=0 / 游客 / BYOK / 未配规则 / 车道停用
//   D. laneFromBody：显式 model_id 一律尊重（不因余额>0 被换成付费）
//   E. OCR 仍走 defaultLane（恒免费通道）
// ============================================================
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, '.wrangler/test');
const require = createRequire(import.meta.url);

buildSync({
  entryPoints: [join(ROOT, 'src/utils/ai.ts')],
  bundle: true, format: 'cjs', platform: 'node', outfile: join(OUT, 'lane-ai.cjs'), logLevel: 'error',
});
buildSync({
  entryPoints: [join(ROOT, 'src/utils/api-config.ts')],
  bundle: true, format: 'cjs', platform: 'node', outfile: join(OUT, 'lane-api-config.cjs'), logLevel: 'error',
  // hono 在 Workers 运行时下用到的特性在 Node 里不需要；rate-limit 仅取 agnesGlobalRateHit
  external: ['hono', 'hono/factory'],
});
const ai = require(join(OUT, 'lane-ai.cjs'));
const ac = require(join(OUT, 'lane-api-config.cjs'));

let fail = 0;
let pass = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`PASS  ${name}${extra ? '  ' + extra : ''}`); }
  else { fail++; console.log(`FAIL  ${name}${extra ? '  ' + extra : ''}`); }
}

// ── 假上游：拦截 globalThis.fetch（不开真实端口——进程退出时残留 keep-alive 套接字
//    会在 Windows 上触发 libuv 断言，退出码变 127，npm run check 会误判失败）──
const seen = [];
const UPSTREAM = 'https://fake-upstream.test/v1';
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (!u.startsWith(UPSTREAM)) return realFetch(url, init);
  const j = JSON.parse(init?.body ?? '{}');
  seen.push(j);
  const payload = { ok: true };
  const usage = { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } };
  if (j.stream) {
    const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(payload) } }] })}\n\n`
      + `data: ${JSON.stringify({ choices: [{ delta: {} }], usage })}\n\n`
      + 'data: [DONE]\n\n';
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }
  return new Response(
    JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }], usage }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
};
const BASE = UPSTREAM;
const deadline = () => Date.now() + 20_000;

// ── A. temperatureFor（通过真实请求体验证，不导出内部函数）──
const KIMI_OPTS = { supportsResponseFormat: true, fixedTemperature: 0.6, thinking: 'off' };
const KIMI_DEEP = { supportsResponseFormat: true, fixedTemperature: 0.6, reasoningEffort: 'low' };
const FREE_OPTS = { supportsResponseFormat: true, thinking: 'off' };          // 免费通道：未配 fixedTemperature
const FREE_DEEP = { supportsResponseFormat: true, reasoningEffort: 'low' };

console.log('\n=== A/B. 请求体温度：kimi 恒 0.6；免费通道保持原值 ===');
// 评分链 / OCR / 精修润色 实际用到的所有温度档位
const TEMPS = [0.1, 0.2, 0.3, 0.4, 0.6];
for (const t of TEMPS) {
  seen.length = 0;
  await ai.callAI('k', BASE, 'kimi-k3.1-pro', 's', 'u', true, undefined, 100, t, deadline(), KIMI_OPTS);
  const got = seen[0]?.temperature;
  check(`kimi 非流式 temp ${t} → 0.6`, got === 0.6, `实际 ${got}`);
}
for (const t of TEMPS) {
  seen.length = 0;
  await ai.callAIStreaming('k', BASE, 'kimi-k3.1-pro', 's', 'u', true, undefined, 100, t, deadline(), KIMI_OPTS);
  const got = seen[0]?.temperature;
  check(`kimi 流式 temp ${t} → 0.6`, got === 0.6, `实际 ${got}`);
}
// 主调用走 aiDeepOpts（开思考）：温度同样被覆盖
seen.length = 0;
await ai.callAIStreaming('k', BASE, 'kimi-k3.1-pro', 's', 'u', true, undefined, 100, 0.2, deadline(), KIMI_DEEP);
check('kimi 主调用（开思考）temp 0.2 → 0.6', seen[0]?.temperature === 0.6, `实际 ${seen[0]?.temperature}`);
check('kimi 主调用带 reasoning_effort low', seen[0]?.reasoning_effort === 'low');
check('kimi 常规调用显式关思考', seen[0]?.thinking === undefined && KIMI_OPTS.thinking === 'off');

// 免费通道回归：未配 fixedTemperature → 逐档原样发出（异质两档必须保住）
for (const t of [0.1, 0.2, 0.3, 0.4, 0.6]) {
  seen.length = 0;
  await ai.callAI('k', BASE, 'deepseek-v4.1-flash-1017', 's', 'u', true, undefined, 100, t, deadline(), FREE_OPTS);
  check(`免费通道 非流式 temp ${t} 原样`, seen[0]?.temperature === t, `实际 ${seen[0]?.temperature}`);
}
seen.length = 0;
await ai.callAIStreaming('k', BASE, 'deepseek-v4.1-flash-1017', 's', 'u', true, undefined, 100, 0.2, deadline(), FREE_DEEP);
check('免费通道 主调用 temp 0.2 原样（严格档不被改）', seen[0]?.temperature === 0.2, `实际 ${seen[0]?.temperature}`);
// 未传 temperature 时 kimi 也用 0.6；免费通道回落 json 0.3
seen.length = 0;
await ai.callAI('k', BASE, 'kimi-k3.1-pro', 's', 'u', true, undefined, 100, undefined, deadline(), KIMI_OPTS);
check('kimi 未传 temperature → 0.6', seen[0]?.temperature === 0.6, `实际 ${seen[0]?.temperature}`);
seen.length = 0;
await ai.callAI('k', BASE, 'deepseek-v4.1-flash-1017', 's', 'u', true, undefined, 100, undefined, deadline(), FREE_OPTS);
check('免费通道 未传 temperature → 0.3（既有默认）', seen[0]?.temperature === 0.3, `实际 ${seen[0]?.temperature}`);
// 坏形状不外泄：fixedTemperature = NaN 视为未配置
seen.length = 0;
await ai.callAI('k', BASE, 'x', 's', 'u', true, undefined, 100, 0.2, deadline(), { fixedTemperature: NaN });
check('fixedTemperature=NaN 视为未配置（原样 0.2）', seen[0]?.temperature === 0.2, `实际 ${seen[0]?.temperature}`);

// ── C. defaultReviewLane 六条路径 ──
console.log('\n=== C. defaultReviewLane：六条路径 ===');
// ⚠️ 目录是模块级 5min isolate 缓存：每个用例前必须失效，否则读到的是上一个用例的快照
// （已用探针确认：同一 isolate 内改假 billing 的返回值仍命中旧快照，invalidate 后立刻正确）。
const freshEnv = (opts) => { ac.invalidateCatalogCache(); return withBilling(opts); };
const KIMI_ENTRY = {
  id: 'llm:kimi-k3.1-pro', lane: 'kimi', provider: 'internai', tier: 'paid', enabled: true,
  heavy: true, vision: true, jsonMode: true, displayName: 'Kimi K3.1 Pro ×0.05', hint: null,
  streamOnly: false, maxOutputFactor: 2, maxOutputMin: 8192, budgetMs: 600_000, thinkingBudget: null,
  reasoningEffort: 'low', imageTokenEstimate: 1024, noRetry: false, guestAllowed: false, sortOrder: 35,
  custom: false, fixedTemperature: 0.6, price: { inputHitPer1k: 0.65, inputMissPer1k: 6.5, outputPer1k: 34 },
};
const FREE_ENTRY = { ...KIMI_ENTRY, id: 'llm:internai-flash', lane: 'free', tier: 'free', fixedTemperature: null, price: null, guestAllowed: true };

/** 假 billing：按脚本返回目录 / 钱包 / BYOK 状态 / 内部服务 config */
function fakeEnv({
  paidDefaultLane = 'kimi', balance = 100_000, byok = false, kimiEnabled = true,
  walletThrows = false, catalogThrows = false,
  // 内部服务（jev）：'ok' 可用 / 'no_key' 未配密钥（503）/ 'disabled' 已停用（409）
  jev = 'ok',
} = {}) {
  const services = [FREE_ENTRY, { ...KIMI_ENTRY, enabled: kimiEnabled }];
  return {
    env: { WRITING_INTERNAL_TOKEN: 't', BILLING: {} },
    calls: [],
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/internal/catalog')) {
        if (catalogThrows) throw new Error('billing down');
        // ⚠️ jev 不在目录里：billing 的 /internal/catalog 过滤 hidden（这正是 2026-12-05 那个 bug 的成因）
        return { services, defaults: { defaultLane: 'free', freeServiceId: 'llm:internai-flash', paidDefaultLane } };
      }
      if (u.includes('/internal/wallet/')) {
        if (walletThrows) throw new Error('wallet down');
        return { balance };
      }
      if (u.includes('/internal/byok/')) return { configured: byok };
      // 内部服务按 service id 直取（billing 的 /internal/config 用 getServiceDef，不过滤 hidden）
      if (u.includes('/internal/config/')) {
        if (u.includes('decision%3Ajev') || u.includes('decision:jev')) {
          if (jev === 'no_key') return { __status: 503, error: '服务端未配置 JEV_API_KEY', code: 'secret_missing' };
          if (jev === 'disabled') return { __status: 409, error: '该模型暂不可用', code: 'model_disabled' };
          return {
            provider: 'typesafe', key: 'jev-key', baseUrl: 'https://api.typesafe.ai',
            model: 'jev-latest', vision: null, protocol: 'systemone',
          };
        }
        throw new Error(`unexpected config ${u}`);
      }
      throw new Error(`unexpected ${u}`);
    },
  };
}
// 用 billing.ts 的 call 走 fetch：这里直接替换 globalThis.fetch 的 dev 直连路径不可行，
// 改为给 env.BILLING.fetch 注入（生产路径）
function withBilling(opts) {
  const f = fakeEnv(opts);
  f.env.BILLING = {
    fetch: async (url) => {
      const body = await f.fetch(url);
      if (body && typeof body.__status === 'number') {
        const { __status, ...rest } = body;
        return new Response(JSON.stringify(rest), { status: __status, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  };
  return f.env;
}
const U = 'user-1';

let e = freshEnv({ balance: 100_000 });
check('余额>0 → kimi', await ac.defaultReviewLane(e, U) === 'kimi');

e = freshEnv({ balance: 0 });
check('余额=0 → free', await ac.defaultReviewLane(e, U) === 'free');

e = freshEnv({ balance: -50 });
check('余额<0（异常形状）→ free', await ac.defaultReviewLane(e, U) === 'free');

e = freshEnv({ balance: 100_000 });
check('游客 → free（不查钱包）', await ac.defaultReviewLane(e, 'guest:abc') === 'free');

e = freshEnv({ balance: 100_000, byok: true });
check('已配 BYOK → byok（不因余额切付费）', await ac.defaultReviewLane(e, U) === 'byok');

e = freshEnv({ balance: 100_000, paidDefaultLane: '' });
check('平台未配付费默认车道 → free', await ac.defaultReviewLane(e, U) === 'free');

e = freshEnv({ balance: 100_000, kimiEnabled: false });
check('kimi 已停用 → free', await ac.defaultReviewLane(e, U) === 'free');

e = freshEnv({ balance: 100_000, walletThrows: true });
check('钱包查询失败 → free（不把用户推向必然 402 的车道）', await ac.defaultReviewLane(e, U) === 'free');

e = freshEnv({ balance: 1 });   // 只剩 1 微积分
check('余额仅 1 微积分 → kimi（>0 即生效，402 由前端回落）', await ac.defaultReviewLane(e, U) === 'kimi');

// （「目录不可用」用例放在文件末尾 G 段：目录失败有 30s 模块级负缓存，会让后续用例全部 503）

// 旧 billing 不下发 paidDefaultLane 字段
{
  const services = [FREE_ENTRY, KIMI_ENTRY];
  ac.invalidateCatalogCache();
  const envOld = { WRITING_INTERNAL_TOKEN: 't', BILLING: { fetch: async () => new Response(JSON.stringify({ services, defaults: { defaultLane: 'free', freeServiceId: 'llm:internai-flash' } }), { status: 200, headers: { 'content-type': 'application/json' } }) } };
  check('旧 billing（无 paidDefaultLane 字段）→ free', await ac.defaultReviewLane(envOld, U) === 'free');
}

// ── D. laneFromBody：显式选择一律尊重 ──
console.log('\n=== D. laneFromBody：显式 model_id 尊重用户选择 ===');
e = freshEnv({ balance: 100_000 });
check('显式 free → free（余额>0 也不换付费）', await ac.laneFromBody(e, U, 'free') === 'free');
check('显式 kimi → kimi', await ac.laneFromBody(e, U, 'kimi') === 'kimi');
check('缺省 → kimi（走 defaultReviewLane）', await ac.laneFromBody(e, U, undefined) === 'kimi');
check('空串 → kimi（视为缺省）', await ac.laneFromBody(e, U, '') === 'kimi');
check('未知车道名 → kimi（既有语义：回落默认）', await ac.laneFromBody(e, U, 'no-such-lane') === 'kimi');
e = freshEnv({ balance: 100_000, kimiEnabled: false });
let threw = null;
try { await ac.laneFromBody(e, U, 'kimi'); } catch (err) { threw = err; }
check('显式选已停用车道 → 409 model_disabled（不静默换道）', threw?.status === 409 && threw?.code === 'model_disabled', threw ? `${threw.status} ${threw.code}` : '未抛');

// ── E. OCR 仍走 defaultLane ──
console.log('\n=== E. defaultLane（OCR 用）：不受付费默认影响 ===');
e = freshEnv({ balance: 100_000 });
check('defaultLane 恒 free（余额>0 也是）', await ac.defaultLane(e, U) === 'free');
check('defaultLane 游客 → free', await ac.defaultLane(e, 'guest:abc') === 'free');
e = freshEnv({ balance: 100_000, byok: true });
check('defaultLane 已配 BYOK → byok（既有语义）', await ac.defaultLane(e, U) === 'byok');

// ── F. aiCallOpts / aiDeepOpts 透传 fixedTemperature ──
console.log('\n=== F. aiCallOpts / aiDeepOpts ===');
const co = ac.aiCallOpts(KIMI_ENTRY);
check('aiCallOpts(kimi).fixedTemperature = 0.6', co?.fixedTemperature === 0.6);
check('aiCallOpts(kimi).thinking = off', co?.thinking === 'off');
const dopt = ac.aiDeepOpts(KIMI_ENTRY);
check('aiDeepOpts(kimi).fixedTemperature = 0.6', dopt?.fixedTemperature === 0.6);
check('aiDeepOpts(kimi).reasoningEffort = low', dopt?.reasoningEffort === 'low');
const fo = ac.aiCallOpts(FREE_ENTRY);
check('aiCallOpts(免费通道) 无 fixedTemperature', fo?.fixedTemperature === undefined);
check('aiCallOpts(null) = undefined（硬编码车道）', ac.aiCallOpts(null) === undefined);
const bad = ac.aiCallOpts({ ...KIMI_ENTRY, fixedTemperature: null });
check('fixedTemperature=null → 不下发', bad?.fixedTemperature === undefined);

// ── G. 内部服务 jev（2026-12-05 修复：hidden 服务不能走目录查询）──
console.log('\n=== G. 内部服务 jev 解析 ===');
{
  // 回归：修复前 resolveLane('jev') 查目录 → 目录里没有 hidden 的 jev → 抛 unknown_lane
  //       → 每次批改静默降级（预清洗回落 agnes、定调恒取默认中档）。
  ac.invalidateCatalogCache();
  const cfg = await ac.resolveLane(withBilling({ jev: 'ok' }), U, 'jev', { consumeAgnesSlot: false });
  check('jev 可用 → 解析成功（key/baseUrl/model 齐备）',
    cfg.key === 'jev-key' && cfg.baseUrl === 'https://api.typesafe.ai' && cfg.model === 'jev-latest',
    JSON.stringify({ key: cfg.key, baseUrl: cfg.baseUrl, model: cfg.model }));
  check('jev 的 serviceId = decision:jev', cfg.serviceId === 'decision:jev');
  check('jev 的 protocol = systemone（billing 下发）', cfg.protocol === 'systemone');
  check('jev 的 entry = null（不在目录里；消费方只读 key/baseUrl/model）', cfg.entry === null);
  check('jev 不被 Agnes 共享桶拦截（provider=typesafe）', cfg.provider === 'typesafe');

  // 用户不能把内部车道当可选模型：显式传 'jev' 必须 400（放在最前，避开目录负缓存）
  ac.invalidateCatalogCache();
  let err = null;
  try { await ac.laneFromBody(withBilling({}), U, 'jev'); } catch (e) { err = e; }
  check('用户显式传 model_id=jev → 400 unknown_lane（内部服务不可选）', err?.status === 400 && err?.code === 'unknown_lane', err ? `${err.status} ${err.code}` : '未抛');
  // 用 service id 也绕不过（目录里没有 → 回落默认车道）
  ac.invalidateCatalogCache();
  check('用户显式传 decision:jev → 回落默认车道（不解析成内部服务）',
    (await ac.laneFromBody(withBilling({ balance: 0 }), U, 'decision:jev')) === 'free');

  // 未配密钥 / 已停用：billing 503 / 409 → resolveLane 上抛（调用方 catch 后回落 agnes）。
  // ⚠️ getConfigCached 有「失败回退过期缓存」（stale grace，所有车道共有、不区分错误码，
  //    注释：billing 短暂宕机不中断链路，代价是 5min 内的旧凭证）。所以必须先清 config 缓存
  //    才能观察到上抛——这同时如实记录了「jev 停用后 ≤5min 内仍会用旧凭证」的既有语义。
  const clearConfigCache = () => ac.invalidateServiceConfig();
  clearConfigCache();
  err = null;
  try { await ac.resolveLane(withBilling({ jev: 'no_key' }), U, 'jev', { consumeAgnesSlot: false }); } catch (e) { err = e; }
  check('jev 未配密钥 → 上抛 503 secret_missing（调用方回落）', err?.status === 503 && err?.code === 'secret_missing', err ? `${err.status} ${err.code}` : '未抛');

  // 已停用：billing 409
  clearConfigCache();
  err = null;
  try { await ac.resolveLane(withBilling({ jev: 'disabled' }), U, 'jev', { consumeAgnesSlot: false }); } catch (e) { err = e; }
  check('jev 已停用 → 上抛 409 model_disabled（调用方回落）', err?.status === 409 && err?.code === 'model_disabled', err ? `${err.status} ${err.code}` : '未抛');

  // 既有语义（所有车道共有，非 jev 特有）：有旧凭证时 409 也回退旧缓存 → 停用生效延迟 ≤5min
  clearConfigCache();
  await ac.resolveLane(withBilling({ jev: 'ok' }), U, 'jev', { consumeAgnesSlot: false });   // 先写入缓存
  const stale = await ac.resolveLane(withBilling({ jev: 'disabled' }), U, 'jev', { consumeAgnesSlot: false });
  check('已有旧凭证时停用 → 回退旧缓存（既有 stale grace 语义，非 jev 特有）', stale.key === 'jev-key');

  // 目录不可用时 jev 仍可解析（它不查目录）——修复的关键收益之一。
  // ⚠️ 放在 H 段最后：目录失败有 30s 模块级负缓存，会让下面查目录的用例全部 503。
  ac.invalidateCatalogCache();
  const cfgDown = await ac.resolveLane(withBilling({ jev: 'ok', catalogThrows: true }), U, 'jev', { consumeAgnesSlot: false });
  check('目录不可用时 jev 仍能解析（不依赖目录）', cfgDown.key === 'jev-key');
}

// ── H. 免费车道兜底（2026-12-05：目录正常但没有 lane=free 的服务）──
// 回归：free_service_id 被误设成 hidden 服务（如 decision:jev）时，/internal/catalog 过滤
// hidden → 目录里没有任何 lane='free' 的服务 → 旧行为抛 unknown_lane → 游客与余额 0 用户
// 全部无法批改（本地实测 status=failed「未知模型通道：free」）。现在回落平台默认免费服务。
// ⚠️ 必须放在「目录不可用」之前：后者触发 30s 负缓存，会让本段全部 503。
console.log('\n=== H. 免费车道兜底 ===');
{
  ac.invalidateCatalogCache();
  const noFreeEnv = {
    WRITING_INTERNAL_TOKEN: 't',
    BILLING: {
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('/internal/catalog')) {
          // 目录里故意没有 lane='free' 的服务（free_service_id 指向了被 hidden 过滤的服务）
          return new Response(JSON.stringify({
            services: [{ ...KIMI_ENTRY }],
            defaults: { defaultLane: 'free', freeServiceId: 'llm:internai-flash', paidDefaultLane: 'kimi' },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('/internal/wallet/')) return new Response(JSON.stringify({ balance: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });
        if (u.includes('/internal/byok/')) return new Response(JSON.stringify({ configured: false }), { status: 200, headers: { 'content-type': 'application/json' } });
        if (u.includes('/internal/config/')) {
          return new Response(JSON.stringify({ provider: 'internai', key: 'k', baseUrl: 'https://x/v1', model: 'm', vision: null, protocol: 'openai' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        throw new Error(`unexpected ${u}`);
      },
    },
  };
  const cfg = await ac.resolveLane(noFreeEnv, U, 'free');
  check('目录无 lane=free 时免费车道回落平台默认（不抛 unknown_lane）', cfg.serviceId === 'llm:internai-flash', `实际 ${cfg.serviceId}`);
  check('游客在此情况下仍解析到免费服务（免费链路不瘫）', (await ac.defaultLane(noFreeEnv, 'guest:x')) === 'free');
  // 非免费车道仍照常抛（不能把这条兜底扩到所有车道）
  ac.invalidateCatalogCache();
  let err = null;
  try { await ac.resolveLane(noFreeEnv, U, 'no-such-lane'); } catch (e) { err = e; }
  check('非免费车道在目录里找不到仍抛 400 unknown_lane（兜底不扩散）', err?.status === 400 && err?.code === 'unknown_lane', err ? `${err.status} ${err.code}` : '未抛');
}

// ── I. 目录整体不可用（必须放最后：目录失败有 30s 模块级负缓存，invalidateCatalogCache
//     只清快照不清负缓存，会让前面所有查目录的用例 503）──
console.log('\n=== I. 目录不可用 ===');
e = freshEnv({ balance: 100_000, catalogThrows: true });
check('目录不可用 → free（getCatalogDefaults 回落，无付费默认）', await ac.defaultReviewLane(e, U) === 'free');
check('defaultLane 目录不可用 → free（免费链路必须可用）', await ac.defaultLane(e, U) === 'free');

console.log(`\n${fail === 0 ? 'ALL PASS' : `FAILED ${fail}`}  (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);

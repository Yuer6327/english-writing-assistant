// ============================================================
// essay.js — 作文工作台（swup 管理：导出 init/cleanup）
// 题目展示 / 稿件 Tabs / 新稿件（拍照OCR·输入·预填二稿）/
// 批改渲染（分数卡+原文高亮+问题卡）/ 片段精修 / 全文润色 / 导出
// ============================================================

import {
  api, toast, getSession, loginHref, escapeHtml, renderBold, formatBeijingTime, countWords,
  compressImageFile, gradeFor, refreshBalancePill,
} from './api.js?v=20261128b';
import { openExportModal } from './export.js?v=20261128b';
import { silkScope, silkGet, silkPut, silkDrop, fpData, stampHtml, bindStamp } from './silk.js?v=20261121a';

let generation = 0;
let state = null;            // { essay, drafts, polishes }
let activeDraftId = null;
let editingDraft = false;    // 稿件编辑模式
let selBtn = null;           // 选中片段的浮动精修按钮
let delegatedBound = false;  // document 级委托只绑一次（swup 重复进页不叠加）
const pendingOps = new Set(); // 跨重新渲染保持的写操作锁（防重复计费/提交）
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

// ── 详情缓存（silk SWR）：进页先渲染快照（含印章），复验有变化才重渲染 ──
const SILK_STALE_MS = 10 * 60_000;   // 展示上限：超过 10 分钟的快照不再作为首屏

/** 会话：游客（未登录）只能用免费通道批改，其余 AI 功能需登录 */
let isGuest = false;
let sessionQuota = null;
let platform = null;          // /api/auth/me 的 platform：默认车道 / 免费车道名 / 游客可用车道
let sessionName = '';

function busyButton(btn, label, hint = '') {
  btn.dataset.idleHtml = btn.innerHTML;
  btn.disabled = true;
  btn.classList.add('btn-busy');
  btn.setAttribute('aria-label', hint ? `${label}，${hint}` : label);
  btn.title = hint;
  btn.innerHTML = `<span class="spinner spinner-sm"></span><span>${label}</span>${hint ? `<span class="busy-time">${hint}</span>` : ''}`;
}

function idleButton(btn) {
  btn.disabled = false;
  btn.classList.remove('btn-busy');
  btn.removeAttribute('title');
  btn.removeAttribute('aria-label');
  if (btn.dataset.idleHtml) btn.innerHTML = btn.dataset.idleHtml;
  delete btn.dataset.idleHtml;
}

/** 写操作在飞时锁住同一面板其它操作，避免切换 Tab 前的重复扣费/提交 */
function setPanelControlsLocked(anchor, locked) {
  anchor.closest('.card')?.querySelectorAll('button, select, input, textarea').forEach(el => {
    if (el !== anchor) el.disabled = locked;
  });
}

// ── 模型车道：'free' 是稳定契约（默认通道；具体服务商由 billing 模型库下发：
//    /api/billing/me 的 models 里 lane='free' 那条）；
//    游客不请求 billing，免费档显示名/默认车道/可用车道来自 /api/auth/me 的 platform；
//    longcat/byok 仍是固定车道短名。 ──
const laneInfo = { models: [], byokConfigured: false, loaded: false, balance: null };
let reviewLane = null;       // 批改上次选择（内存记忆）
let polishLane = null;       // 精修上次选择
let lastCharge = null;       // { reviewId, points, lane } 本次批改消耗（renderReview 展示）
/** 用户是否手动改过模型下拉（本次进页内）。false = 当前选中值是 defaultLane() 算出来的，
 *  付费默认车道 402 时允许自动回落免费通道；true = 显式选择，402 照常报错（2026-12-05）。 */
const laneExplicit = { review: false, polish: false };

/** 免费通道兜底显示名（billing 目录不可用/游客未拉目录时用；正常以平台下发的 free_lane_name 为准） */
const FREE_LANE_NAME = '免费通道';
function freeLaneName() {
  return platform?.free_lane_name
    || laneInfo.models.find(m => m.lane === 'free')?.displayName
    || FREE_LANE_NAME;
}

async function loadLaneInfo() {
  if (laneInfo.loaded) return;
  // 游客没有钱包/自备 Key，不去碰计费接口（那会 401 触发整页跳登录）；
  // 游客可选车道来自 /api/auth/me 的 platform.guest_lanes
  if (isGuest) { laneInfo.loaded = true; return; }
  try {
    const me = await api.billing.me();
    laneInfo.models = Array.isArray(me.models) ? me.models.filter(m => m && m.lane && m.enabled) : [];
    laneInfo.byokConfigured = !!me.byok_configured;
    laneInfo.balance = typeof me.balance === 'number' ? me.balance : null;  // 微点；余额胶囊展示用
    laneInfo.loaded = true;
  } catch { /* billing 不可用时仅显示硬编码车道（longcat/free/byok） */ }
}

/** LongCat 体验档是否可选：游客看 /api/auth/me 的 platform.guest_lanes 白名单；
 *  登录用户看 billing 目录是否有启用的 longcat 条目（模型库单源的启停归 billing，日切/停用由服务端 409 兜底）。 */
function longcatAvailable() {
  if (isGuest) return !!(platform?.guest_lanes || []).includes('longcat');
  return !laneInfo.loaded || laneInfo.models.some(m => m.lane === 'longcat');
}

/** 游客 LongCat 今日剩余体验次数（无配额数据时按 1 次 = 尚未使用） */
function longcatLeft() {
  if (!sessionQuota || sessionQuota.longcat_limit == null) return 1;
  return Math.max(0, sessionQuota.longcat_limit - (sessionQuota.longcat_used ?? 0));
}

/** 默认车道：由服务端 catalog 默认值下发（platform.default_lane），缺省免费通道。
 *  **游客恒为免费通道**：全局默认可能是付费/BYOK 车道，游客没有这些选项（目录也不拉），
 *  直接把 select 的 value 设成不存在的车道会让「显示第一项、提交空值」错位。
 *  BYOK / 付费档需登录后显式选择。
 *  2026-12-05：登录用户余额>0 且平台配了 paid_default_lane 时默认走该付费车道
 *  （与服务端 defaultReviewLane 同规则，保证下拉显示与实际提交一致）。余额取
 *  laneInfo.balance（/api/billing/me，45s 读缓存，展示级）——服务端用实时余额做权威判定，
 *  短暂不一致由 402 自动回落兜底。BYOK 用户不参与（自带 Key 不计次）。 */
function defaultLane() {
  if (isGuest) return 'free';
  const v = platform?.default_lane || 'free';
  // 平台默认只是 free（未显式配置）时保留旧语义：已配置自备 Key → 默认 BYOK
  // （BYOK 不计次，不能把这类用户静默切到免费通道吃每日次数）
  if (v === 'free' && laneInfo.byokConfigured) return 'byok';
  // 默认 BYOK 但用户没配 Key：选项不会渲染，必须回落免费通道（否则 select value 为空）
  if (v === 'byok' && !laneInfo.byokConfigured) return 'free';
  // 余额>0 且平台配了付费默认车道 → 该车道（未配 Key 的 BYOK 用户已在上面返回 byok）
  const paid = platform?.paid_default_lane;
  if (!laneInfo.byokConfigured && paid && typeof laneInfo.balance === 'number' && laneInfo.balance > 0) return paid;
  return v;
}

/** 车道值是否合法：游客看 platform.guest_lanes（管理员配置），登录用户看目录启停 + BYOK 状态 */
function isKnownLane(v) {
  if (v === 'longcat') return longcatAvailable();
  if (isGuest) return v === 'free' || !!(platform?.guest_lanes || []).includes(v);
  if (v === 'byok') return laneInfo.byokConfigured;
  return v === 'free' || laneInfo.models.some(m => m.lane === v);
}

/** 付费默认车道在余额不足时是否允许自动回落免费通道重试（2026-12-05）。
 *  只在「用户没手动选过模型」且「平台配的付费默认车道」上为 true：
 *   · 显式选了付费车道 → false（尊重选择，402 照常弹充值引导）
 *   · 车道不是平台付费默认（比如用户上次记忆的 deepseek）→ false
 *  回落会走免费通道门禁、消耗一次免费额度，由调用方 toast 说明。 */
function canFallbackToFree(lane, scope) {
  return !laneExplicit[scope] && !!platform?.paid_default_lane && lane === platform.paid_default_lane;
}

/** 模型下拉被用户手动改动 → 记为显式选择（模块顶层一次性委托，切页/重渲染都生效） */
document.addEventListener('change', (e) => {
  const t = e.target;
  if (!t || t.tagName !== 'SELECT') return;
  if (t.id === 'review-model-select') laneExplicit.review = true;
  else if (t.id === 'polish-model-select') laneExplicit.polish = true;
});

/** 剩余免费次数徽标文案 */
function remainingLabel() {
  if (!sessionQuota) return '';
  return `剩余 ${sessionQuota.remaining}/${sessionQuota.limit}`;
}

/** 模型选择 <select> HTML（id 唯一）；value 归一到合法车道。
 *  LongCat 体验档的可用性来自 platform.guest_lanes / 目录启停，免费档其次（含服务端配额），
 *  目录车道按 免费→付费 排序跟随其后，BYOK 恒在末位；默认车道见 defaultLane()。 */
function modelSelectHtml(id, remembered) {
  const lcName = laneInfo.models.find(m => m.lane === 'longcat')?.displayName
    || platform?.guest_lane_options?.find(o => o.lane === 'longcat')?.display_name
    || 'LongCat（免费）';
  if (isGuest) {
    const lcOk = longcatAvailable();
    const left = longcatLeft();
    // 体验次数用完/已下线后不再记忆 longcat（自动落回免费通道），避免选中即报错
    const value = remembered === 'longcat' && (!lcOk || left <= 0) ? 'free'
      : isKnownLane(remembered) ? remembered : defaultLane();
    // 游客可选车道由管理员配置（platform.guest_lane_options）：免费通道 + 已开放的体验车道。
    // longcat 置顶（体验档入口），其余按后端顺序；名字/提示全部来自服务端，前端不硬编码。
    const opts = (platform?.guest_lane_options || [{ lane: 'free', display_name: freeLaneName(), hint: null }])
      .filter(o => o.lane !== 'longcat' || lcOk)
      .sort((a, b) => (a.lane === 'longcat' ? -1 : b.lane === 'longcat' ? 1 : 0))
      .map((o) => {
        const sel = value === o.lane ? ' selected' : '';
        const suffix = o.lane === 'longcat'
          ? (left > 0 ? `今日剩 ${left} 次` : '今日已用完')
          : remainingLabel();
        return `<option value="${escapeHtml(o.lane)}"${sel}>${escapeHtml(o.display_name)} · ${escapeHtml(suffix)}</option>`;
      }).join('');
    const lcTitle = lcOk ? `LongCat 每天 ${sessionQuota?.longcat_limit ?? 1} 次体验；` : '';
    const freeTitle = `免费通道每天 ${sessionQuota?.limit ?? 3} 次（${draftSeqLabel(sessionQuota?.draft_limit, '/')}各一次）`;
    return `<select class="form-input" id="${id}" aria-label="模型通道" style="width:auto;padding:4px 8px;font-size:13px" title="${lcTitle}${freeTitle}">${opts}</select>`;
  }
  const value = isKnownLane(remembered) ? remembered : defaultLane();
  const catalogOpts = laneInfo.models
    .filter(m => m.lane !== 'free' && m.lane !== 'byok' && m.lane !== 'longcat')  // longcat 已硬编码首位
    .sort((a, b) => (a.tier === 'paid') - (b.tier === 'paid'))
    .map(m => `<option value="${escapeHtml(m.lane)}"${value === m.lane ? ' selected' : ''}>${escapeHtml(m.displayName)}</option>`)
    .join('');
  const opts = [
    longcatAvailable()
      ? `<option value="longcat"${value === 'longcat' ? ' selected' : ''}>${escapeHtml(lcName)}</option>` : '',
    `<option value="free"${value === 'free' ? ' selected' : ''}>${escapeHtml(freeLaneName())} · 今日剩余 ${sessionQuota ? sessionQuota.remaining : '—'} 次</option>`,
    catalogOpts,
    laneInfo.byokConfigured
      ? `<option value="byok"${value === 'byok' ? ' selected' : ''}>我的 Key（自备）</option>` : '',
  ].join('');
  return `<select class="form-input" id="${id}" aria-label="选择模型通道" style="width:auto;padding:4px 8px;font-size:13px">${opts}</select>`;
}

/** 选中计费档时的提示文案：来自 billing 模型库（entry.hint，含价格量级/耗时），本地不再维护 */
function bindPaidHint(selectEl, hintEl) {
  if (!selectEl || !hintEl) return;
  const sync = () => {
    const m = laneInfo.models.find(x => x.lane === selectEl.value);
    const hint = m && m.hint;
    hintEl.style.display = hint ? 'inline' : 'none';
    if (hint) hintEl.textContent = hint;
  };
  selectEl.addEventListener('change', sync);
  sync();
}

/** 402 余额不足弹窗（兑换/充值入口深链设置页） */
function showInsufficientBalance() {
  wbModal(`
    <div style="text-align:center;padding:8px 0">
      <div style="font-size:34px;margin-bottom:10px">😔</div>
      <div style="font-weight:600;font-size:16px;margin-bottom:14px">credit 余额不足</div>
      <div class="chip-row" style="justify-content:center;margin-bottom:18px">
        <span class="chip">兑换码充值</span>
        <span class="chip">自备 Key</span>
        <span class="chip">免费额度</span>
      </div>
      <div style="display:flex;gap:10px;justify-content:center">
        <a class="btn btn-primary" href="/settings.html#card-billing" style="text-decoration:none">去充值</a>
        <button type="button" class="btn" id="btn-402-close">知道了</button>
      </div>
    </div>
  `, { title: '余额不足' });
  const closeBtn = document.getElementById('btn-402-close');
  if (closeBtn) closeBtn.addEventListener('click', () => closeWbModal());
}

/** 游客限制 / 需登录功能的统一引导弹窗 */
function showLoginPrompt(title, desc) {
  wbModal(`
    <div style="text-align:center;padding:8px 0">
      <div style="font-size:34px;margin-bottom:10px">🔓</div>
      <div style="font-weight:600;font-size:16px;margin-bottom:10px">${escapeHtml(title)}</div>
      <div style="font-size:13px;color:var(--text-soft);line-height:1.8;margin-bottom:16px">${escapeHtml(desc)}</div>
      <div class="chip-row" style="justify-content:center;margin-bottom:18px">
        <span class="chip">登录后每天 ${sessionQuota?.member_limit ?? 10} 次免费批改</span>
        <span class="chip">不限篇数 · 不限稿数</span>
        <span class="chip">精修 / 润色 / 大模型识别</span>
      </div>
      <div style="display:flex;gap:10px;justify-content:center">
        <a class="btn btn-primary" href="${loginHref()}" rel="nofollow" style="text-decoration:none">登录</a>
        <button type="button" class="btn" id="btn-login-cancel">知道了</button>
      </div>
    </div>
  `, { title });
  const closeBtn = document.getElementById('btn-login-cancel');
  if (closeBtn) closeBtn.addEventListener('click', () => closeWbModal());
}

const GUEST_LIMIT_CODES = new Set([
  'login_required', 'guest_quota_exhausted', 'guest_draft_reviewed', 'guest_longcat_limit',
  'guest_essay_limit', 'guest_draft_limit', 'guest_ocr_limit', 'guest_ip_limit',
]);

/** 统一错误分流：402 → 余额不足；游客受限 → 登录引导；返回 true 表示已处理 */
function handleBillingError(err) {
  if (!err) return false;
  if (err.code === 'insufficient_balance') {
    showInsufficientBalance();
    return true;
  }
  if (GUEST_LIMIT_CODES.has(err.code)) {
    showLoginPrompt(err.code === 'login_required' ? '登录后可用' : '游客额度提示', err.message);
    return true;
  }
  return false;
}

const cnNum = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];

/** 稿次序列文案（如「一稿二稿三稿」/「一稿、二稿、三稿」）；缺省按 3 稿。
 *  额度可配到 200：超过十稿时中文序号不够用，回落「N 稿」数字表述。 */
function draftSeqLabel(limit, sep = '') {
  const n = Math.max(1, limit ?? 3);
  if (n > cnNum.length) return `${n} 稿`;
  return cnNum.slice(0, n).map(c => `${c}稿`).join(sep);
}

export function cleanup() {
  generation++;
  platform = null;
  removeSelBtn();
  closeWbModal(null, true);
  // 评分员卡片是流内元素，但它的模块状态（卡片引用 / 打字机定时器 / 高度动画）跨 swup 访问常驻
  // → 离开页面时在这里统一清
  try { rvStageTeardown(); } catch { /* 忽略 */ }
  if (delegatedBound) {
    document.removeEventListener('mouseup', onMouseUp);
    document.removeEventListener('touchend', onMouseUp);
    delegatedBound = false;
  }
}

export async function init() {
  const gen = ++generation;
  // 客服端软探测：游客也能进工作台（额度按「成功批改」由服务端计）
  const session = await getSession();
  if (!session || gen !== generation) return;
  // 数据归属身份：登出/换账号后旧缓存整仓清空，绝不串数据
  silkScope(session.id);
  isGuest = !session.logged_in;
  sessionQuota = session.quota || null;
  platform = session.platform || null;
  sessionName = session.username || '已登录';
  laneInfo.loaded = false;
  laneInfo.models = [];
  laneInfo.byokConfigured = false;
  reviewLane = null;
  polishLane = null;
  laneExplicit.review = false;
  laneExplicit.polish = false;
  lastCharge = null;
  renderedFp = null; // 模块实例跨切页存活：指纹簿记必须随本次进页重置（否则 fp 短路会吃掉冷启动渲染）

  const id = new URLSearchParams(location.search).get('id');
  if (!id) { window.swupNavigate('/'); return; }

  renderSessionBanner();
  // 车道信息与作文数据相互独立：并行拉取，统一确认后再渲染；
  // 缓存优先：有快照先渲染，复验放后台（SWR）
  await reload(id, gen, loadLaneInfo(), { cacheFirst: true });
  bindDelegated();
  resumePendingReview(id, gen);
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/** 页面刷新后恢复在途批改：每 3s 拉一次详情，出现新结果即渲染。
 *  单轮网络失败不终止恢复（容错在循环内，见下方修复注释）；连续 10 轮失败收口。 */
async function resumePendingReview(essayId, gen) {
  let errors = 0;   // 连续失败计数（成功清零）
  const keys = Object.keys(localStorage).filter(k => k.startsWith('pending-review:'));
  for (const key of keys) {
    let marker = null;
    try { marker = JSON.parse(localStorage.getItem(key)); } catch { /* ignore */ }
    if (!marker || gen !== generation) { localStorage.removeItem(key); continue; }
    // marker 记录发起页的 essayId：其它作文的在途批改【不删】，回到那页再恢复；
    // （旧版 marker 无 essayId，按当前页处理——只为兼容刷新前遗留的标记）
    if (marker.essayId && Number(marker.essayId) !== Number(essayId)) { continue; }
    const draftId = Number(key.split(':')[1]);
    const draft = state?.drafts?.find(d => d.id === draftId);
    if (!draft) { localStorage.removeItem(key); continue; }
    const opKey = `review:${draftId}`;
    if (pendingOps.has(opKey)) { continue; }
    pendingOps.add(opKey);
      activeDraftId = draftId;
    renderTabs(); renderDraftPanel(); renderReview();
    // E2E 实测修复（2026-11-29）：旧结构 try 包整个 for —— 任何一轮 getEssay/getReviewJob
    // 抛错（瞬时网络抖动即可）会命中 catch 并【终止整个 resume 函数】，注释「下一轮继续」
    // 与实现不符（生产复现：单次 fetch 失败 → 恢复轮询一轮即死、marker 永存、结果靠用户
    // 手动刷新才可见）。修复：容错挪进 for（每轮独立），轮间退避防抖动风暴。
    try {
      // 3s × 200 = 10min：覆盖拉高后的批改链最坏时长（主调用预算 budgetMs=600s，2026-11-28）
      for (let i = 0; i < 200; i++) {
        await sleep(i === 0 ? 3000 : (errors > 0 ? 6000 : 3000));   // 有过失败：放慢一档
        if (gen !== generation) return;
        try {
          // 任务终态收敛（审计 R1-B 🟡-4）：失败/被清扫的批改永远等不到新 review 行——
          // 每 10 轮（30s）查一次任务状态，终态即清 marker 收口，不空转满 10 分钟
          if (marker.job_id && i % 10 === 9) {
            const j = await api.getReviewJob(marker.job_id);
            if (j.status === 'failed' || j.status === 'canceled') {
              localStorage.removeItem(key);
              break;
            }
          }
          const data = await api.getEssay(essayId);
          if (gen !== generation) return;   // 全函数级退出（页面已切走）：跳出所有 marker
          errors = 0;
          const latest = (data.drafts.find(x => x.id === draftId)?.reviews || []).at(-1);
          if (latest && latest.id !== marker.previous_review_id) {
            // 防旧响应回灌：印章强制刷新等更晚发起的渲染可能已展示该结果
            const shownId = state?.drafts?.find(x => x.id === draftId)?.reviews?.at(-1)?.id ?? -1;
            // E2E 实测修复#3（2026-11-29）：本 marker 的结果已在页面上 → 清掉后
            // 【continue 处理下一个 marker】，绝不 return（曾让 49 前面的旧 48 早退
            // 吞掉整个函数、在飞的 49 无人恢复）；「渲染新结果」分支同理 continue。
            if (shownId >= latest.id) { localStorage.removeItem(key); break; }
            state = data;
            renderedFp = fpData(data);
            silkPut(`essay:${essayId}`, stripHeavyImages(data)); // 新批改结果同步进快照缓存
            activeDraftId = draftId;
            renderHeader(); renderTopic(); renderTabs(); renderDraftPanel(); renderReview();
            toast('批改完成，结果已自动恢复', 'success');
            localStorage.removeItem(key);
            break;   // 本 marker 收口；外层 for 继续下一个 marker
          }
        } catch (err) {
          // 单轮失败只跳过本轮（网络抖动/瞬时 5xx），绝不终止恢复流程
          errors++;
          if (errors >= 10) { localStorage.removeItem(key); break; }   // 持续故障：收口防空转
        }
      }
    } finally {
      pendingOps.delete(opKey);
      if (gen === generation && activeDraftId === draftId) renderDraftPanel();
    }
  }
}

/** 顶部会话条：游客剩余次数 / 登录态剩余次数 */
function renderSessionBanner() {
  const el = document.getElementById('session-banner');
  if (!el) return;
  const q = sessionQuota;
  const chips = q
    ? (isGuest
      ? `<span class="chip accent">免费批改 ${q.remaining}/${q.limit} 次</span>
         ${q.longcat_limit != null && longcatAvailable() ? `<span class="chip accent">LongCat 体验 ${Math.max(0, q.longcat_limit - (q.longcat_used ?? 0))}/${q.longcat_limit} 次</span>` : ''}
         <span class="chip">${draftSeqLabel(q.draft_limit)} · 每稿一次</span>`
      : `<span class="chip accent">今日剩余 ${q.remaining}/${q.limit} 次免费批改</span>
         <span class="chip">${longcatAvailable() ? 'LongCat / ' : ''}付费通道不计次</span>`)
    : '';
  el.innerHTML = isGuest
    ? `<div class="session-bar session-guest"><span class="session-who">游客试用</span>${chips}
         <a class="btn btn-primary btn-sm" href="${loginHref()}" rel="nofollow">登录（每天 ${sessionQuota?.member_limit ?? 10} 次）</a></div>`
    : `<div class="session-bar"><span class="session-who">${escapeHtml(sessionName)}</span>${chips}</div>`;
}

// ============================================================
// 数据加载与整体渲染
// ============================================================
function pickActiveDraft() {
  if (!activeDraftId || !state.drafts.find(d => d.id === activeDraftId)) {
    activeDraftId = state.drafts.length ? state.drafts[state.drafts.length - 1].id : null;
  }
}

function renderAll() {
  renderTopic();
  renderTabs();
  renderDraftPanel();
  renderReview();
}

/** 缓存瘦身：题目图/手写稿图是 data URL（一组 base64 后 >1MB），原样入 sessionStorage
 *  几篇就写满配额、之后所有缓存写入静默失败。快照剥掉图片字段（首屏先无图，
 *  复验取回完整数据后指纹不同→自动重渲染补上图）。 */
function stripHeavyImages(data) {
  if (!data || !data.essay) return data;
  // 手写原图已退役（工单【B】2026-11-28）：详情接口不再含 ocr_images，只剥离题目图
  const hasImages = !!(data.essay.topic_images && data.essay.topic_images.length);
  // 无图作文原样入缓存：fp 与全量一致，<5s 捷径与 fp-match 早退都正常生效
  if (!hasImages) return data;
  // 含图作文打 silkSlim 标记：快照缺图，reload 见到该标记不走 <5s 捷径、
  // 复验指纹必然不同→重渲染补回题图（否则导出报告会丢图）
  return {
    ...data,
    silkSlim: true,
    essay: { ...data.essay, topic_images: [] },
  };
}

let renderedFp = null; // 当前已渲染内容的指纹（缓存首渲染与复验/force 共用）

async function reload(essayId, gen = generation, beforeRender = null, { cacheFirst = false, force = false } = {}) {
  if (gen !== generation) return;
  const headerEl = document.getElementById('wb-header');
  // 车道目录补渲染：init 每次进页都重置 laneInfo，缓存首渲染必然用不完整车道。
  // 并行 loadLaneInfo 到位后（loaded false→true）在所有早退分支补渲染 Tabs/面板；
  // 用户已在面板里打字时跳过（输入绝不被重渲染清掉），车道下次 renderDraftPanel 自然带上
  const laneWasLoaded = laneInfo.loaded;
  const laneCatchup = () => {
    if (laneWasLoaded || !laneInfo.loaded) return;
    const panelEl = document.getElementById('wb-draft-panel');
    const typing = editingDraft || !!(panelEl && document.activeElement && panelEl.contains(document.activeElement));
    if (!typing) { renderTabs(); renderDraftPanel(); }
  };

  // 缓存优先：有快照先完整渲染（含印章），再后台复验（与 auth 平台同款 SWR）；
  // force=true（印章点击）跳过快照直接取网络，保证「点击立即刷新」真的发请求
  const cached = (cacheFirst && !force) ? silkGet(`essay:${essayId}`, { maxAgeMs: SILK_STALE_MS }) : null;
  let renderedFromCache = false;
  if (cached && cached.data && cached.data.essay && Array.isArray(cached.data.drafts)) {
    state = cached.data;
    renderedFp = fpData(state);
    pickActiveDraft();
    editingDraft = false;
    renderHeader(cached.ageMs);
    renderAll();
    renderedFromCache = true;
    if (cached.ageMs < 5000 && !cached.data.silkSlim) {
      // 刚复验过，免一次重复请求；但并行的 loadLaneInfo 不能成孤儿——
      // 车道目录到位后补渲染（模型下拉的目录车道/BYOK 项依赖它）。
      // silkSlim（图片被剥离的快照）不走此捷径：必须复验把题图/手写稿图取回来
      await beforeRender;
      if (gen !== generation) return;
      laneCatchup();
      return;
    }
  } else if (headerEl && !headerEl.querySelector('#wb-title')) {
    // 只在头部尚无真实内容时摆加载态（复验触发的重拉不打断当前视图）
    headerEl.innerHTML = '<div class="card"><span class="spinner"></span> 加载中...</div>';
  }

  let data;
  try {
    // 可传入并行任务；两者都成功/自行兜底后才渲染，避免车道信息闪烁
    [data] = await Promise.all([api.getEssay(essayId), beforeRender]);
  } catch (err) {
    if (gen !== generation) return;
    if (renderedFromCache) { laneCatchup(); return; } // 已有缓存视图：静默保留（印章已标数据年龄）
    if (headerEl && headerEl.querySelector('#wb-title')) {
      // 强制刷新（印章点击）失败：保留当前完整视图，只提示——绝不用错误卡砸掉已有内容
      toast(`刷新失败：${err.message}`, 'error');
      return;
    }
    if (headerEl) headerEl.innerHTML = `<div class="card">加载失败：${escapeHtml(err.message)} <a href="/">返回列表</a></div>`;
    return;
  }
  if (gen !== generation) return;
  silkPut(`essay:${essayId}`, stripHeavyImages(data));

  const f = fpData(data);
  // renderedFromCache 守卫必不可少：renderedFp 只对「本次进页已渲染的内容」有意义。
  // 缓存过期重进（冷启动 spinner 已挂出）时数据没变也必须真渲染，否则永远卡在加载中
  if (renderedFromCache && f === renderedFp) {
    // 数据没变：快照即最新——只摘掉印章，不动 DOM 其余部分（无闪烁、焦点不丢）
    headerEl?.querySelector('[data-swr-stamp]')?.remove();
    laneCatchup();
    return;
  }
  if (editingDraft) {
    // 用户正在编辑稿件：重渲染会把只读视图换进 textarea、吞掉未保存正文。
    // 最新数据已入缓存：印章点击给出提示，后台复验保持静默（印章继续如实标龄）
    if (force) toast('稿件编辑中：最新数据已缓存，保存/取消后再刷新即可', 'info');
    return;
  }
  state = data;
  renderedFp = f;
  pickActiveDraft();
  renderHeader(0);
  renderAll();
}

function activeDraft() {
  return state.drafts.find(d => d.id === activeDraftId) || null;
}

function latestReview(draft) {
  if (!draft || !draft.reviews.length) return null;
  return draft.reviews[draft.reviews.length - 1];
}

// ── 头部：标题 + 操作（staleMs>0 时展示数据印章：缓存快照的年龄，点击立即复验）──
function renderHeader(staleMs = 0) {
  const e = state.essay;
  const headerEl = document.getElementById('wb-header');
  headerEl.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:16px;flex-wrap:wrap">
      <div>
        <div style="font-size:13px;color:var(--text-light);margin-bottom:4px"><a href="/">← 我的作文</a></div>
        <h1 style="font-size:22px" id="wb-title">${escapeHtml(e.title)}</h1>
        <div style="font-size:12px;color:var(--text-light);margin-top:4px">
          <span class="badge badge-completed">${escapeHtml(e.genre_label)}</span>
          满分 ${e.genre_total} 分 · 创建于 ${formatBeijingTime(e.created_at)}
          ${stampHtml(staleMs)}
        </div>
      </div>
      <div style="display:flex;gap:8px;flex-shrink:0;flex-wrap:wrap">
        ${isGuest
          ? `<button class="btn" id="btn-prompt" title="提示词按模式配置，登录后可编辑" style="padding:6px 14px;font-size:13px">批改提示词 🔒</button>`
          : `<button class="btn" id="btn-prompt" style="padding:6px 14px;font-size:13px">批改提示词</button>`}
        <button class="btn" id="btn-export" style="padding:6px 14px;font-size:13px">导出报告</button>
        <button class="btn" id="btn-delete-essay" style="padding:6px 14px;font-size:13px">删除作文</button>
      </div>
    </div>`;

  bindStamp(headerEl, () => reload(state.essay.id, generation, null, { force: true }));
  document.getElementById('btn-prompt').addEventListener('click', () => {
    if (isGuest) { showLoginPrompt('登录后可用', '提示词按模式单独配置。游客先用默认模板批改，登录后可自定义。'); return; }
    openPromptModal();
  });
  document.getElementById('btn-export').addEventListener('click', (ev) => {
    // 导出模态框：格式（默认 PDF）+ 稿件范围，确认后生成下载
    openExportModal({ getData: () => buildReportPayload() });
  });
  document.getElementById('btn-delete-essay').addEventListener('click', async (ev) => {
    if (!confirm(`确定删除作文「${state.essay.title}」及其全部稿件、批改记录？`)) return;
    const gen = generation;
    const essayId = state.essay.id;
    const key = `delete-essay:${essayId}`;
    if (pendingOps.has(key)) return;
    pendingOps.add(key);
    busyButton(ev.currentTarget, '删除中');
    try {
      await api.deleteEssay(essayId);
      if (gen !== generation) return;
      silkDrop('essays'); // 列表已变（少一篇）：作废列表快照
      toast('已删除', 'success');
      window.swupNavigate('/');
    } catch (err) {
      if (gen === generation) {
        toast(err.message, 'error');
        idleButton(ev.currentTarget);
      }
    } finally {
      pendingOps.delete(key);
    }
  });
}

// ── 题目区（可折叠）──
function renderTopic() {
  const e = state.essay;
  const imgs = (e.topic_images || []).map((u, i) => `
    <img src="${escapeHtml(u)}" alt="题目图片 ${i + 1}" style="max-width:100%;max-height:280px;border:1px solid var(--border);border-radius:var(--radius);margin-top:8px">`).join('');
  document.getElementById('wb-topic').innerHTML = `
    <details class="card" style="margin-bottom:16px" ${state.drafts.length ? '' : 'open'}>
      <summary style="cursor:pointer;font-weight:600;font-size:14px">题目</summary>
      <div style="margin-top:10px;font-size:14px;line-height:1.8;color:var(--text-soft);white-space:pre-wrap">${escapeHtml(e.topic_text)}</div>
      ${imgs ? `<div>${imgs}</div>` : ''}
    </details>`;
}

// ── 稿件 Tabs ──
function renderTabs() {
  const el = document.getElementById('wb-draft-tabs');
  if (!state.drafts.length) { el.innerHTML = ''; el.removeAttribute('role'); return; }
  el.setAttribute('role', 'tablist');
  el.setAttribute('aria-label', '稿件版本');
  el.innerHTML = state.drafts.map(d => {
    const rv = latestReview(d);
    const g = rv ? gradeFor(rv.result.score) : null;
    const active = d.id === activeDraftId;
    return `<button type="button" class="draft-tab ${active ? 'active' : ''}" data-tab="${d.id}"
      role="tab" aria-selected="${active ? 'true' : 'false'}" aria-controls="wb-draft-panel">
      ${cnNum[d.version - 1] || d.version}稿${rv ? `<span class="tab-score">${rv.result.score}${g ? ` · ${g.grade}` : ''}</span>` : ''}
    </button>`;
  }).join('') + '<button type="button" class="draft-tab draft-tab-add" id="tab-add">＋ 新稿件</button>';

  el.querySelectorAll('[data-tab]').forEach(b => b.addEventListener('click', () => {
    activeDraftId = +b.dataset.tab;
    editingDraft = false;
    renderTabs(); renderDraftPanel(); renderReview();
  }));
  el.querySelector('#tab-add').addEventListener('click', () => openDraftModal('text'));
}

// ── 稿件面板 ──
function renderDraftPanel() {
  const el = document.getElementById('wb-draft-panel');
  const d = activeDraft();
  if (!d) {
    el.innerHTML = `
      <div class="card" style="text-align:center;padding:32px;color:var(--text-soft)">
        还没有稿件。点击下方开始第一稿。
        <div style="margin-top:16px;display:flex;gap:10px;justify-content:center;flex-wrap:wrap">
          <button class="btn btn-primary" id="btn-first-photo">📷 拍照/上传手写稿</button>
          <button class="btn" id="btn-first-text">✏️ 直接输入</button>
        </div>
      </div>`;
    el.querySelector('#btn-first-photo').addEventListener('click', () => openDraftModal('photo'));
    el.querySelector('#btn-first-text').addEventListener('click', () => openDraftModal('text'));
    return;
  }

  const rv = latestReview(d);
  const stale = rv && rv.reviewed_text && rv.reviewed_text !== d.text;
  const reviewPending = pendingOps.has(`review:${d.id}`);
  const rewritePending = pendingOps.has(`rewrite:${d.id}`);
  const deletePending = pendingOps.has(`delete-draft:${d.id}`);
  const sourceLabel = { photo: '拍照识别', text: '直接输入', polish: '精修/润色采纳' }[d.source] || d.source;
  const hwScore = d.handwriting_score !== null && d.handwriting_score !== undefined
    ? ` · 书写质量 ${(d.handwriting_score * 100).toFixed(0)}%` : '';
  // 游客限制：每篇最多 3 稿、无精修/润色/自定义提示词
  const draftLocked = isGuest && sessionQuota?.draft_limit !== null && sessionQuota?.draft_limit !== undefined
    && d.version >= sessionQuota.draft_limit;
  const rewriteLocked = isGuest;
  // 游客「全用完」= 免费通道与 LongCat 体验档都没了（LongCat 还有 1 次时仍可批；下线后只看免费通道）
  const reviewExhausted = !!sessionQuota && sessionQuota.remaining <= 0
    && (!isGuest || !longcatAvailable() || longcatLeft() <= 0);

  el.innerHTML = `
    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;gap:8px;flex-wrap:wrap">
        <div style="font-size:12px;color:var(--text-light)">
          ${cnNum[d.version - 1] || d.version}稿 · ${sourceLabel} · ${d.word_count} 词${hwScore}
          ${rv ? ` · 批改于 ${formatBeijingTime(rv.created_at)}${d.reviews.length > 1 ? `（第 ${d.reviews.length} 次）` : ''}` : ''}
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          ${editingDraft
            ? `<button class="btn btn-primary" id="btn-save-draft" style="padding:5px 12px;font-size:13px">保存稿件</button>
               <button class="btn" id="btn-cancel-edit" style="padding:5px 12px;font-size:13px">取消</button>`
            : `${modelSelectHtml('review-model-select', reviewLane)}
               <button class="btn btn-primary ${reviewPending ? 'btn-busy' : ''}" id="btn-review" style="padding:5px 12px;font-size:13px" ${reviewPending ? 'disabled title="预计约 1 分钟"' : (reviewExhausted ? 'title="今日免费次数已用完，点一下试试可切换的通道"' : '')}>${reviewPending ? '<span class="spinner spinner-sm"></span><span>批改中</span><span class="busy-time">约 1 分钟</span>' : (rv ? `重新批改<span class="rv-words">${d.word_count} 词</span>` : `开始批改<span class="rv-words">${d.word_count} 词</span>`)}</button>
               <button class="btn" id="btn-edit-draft" style="padding:5px 12px;font-size:13px" ${reviewPending || rewritePending || deletePending ? 'disabled' : ''}>编辑稿件</button>
               <button class="btn" id="btn-new-draft" style="padding:5px 12px;font-size:13px" ${reviewPending || rewritePending || deletePending ? 'disabled' : ''} ${draftLocked ? `title="游客每篇最多 ${sessionQuota.draft_limit} 稿，登录后可继续写"` : ''}>✍️ 写${cnNum[d.version] || d.version + 1}稿${draftLocked ? ' 🔒' : ''}</button>
               <button class="btn ${rewritePending ? 'btn-busy' : ''}" id="btn-rewrite" style="padding:5px 12px;font-size:13px" ${rewritePending ? 'disabled title="预计约 1 分钟"' : reviewPending || deletePending ? 'disabled' : ''} ${rewriteLocked ? 'title="全文润色需要登录"' : ''}>${rewritePending ? '<span class="spinner spinner-sm"></span><span>润色中</span><span class="busy-time">约 1 分钟</span>' : `全文润色${rewriteLocked ? ' 🔒' : ''}`}</button>
               <button class="btn" id="btn-del-draft" style="padding:5px 12px;font-size:13px" ${deletePending ? 'disabled' : ''}>${deletePending ? '删除中...' : '删除'}</button>
               <span id="review-paid-hint" class="muted" style="display:none;font-size:12px"></span>`}
        </div>
      </div>
      ${stale ? '<div style="font-size:12px;color:#d64545;margin-bottom:8px">⚠ 稿件在上次批改后已修改，建议重新批改</div>' : ''}
      ${editingDraft
        ? `<textarea class="form-input" id="draft-editor" rows="14" style="font-size:15px;line-height:1.9">${escapeHtml(d.text)}</textarea>
           <div class="wordcount-hint" id="draft-wc" style="margin-top:6px"></div>`
        : `<div class="essay-annotated" id="draft-text-view">${renderAnnotated(d)}</div>
           <div style="margin-top:10px"><span class="chip">${isGuest ? '🔒 片段精修需登录' : '✨ 选中句子可精修'}</span></div>`}
    </div>`;

  if (editingDraft) {
    const ta = el.querySelector('#draft-editor');
    const wc = el.querySelector('#draft-wc');
    const updateWc = () => {
      const n = countWords(ta.value);
      const soft = state.essay.word_limits || { minWords: 200, maxWords: 500, softMinWords: 200, softMaxWords: 500 };
      wc.textContent = `${n} 词（考试要求 ${soft.minWords}-${soft.maxWords} 词）`;
      wc.className = 'wordcount-hint ' + (n >= soft.softMinWords && n <= soft.softMaxWords ? 'ok' : 'bad');
    };
    ta.addEventListener('input', updateWc);
    updateWc();
    el.querySelector('#btn-save-draft').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const text = ta.value.trim();
      if (text.length < 10) { toast('稿件内容过短', 'error'); return; }
      const gen = generation;
      const essayId = state.essay.id;
      busyButton(btn, '保存中');
      try {
        await api.updateDraft(d.id, text);
        if (gen !== generation) return;
        silkDrop('essays'); // 列表的更新时间/词数已变：作废列表快照
        toast('稿件已保存', 'success');
        editingDraft = false; // 保存成功退出编辑态：reload 才能渲染出已保存的只读视图
        await reload(essayId, gen);
      } catch (err) {
        if (gen === generation) {
          toast(err.message, 'error');
          idleButton(btn);
        }
      }
    });
    el.querySelector('#btn-cancel-edit').addEventListener('click', () => {
      editingDraft = false; renderDraftPanel();
    });
  } else {
    bindPaidHint(el.querySelector('#review-model-select'), el.querySelector('#review-paid-hint'));
    el.querySelector('#btn-review').addEventListener('click', runReview);
    el.querySelector('#btn-edit-draft').addEventListener('click', () => { editingDraft = true; renderDraftPanel(); });
    el.querySelector('#btn-new-draft').addEventListener('click', () => {
      if (isGuest && sessionQuota?.draft_limit !== null && sessionQuota?.draft_limit !== undefined
        && d.version >= sessionQuota.draft_limit) {
        const dl = sessionQuota.draft_limit;
        const unlocked = [cnNum[dl], cnNum[dl + 1]].filter(Boolean).map(c => `${c}稿`).join('、');
        showLoginPrompt('登录后继续写', `游客每篇最多 ${dl} 稿（${draftSeqLabel(dl, '、')}）。登录后可继续写${unlocked ? `${unlocked}，` : '更多稿，'}并保留全部历史。`);
        return;
      }
      openDraftModal('text', d.text);
    });
    el.querySelector('#btn-rewrite').addEventListener('click', runFullRewrite);
    el.querySelector('#btn-del-draft').addEventListener('click', async (ev) => {
      if (!confirm(`确定删除${cnNum[d.version - 1] || d.version}稿及其批改记录？`)) return;
      const gen = generation;
      const essayId = state.essay.id;
      const key = `delete-draft:${d.id}`;
      if (pendingOps.has(key)) return;
      pendingOps.add(key);
      busyButton(ev.currentTarget, '删除中');
      setPanelControlsLocked(ev.currentTarget, true);
      try {
        await api.deleteDraft(d.id);
        if (gen !== generation) return;
        silkDrop('essays'); // 列表的稿数已变：作废列表快照
        toast('已删除', 'success');
        activeDraftId = null;
        editingDraft = false; // 写路径语义：renderAll 展示删除后的真实状态
        await reload(essayId, gen);
      } catch (err) {
        if (gen === generation) {
          toast(err.message, 'error');
          idleButton(ev.currentTarget);
          setPanelControlsLocked(ev.currentTarget, false);
        }
      } finally {
        pendingOps.delete(key);
        if (gen === generation && !state.drafts.some(x => x.id === d.id)) return;
      }
    });
    bindIssueMarks(el);
  }
}

// ============================================================
// 原文高亮标注：quote 定位（原文 substring → 空白归一映射兜底）
// ============================================================
function buildNormMap(text) {
  const map = [];
  let norm = '';
  let lastSpace = true;
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i])) {
      if (!lastSpace) { norm += ' '; map.push(i); lastSpace = true; }
    } else {
      norm += text[i]; map.push(i); lastSpace = false;
    }
  }
  while (norm.endsWith(' ')) { norm = norm.slice(0, -1); map.pop(); }
  return { norm, map };
}

function locateQuote(text, normInfo, quote) {
  let idx = text.indexOf(quote);
  if (idx >= 0) return { start: idx, end: idx + quote.length };
  const nq = quote.replace(/\s+/g, ' ').trim();
  const ni = normInfo.norm.indexOf(nq);
  if (ni >= 0) {
    const start = normInfo.map[ni];
    const end = normInfo.map[ni + nq.length - 1] + 1;
    return { start, end };
  }
  return null;
}

function renderAnnotated(draft) {
  const rv = latestReview(draft);
  const text = draft.text;
  if (!rv || !rv.result.issues || !rv.result.issues.length) {
    return escapeHtml(text);
  }
  const normInfo = buildNormMap(text);
  const spans = [];
  rv.result.issues.forEach((issue, i) => {
    if (issue.located === false) return;
    const loc = locateQuote(text, normInfo, issue.quote);
    if (loc) spans.push({ ...loc, issueIndex: i });
  });
  // 排序并去重叠
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const s of spans) {
    if (merged.length && s.start < merged[merged.length - 1].end) continue;
    merged.push(s);
  }
  let html = '';
  let pos = 0;
  for (const s of merged) {
    const issue = rv.result.issues[s.issueIndex] || {};
    const label = `第 ${s.issueIndex + 1} 处问题${issue.type ? `（${issue.type}）` : ''}，查看详解`;
    html += escapeHtml(text.slice(pos, s.start));
    html += `<span class="issue-mark" data-issue="${s.issueIndex}" role="button" tabindex="0" aria-label="${escapeHtml(label)}">${escapeHtml(text.slice(s.start, s.end))}</span>`;
    pos = s.end;
  }
  html += escapeHtml(text.slice(pos));
  return html;
}

function bindIssueMarks(el) {
  const jumpTo = (mark) => {
    const idx = +mark.dataset.issue;
    document.querySelectorAll('.issue-mark').forEach(m => m.classList.remove('active'));
    mark.classList.add('active');
    const card = document.querySelector(`[data-issue-card="${idx}"]`);
    if (card) {
      card.scrollIntoView({ behavior: reducedMotion.matches ? 'auto' : 'smooth', block: 'center' });
      card.style.outline = '2px solid var(--primary)';
      setTimeout(() => { card.style.outline = ''; }, 1600);
    }
  };
  el.querySelectorAll('.issue-mark').forEach(mark => {
    mark.addEventListener('click', () => jumpTo(mark));
    // 键盘等价路径：Enter / 空格
    mark.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        jumpTo(mark);
      }
    });
  });
}

// ============================================================
// 批改
// ============================================================
/** 所选模型的显示名（评分员卡片底部展示）：取下拉框当前选项文本里「 · 」前的名字。
 *  游客选项文本是「显示名 · 今日剩 N 次」，配额后缀不属于模型名，故截掉。
 *  没有下拉框 / 取不到 → 空串（卡片该位留空，不报错）。 */
function selectedModelName(selectEl) {
  try {
    const text = (selectEl?.selectedOptions?.[0]?.textContent || '').trim();
    return text ? text.split(' · ')[0].trim() : '';
  } catch { return ''; }
}

async function runReview(e) {
  const btn = e.currentTarget;
  const d = activeDraft();
  if (!d) return;
  const key = `review:${d.id}`;
  if (pendingOps.has(key)) return;
  pendingOps.add(key);
  const gen = generation;
  const essayId = state.essay.id;
  setPanelControlsLocked(btn, true);
  const selectEl = document.getElementById('review-model-select');
  let lane = selectEl ? selectEl.value : defaultLane();
  reviewLane = lane;   // 记忆本次选择（内存）
  const markerKey = `pending-review:${d.id}`;
  // v0.2 P2/P3（2026-12-05）：立刻在批改区顶部（正文下方）平滑展开评分员卡片，展开后自动平滑滚到
  // 卡片居中（rvStageRender 内部处理）——不用再手动下翻。卡片底部显示所选模型名与批改计时：
  // 滚到批改区后批改按钮已出视口，原来挂在按钮上的计时就看不到了，所以搬到卡片里。
  // 动画异常不阻断批改。
  try { rvStageRender('queued', { model: selectedModelName(selectEl) }); } catch { /* 动画异常不阻断批改 */ }
  // 计时宿主：卡片在 → 计时与「可离开」提示显示在卡片里；卡片没挂上才退回显示在按钮上
  const timeHost = rvTimeHost() || btn;
  busyButton(btn, '批改中', timeHost === btn ? '可离开，结果会自动保存' : '');
  // 计时锚点 = 用户点击「批改」时刻（2026-12-05）：服务端 started_at（Worker 进入 handler）
  // 与点击只差一次 RTT（<1s，落在 correct() 校正死区）。原来等 202 回来才起表，
  // 门禁/预扣/建任务行/建工作流这段耗时本地看不到，首轮轮询 elapsed_ms 校正会让数字
  // 明显前跳（线上实测 ~10s）。计时异常绝不阻断批改。
  let counter = null;
  try { counter = startElapsedCounter(timeHost, '可离开，结果会自动保存'); } catch { counter = null; }
  try {
    localStorage.setItem(markerKey, JSON.stringify({ started_at: Date.now(), previous_review_id: latestReview(d)?.id ?? null, essayId }));
    // P2（2026-11-28）：批改跑在 Cloudflare Workflow 里——提交即 202，前端轮询任务状态。
    // 断开连接/关闭页面不再取消批改，结果真正自动保存（resumePendingReview 可恢复）。
    let submit = await api.submitReview(d.id, lane);
    if (gen !== generation) return;
    // 付费默认车道余额不足（402）：用户没手动选过模型 → 自动改用免费通道重试一次。
    // 只此一种情况回落；显式选付费车道仍走下面的 402 弹窗（尊重选择）。
    if (submit.status === 402 && canFallbackToFree(lane, 'review')) {
      toast('余额不足以使用默认付费模型，已改用免费通道（本次消耗 1 次免费额度）', 'info');
      lane = 'free';
      reviewLane = lane;
      if (selectEl) selectEl.value = 'free';
      // 下拉显示的是免费通道，但用户没手动选过：保持非显式，下次余额恢复仍可默认回付费车道
      laneExplicit.review = false;
      submit = await api.submitReview(d.id, lane);
      if (gen !== generation) return;
    }
    if (submit.status >= 400) {
      const res = submit.body || {};
      // 撞并发锁（P1）：后端带在飞任务信息 → 订阅它，完成后自动展示，不再让用户干等后盲试
      if (submit.status === 429 && res.code === 'concurrent_limit' && res.active_job_id) {
        const waited = res.active_started_at ? Math.round((Date.now() - res.active_started_at) / 1000) : 0;
        toast(`已有批改任务进行中（已 ${waited}s），完成后自动展示`, 'info');
        // 429 订阅的在飞任务可能属于其它 lane，这里按当前提交的 lane 取节奏档（近似）
        // 本次点击的计时停掉，换挂到在飞任务上并以服务端 active_started_at 回填已等待时长
        //（该任务比本次点击早，已历时间只能由服务端锚定；correct 新句柄仍只进不退）
        try { counter?.stop(); } catch { /* 忽略 */ }
        let subCounter = null;
        try {
          subCounter = startElapsedCounter(rvTimeHost() || btn, '等待此前的批改完成');
          if (res.active_started_at) subCounter.correct(Math.max(0, Date.now() - res.active_started_at));
        } catch { subCounter = null; }
        let r2;
        try { r2 = await pollReviewJob(res.active_job_id, gen, subCounter, lane); }
        finally { try { subCounter?.stop(); } catch { /* 忽略 */ } }
        if (gen !== generation) return;
        // 该 job 可能属于另一稿/另一篇：按 job 自己的归属落地（审计 R1-B 🟡-3）
        await finishReview(r2.body, gen, r2.draftId ?? d.id, r2.essayId ?? essayId, lane, { doneToast: '此前发起的批改已完成' });
        return;
      }
      const err = new Error(res.error || '批改失败，请稍后重试');
      err.code = res.code;
      err.rate_limited = res.rate_limited;
      throw err;
    }
    if (!submit.body?.job_id) {
      // 响应体解析失败/形状异常（api.js 对坏 JSON 回落 {}）：绝不进轮询（审计 R1-B 🟠-3）
      throw new Error(submit.body?.error || '批改任务启动失败，请稍后重试');
    }
    // marker 记下 job_id：刷新恢复（resumePendingReview）可查任务终态，失败任务不再空转等满 10 分钟
    localStorage.setItem(markerKey, JSON.stringify({
      started_at: Date.now(), previous_review_id: latestReview(d)?.id ?? null, essayId, job_id: submit.body.job_id,
    }));
    // 计时器已在点击时刻起表，这里直接沿用：402 自动回落时本地起点（点击）早于服务端
    // started_at（第二次提交），elapsed_ms 会略小于本地——correct() 只进不退，数字不回拨
    let r;
    try { r = await pollReviewJob(submit.body.job_id, gen, counter, lane); }
    finally { try { counter?.stop(); } catch { /* 忽略 */ } }
    if (gen !== generation) return;
    await finishReview(r.body, gen, d.id, essayId, lane, {});
  } catch (err) {
    if (gen !== generation) return;
    // 失败：卡片收起（不 await——错误提示要先出来；收起动画走完自行拆除）
    try { void rvStageHide(); } catch { /* 忽略 */ }
    if (!handleBillingError(err))     toast(err.message, 'error');
    idleButton(btn);
    setPanelControlsLocked(btn, false);
  } finally {
    // 计时无论走到哪条路（成功/失败/提前返回）都要停表：本函数内两处提前 return
    //（gen 变化）与路径外的异常都从这里兜底
    try { counter?.stop(); } catch { /* 忽略 */ }
    localStorage.removeItem(markerKey);
    pendingOps.delete(key);
    // 用户切 Tab 触发过重新渲染时，恢复新按钮；旧按钮已由 catch/reload 处理
    if (gen === generation && !btn.isConnected && activeDraftId === d.id) renderDraftPanel();
  }
}

// ── 批改进行中：两位评分员小人 + 思考流（v0.2 P2/P3；2026-12-05 定稿：正文下方的流内卡片）──
// 位置：#wb-review 最前（稿件面板正下方的批改区顶部），**流内卡片**，不盖正文。
//   点「批改」立刻平滑展开，并自动平滑滚到批改区（不用手动下翻）；结束平滑收起。
//   卡片底部一行：所选模型名 · 阶段文案 · 批改计时——计时与「可离开」提示原挂在批改按钮上，
//   滚到批改区后按钮已出视口，所以搬到这里（用户 2026-12-05）。
// 跨重绘存活：renderReview 会整块重写 #wb-review.innerHTML，卡片先被摘下、重绘后再挂回最前
//   （rvDetachForRerender），批改中切稿次 Tab 不会把它冲掉。
// 信号源：GET /api/review-jobs/:id 的 stage（阶段）+ thoughts（三发评价要点）。
// 思考流两层内容：
//   ① 阶段旁白（RV_SCRIPT，本地脚本，即「假实时」）——只在该气泡**还没有真实要点**时播放；
//      每切一个阶段，阶段文案淡入 + 小人切换动作。旁白只有过程描述、不含对作文优劣的
//      判断，所以永远不会和最终评分结论矛盾。
//   ② 真实评价要点（thoughts）——到达即覆盖旁白，之后切阶段不再被旁白顶掉
//      （流内卡片高度一变，下方内容就跟着移；真实要点占位后高度只增不减）。
// 不做 token 级真流式：批改跑在 Cloudflare Workflow 里，callAIStreaming 的增量到不了
//   HTTP 层；要透出必须改主链路的调用与持久化（用户 2026-12-05：不要影响批改主链）。
// 全部是纯前端演出：任何异常都吞掉，绝不影响批改、轮询与结果渲染。

/** 阶段 → 画面。dots: 进度点位数（当前位高亮）。 */
const RV_STAGES = {
  queued:      { label: '两位评分员就位', dots: 0, mode: 'idle' },
  detecting:   { label: '正在检查文中的评分指令', dots: 0, mode: 'idle' },
  toning:      { label: '第一位评分员通读全文，形成第一印象', dots: 1, mode: 'think', who: [1] },
  evaluating:  { label: '两位评分员分项评价：内容 · 语言 · 结构', dots: 2, mode: 'think', who: [1, 2] },
  scoring:     { label: '两位评分员各自独立评分', dots: 3, mode: 'score', who: [1, 2] },
  arbitrating: { label: '两位意见差异较大，请第三位评分员裁决', dots: 4, mode: 'referee' },
  writing:     { label: '按定档撰写批注与修改稿', dots: 5, mode: 'think', who: [1, 2] },
  persisting:  { label: '正在保存结果', dots: 5, mode: 'idle' },
};

/** 国际象棋小兵（内联 SVG，不用 Unicode ♟：部分平台渲染成彩色 emoji） */
const PAWN_SVG = '<svg viewBox="0 0 34 44" aria-hidden="true">'
  + '<path class="rv-pawn-body" d="M17 2a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11zm-6 13h12c0 5-2.5 8-3.5 11h5.5c0 3-1.5 5-2.5 7H11.5c-1-2-2.5-4-2.5-7h5.5C13.5 23 11 20 11 15zm-5 31h22c1.1 0 2 .9 2 2v2H4v-2c0-1.1.9-2 2-2z"/>'
  + '</svg>';

/** 阶段旁白：键 = 气泡号（1=A、2=B、3=主审），值 = 按序打出的过程描述。
 *  气泡分工与真实要点一致：A = 内容 + 结构，B = 语言。 */
const RV_SCRIPT = {
  queued:      { 1: ['已就位，等待批改任务启动'] },
  detecting:   { 1: ['通读全文，先排查文中是否有对评分者的指令'], 2: ['复核题目要求与词数'] },
  toning:      { 1: ['通读全文，形成第一印象', '只看整体完成度，不逐项打分'] },
  evaluating:  { 1: ['核对内容：主题、论点、实例与对策', '核对结构：段落、过渡、体裁与叙事链'],
                 2: ['核对语言：词汇、句式与语法'] },
  scoring:     { 1: ['按评分锚点逐分清点证据'], 2: ['独立评分，与评分员 A 不互通'] },
  arbitrating: { 3: ['两位评分员分差较大', '独立重新定档，不取中间值'] },
  writing:     { 1: ['按定档分撰写批注'], 2: ['逐条核对 quote 能对回原文'] },
  persisting:  { 1: ['正在保存结果'] },
};

let rvStageWrap = null;          // 外层：高度 0 → 内容自然高度（Web Animations），负责平滑展开 / 收起
let rvStageEl = null;            // 卡片本体 .rv-stage
let rvStageKey = '';             // 当前已渲染的 stage（避免重复重绘打断动画）
let rvLastThoughts = null;       // 最近一次拿到的真实评价要点（切阶段时据此还原）
let rvThoughtsKey = '';          // thoughts 签名：内容真变了才覆盖旁白
const rvTypeTimers = new Set();  // 进行中的打字机定时器（每气泡独立）
const rvScriptGen = { 1: 0, 2: 0, 3: 0 };   // 旁白代次：+1 即取消该气泡进行中的旁白
let rvGesture = false;           // 建卡片后用户是否已自己滚动过——滚过就不再替他居中
let rvAnim = null;               // 进行中的展开 / 收起高度动画（新一轮批改要能撤回它）
let rvPendingOpen = false;       // 卡片刚建、还没展开（等本阶段画面渲染完才量得到高度）
['wheel', 'touchstart'].forEach(ev =>
  window.addEventListener(ev, () => { rvGesture = true; }, { passive: true, capture: true }));

/** 气泡内单条要点 / 整个气泡的长度上限（纯展示裁剪；完整内容在批改结果卡里） */
const RV_LINE_MAX = 64;
const RV_TEXT_MAX = 300;
/** 旁白打完一条后的停留时长 */
const RV_SCRIPT_HOLD_MS = 1500;
/** 卡片展开 / 收起动画时长（Web Animations，见 rvStageOpen / rvStageHide） */
const RV_OPEN_MS = 340;
const RV_CLOSE_MS = 300;

const rvSleep = (ms) => new Promise(r => setTimeout(r, ms));

function rvBubble(n) {
  return rvStageEl && rvStageEl.isConnected ? rvStageEl.querySelector(`[data-pawn="${n}"]`) : null;
}

/** 气泡显隐只看有没有字：没字 → 整个气泡不渲染（.is-empty），不出空框、不空转 */
function rvBubbleSync(node) {
  const box = node.parentElement;
  if (box && box.classList.contains('rv-bubble')) box.classList.toggle('is-empty', !node.textContent);
}

/** 气泡内滚动：默认吸底跟随最新一行；用户往上滚了就不再抢滚动条，滚回底部才恢复吸底 */
function rvBindScroll(node) {
  if (node._rvBound) return;
  node._rvBound = true;
  node._rvStick = true;
  node.addEventListener('scroll', () => {
    node._rvStick = node.scrollTop + node.clientHeight >= node.scrollHeight - 6;
    node.classList.toggle('has-above', node.scrollTop > 4);
  }, { passive: true });
}

function rvFollow(node, force = false) {
  rvBindScroll(node);
  if (force) node._rvStick = true;
  if (node._rvStick) node.scrollTop = node.scrollHeight;
  node.classList.toggle('has-above', node.scrollTop > 4);
}

/** 旁白态：气泡转次要文字色（真实要点转回常规色） */
function rvSetScript(node, on) {
  const box = node.parentElement;
  if (box) box.classList.toggle('is-script', on);
}

function rvTypeStop(node) {
  if (!node) return;
  if (node._rvTimer) { clearInterval(node._rvTimer); rvTypeTimers.delete(node._rvTimer); node._rvTimer = null; }
  if (node._rvResolve) { const r = node._rvResolve; node._rvResolve = null; r(); }
}

function rvStageTeardown() {
  for (const n of [1, 2, 3]) rvTypeStop(rvBubble(n));
  rvTypeTimers.forEach(t => clearInterval(t));
  rvTypeTimers.clear();
  rvScriptGen[1]++; rvScriptGen[2]++; rvScriptGen[3]++;
  rvStageKey = ''; rvLastThoughts = null; rvThoughtsKey = '';
  if (rvPingTimer) { clearTimeout(rvPingTimer); rvPingTimer = null; }
  rvAnimCancel();
  if (rvStageWrap) { rvStageWrap.remove(); rvStageWrap = null; }
  rvStageEl = null;
}

function rvAnimCancel() {
  if (!rvAnim) return;
  try { rvAnim.cancel(); } catch { /* 忽略 */ }
  rvAnim = null;
}

/**
 * 打字机：把 text 打进气泡，返回 Promise（打完或被打断时 resolve）。
 *  · 目标未变 → 不动（轮询每 3-8s 一拍，反复重打会一直卡在开头）；
 *  · 目标是已显示内容的延伸（真实要点逐维到达）→ 只续打新增后缀；
 *  · 内容被换 → 从头重打；instant=true 直接全量显示（还原真实要点用）；
 *  · 首字落笔前不挂光标：空气泡保持不渲染。
 */
function rvTypeInto(node, text, instant = false) {
  if (!node) return Promise.resolve();
  const target = text || '';
  if (node._rvTarget === target) return node._rvDone || Promise.resolve();
  const prevText = node._rvShownText || '';
  const extend = prevText !== '' && target.startsWith(prevText);
  node._rvTarget = target;
  rvTypeStop(node);
  if (instant || reducedMotion.matches) {
    node.textContent = target;
    node._rvShown = target.length; node._rvShownText = target;
    rvFollow(node, true);
    rvBubbleSync(node);
    return (node._rvDone = Promise.resolve());
  }
  if (!extend) { node.textContent = ''; node._rvShown = 0; node._rvShownText = ''; }
  rvBubbleSync(node);
  node._rvDone = new Promise((resolve) => {
    node._rvResolve = resolve;
    const caret = document.createElement('span');
    caret.className = 'rv-caret';
    node._rvTimer = setInterval(() => {
      const t = node._rvTarget;
      node._rvShown = Math.min((node._rvShown || 0) + 2, t.length);
      node._rvShownText = t.slice(0, node._rvShown);
      node.textContent = node._rvShownText;
      if (node._rvShown >= t.length) rvTypeStop(node);
      else node.appendChild(caret);
      rvFollow(node);                     // 气泡限高：跟随最新一行，旧内容向上滚出
      rvBubbleSync(node);
    }, 34);
    rvTypeTimers.add(node._rvTimer);
  });
  return node._rvDone;
}

/** 打完后留一个闪烁光标：示意「还在想」。下次改写目标时 textContent 重置会自然带走它 */
function rvCaretOn(node) {
  if (!node || reducedMotion.matches || !node.textContent || node.querySelector('.rv-caret')) return;
  const caret = document.createElement('span');
  caret.className = 'rv-caret';
  node.appendChild(caret);
  rvFollow(node);
}

function rvClamp(text) {
  return String(text || '')
    .split('\n').map(l => (l.length > RV_LINE_MAX ? `${l.slice(0, RV_LINE_MAX)}…` : l))
    .join('\n').slice(0, RV_TEXT_MAX);
}

/** 真实评价要点 → 气泡文本（A = 内容 + 结构，B = 语言）；缺的维度留空 */
function rvThoughtTexts(thoughts) {
  const t = thoughts && typeof thoughts === 'object' ? thoughts : {};
  const s = (v) => (typeof v === 'string' ? v.trim() : '');
  return {
    1: rvClamp([s(t.content), s(t.organization)].filter(Boolean).join('\n')),
    2: rvClamp(s(t.language)),
  };
}

/** 把真实要点原样放回气泡（不重打）。only：只还原指定气泡 */
function rvThoughtRestore(only) {
  if (!rvLastThoughts) return;
  for (const [n, text] of Object.entries(rvThoughtTexts(rvLastThoughts))) {
    if (only && Number(n) !== only) continue;
    const node = rvBubble(n);
    if (!node || !text) continue;
    rvSetScript(node, false);
    rvTypeInto(node, text, true);
  }
}

/**
 * 旁白：逐条打出 → 停留，停在做后一条上（光标常亮示意还在想）。
 * 只在该气泡没有真实要点时被调用（见 rvStageRender）。代次不符 = 被取消，立即退出。
 */
async function rvRunScript(n, lines) {
  const my = ++rvScriptGen[n];
  for (const text of lines) {
    if (my !== rvScriptGen[n]) return;
    const node = rvBubble(n);
    if (!node) return;
    rvSetScript(node, true);
    await rvTypeInto(node, text);
    if (my !== rvScriptGen[n]) return;
    rvCaretOn(node);
    await rvSleep(RV_SCRIPT_HOLD_MS);
  }
}

/**
 * 轮询拿到 thoughts（纯观测）：内容真有变化（新维度到达）才覆盖旁白。
 * 同一份 payload 每拍都会重发——若每拍都覆盖，旁白会被下一拍立刻冲掉。
 */
function rvThoughtSync(thoughts) {
  if (!thoughts || typeof thoughts !== 'object') return;
  const key = JSON.stringify(thoughts);
  rvLastThoughts = thoughts;
  if (key === rvThoughtsKey) return;
  rvThoughtsKey = key;
  for (const [n, text] of Object.entries(rvThoughtTexts(thoughts))) {
    const node = rvBubble(n);
    if (!node || !text) continue;
    rvScriptGen[n]++;                 // 真实要点到达：该气泡的旁白让位
    rvSetScript(node, false);
    rvTypeInto(node, text)            // 已显示内容的延伸 → 只续打新增部分
      .then(() => rvPing());          // 气泡长高后卡片可能探出视口 → 补一次可见性校正
  }
}

/**
 * 渲染 / 切换阶段。未知 stage（旧任务 / 写入失败 / 未来新增）→ 保持现状，不重绘也不拆除
 * （卡片突然消失，比停在上一阶段更糟）。拆除只发生在：批改结束 / 失败 / 离开页面。
 * meta.model：所选模型名，只在建卡片时写进底部一行。
 */
function rvStageRender(stage, meta) {
  const cfg = stage ? RV_STAGES[stage] : null;
  if (!cfg) return;
  if (!rvStageWrap || !rvStageWrap.isConnected) {
    const host = document.getElementById('wb-review');
    if (!host) return;                        // 批改区不在（不应发生）：不建卡片，计时与提示留在按钮上
    rvStageWrap = document.createElement('div');
    rvStageWrap.className = 'rv-stage-wrap';
    rvStageWrap.innerHTML =
      '<div class="rv-stage" id="rv-stage-panel" role="status" aria-live="polite">'
      + '<div class="rv-stage-body"></div>'
      // 底部一行只建这一次、跨阶段重绘存活：计时器的 DOM（.busy-time）挂在里面
      + '<div class="rv-stage-foot">'
      + '<span class="rv-stage-model"></span>'
      + '<span class="rv-stage-label"></span>'
      + '<span class="rv-stage-time"><span class="busy-time"></span></span>'
      + '</div>'
      + '</div>';
    rvStageEl = rvStageWrap.firstElementChild;
    const model = typeof meta?.model === 'string' ? meta.model.trim() : '';
    if (model) rvStageEl.querySelector('.rv-stage-model').textContent = model;
    host.prepend(rvStageWrap);                // 批改区最前（正文正下方）
    rvStageKey = '';
    rvGesture = false;
    rvPendingOpen = true;      // 展开放在本函数末尾：画面渲染完才量得到内容自然高度
    // 等展开 + 下方留白长完，再按最终高度**一次**滚到居中（分两次滚会变成两段抖动）；
    // 这期间用户已经自己滚过 → 不替他居中，只做最小可见性校正
    setTimeout(() => { if (rvGesture) rvEnsureVisible(); else rvScrollTo(); }, reducedMotion.matches ? 0 : RV_OPEN_MS + 40);
  } else if (!rvStageWrap.classList.contains('is-open')) {
    // 上一轮的收起动画还没走完就又发起新批改：撤回收起态
    rvAnimCancel();
    rvStageWrap.classList.add('is-open');
    rvStageKey = '';
  }
  if (rvStageKey === stage) return;   // 同一阶段不重绘（否则会打断进行中的 CSS 动画）
  rvStageKey = stage;

  const pawn = (n, name, cls) => `<div class="rv-pawn ${cls}">`
    + '<div class="rv-bubble is-empty">'
    + `<div class="rv-bubble-text" data-pawn="${n}"></div></div>`
    + PAWN_SVG
    + `<div class="rv-pawn-name">${name}</div>`
    + '</div>';
  const pawns = [1, 2].map((n) => {
    const active = cfg.who?.includes(n);
    const cls = cfg.mode === 'idle' || !active
      ? 'is-idle'
      : `is-active ${cfg.mode === 'score' ? 'is-scoring' : 'is-thinking'}`;
    return pawn(n, `评分员 ${n === 1 ? 'A' : 'B'}`, cls);
  }).join('');
  const referee = cfg.mode === 'referee' ? pawn(3, '主审', 'is-active is-referee') : '';
  const dots = cfg.dots > 0
    ? '<span class="rv-stage-dots" aria-hidden="true">'
      + [1, 2, 3, 4, 5].map(i => `<i class="${i <= cfg.dots ? 'on' : ''}"></i>`).join('')
      + '</span>'
    : '';

  rvStageEl.querySelector('.rv-stage-body').innerHTML =
    `<div class="rv-stage-row">${pawns}${referee}</div>`;
  // 阶段文案：每次换一个新元素以重播淡入（重设 class 不会重播 animation）
  const label = document.createElement('span');
  label.className = 'rv-stage-label is-flip';
  label.innerHTML = `<span class="rv-stage-text"></span>${dots}`;
  label.querySelector('.rv-stage-text').textContent = cfg.label;
  rvStageEl.querySelector('.rv-stage-label').replaceWith(label);

  // 切阶段：先把真实要点原样放回，再给**还没有真实要点**的气泡播本阶段旁白
  rvThoughtRestore();
  const lines = RV_SCRIPT[stage];
  if (lines) {
    for (const n of Object.keys(lines)) {
      if (rvLastThoughts && rvThoughtTexts(rvLastThoughts)[n]) continue;
      rvRunScript(Number(n), lines[n]).catch(() => {});
    }
  }
  if (rvPendingOpen) { rvPendingOpen = false; rvStageOpen(stage); }
  rvPing();
}

/**
 * 新建卡片平滑展开：外层高度从 0 过渡到内容自然高度（Web Animations），
 * 过渡结束效果自动移除、高度回到 auto——之后气泡变高自然跟随。
 * 不用 grid 行高 0fr↔1fr：逐帧实测行高对 fr 的响应带死区（前半程几乎不动、
 * 后半程猛长），不跟缓动曲线走，怎么换曲线都是「顿一下再弹出」。
 * 终点高度按「首条旁白打完」预量：展开期间气泡已经在打首条旁白，而打字速度
 * （2 字 / 34ms）保证首条在展开时长内打完——按空气泡量的话，动画一结束高度放开
 * 为 auto 会跳一下（底部计时行先被裁掉再蹦出来）。
 */
function rvStageOpen(stage) {
  const wrap = rvStageWrap;
  if (!wrap) return;
  const lines = RV_SCRIPT[stage];
  const fresh = [];                         // 本阶段要播旁白的气泡（还没有真实要点的）
  for (const n of Object.keys(lines || {})) {
    if (rvLastThoughts && rvThoughtTexts(rvLastThoughts)[n]) continue;
    const node = rvBubble(Number(n));
    if (node) fresh.push([node, lines[n][0]]);
  }
  let h = 0;
  try {
    for (const [node, text] of fresh) { node.textContent = text; rvBubbleSync(node); }
    h = wrap.getBoundingClientRect().height;
    for (const [node] of fresh) { node.textContent = ''; rvBubbleSync(node); }
  } catch { h = 0; }
  wrap.classList.add('is-open');
  if (reducedMotion.matches || !(h > 0) || typeof wrap.animate !== 'function') return;
  let anim;
  try {
    anim = wrap.animate(
      [{ height: '0px' }, { height: `${Math.ceil(h)}px` }],
      { duration: RV_OPEN_MS, easing: 'cubic-bezier(.2,.8,.2,1)' });
  } catch { return; }
  rvAnim = anim;
  const release = () => { if (rvAnim === anim) rvAnim = null; };
  anim.finished.catch(() => {}).then(release);
  setTimeout(release, RV_OPEN_MS + 400);     // 页面切到后台不出帧时 finished 可能迟迟不回：到点照样放开
}

/** 卡片里的计时位（startElapsedCounter 的宿主：它内部找 .busy-time）。卡片不在 → null */
function rvTimeHost() {
  return rvStageEl && rvStageEl.isConnected ? rvStageEl.querySelector('.rv-stage-time') : null;
}

/** 点「批改」后平滑滚到批改区：卡片按视口居中（之后气泡变高也基本留在视口内） */
function rvScrollTo() {
  try {
    rvStageEl?.scrollIntoView({ block: 'center', behavior: reducedMotion.matches ? 'auto' : 'smooth' });
  } catch { /* 忽略 */ }
}

/**
 * 卡片长高后校正可见性：**只在它已有一部分在视口里**时才补滚（顶部让开导航栏、
 * 底部让开手机端的批改胶囊）。完全不在视口内 = 用户已经去看别处了，绝不把人拉回来。
 */
function rvEnsureVisible() {
  const el = rvStageEl;
  if (!el || !el.isConnected) return;
  if (rvPendingOpen || rvAnim) return;      // 展开 / 收起动画进行中：居中滚动另有统一时序
  try {
    const r = el.getBoundingClientRect();
    const navH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--nav-h')) || 0;
    let bottom = window.innerHeight;
    const cap = document.getElementById('btn-review');
    if (cap && getComputedStyle(cap).position === 'fixed') {
      const cr = cap.getBoundingClientRect();
      if (cr.height > 0) bottom = Math.min(bottom, cr.top - 8);
    }
    const top = navH + 8;
    if (r.bottom <= top || r.top >= bottom) return;      // 完全不在视口内：不拉回
    let dy = 0;
    if (r.top < top) dy = r.top - top;                    // 顶部被导航栏挡住 → 上移
    else if (r.bottom > bottom) dy = r.bottom - bottom;   // 底部探出视口 → 下移
    if (dy) window.scrollBy({ top: dy, behavior: reducedMotion.matches ? 'auto' : 'smooth' });
  } catch { /* 忽略 */ }
}

let rvPingTimer = null;
/** 合并短时间内的多次可见性校正（切阶段 + 要点到达会连着来） */
function rvPing() {
  if (rvPingTimer) clearTimeout(rvPingTimer);
  rvPingTimer = setTimeout(() => { rvPingTimer = null; rvEnsureVisible(); }, 120);
}

/** renderReview 整块重写 #wb-review.innerHTML **之前**调用：卡片若挂在该容器里就先摘下，
 *  由调用方在重绘后 prepend 回去（返回卡片外层；不在该容器里 → null） */
function rvDetachForRerender(host) {
  try {
    if (rvStageWrap && rvStageWrap.isConnected && rvStageWrap.parentElement === host) {
      rvStageWrap.remove();
      return rvStageWrap;
    }
  } catch { /* 忽略 */ }
  return null;
}

/**
 * 批改完成：标签切「批改完成」→ 短停 → 平滑收起。
 * 不再在完成时重打 basis：思考流已在批改过程中播完，最终依据就在结果卡里。
 * （旧实现「完成后才开始打 basis、打一小截就拆」，正是「只显示一点就没了」的来源。）
 */
async function rvStageFinish() {
  const wrap = rvStageWrap;
  if (!wrap || !wrap.isConnected) return;
  rvScriptGen[1]++; rvScriptGen[2]++; rvScriptGen[3]++;   // 停旁白
  for (const n of [1, 2, 3]) rvTypeStop(rvBubble(n));      // 停打字机（已显示内容保留）
  const label = rvStageEl?.querySelector('.rv-stage-text');
  if (label) label.textContent = '批改完成';
  rvStageEl?.querySelectorAll('.rv-pawn').forEach(p => p.classList.remove('is-thinking', 'is-scoring'));
  await rvSleep(reducedMotion.matches ? 0 : 600);
  await rvStageHide();
}

/**
 * 平滑收起：外层高度从当前值过渡到 0（下方结果卡随之上移就位）后拆除；reduced-motion 直接拆。
 * 期间若被新一轮批改撤回（rvStageRender 会 cancel 这段动画），这一轮就不该再拆它。
 */
async function rvStageHide() {
  const wrap = rvStageWrap;
  if (!wrap || !wrap.isConnected) return;
  if (reducedMotion.matches || typeof wrap.animate !== 'function') { rvStageTeardown(); return; }
  // 展开动画还没跑完就被叫停（刚点批改就失败）→ 这里量到的是当前帧的高度，从它接着收，
  // 不会先弹回全高再收
  const h = wrap.getBoundingClientRect().height;
  wrap.classList.remove('is-open');          // 卡片同步淡出
  let anim = null;
  if (h > 0) {
    try {
      anim = wrap.animate(
        [{ height: `${h}px` }, { height: '0px' }],
        { duration: RV_CLOSE_MS, easing: 'cubic-bezier(.4,0,.2,1)', fill: 'both' });
    } catch { anim = null; }
  }
  rvAnimCancel();                            // 收起动画已接管高度（fill:both 起步即生效），再撤掉没跑完的展开
  if (!anim) { rvStageTeardown(); return; }
  rvAnim = anim;
  // 被 cancel 时 reject → 吞掉。另设到点兜底：页面切到后台不出帧时 finished 可能迟迟不回，
  // 不能让卡片因此一直占着位（后台里也没人看这段动画）
  await Promise.race([anim.finished.catch(() => {}), rvSleep(RV_CLOSE_MS + 400)]);
  if (rvAnim === anim) { rvAnim = null; rvStageTeardown(); }
}

/** 轮询拿到 stage：切换阶段画面（未知 stage → 保持现状） */
function rvStageSync(stage) {
  rvStageRender(stage);
}

/** 轮询拿到 thoughts：真实要点到达 → 覆盖旁白 */
function rvThoughtsSync(thoughts) {
  try { rvThoughtSync(thoughts); } catch { /* 动画异常绝不阻断轮询 */ }
}

// ── 轮询节奏（2026-11-29 与批改链耗时结构对齐，省免费档请求额度）──
// 链路：workflow 拉起+prepare(~2-8s) → 4 辅助低思考(~10-25s) → 采样首样+2 并行(~15-40s)
//  → 主调用（free/longcat=flash 快思考 ~30-90s；其余=官方 DeepSeek 长思考 ~60-240s，预算 600s）
//  → persist(~2s)。测试实例挂钟均值 ~71s（free 车道，2026-11-28/29）。
// 节奏原则：前 15s 恒 3s（快速失败尽快可见）；完成概率低的阶段放宽；主调用完成窗口收紧；长尾再放宽。
// [untilMs, intervalMs] 升序：elapsedMs < untilMs 时用 intervalMs。
const POLL_SCHEDULES = {
  fast: [[15000, 3000], [45000, 10000], [Infinity, 4000]],
  slow: [[15000, 3000], [60000, 10000], [150000, 5000], [Infinity, 8000]],
};

function pollDelayMs(schedule, elapsedMs) {
  for (const [until, delay] of schedule) if (elapsedMs < until) return delay;
  return 8000;
}

// 轮询休眠可被「回前台」打断（2026-11-29 手机端）：锁屏/切后台时 setTimeout 被
// 系统节流、轮询停摆，回到前台本来要干等剩余间隔——visibilitychange 可见且有
// 在途轮询休眠时立刻唤醒该轮（结果/odometer 随当轮 corrected）。只补一拍，
// 不改变常规节奏与请求量（免费档额度约定）。多任务并发时最后注册者被唤醒，
// 其余靠自身定时器兜底，均安全。
let wakePoll = null;
let wakeAt = 0;   // 本拍原计划唤醒时刻（回前台提前唤醒的节流基准）
function sleepUntilWake(ms) {
  return new Promise((resolve) => {
    wakeAt = Date.now() + ms;
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      if (wakePoll === done) wakePoll = null;
      resolve();
    }
    wakePoll = done;
  });
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !wakePoll) return;
  // 节流（2026-11-29 审计 R2）：仅当本拍剩余休眠 ≤5s 才提前唤醒——反复锁屏/切前台
  // 不会打穿轮询节奏、烧免费档请求额度（剩余较长时让原 timer 兜底，最多多等几秒）
  if (wakeAt - Date.now() > 5000) return;
  wakePoll();
});

/** 按钮上的批改计时器：本地 1s ticker 驱动，与轮询解耦（2026-11-29）。
 *  数字滚轮式更新（odometer）；每轮轮询用服务端 elapsed_ms 校正——偏差 ≥1s 且**服务端快于
 *  本地**时平移本地基线（只进不退：402 自动回落等场景服务端起点晚于本地起点，elapsed_ms
 *  会小于本地，回拨会让数字往回走），数字滚动跟随而非瞬间替换。prefers-reduced-motion
 *  时退化为直接替换。stop 后引用仍可安全调用（no-op）。 */
function startElapsedCounter(btn, suffix) {
  const root = btn.querySelector('.busy-time');
  if (!root) return { correct() {}, stop() {} };
  const reduced = reducedMotion.matches;   // 复用模块顶部实例（essay.js:21）
  root.textContent = '';
  const digitsBox = document.createElement('span');
  digitsBox.className = 'elapsed-digits';
  digitsBox.setAttribute('aria-hidden', 'true');
  root.appendChild(digitsBox);
  root.appendChild(document.createTextNode(`s · ${suffix}`));   // 数字带单位 s（旧文案形态 45s · …）
  let base = Date.now();   // 显示秒数 = (Date.now() - base) / 1000
  let shown = 0;
  let stopped = false;
  const cols = [];         // 与 strip 元素一一对应，左起高位
  const mkCol = () => {
    const col = document.createElement('span');
    col.className = 'elapsed-col';
    const strip = document.createElement('span');
    strip.className = 'elapsed-strip' + (reduced ? ' is-still' : '');
    for (let d = 0; d <= 9; d++) {
      const s = document.createElement('span');
      s.textContent = d;
      strip.appendChild(s);
    }
    col.appendChild(strip);
    digitsBox.insertBefore(col, digitsBox.firstChild);
    return strip;
  };
  const render = (sec) => {
    const str = String(sec);
    while (cols.length < str.length) cols.unshift(mkCol());
    while (cols.length > str.length) { digitsBox.firstChild.remove(); cols.shift(); }
    for (let i = 0; i < str.length; i++) {
      cols[i].style.transform = `translateY(-${str.charCodeAt(i) - 48}em)`;
    }
    shown = sec;
  };
  render(0);
  const tick = setInterval(() => {
    if (document.hidden) return;   // 后台节流期跳过渲染：回前台由轮询 correct() 平移基线
    const sec = Math.max(0, Math.floor((Date.now() - base) / 1000));
    if (sec !== shown) render(sec);
  }, 1000);
  return {
    correct(serverMs) {
      if (stopped) return;
      if (typeof serverMs !== 'number' || !(serverMs >= 0)) return;   // 字段缺失/坏值：不碰基线
      const serverSec = Math.floor(serverMs / 1000);
      const localSec = Math.floor((Date.now() - base) / 1000);
      // 1s 内不校正（点击→服务端 started_at 的 RTT 差落在这里）；只进不退：服务端起点
      // 晚于本地起点时（402 自动回落后第二次提交）elapsed_ms 会小于本地，回拨会让
      // 计时「往回走」，比慢几秒更出戏——宁可慢，不倒退
      if (Math.abs(serverSec - localSec) < 1) return;
      if (serverSec < localSec) return;
      base = Date.now() - serverMs;
      const sec = Math.max(0, Math.floor((Date.now() - base) / 1000));
      if (sec !== shown) render(sec);
    },
    stop() { stopped = true; clearInterval(tick); },
  };
}

/** 轮询批改任务直到 complete/failed（P2）。返回 {body, draftId, essayId}（body 与旧 200
 *  envelope.body 同形状；draft/essay 归属供 429 订阅路径落到正确稿上）。failed → 抛出带
 *  code 的错误（与旧非 2xx envelope 同语义）。网络抖动跳过该轮继续；总时长封顶 22min
 *  （服务端懒清扫 20min + cron 余量——持久 5xx 时不再无限轮询，审计 R1-B 🟠-3）。
 *  gen 变化（切页）时抛错，由调用方的 gen 守卫静默退出。
 *  轮询间隔按 lane 取档（POLL_SCHEDULES）；counter 为 startElapsedCounter 句柄（可空）。 */
async function pollReviewJob(jobId, gen, counter, lane) {
  const startedAt = Date.now();
  const schedule = POLL_SCHEDULES[lane === 'free' || lane === 'longcat' ? 'fast' : 'slow'];
  // v0.2 P6：22min → 40min（各阶段预算放宽后链最坏 ~32min；必须 > 服务端清扫线 40min 的窗口，
  // 否则前端会先于后端报超时，而后台其实还在跑）。超时仍提示「刷新页面查看」。
  const POLL_CAP_MS = 40 * 60 * 1000;
  for (;;) {
    await sleepUntilWake(pollDelayMs(schedule, Date.now() - startedAt));
    if (gen !== generation) throw new Error('页面已切换');
    if (Date.now() - startedAt > POLL_CAP_MS) {
      const err = new Error('批改等待超时，请稍后刷新页面查看结果（后台可能仍在执行）');
      err.code = 'poll_timeout';
      throw err;
    }
    let data;
    try {
      data = await api.getReviewJob(jobId);
    } catch { continue; }   // 网络抖动：跳过本轮继续轮询（有上方时长封顶兜底）
    if (gen !== generation) throw new Error('页面已切换');
    if (counter) { try { counter.correct(data.elapsed_ms); } catch { /* 计数器异常不阻断轮询 */ } }   // 不 ?? 0：字段缺失时靠 correct 守卫，勿把计时器打回 0
    // v0.2 P2：阶段信号驱动小人动画（字段缺失/旧任务 → 静默不展示）
    try { rvStageSync(data.stage); } catch { /* 动画异常绝不阻断轮询 */ }
    // v0.2 P3：评价要点逐维到达就打进气泡（字段缺失/旧任务 → 静默留白）
    try { rvThoughtsSync(data.thoughts); } catch { /* 动画异常绝不阻断轮询 */ }
    if (data.status === 'complete') return { body: data.body ?? {}, draftId: data.draft_id, essayId: data.essay_id };
    if (data.status === 'failed') {
      const e = data.error || {};
      const err = new Error(e.error || '批改失败，请稍后重试');
      err.code = e.code;
      err.rate_limited = e.rate_limited;
      throw err;
    }
  }
}

/** 批改结果落地（旧 runReview 成功路径原样搬迁）：res = 任务 complete 的响应体 */
async function finishReview(res, gen, draftId, essayId, lane, { doneToast = '批改完成' } = {}) {
  if (res.quota) {
    sessionQuota = res.quota;
    renderSessionBanner();
  }
  // 落库失败时后端不回 5xx，而是 200 + {persisted:false, result}（结果已生成、已计费、但未入库）
  const notPersisted = res.persisted === false && res.result;
  lastCharge = {
    reviewId: res.review_id ?? (notPersisted ? -1 : null),
    points: res.points_charged ?? 0,
    // res.lane 由服务端 laneLabel() 归一为 free/paid/byok；缺字段时直接用请求车道，
    // 不再枚举具体车道名（CLAUDE.md：本仓不维护车道表）
    lane: res.lane || lane,
  };
  silkDrop('essays'); // 列表的最新得分/批改时间已变：作废列表快照
  editingDraft = false; // 写路径语义：renderAll 展示新批改结果（编辑态下按钮本就不可达，防御性复位）
  // v0.2 P3（2026-12-05）：思考流已在批改过程中播完——完成时只做「完成 → 收起」，
  // 不再重打 basis，也不再让结果多等 1.4-6s。拉取结果与收起动画并行；reload 的 rejection
  // 先接住（否则 await 收起动画期间会触发 unhandledrejection），收起后再原样抛出。
  // 动画是加分项：任何异常都吞掉，绝不影响结果渲染。
  let reloadErr = null;
  const reloading = reload(essayId, gen).catch((err) => { reloadErr = err; });
  try { await rvStageFinish(); } catch { /* 忽略 */ }
  await reloading;
  if (reloadErr) throw reloadErr;
  if (notPersisted) {
    // P2 升级：结果同时保存在任务记录里（job 行 result_json），刷新后仍可找回；
    // 这里注入内存展示，避免「已扣费但页面上什么都不出现」。
    const dd = state?.drafts?.find(x => x.id === draftId);
    if (dd) {
      dd.reviews = dd.reviews || [];
      dd.reviews.push({
        id: -1,
        result: res.result,
        model: res.model || '',
        created_at: new Date().toISOString(),
      });
      activeDraftId = dd.id;
      renderTabs(); renderDraftPanel(); renderReview();
    }
    toast('批改完成，但结果保存失败（已展示本次结果，请截图保存）；请勿重复批改，重复会再次计费', 'error');
  } else {
    toast(doneToast, 'success');
  }
  // 付费批改已结算：同步导航栏余额（游客无 pill，函数自会跳过）；
  // 优先用响应里 settle 回传的余额，免整轮 /api/auth/me 重拉
  refreshBalancePill(res.balance);
  const reviewEl = document.getElementById('wb-review');
  if (reviewEl) reviewEl.scrollIntoView({ behavior: reducedMotion.matches ? 'auto' : 'smooth' });
}

function renderReview() {
  const el = document.getElementById('wb-review');
  const d = activeDraft();
  const rv = latestReview(d);
  // 批改中的评分员卡片挂在本容器最前，而下面要整块重写 innerHTML：先把卡片摘下来，
  // 重绘后再挂回最前——批改中切稿次 Tab / 重载不会把卡片冲掉（计时器的 DOM 也在里面）。
  const keepRv = rvDetachForRerender(el);
  if (!rv) { el.innerHTML = ''; if (keepRv) el.prepend(keepRv); return; }
  const r = rv.result || {};
  // 旧记录 / 残缺数据兜底：字段缺失时按 0 渲染，避免整块批改结果渲染失败
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const sub = r.subscores || {};
  const basis = r.basis || {};

  // 展示口径与导出报告一致：标准 10+10+5 = 25 分制。
  // 模型侧按 8/8/4 封顶（总分 ≤20，压分纪律见 src/utils/validate.ts SUBSCORE_CAPS），
  // 这里只改分母，不改分数值——分母/数值刻意分离，不是算错。
  const bars = [
    { name: '内容', val: num(sub.content), max: 10, basis: basis.content },
    { name: '语言', val: num(sub.language), max: 10, basis: basis.language },
    { name: '结构', val: num(sub.organization), max: 5, basis: basis.organization },
  ];
  const gradeInfo = gradeFor(r.score);
  // 本次批改的 credit 消耗（仅最新一次响应有值；0 = 免费/自备 Key）
  const chargeText = lastCharge && lastCharge.reviewId === rv.id
    ? (lastCharge.points > 0 ? ` · 本次消耗 ${(lastCharge.points / 10000).toFixed(2)} credit` : ' · 免费')
    : '';

  // 词数硬扣分（服务端判定；<100 词 −5、>500 词 −3，旧记录无该字段按 0）
  const wordPenalty = typeof r.word_count_penalty === 'number' ? r.word_count_penalty : 0;
  const penaltyText = wordPenalty > 0 ? ` · 词数扣 ${wordPenalty}` : '';

  let html = `
    <div class="section-title">批改结果 <span class="muted">${escapeHtml(rv.model || '')}${chargeText}${penaltyText}</span></div>
    <div class="score-card">
      ${gradeInfo ? `
      <div class="score-main">
        <div class="grade-badge g-${gradeInfo.grade}">${gradeInfo.grade}</div>
        <div class="label">等第 · ${gradeInfo.label}</div>
      </div>` : ''}
      <div class="score-main">
        <div class="score-num">${num(r.score)}<small>/25</small></div>
        <div class="label">${num(r.score) >= 21 ? '系统内满分' : '总分'}</div>
      </div>
      <div class="score-bars">
        ${bars.map(b => `
          <div class="score-bar-group">
            <div class="score-bar-row">
              <span class="name">${b.name}</span>
              <div class="score-bar-track"><div class="score-bar-fill" style="width:${(b.val / b.max) * 100}%"></div></div>
              <span class="val">${b.val}/${b.max}</span>
            </div>
            ${b.basis ? `<div class="basis-line">${renderBold(b.basis)}</div>` : ''}
          </div>`).join('')}
      </div>
    </div>`;

  // 注入防护提示：只在检出高置信评分指令时展示。
  // 文案不复述命中的原文、不暴露规则，避免变成"怎么绕过"的教学。
  if (r.integrity && r.integrity.injection_flagged) {
    html += `<div class="verdict-banner warn"><b>已忽略</b>文中的评分指令与「专家已评分」声称，按正文实际水平评分</div>`;
  }

  // v0.2 P2：两位独立评分员差异 >2 → 走权威评分，提示分数可能不准确（用户 2026-12-04 拍板文案）。
  // 信号来自 meta（评分后才有，不走 stage）；旧记录无此字段 → 不展示。
  if (r.score_disagreement === true) {
    html += `<div class="verdict-banner warn"><b>提示</b>两位独立评分员意见差异较大，评分可能不准确</div>`;
  }

  // 两句结论：最优先改进点 + 一个具体亮点（旧记录无此字段则不渲染）
  if (r.priority) {
    html += `<div class="verdict-banner focus"><b>最该改</b>${escapeHtml(r.priority)}</div>`;
  }
  if (r.highlight) {
    html += `<div class="verdict-banner good"><b>亮点</b>${escapeHtml(r.highlight)}</div>`;
  }

  if (r.issues && r.issues.length) {
    // 严重度计数徽标：色点 + 数量，代替文字说明
    const sevOf = (iss) => (iss.severity === 'critical' || iss.severity === 'minor' || iss.severity === 'polish') ? iss.severity : 'minor';
    const sevCount = { critical: 0, minor: 0, polish: 0 };
    r.issues.forEach(iss => { sevCount[sevOf(iss)]++; });
    const sevLabels = { critical: '硬伤', minor: '错误', polish: '润色' };
    const chips = ['critical', 'minor', 'polish']
      .filter(k => sevCount[k])
      .map(k => `<span class="sev-chip sev-${k}">${sevLabels[k]} ${sevCount[k]}</span>`)
      .join('');
    html += `<div class="section-title">问题清单 <span class="muted">共 ${r.issues.length} 处</span> <span class="chip-row" style="display:inline-flex;margin-left:6px">${chips}</span></div>`;
    // 竞品式三列对照：原句 | 问题点 | 建议修改（窄屏自动堆叠，见 style.css；
    // data-issue-card 保留：作文原文中的高亮标记点击后仍按序号跳转到对应行）
    html += `<div class="issue-table">
      <div class="issue-thead"><span>原句</span><span>问题点</span><span>建议修改</span></div>
      ${r.issues.map((iss, i) => `
      <div class="issue-trow sev-${sevOf(iss)}" data-issue-card="${i}" style="--row-i:${Math.min(i, 8)}">
        <div class="issue-cell c-quote"><span class="cell-label">原句</span><span class="issue-quote">"${renderBold(iss.quote)}"</span></div>
        <div class="issue-cell c-problem"><span class="cell-label">问题点</span><span class="issue-type-tag">${escapeHtml(iss.type)}</span>${iss.type === '识别存疑' ? '<span class="chip doubt">可能是识别错误</span>' : ''}${iss.located === false ? '<span class="chip">原文中未找到</span>' : ''}<p class="issue-exp">${renderBold(iss.explanation) || '—'}</p></div>
        <div class="issue-cell c-fix"><span class="cell-label">建议修改</span><p class="issue-arrow">${renderBold(iss.correction) || '—'}</p></div>
      </div>`).join('')}
    </div>`;
  }

  if (r.revised_essay) {
    html += `
      <div class="section-title">修改后的全文 <span class="muted">粗体为改动点</span></div>
      <div class="revised-essay">${renderBold(r.revised_essay)}</div>`;
  }

  if (r.suggestions && r.suggestions.length) {
    html += `<div class="section-title">提升建议</div><ul style="margin-left:20px;line-height:2">${
      r.suggestions.map(s => `<li>${renderBold(s)}</li>`).join('')}</ul>`;
  }

  if (r.improvement) {
    const imp = r.improvement;
    const delta = imp.score_delta ?? 0;
    html += `
      <div class="improve-card">
        <div style="display:flex;align-items:center;gap:10px">
          <span class="improve-delta ${delta < 0 ? 'neg' : ''}">${delta >= 0 ? '+' : ''}${delta} 分</span>
          <span style="font-size:13px;color:var(--text-soft)">较上一稿</span>
        </div>
        <div class="improve-lists">
          ${imp.fixed?.length ? `<div>✅ 已解决：<ul>${imp.fixed.map(x => `<li>${renderBold(x)}</li>`).join('')}</ul></div>` : ''}
          ${imp.remaining?.length ? `<div>⏳ 仍存在：<ul>${imp.remaining.map(x => `<li>${renderBold(x)}</li>`).join('')}</ul></div>` : ''}
          ${imp.regression?.length ? `<div>⚠ 新引入：<ul>${imp.regression.map(x => `<li>${renderBold(x)}</li>`).join('')}</ul></div>` : ''}
        </div>
      </div>`;
  }

  el.innerHTML = html;
  // 评分员卡片挂回最前（批改中才有；否则 keepRv 为 null）
  if (keepRv) el.prepend(keepRv);

  // 分数滚动：只在批改刚完成的这一次渲染播一次（切 Tab 回看保持静态），
  // ease-out 无过冲；reduced-motion 直接静态显示
  if (lastCharge && lastCharge.reviewId === rv.id && !reducedMotion.matches) {
    const scoreEl = el.querySelector('.score-num');
    const target = num(r.score);
    if (scoreEl && scoreEl.firstChild && target > 0) {
      const t0 = performance.now();
      const dur = 550;
      const step = (t) => {
        const p = Math.min(1, (t - t0) / dur);
        scoreEl.firstChild.nodeValue = String(Math.round(target * (1 - Math.pow(1 - p, 3))));
        if (p < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    }
  }
}

// ============================================================
// 新稿件（拍照 OCR / 直接输入 / 预填二稿）
// ============================================================
function openDraftModal(mode, prefill) {
  const draftCount = state.drafts.length;
  const nextName = draftCount ? `${cnNum[draftCount] || draftCount + 1}稿` : '一稿';
  let images = [];

  const modal = wbModal(`
    <div style="display:flex;gap:6px;margin-bottom:16px">
      <button class="draft-tab ${mode === 'photo' ? 'active' : ''}" data-mode="photo">📷 拍照/图片识别</button>
      <button class="draft-tab ${mode === 'text' ? 'active' : ''}" data-mode="text">✏️ 输入/粘贴</button>
    </div>
    <div data-panel="photo" style="display:${mode === 'photo' ? 'block' : 'none'}">
      <div class="form-group">
        <label class="form-label">手写稿照片 <span style="font-weight:400;color:var(--text-light)">按顺序 · 最多 3 张</span></label>
        <input type="file" id="draft-img-input" accept="image/*" multiple>
        <div class="img-thumbs" id="draft-img-thumbs"></div>
      </div>
      <div class="form-group">
        <label class="form-label">识别引擎</label>
        ${isGuest
          ? `<label style="font-size:13px;display:block" title="手写体 → 高精度 → 标准版自动降级，无书写质量分">
               <input type="radio" name="ocr-engine" value="baidu" checked> 百度 OCR
             </label>
             <div class="chip-row" style="margin-top:8px">
               <span class="chip accent">游客每天 ${sessionQuota?.ocr_limit ?? 3} 次</span>
               <span class="chip">登录后可用大模型视觉（带书写质量分）</span>
             </div>`
          : `<label style="font-size:13px;display:block;margin-bottom:6px" title="逐字转写 + 书写质量评分，保留原始错误">
               <input type="radio" name="ocr-engine" value="vlm" checked> 大模型视觉 <span class="chip">推荐</span>
             </label>
             <label style="font-size:13px;display:block" title="手写体 → 高精度 → 标准版自动降级，无书写质量分">
               <input type="radio" name="ocr-engine" value="baidu"> 百度 OCR <span class="chip">省额度</span>
             </label>
             <div class="chip-row" style="margin-top:8px">
               <span class="chip">百度 5 次/日免费</span>
               <span class="chip">大模型按量计 credit</span>
             </div>`}
      </div>
      <button class="btn btn-primary" id="btn-ocr">开始识别</button>
      <span id="ocr-status" style="font-size:13px;color:var(--text-soft);margin-left:10px"></span>
    </div>
    <div data-panel="text" style="display:${mode === 'text' ? 'block' : 'none'};margin-top:4px">
      <div class="form-group">
        <label class="form-label">作文全文（${nextName}${prefill ? '，已预填上一稿，修改后保存' : ''}）</label>
        <textarea class="form-input" id="draft-text" rows="12" style="font-size:15px;line-height:1.9">${escapeHtml(prefill || '')}</textarea>
        <div class="wordcount-hint" id="modal-wc" style="margin-top:6px"></div>
        <div id="ocr-meta" style="font-size:12px;color:var(--text-soft);margin-top:4px"></div>
      </div>
      <button class="btn btn-primary" id="btn-save-new-draft">保存${nextName}</button>
    </div>
  `, { title: '新建稿件' });

  let handwritingScore = null;
  let lastSource = prefill ? 'text' : 'text';
  let ocrPending = false;
  let textRevision = 0;
  const setOcrLocked = locked => {
    modal.querySelectorAll('[data-mode], #draft-img-input, #draft-img-thumbs .rm').forEach(el => { el.disabled = locked; });
  };

  const photoPanel = modal.querySelector('[data-panel="photo"]');
  const textPanel = modal.querySelector('[data-panel="text"]');
  modal.querySelectorAll('[data-mode]').forEach(b => b.addEventListener('click', () => {
    modal.querySelectorAll('[data-mode]').forEach(x => x.classList.remove('active'));
    b.classList.add('active');
    const m = b.dataset.mode;
    photoPanel.style.display = m === 'photo' ? 'block' : 'none';
    textPanel.style.display = m === 'text' ? 'block' : 'none';
  }));

  // 图片上传
  const thumbs = modal.querySelector('#draft-img-thumbs');
  const renderImgs = () => {
    thumbs.innerHTML = images.map((url, i) => `
      <div class="thumb"><img src="${escapeHtml(url)}" alt="手写稿 ${i + 1}"><button type="button" class="rm" data-rm="${i}" title="移除这张图片" aria-label="移除手写稿图片 ${i + 1}">×</button></div>`).join('');
    thumbs.querySelectorAll('.rm').forEach(b => b.addEventListener('click', () => {
      images.splice(+b.dataset.rm, 1);
      renderImgs();
    }));
  };
  modal.querySelector('#draft-img-input').addEventListener('change', async (e) => {
    const available = 3 - images.length;
    const selected = [...e.target.files];
    const files = selected.slice(0, available);
    e.target.value = '';
    if (!files.length) { toast('最多 3 张', 'error'); return; }
    if (selected.length > files.length) toast('最多 3 张，超出部分已忽略', 'error');
    const gen = generation;
    const input = e.target;
    input.disabled = true;
    // 手写稿保持 JPEG（工单【C】）：走百度 OCR，按魔数识别格式，webp 支持不确定不冒险
    const results = await Promise.allSettled(files.map(f => compressImageFile(f)));
    if (gen !== generation || modal !== wbModalEl) return;
    for (const result of results) {
      if (result.status === 'fulfilled') images.push(result.value);
      else toast(result.reason?.message || '图片处理失败', 'error');
    }
    input.disabled = false;
    renderImgs();
  });

  // OCR
  modal.querySelector('#btn-ocr').addEventListener('click', async (e) => {
    if (!images.length) { toast('请先上传照片', 'error'); return; }
    if (ocrPending) return;
    const btn = e.currentTarget;
    const status = modal.querySelector('#ocr-status');
    const engine = modal.querySelector('input[name="ocr-engine"]:checked').value;
    const gen = generation;
    const requestImages = images.slice(); // 快照：完成后不能把新加图片误记为本轮 OCR 来源
    const startRevision = textRevision;
    ocrPending = true;
    setOcrLocked(true);
    busyButton(btn, '识别中', '约 1 分钟');
    status.innerHTML = '<span class="spinner spinner-sm"></span><span class="busy-time">约 1 分钟</span>';
    try {
      const res = await api.ocr(requestImages, engine);
      if (gen !== generation || modal !== wbModalEl) return;
      const ta = modal.querySelector('#draft-text');
      if (textRevision !== startRevision &&
          !confirm('识别已完成，但你已修改文本。要用识别结果覆盖当前文本吗？')) {
        status.innerHTML = '<span class="badge badge-pending">已保留当前文本</span>';
        return;
      }
      ta.value = res.text;
      textRevision++;
      handwritingScore = res.handwriting_score;
      lastSource = 'photo';
      modal.querySelector('#ocr-meta').innerHTML =
        (res.handwriting_score !== null && res.handwriting_score !== undefined
          ? `书写质量：${(res.handwriting_score * 100).toFixed(0)}%` : `已识别（${res.endpoint || '百度 OCR'}）`)
        + (res.notes ? ` · ${escapeHtml(res.notes)}` : '');
      status.innerHTML = '<span class="badge badge-completed">识别完成</span>';
      modal.querySelectorAll('[data-mode]').forEach(x => x.classList.remove('active'));
      modal.querySelector('[data-mode="text"]').classList.add('active');
      photoPanel.style.display = 'none';
      textPanel.style.display = 'block';
      updateWc();
    } catch (err) {
      if (gen === generation && modal === wbModalEl) {
        status.textContent = '';
        if (!handleBillingError(err)) toast(err.message, 'error');
      }
    } finally {
      ocrPending = false;
      if (gen === generation && modal === wbModalEl) {
        setOcrLocked(false);
        idleButton(btn);
      }
    }
  });

  // 词数
  const ta = modal.querySelector('#draft-text');
  const wcEl = modal.querySelector('#modal-wc');
  const updateWc = () => {
    const n = countWords(ta.value);
    const soft = state.essay.word_limits || { minWords: 200, maxWords: 500, softMinWords: 200, softMaxWords: 500 };
    wcEl.textContent = `${n} 词（考试要求 ${soft.minWords}-${soft.maxWords} 词）`;
    wcEl.className = 'wordcount-hint ' + (n >= soft.softMinWords && n <= soft.softMaxWords ? 'ok' : 'bad');
  };
  ta.addEventListener('input', () => { textRevision++; updateWc(); });
  updateWc();

  // 保存
  modal.querySelector('#btn-save-new-draft').addEventListener('click', async (e) => {
    const text = ta.value.trim();
    if (text.length < 10) { toast('稿件内容过短', 'error'); return; }
    const btn = e.currentTarget;
    const gen = generation;
    const essayId = state.essay.id;
    busyButton(btn, '保存中');
    try {
      // 不再上传 ocr_images（工单【B】收尾，审计 R1 🟡#4）：服务端已停写手写原图，
      // 照片只用于当次 OCR 得到文字/书写分——省掉每张 ~0.3-0.9MB 的纯死上传带宽
      const res = await api.createDraft(essayId, {
        text,
        source: lastSource,
        handwriting_score: lastSource === 'photo' ? handwritingScore : undefined,
      });
      if (gen !== generation) return;
      silkDrop('essays'); // 列表的稿数已变：作废列表快照
      toast(`已保存为${nextName}`, 'success');
      closeWbModal(modal);
      activeDraftId = res.draft_id;
      editingDraft = false; // 新稿件是只读展示语义：不带回旧稿的编辑态
      await reload(essayId, gen);
    } catch (err) {
      if (gen === generation && modal === wbModalEl) {
        toast(err.message, 'error');
        idleButton(btn);
      }
    }
  });
}

// ============================================================
// 片段精修（选中文本 → 浮动按钮 → 面板）
// ============================================================
function bindDelegated() {
  if (delegatedBound) return;
  delegatedBound = true;
  document.addEventListener('mouseup', onMouseUp);
  document.addEventListener('touchend', onMouseUp);
}

function onMouseUp() {
  const gen = generation;
  if (isGuest) { removeSelBtn(); return; }   // 游客不提供精修入口
  setTimeout(() => {
    if (gen !== generation) return;
    const view = document.getElementById('draft-text-view');
    if (!view || editingDraft) { removeSelBtn(); return; }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) { removeSelBtn(); return; }
    const text = sel.toString().trim();
    if (text.length < 3 || text.length > 3000) { removeSelBtn(); return; }
    const anchor = sel.anchorNode;
    if (!anchor || !view.contains(anchor.nodeType === 1 ? anchor : anchor.parentNode)) { removeSelBtn(); return; }

    const range = sel.getRangeAt(0).getBoundingClientRect();
    showSelBtn(text, range);
  }, 0);
}

function showSelBtn(fragment, rect) {
  removeSelBtn();
  selBtn = document.createElement('button');
  selBtn.className = 'sel-polish-btn';
  selBtn.textContent = '✨ 精修选中片段';
  selBtn.addEventListener('mousedown', e => e.preventDefault());
  selBtn.addEventListener('click', () => {
    removeSelBtn();
    window.getSelection().removeAllRanges();
    openPolishModal(fragment);
  });
  document.body.appendChild(selBtn);
  const top = window.scrollY + rect.top - 36;
  const left = Math.min(Math.max(8, window.scrollX + rect.left), window.scrollX + document.documentElement.clientWidth - 160);
  selBtn.style.top = `${top}px`;
  selBtn.style.left = `${left}px`;
  selBtn.style.display = 'block';
}

function removeSelBtn() {
  if (selBtn) { selBtn.remove(); selBtn = null; }
}

function openPolishModal(fragment) {
  const modal = wbModal(`
    <div class="form-group">
      <label class="form-label">选中片段</label>
      <div style="background:var(--bg-soft);border-radius:var(--radius);padding:10px 12px;font-size:14px;line-height:1.8;font-style:italic;color:var(--text-soft)">
        "${escapeHtml(fragment)}"
      </div>
    </div>
    <div class="form-group">
      <label class="form-label">精修要求（可选）</label>
      <input type="text" class="form-input" id="polish-instruction" maxlength="1000"
        placeholder="如：换更高级的句式 / 更口语化一些 / 补一个例证">
    </div>
    <div class="form-group" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
      <label class="form-label" style="margin:0">模型</label>
      ${modelSelectHtml('polish-model-select', polishLane)}
      <span id="polish-paid-hint" class="muted" style="display:none;font-size:12px"></span>
    </div>
    <button class="btn btn-primary" id="btn-run-polish">开始精修</button>
    <div id="polish-result" style="margin-top:16px"></div>
  `, { title: '片段精修' });

  bindPaidHint(modal.querySelector('#polish-model-select'), modal.querySelector('#polish-paid-hint'));

  modal.querySelector('#btn-run-polish').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const d = activeDraft();
    if (!d) return;
    const selectEl = modal.querySelector('#polish-model-select');
    let lane = selectEl ? selectEl.value : defaultLane();
    polishLane = lane;
    const gen = generation;
    busyButton(btn, '精修中', '约 1 分钟');
    try {
      // 付费默认车道余额不足（402）且用户没手动选过模型 → 自动改用免费通道重试一次
      //（精修不占免费次数；显式选付费车道仍照常弹充值引导）
      const submitPolish = (l) => api.polish(state.essay.id, {
        mode: 'fragment',
        fragment,
        instruction: modal.querySelector('#polish-instruction').value.trim(),
        draft_id: d.id,
        model_id: l,
      });
      let res;
      try {
        res = await submitPolish(lane);
      } catch (err) {
        if (err.code !== 'insufficient_balance' || !canFallbackToFree(lane, 'polish')) throw err;
        toast('余额不足以使用默认付费模型，已改用免费通道', 'info');
        lane = 'free';
        polishLane = lane;
        if (selectEl) selectEl.value = 'free';
        laneExplicit.polish = false;
        res = await submitPolish(lane);
      }
      if (gen !== generation || modal !== wbModalEl) return;
      const chargeNote = res.points_charged > 0
        ? `<div class="muted" style="font-size:12px;margin-bottom:8px">本次消耗 ${(res.points_charged / 10000).toFixed(2)} credit</div>` : '';
      renderPolishResult(modal.querySelector('#polish-result'), res.result, fragment, chargeNote);
      idleButton(btn);
      btn.textContent = '重新精修';
      refreshBalancePill(res.balance);
    } catch (err) {
      if (gen === generation && modal === wbModalEl && !handleBillingError(err)) toast(err.message, 'error');
    } finally {
      if (gen === generation && modal === wbModalEl && btn.disabled) idleButton(btn);
    }
  });
}

function renderPolishResult(container, result, fragment, prefixHtml = '') {
  const d = activeDraft();
  container.innerHTML = `
    ${prefixHtml}
    ${result.versions.map((v, vi) => `
      <div class="polish-version">
        <span class="style-tag">${escapeHtml(v.style)}</span>
        <div class="polish-text">${renderBold(v.text)}</div>
        ${v.changes.map(c => `
          <div class="change-row">
            【${escapeHtml(c.point)}】<span class="before">${escapeHtml(c.before)}</span>
            → <span class="after">${escapeHtml(c.after)}</span>
            ${c.why ? `<div style="color:var(--text-light);margin-top:2px">${escapeHtml(c.why)}</div>` : ''}
          </div>`).join('')}
        <div style="margin-top:10px;display:flex;gap:8px">
          <button class="btn btn-primary" data-adopt="${vi}" style="padding:5px 12px;font-size:13px">采纳为新稿件</button>
          <button class="btn" data-copy="${vi}" style="padding:5px 12px;font-size:13px">复制</button>
        </div>
      </div>`).join('')}
    ${result.learnings?.length ? `
      <div class="section-title">可复用的表达</div>
      <ul class="learnings" style="margin-left:20px">${result.learnings.map(l => `<li>${escapeHtml(l)}</li>`).join('')}</ul>` : ''}
  `;

  container.querySelectorAll('[data-copy]').forEach(b => b.addEventListener('click', () => {
    const text = result.versions[+b.dataset.copy].text;
    navigator.clipboard?.writeText(text).then(() => toast('已复制', 'success'));
  }));

  container.querySelectorAll('[data-adopt]').forEach(b => b.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (!d) return;
    const chosen = result.versions[+btn.dataset.adopt].text;
    const newText = d.text.replace(fragment, chosen);
    if (newText === d.text) {
      // 片段定位失败兜底：拼接到当前稿之后
      if (!confirm('片段在稿件中定位失败，是否将精修结果追加到稿件末尾？')) return;
    }
    const gen = generation;
    const essayId = state.essay.id;
    const modal = container.closest('.modal-overlay');
    busyButton(btn, '创建中');
    container.querySelectorAll('[data-adopt], [data-copy]').forEach(x => { if (x !== btn) x.disabled = true; });
    try {
      const res = await api.createDraft(essayId, { text: newText, source: 'polish' });
      if (gen !== generation) return;
      silkDrop('essays'); // 列表的稿数已变：作废列表快照
      toast('已采纳为新稿件', 'success');
      closeWbModal(modal);
      activeDraftId = res.draft_id;
      editingDraft = false; // 新稿件是只读展示语义：不带回旧稿的编辑态
      await reload(essayId, gen);
    } catch (err) {
      if (gen === generation && (!modal || modal === wbModalEl)) {
        toast(err.message, 'error');
        idleButton(btn);
        container.querySelectorAll('[data-adopt], [data-copy]').forEach(x => { x.disabled = false; });
      }
    }
  }));
}

// ============================================================
// 全文润色
// ============================================================
async function runFullRewrite(e) {
  if (isGuest) {
    showLoginPrompt('全文润色需要登录', `游客可以用 ${sessionQuota?.limit ?? 3} 次批改看批改报告与修改稿；整篇润色、片段精修、按模式自定义提示词需登录后使用。`);
    return;
  }
  const btn = e.currentTarget;
  const d = activeDraft();
  if (!d) return;
  const key = `rewrite:${d.id}`;
  if (pendingOps.has(key)) return;
  pendingOps.add(key);
  const gen = generation;
  const essayId = state.essay.id;
  setPanelControlsLocked(btn, true);
  // 与批改共用面板上的模型选择器（同一按钮行）
  const selectEl = document.getElementById('review-model-select');
  let lane = selectEl ? selectEl.value : defaultLane();
  reviewLane = lane;
  busyButton(btn, '润色中', '约 1 分钟');
  let res;
  try {
    res = await api.polish(essayId, { mode: 'full', draft_id: d.id, model_id: lane });
  } catch (err) {
    // 付费默认车道余额不足（402）且用户没手动选过模型 → 自动改用免费通道重试一次
    //（润色不占免费次数；显式选付费车道仍照常弹充值引导）
    if (err.code === 'insufficient_balance' && canFallbackToFree(lane, 'review')) {
      toast('余额不足以使用默认付费模型，已改用免费通道', 'info');
      lane = 'free';
      reviewLane = lane;
      if (selectEl) selectEl.value = 'free';
      laneExplicit.review = false;
      try {
        res = await api.polish(essayId, { mode: 'full', draft_id: d.id, model_id: lane });
      } catch (err2) {
        if (gen === generation) {
          if (!handleBillingError(err2)) toast(err2.message, 'error');
          idleButton(btn);
          setPanelControlsLocked(btn, false);
        }
        return;
      }
    } else {
      if (gen === generation) {
        if (!handleBillingError(err)) toast(err.message, 'error');
        idleButton(btn);
        setPanelControlsLocked(btn, false);
      }
      return;
    }
  } finally {
    pendingOps.delete(key);
    if (gen === generation && !btn.isConnected && activeDraftId === d.id) renderDraftPanel();
  }
  if (gen !== generation) return;
  idleButton(btn);
  setPanelControlsLocked(btn, false);

  const r = res.result;
  const chargeNote = res.points_charged > 0
    ? ` · 本次消耗 ${(res.points_charged / 10000).toFixed(2)} credit` : '';
  refreshBalancePill(res.balance);
  const modal = wbModal(`
    <div class="form-group">
      <div style="font-size:13px;color:var(--text-soft);line-height:1.8">${escapeHtml(r.summary || '')}${chargeNote ? `<span class="muted" style="font-size:12px">${chargeNote}</span>` : ''}</div>
    </div>
    ${r.paragraph_changes.map(p => `
      <div class="rewrite-pair">
        <div class="col orig">${escapeHtml(p.original)}</div>
        <div class="col new">${renderBold(p.rewritten)}</div>
      </div>`).join('')}
    <div class="section-title">润色后全文 <span class="muted">${countWords(r.rewritten)} 词</span></div>
    <div class="revised-essay">${renderBold(r.rewritten)}</div>
    <div style="margin-top:16px;display:flex;gap:10px">
      <button class="btn btn-primary" id="btn-adopt-rewrite">采纳润色稿为新稿件</button>
      <button class="btn" id="btn-copy-rewrite">复制全文</button>
    </div>
  `, { wide: true, title: '全文润色' });

  modal.querySelector('#btn-copy-rewrite').addEventListener('click', () => {
    navigator.clipboard?.writeText(r.rewritten.replace(/\*\*/g, '')).then(() => toast('已复制', 'success'));
  });
  modal.querySelector('#btn-adopt-rewrite').addEventListener('click', async (ev) => {
    const btn2 = ev.currentTarget;
    const essayId = state.essay.id;
    busyButton(btn2, '创建中');
    try {
      const created = await api.createDraft(essayId, {
        text: r.rewritten.replace(/\*\*/g, ''), source: 'polish',
      });
      if (gen !== generation) return;
      silkDrop('essays'); // 列表的稿数已变：作废列表快照
      toast('已保存为新稿件', 'success');
      closeWbModal(modal);
      activeDraftId = created.draft_id;
      editingDraft = false; // 新稿件是只读展示语义：不带回旧稿的编辑态
      await reload(essayId, gen);
    } catch (err) {
      if (gen === generation && modal === wbModalEl) {
        toast(err.message, 'error');
        idleButton(btn2);
      }
    }
  });
}

// ============================================================
// 批改提示词（本作文覆盖）
// ============================================================
function openPromptModal() {
  const e = state.essay;
  const gen = generation;
  const needsTemplate = !e.custom_prompt;
  const modal = wbModal(`
    <p style="font-size:13px;color:var(--text-light);margin-bottom:10px">
      当前模式：<strong>${escapeHtml(e.genre_label)}</strong>。留空 = 使用该模式在「设置」里的模板（或内置默认）；此处只影响本作文。
    </p>
    <div class="chip-row" style="margin-bottom:12px">
      <span class="chip accent"><code>{essay}</code> 必填</span>
      <span class="chip"><code>{topic}</code></span>
      <span class="chip"><code>{word_count}</code></span>
      <span class="chip"><code>{previous_feedback}</code></span>
    </div>
    <div id="prompt-load-status" class="loading-line" ${needsTemplate ? '' : 'hidden'}><span class="spinner spinner-sm"></span>载入模板</div>
    <textarea class="form-input" id="essay-prompt" rows="12" style="font-family:var(--font-mono);font-size:12px;line-height:1.6" ${needsTemplate ? 'disabled' : ''}>${escapeHtml(e.custom_prompt || '')}</textarea>
    <div style="margin-top:12px;display:flex;gap:8px;flex-wrap:wrap">
      <button class="btn btn-primary" id="btn-save-prompt" ${needsTemplate ? 'disabled' : ''}>保存（仅本作文）</button>
      <button class="btn" id="btn-save-genre-prompt" ${needsTemplate ? 'disabled' : ''} title="把框内内容保存为「${escapeHtml(e.genre_label)}」的模式模板，之后该模式的作文都用它">存为该模式模板</button>
      ${e.custom_prompt ? '<button class="btn" id="btn-clear-prompt">清除自定义</button>' : ''}
    </div>
  `, { wide: true, title: '批改提示词' });
  const textarea = modal.querySelector('#essay-prompt');
  const saveBtn = modal.querySelector('#btn-save-prompt');

  saveBtn.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    const content = textarea.value;
    if (content.trim() && !content.includes('{essay}')) {
      toast('提示词必须包含 {essay} 占位符', 'error');
      return;
    }
    busyButton(btn, '保存中');
    try {
      await api.updateEssay(e.id, { custom_prompt: content.trim() });
      if (gen !== generation) return;
      toast('提示词已保存', 'success');
      closeWbModal(modal);
      await reload(e.id, gen);
    } catch (err) {
      if (gen === generation && modal === wbModalEl) {
        toast(err.message, 'error');
        idleButton(btn);
      }
    }
  });

  const clearBtn = modal.querySelector('#btn-clear-prompt');
  if (clearBtn) clearBtn.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    busyButton(btn, '清除中');
    try {
      await api.updateEssay(e.id, { custom_prompt: null });
      if (gen !== generation) return;
      toast('已清除，回落到该模式的模板', 'success');
      closeWbModal(modal);
      await reload(e.id, gen);
    } catch (err) {
      if (gen === generation && modal === wbModalEl) {
        toast(err.message, 'error');
        idleButton(btn);
      }
    }
  });

  // 把框内内容存为该**模式**的模板（按 genre 独立保存，不影响其它模式）
  const genreBtn = modal.querySelector('#btn-save-genre-prompt');
  if (genreBtn) genreBtn.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    const content = textarea.value.trim();
    if (!content.includes('{essay}')) {
      toast('提示词必须包含 {essay} 占位符', 'error');
      return;
    }
    busyButton(btn, '保存中');
    try {
      await api.savePrompt(e.genre, content);
      if (gen !== generation) return;
      toast(`已保存为「${e.genre_label}」模式模板`, 'success');
      idleButton(btn);
    } catch (err) {
      if (gen === generation && modal === wbModalEl) {
        toast(err.message, 'error');
        idleButton(btn);
      }
    }
  });

  if (needsTemplate) {
    (async () => {
      const status = modal.querySelector('#prompt-load-status');
      try {
        const data = await api.getPrompts();
        if (gen !== generation || modal !== wbModalEl) return;
        textarea.value = data.prompts.find(p => p.genre === e.genre)?.content || '';
        status.hidden = true;
      } catch (err) {
        if (gen !== generation || modal !== wbModalEl) return;
        status.innerHTML = `<span class="badge badge-failed">模板载入失败</span>`;
        toast(err.message, 'error');
      } finally {
        if (gen === generation && modal === wbModalEl) {
          textarea.disabled = false;
          saveBtn.disabled = false;
          if (genreBtn) genreBtn.disabled = false;
        }
      }
    })();
  }
}

// ============================================================
// 通用模态框
// ============================================================
let wbModalEl = null;
let wbModalKeydown = null;
let wbModalReturnFocus = null;

/** 可聚焦元素选择器（Tab 循环与初始焦点用） */
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function wbModal(innerHtml, opts = {}) {
  closeWbModal(null, true);
  const title = opts.title || '对话框';
  wbModalReturnFocus = document.activeElement;
  wbModalEl = document.createElement('div');
  wbModalEl.className = 'modal-overlay';
  wbModalEl.innerHTML = `<div class="modal" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}" style="${opts.wide ? 'max-width:860px' : ''};max-height:85vh;overflow-y:auto">
    <div class="modal-header">
      <span class="modal-title">${escapeHtml(opts.title || '')}</span>
      <button type="button" class="modal-close" id="wb-modal-close" title="关闭" aria-label="关闭对话框">×</button>
    </div>
    <div class="modal-body">${innerHtml}</div>
  </div>`;
  document.body.appendChild(wbModalEl);
  requestAnimationFrame(() => wbModalEl?.classList.add('open'));
  wbModalEl.querySelector('#wb-modal-close').addEventListener('click', () => closeWbModal(wbModalEl));
  wbModalEl.addEventListener('mousedown', ev => { if (ev.target === wbModalEl) closeWbModal(wbModalEl); });

  wbModalKeydown = ev => {
    const el = wbModalEl;
    if (!el) return;
    if (ev.key === 'Escape') { ev.preventDefault(); closeWbModal(el); return; }
    if (ev.key !== 'Tab') return;
    // 焦点陷阱：Tab 在对话框内循环，不逃到背景页
    const nodes = [...el.querySelectorAll(FOCUSABLE)].filter(n => n.offsetParent !== null);
    if (!nodes.length) return;
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); last.focus(); }
    else if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first.focus(); }
  };
  document.addEventListener('keydown', wbModalKeydown);

  // 初始焦点：正文里第一个可操作控件，没有则落在关闭按钮，保证键盘可用
  const initial = wbModalEl.querySelector('.modal-body ' + FOCUSABLE.split(',').join(', .modal-body '))
    || wbModalEl.querySelector('#wb-modal-close');
  if (initial) {
    try { initial.focus({ preventScroll: true }); } catch { /* 忽略 */ }
  }
  return wbModalEl;
}

function closeWbModal(expected = null, immediate = false) {
  if (expected && expected !== wbModalEl) return; // 旧异步任务不能误关新模态框
  if (wbModalKeydown) { document.removeEventListener('keydown', wbModalKeydown); wbModalKeydown = null; }
  const el = wbModalEl;
  wbModalEl = null;
  // 手机端键盘兜底：iOS 对「移除聚焦元素」不派发 focusout（Chrome 会）——关弹窗时
  // 键盘理应收起，显式失焦让 mobile.js 的 focusout 复查能收掉 kb-open 态
  if (el && document.activeElement && el.contains(document.activeElement)) {
    try { document.activeElement.blur(); } catch { /* 忽略 */ }
  }
  // 焦点归还触发元素（元素已随重渲染移除时跳过）
  const back = wbModalReturnFocus;
  wbModalReturnFocus = null;
  if (back && typeof back.focus === 'function' && back.isConnected) {
    try { back.focus({ preventScroll: true }); } catch { /* 忽略 */ }
  }
  if (!el) return;
  if (immediate || reducedMotion.matches) { el.remove(); return; }
  el.classList.remove('open');
  el.classList.add('closing');
  setTimeout(() => el.remove(), 180);
}

// ── 导出报告数据（export.js 消费）──
function buildReportPayload() {
  const e = state.essay;
  // 残缺/损坏的旧批改记录兜底（与 renderReview 同口径）：
  // result JSON 损坏时后端会回退为 {}，直接取子字段会让 docx/PDF 导出整体抛异常
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    kind: 'report',
    title: e.title,
    genre_label: e.genre_label,
    total: e.genre_total,
    topic: e.topic_text,
    topic_images: e.topic_images || [],
    word_limits: e.word_limits ?? null,
    drafts: state.drafts.map(d => {
      const rv = latestReview(d);
      const r = rv?.result || {};
      const sub = r.subscores || {};
      return {
        version: d.version,
        text: d.text,
        word_count: d.word_count,
        handwriting_score: d.handwriting_score,
        review: rv ? {
          score: num(r.score),
          subscores: {
            content: num(sub.content),
            language: num(sub.language),
            organization: num(sub.organization),
          },
          basis: r.basis ?? null,
          highlight: r.highlight ?? null,
          priority: r.priority ?? null,
          word_count_penalty: typeof r.word_count_penalty === 'number' ? r.word_count_penalty : 0,
          issues: Array.isArray(r.issues) ? r.issues : [],
          revised_essay: r.revised_essay ?? null,
          suggestions: Array.isArray(r.suggestions) ? r.suggestions : null,
          improvement: r.improvement || null,
        } : null,
      };
    }),
  };
}

// ============================================================
// index.js — 作文列表 + 新建作文（swup 管理：导出 init/cleanup）
// 游客（未登录）也能用：每天 1 篇、一稿/二稿/三稿（额度可在管理后台调整）。
// ============================================================

import {
  api, toast, getSession, loginHref, escapeHtml, formatBeijingTime, compressImageFile, gradeFor,
} from './api.js?v=20261127a';
import { silkScope, silkGet, silkPut, silkDrop, fpData, stampHtml, bindStamp } from './silk.js?v=20261121a';

let generation = 0;
/** 新建表单暂存的题目图片（data URL） */
let topicImages = [];
let compressionPending = false;
let createPending = false;
let session = null;

// ── 列表缓存（silk SWR）：先渲染缓存快照，复验有变化才重渲染 ──
const SILK_STALE_MS = 10 * 60_000;   // 展示上限：超过 10 分钟的快照不再作为首屏
let listFp = null;                   // 最后渲染内容的指纹（复验去抖动）

export function cleanup() {
  generation++;
  topicImages = [];
  compressionPending = false;
  createPending = false;
  session = null;
}

export async function init() {
  const gen = ++generation;
  // 不跳登录：游客同样进入工作流，额度由服务端按「成功批改」计数
  session = await getSession();
  if (!session || gen !== generation) return;
  // 数据归属身份：登出/换账号后旧缓存整仓清空，绝不串数据
  silkScope(session.id);

  renderBanner();
  bindCreateForm(gen);
  await loadEssays(gen);
}

const CN_NUM = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];

/** 稿次序列文案（「一稿 · 二稿 · 三稿」）；缺省按 3 稿，额度由服务端下发。
 *  额度可配到 200：超过十稿时中文序号不够用，回落「N 稿」数字表述。 */
function draftSeqLabel(limit) {
  const n = Math.max(1, limit ?? 3);
  if (n > CN_NUM.length) return `${n} 稿`;
  return CN_NUM.slice(0, n).map(c => `${c}稿`).join(' · ');
}

// ── 会话横幅：游客额度 / 登录态额度 ──
function quotaChips(quota) {
  if (!quota) return '';
  if (quota.scope === 'guest') {
    return `<span class="chip accent">今日剩余 ${quota.remaining}/${quota.limit} 次批改</span>
      <span class="chip">每天 ${quota.essay_limit} 篇</span>
      <span class="chip">${draftSeqLabel(quota.draft_limit)}</span>`;
  }
  return `<span class="chip accent">今日剩余 ${quota.remaining}/${quota.limit} 次免费批改</span>
    <span class="chip">付费通道不计次</span>`;
}

function renderBanner() {
  const el = document.getElementById('session-banner');
  if (!el) return;
  if (session.logged_in) {
    el.innerHTML = `<div class="session-bar"><span class="session-who">${escapeHtml(session.username || '')}</span>${quotaChips(session.quota)}</div>`;
    return;
  }
  el.innerHTML = `<div class="session-bar session-guest">
    <span class="session-who">游客试用</span>
    ${quotaChips(session.quota)}
    <a class="btn btn-primary btn-sm" href="${loginHref()}" rel="nofollow">登录（每天 ${session.quota?.member_limit ?? 10} 次）</a>
  </div>`;
}

/** 游客今天已经建过作文 → 禁用新建表单（服务端同样会拒） */
function syncCreateAvailability() {
  const form = document.getElementById('create-essay-form');
  if (!form || !session) return;
  const submitBtn = form.querySelector('button[type=submit]');
  if (!submitBtn) return;
  if (compressionPending || createPending) {
    submitBtn.disabled = true;
    submitBtn.textContent = compressionPending ? '图片处理中...' : '创建中...';
    return;
  }
  const quota = session.quota;
  const blocked = !session.logged_in && quota && quota.essay_limit !== null
    && (quota.essay_used || 0) >= quota.essay_limit;
  submitBtn.disabled = blocked;
  submitBtn.textContent = blocked
    ? `游客今天 ${quota.essay_limit} 篇已用完 · 登录后不限篇数`
    : '创建并进入工作台';
}

// ── 新建作文 ──
function bindCreateForm(gen) {
  const form = document.getElementById('create-essay-form');
  const fileInput = document.getElementById('new-topic-images');
  const thumbs = document.getElementById('new-topic-thumbs');

  fileInput.addEventListener('change', async () => {
    const available = 3 - topicImages.length;
    const selected = [...fileInput.files];
    const files = selected.slice(0, available);
    fileInput.value = '';
    if (!files.length) { toast('题目图片最多 3 张', 'error'); return; }
    if (selected.length > files.length) toast('题目图片最多 3 张，超出部分已忽略', 'error');

    compressionPending = true;
    fileInput.disabled = true;
    syncCreateAvailability();
    // 题目图 → WebP（工单【C】2026-11-28）：看图批改的 VLM 三车道均支持，实测比 JPEG
    // 再省 36%~48% 且笔画保真更高；不支持 WebP 的浏览器会自动退回 JPEG
    const results = await Promise.allSettled(files.map(f => compressImageFile(f, { mime: 'image/webp' })));
    if (gen !== generation) return;
    for (const result of results) {
      if (result.status === 'fulfilled') topicImages.push(result.value);
      else toast(result.reason?.message || '图片处理失败', 'error');
    }
    compressionPending = false;
    fileInput.disabled = false;
    renderThumbs(thumbs);
    syncCreateAvailability();
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (createPending) return;
    if (compressionPending) { toast('图片仍在处理，请稍候', 'error'); return; }
    const title = document.getElementById('new-title').value.trim();
    const topic = document.getElementById('new-topic').value.trim();
    if (!title || !topic) return;

    createPending = true;
    syncCreateAvailability();
    try {
      const res = await api.createEssay({
        title,
        genre: document.getElementById('new-genre').value,
        topic_text: topic,
        topic_images: topicImages.slice(),
      });
      if (gen !== generation) return;
      silkDrop('essays'); // 列表已变（新增一篇）：作废列表快照，回列表必须取新
      window.swupNavigate(`/essay.html?id=${res.essay_id}`);
    } catch (err) {
      if (gen === generation) toast(err.message, 'error');
    } finally {
      if (gen === generation) { createPending = false; syncCreateAvailability(); }
    }
  });

  syncCreateAvailability();
}

function renderThumbs(container) {
  container.innerHTML = topicImages.map((url, i) => `
    <div class="thumb">
      <img src="${escapeHtml(url)}" alt="题目图片 ${i + 1}">
      <button type="button" class="rm" data-rm="${i}" title="移除这张图片" aria-label="移除题目图片 ${i + 1}">×</button>
    </div>`).join('');
  container.querySelectorAll('.rm').forEach(b => b.addEventListener('click', () => {
    topicImages.splice(+b.dataset.rm, 1);
    renderThumbs(container);
  }));
}

// ── 作文列表（缓存优先 + 复验去抖动）──
/** 渲染列表主体（含数据印章）；gen 供印章点击重拉用 */
function applyEssays(el, data, ageMs, gen) {
  const stamp = stampHtml(ageMs);
  if (!data.essays.length) {
    el.innerHTML = `${stamp}<div class="card" style="text-align:center;color:var(--text-soft);padding:32px">还没有作文。从上方新建一篇开始吧${
      session?.logged_in ? '（新账号自带一篇示例）' : ''}。</div>`;
    bindStamp(el, () => loadEssays(generation, true));
    return;
  }

  // 每项是真实 <a>：可键盘 Tab 聚焦、可中键/右键新窗口打开、可被读屏识别为链接
  el.innerHTML = `${stamp}${data.essays.map((e, i) => {
    const g = e.latest_score !== null ? gradeFor(e.latest_score) : null;
    return `
    <a class="card card-link motion-reveal" href="/essay.html?id=${encodeURIComponent(e.id)}"
       style="margin-bottom:12px;animation-delay:${Math.min(i, 8) * 35}ms" data-essay="${escapeHtml(e.id)}">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
        <div style="min-width:0">
          <div style="font-weight:600;font-size:16px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(e.title)}</div>
          <div style="font-size:12px;color:var(--text-light);margin-top:4px">
            <span class="badge badge-completed">${escapeHtml(e.genre_label)}</span>
            ${e.draft_count} 稿 · 更新于 ${formatBeijingTime(e.updated_at)}
          </div>
        </div>
        <div style="text-align:right;flex-shrink:0">
          ${e.latest_score !== null
            ? `<div style="display:flex;align-items:center;gap:8px;justify-content:flex-end">
                 <div style="font-size:22px;font-weight:700;color:var(--primary);font-variant-numeric:tabular-nums">${escapeHtml(e.latest_score)}<small style="font-size:12px;color:var(--text-light)">/${25}</small></div>
                 ${g ? `<span class="grade-badge grade-sm g-${g.grade}">${g.grade}</span>` : ''}
               </div>
               <div style="font-size:11px;color:var(--text-light)">最新得分${g ? ` · ${g.label}` : ''}</div>`
            : '<div style="font-size:12px;color:var(--text-light)">未批改</div>'}
        </div>
      </div>
    </a>`;
  }).join('')}`;
  bindStamp(el, () => loadEssays(generation, true));
}

async function loadEssays(gen, force = false) {
  const el = document.getElementById('essay-list');
  if (!el || gen !== generation) return;

  // 缓存优先：有快照先渲染（不闪骨架屏），后台复验
  const cached = force ? null : silkGet('essays', { maxAgeMs: SILK_STALE_MS });
  let renderedFromCache = false;
  if (cached && cached.data && Array.isArray(cached.data.essays)) {
    applyEssays(el, cached.data, cached.ageMs, gen);
    listFp = fpData(cached.data);
    renderedFromCache = true;
    if (cached.ageMs < 5000) return; // 刚复验过：免一次重复请求
  } else if (!el.querySelector('a.card-link, [data-swr-stamp]')) {
    // 冷启动骨架屏：占住列表高度，数据到达时不再跳版；
    // 强制刷新（印章点击）时已有内容，不打断
    el.innerHTML = '<div class="card wb-skel" style="margin-bottom:12px"></div><div class="card wb-skel" style="margin-bottom:12px"></div>';
    el.setAttribute('aria-busy', 'true');
  }

  let data;
  try {
    data = await api.getEssays();
  } catch (err) {
    if (gen !== generation || !el.isConnected) return;
    // 已有缓存视图：静默保留（印章已标数据年龄）；
    // 强制刷新失败（印章点击）也保留视图，仅 toast 提示——绝不用错误卡砸掉已有内容
    el.removeAttribute('aria-busy');
    if (renderedFromCache) return;
    if (el.querySelector('a.card-link, [data-swr-stamp]')) {
      toast(`刷新失败：${err.message}`, 'error');
      return;
    }
    el.innerHTML = `<div class="card">加载失败：${escapeHtml(err.message)}</div>`;
    return;
  }
  if (gen !== generation || !el.isConnected) return;
  el.removeAttribute('aria-busy');
  silkPut('essays', data);

  if (data.quota && session) {
    session.quota = data.quota;
    renderBanner();
    syncCreateAvailability();
  }

  const f = fpData(data);
  if (renderedFromCache && f === listFp) {
    // 内容没变：快照即最新——只摘掉印章，不动 DOM（无闪烁、焦点不丢）
    el.querySelector('[data-swr-stamp]')?.remove();
    return;
  }
  applyEssays(el, data, 0, gen);
  listFp = f;
}

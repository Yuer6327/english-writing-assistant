// ============================================================
// settings.js — AI 服务配置 + 账户与用量 + 批改提示词模板
// swup 管理：导出 init/cleanup。表单元素随 main 每次切页重建，均在 init 中绑定。
// ============================================================

import { api, toast, requireAuth, escapeHtml, formatBeijingTime } from './api.js?v=20261127a';
import { silkScope, silkGet, silkPut, silkDrop, fpData, stampHtml, bindStamp, rollNumber } from './silk.js?v=20261121a';

let generation = 0;
let reloadTimer = null;
// ── silk SWR：进页先渲染缓存快照（余额/配置状态），复验有变化才重渲染 ──
const SILK_STALE_MS = 10 * 60_000;   // 展示上限：超过 10 分钟的快照不再作为首屏

export function cleanup() {
  generation++;
  if (reloadTimer) { clearTimeout(reloadTimer); reloadTimer = null; }
}

function scheduleReload(gen) {
  if (reloadTimer) clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    if (gen === generation) location.reload();
  }, 600);
}

export async function init() {
  const gen = ++generation;
  const user = await requireAuth();
  if (!user || gen !== generation) return;
  // 数据归属身份：登出/换账号后旧缓存整仓清空，绝不串数据
  silkScope(user.id);

  // 平台免费车道名随会话下发（platform.free_lane_name），复用同一个 /api/auth/me 响应，不额外请求
  const freeChip = document.getElementById('free-lane-name-chip');
  if (freeChip && user.platform?.free_lane_name) freeChip.textContent = user.platform.free_lane_name;

  // 三个区域的数据与 DOM 相互独立，并行加载、各自处理失败；
  // 计费区直接复用 requireAuth 已返回的会话（不再单独 api.me() 重拉一遍）
  await Promise.all([
    initApiSection(gen),
    initBillingSection(gen, user),
    initPromptSection(gen),
  ]);
}

// ============================================================
// 账户与用量（余额 / 免费额度 / 兑换码 / 近期用量）
// ============================================================
// 服务标签：免费档/OCR/自备 Key 客户端硬编码（模型库单源约定的客户端例外）；
// 目录车道（longcat/deepseek/...）由 /api/billing/me 的 models 数组动态补齐（initBillingSection），不再手工维护
const SERVICE_LABELS = {
  'llm:internai-flash': '批改（免费通道）',
  'llm:agnes-flash': '批改（Agnes）',
  'ocr:baidu': '百度 OCR',
  'byok': '自备 Key',
};
let catalogLabels = {};   // billing 服务 id → displayName（来自 billing catalog，懒加载）

function serviceLabel(id) {
  return SERVICE_LABELS[id] || catalogLabels[id] || id;
}

function quotaBar(label, used, limit) {
  const pct = limit > 0 ? Math.min(100, Math.round(used / limit * 100)) : 100;
  return `<div style="display:flex;align-items:center;gap:8px">
      <span style="min-width:104px">${label}</span>
      <div class="score-bar-track" style="flex:1;height:6px"><div class="score-bar-fill" style="width:${pct}%"></div></div>
      <span style="font-variant-numeric:tabular-nums;color:var(--text-light)">${escapeHtml(used)}/${escapeHtml(limit)} 今日</span>
    </div>`;
}

/** 额度行：批改次数来自业务侧（成功计数），其余来自 billing（如百度 OCR） */
function renderQuotaRows(el, quota, billingRows) {
  const rows = [];
  if (quota) {
    rows.push(quotaBar(quota.scope === 'guest' ? '批改（游客）' : '批改（免费通道）', quota.used, quota.limit));
  }
  for (const q of billingRows || []) {
    rows.push(quotaBar(escapeHtml(serviceLabel(q.service)), q.used, q.limit));
  }
  const note = quota && quota.scope === 'guest'
    ? `<div class="muted" style="font-size:12px;margin-top:6px">游客：每天 ${quota.essay_limit} 篇 · 每篇 ${quota.draft_limit ?? 3} 稿各一次；登录后每天 ${quota.member_limit ?? 10} 次、不限篇数</div>`
    : (quota ? '<div class="muted" style="font-size:12px;margin-top:6px">免费通道按「成功批改」计次，失败不扣；付费车道与自备 Key 不计次</div>' : '');
  el.innerHTML = (rows.join('') || '<span class="muted" style="font-size:12px">暂无额度配置</span>') + note;
}

/** 渲染计费数据（余额滚动 + 额度行 + 用量表 + 数据印章）；幂等，缓存快照与复验共用 */
function renderBillingData(me, session, ageMs) {
  // 模型库单源：目录车道标签随 me() 懒加载刷新（用量/额度表直接可用）
  catalogLabels = {};
  for (const m of me.models || []) catalogLabels[m.id] = m.displayName;

  const balanceEl = document.getElementById('billing-balance');
  const quotaEl = document.getElementById('billing-quota');
  const tbody = document.getElementById('billing-usage-body');
  if (!balanceEl) return;

  rollNumber(balanceEl, me.balance / 10000, { decimals: 2 });
  renderQuotaRows(quotaEl, session?.quota, me.quota?.writing || []);

  const statusBadge = (s) => s === 'ok' ? '<span class="badge badge-completed">已计费</span>'
    : s === 'free' ? '<span class="badge badge-pending">免费额度</span>'
    : s === 'byok' ? '<span class="badge badge-new">自备 Key</span>'
    : `<span class="badge badge-failed">${escapeHtml(s)}</span>`;
  tbody.innerHTML = (me.recent_usage || []).map(u => `
    <tr>
      <td style="padding:6px 8px;border-bottom:1px solid var(--border);color:var(--text-light);white-space:nowrap">${formatBeijingTime(u.created_at)}</td>
      <td style="padding:6px 8px;border-bottom:1px solid var(--border)">${escapeHtml(serviceLabel(u.service))}</td>
      <td style="padding:6px 8px;border-bottom:1px solid var(--border);font-variant-numeric:tabular-nums">${(u.points_charged / 10000).toFixed(2)} credit</td>
      <td style="padding:6px 8px;border-bottom:1px solid var(--border)">${statusBadge(u.status)}</td>
    </tr>`).join('') || `<tr><td colspan="4" style="padding:12px 8px;color:var(--text-light)">暂无用量记录</td></tr>`;

  const stampSlot = document.getElementById('billing-stamp');
  if (stampSlot) {
    stampSlot.innerHTML = stampHtml(ageMs);
    bindStamp(stampSlot, () => initBillingSection(generation, session, { fresh: true }));
  }
}

export async function initBillingSection(gen = generation, session = null, { fresh = false } = {}) {
  const balanceEl = document.getElementById('billing-balance');
  const quotaEl = document.getElementById('billing-quota');
  if (!balanceEl) return;

  // 批改次数先渲染：它不依赖 billing，计费服务抖动时也要能看到剩余次数。
  // session 复用 requireAuth() 返回的会话（含 quota），不再单独拉 /api/auth/me；
  // 直接调用本函数的旧路径（无 session）按 null 兜底，仅少渲染额度行。
  if (gen !== generation) return;
  if (session?.quota) renderQuotaRows(quotaEl, session.quota, null);

  // 缓存优先：有 billing 快照先渲染（余额滚动到快照值），再复验
  const cached = silkGet('billing', { maxAgeMs: SILK_STALE_MS });
  let renderedFromCache = false;
  let cachedFp = null;
  if (cached && cached.data && typeof cached.data.balance === 'number') {
    renderBillingData(cached.data, session, cached.ageMs);
    cachedFp = fpData(cached.data);
    renderedFromCache = true;
    if (cached.ageMs < 5000) { bindRedeemForm(gen, session); return; }
  }

  let me = null;
  try {
    me = await api.billing.me(fresh);
  } catch (err) {
    if (gen !== generation) return;
    if (!renderedFromCache) {
      balanceEl.textContent = '—';
      if (!session?.quota) {
        // 具体原因由 toast 展示，这里只留一眼可读的状态，避免重复长文案
        quotaEl.innerHTML = '<span class="muted" style="font-size:12px">计费信息暂不可用</span>';
      }
    }
    // 已有缓存视图：静默保留（印章已标数据年龄）
  }
  if (me) {
    if (gen !== generation) return;
    // served_age_ms>0 = 这份「成功响应」来自服务端 isolate 读缓存（跨实例不共享，
    // 写后 ≤45s 内可能是写前快照）。剥离后再做指纹，避免年龄字段扰动 fp 比对；
    // 陈旧经印章如实标注，绝不无声地当作实时数据。
    const servedAgeMs = typeof me.served_age_ms === 'number' ? me.served_age_ms : 0;
    // 只要字段存在就剥离（不耦合 >0 条件）：服务端语义若变（显式下发 0）也不会漏进指纹
    const core = 'served_age_ms' in me ? { ...me, served_age_ms: undefined } : me;
    silkPut('billing', core);
    const f = fpData(core);
    if (!renderedFromCache || f !== cachedFp) {
      renderBillingData(core, session, servedAgeMs);
    } else {
      // 复验没变化：快照即最新——只更新印章（服务端缓存陈旧时如实保留标注）
      const stampSlot = document.getElementById('billing-stamp');
      if (stampSlot) {
        stampSlot.innerHTML = stampHtml(servedAgeMs);
        bindStamp(stampSlot, () => initBillingSection(generation, session, { fresh: true }));
      }
    }
  }
  bindRedeemForm(gen, session);
}

function bindRedeemForm(gen, session) {
  const form = document.getElementById('billing-redeem-form');
  if (form && !form.dataset.bound) {
    form.dataset.bound = '1';
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = document.getElementById('billing-code-input');
      const btn = document.getElementById('billing-redeem-btn');
      const code = input.value.trim();
      if (!code) { toast('请输入兑换码', 'error'); return; }
      btn.disabled = true; btn.textContent = '兑换中...';
      try {
        const res = await api.billing.redeem(code);
        if (gen !== generation) return;
        toast(`兑换成功，到账 ${(res.points / 10000).toFixed(2)} credit`, 'success');
        input.value = '';
        silkDrop('billing'); // 到账后强制取新余额，绝不能展示兑换前的快照
        // fresh=1：跳过服务端 isolate 读缓存直查 billing——跨实例不共享缓存，
        // 常规重拉可能拿到兑换前的旧余额（ageMs=0 无印章）
        await initBillingSection(gen, session, { fresh: true });
      } catch (err) {
        if (gen === generation) toast(err.message, 'error');
      } finally {
        if (gen === generation && btn.isConnected) { btn.disabled = false; btn.textContent = '兑换'; }
      }
    });
  }
  const btnReset = document.getElementById('billing-redeem-btn');
  if (btnReset) { btnReset.disabled = false; btnReset.textContent = '兑换'; }
}

// ============================================================
// AI 服务配置
// ============================================================
/** 按状态渲染配置区（幂等：缓存快照与复验共用；表单监听在 init 里只绑一次） */
function fillApiSection(status, degraded) {
  const configured = !!status.configured;

  document.getElementById('status-badge').innerHTML = degraded
    ? '<span class="badge badge-pending">状态未知</span>'
    : configured
      ? '<span class="badge badge-completed">已配置</span>'
      : '<span class="badge badge-failed">未配置（使用平台免费通道）</span>';

  const currentConfig = document.getElementById('current-config');
  if (configured) {
    const isAgnes = status.provider === 'agnes';
    currentConfig.innerHTML = `
      <div style="font-size:13px;color:var(--text-soft)">
        <div>服务商：<strong>${isAgnes ? '平台免费通道' : '自备 API Key（BYOK）'}</strong></div>
        ${isAgnes ? '' : `<div>API 地址：<code>${escapeHtml(status.api_base_url || '')}</code></div>`}
        <div>批改模型：<code>${escapeHtml(status.model_name || '')}</code></div>
        ${status.vision_model_name
          ? `<div>视觉模型：<code>${escapeHtml(status.vision_model_name)}</code>（手写识别 / 看图批改）</div>`
          : `<div>视觉模型：未单独配置（${isAgnes ? '平台免费通道原生支持图片' : '用主模型识别，需支持图片输入'}）</div>`}
      </div>
    `;
  }

  const radioAgnes = document.querySelector('#option-agnes input');
  const radioByok = document.querySelector('#option-byok input');
  (configured && status.provider === 'byok' ? radioByok : radioAgnes).checked = true;

  if (configured && status.provider === 'byok') {
    // 用户正在 BYOK 表单里打字时不覆盖字段值（复验重渲染只更新展示区，输入绝不被清掉）
    const formByokEl = document.getElementById('form-byok');
    const typing = !!(document.activeElement && formByokEl && formByokEl.contains(document.activeElement));
    if (!typing) {
      document.getElementById('api-base-url').value = status.api_base_url || '';
      document.getElementById('model-name').value = status.model_name || '';
      if (status.vision_model_name) {
        document.getElementById('vision-model-name').value = status.vision_model_name;
        document.getElementById('vision-api-base-url').value = status.vision_api_base_url || '';
      }
    }
    document.getElementById('api-key-tip').textContent = '（已配置，留空则保持不变）';
  }
}

async function initApiSection(gen = generation) {
  // 缓存优先：先按快照渲染配置区，再复验（表单监听只在本次 init 绑一次）
  const cached = silkGet('apistatus', { maxAgeMs: SILK_STALE_MS });
  let renderedFromCache = false;
  let cachedFp = null;
  let status = null;      // 最后已知状态：复验成功=新值；失败且有缓存=缓存值
  let degraded = false;
  if (cached && cached.data && typeof cached.data.configured === 'boolean') {
    status = cached.data;
    fillApiSection(cached.data, false);
    cachedFp = fpData(cached.data);
    renderedFromCache = true;
  }
  if (!renderedFromCache || (cached && cached.ageMs >= 5000)) {
    try {
      status = await api.getApiKeyStatus();
      silkPut('apistatus', status);
      if (!renderedFromCache || fpData(status) !== cachedFp) fillApiSection(status, false);
    } catch (err) {
      if (gen !== generation) return;
      // 配置状态查不到（计费服务抖动）时也要把表单渲染出来，
      // 否则整张卡变成空白，用户既看不到选项也不知道发生了什么
      degraded = true;
      if (!renderedFromCache) {
        status = { configured: false, provider: 'agnes' };
        fillApiSection(status, true);
        toast(err.message, 'error');
      }
      // 已有缓存视图：静默保留（复验失败不推翻快照）
    }
  }
  if (gen !== generation) return;
  const configured = !!(status && status.configured);

  const radioAgnes = document.querySelector('#option-agnes input');
  const radioByok = document.querySelector('#option-byok input');
  const formAgnes = document.getElementById('form-agnes');
  const formByok = document.getElementById('form-byok');

  function syncForms() {
    const agnes = radioAgnes.checked;
    formAgnes.style.display = agnes ? 'block' : 'none';
    formByok.style.display = agnes ? 'none' : 'block';
    document.getElementById('option-agnes').classList.toggle('selected', agnes);
    document.getElementById('option-byok').classList.toggle('selected', !agnes);
  }

  syncForms();
  radioAgnes.addEventListener('change', syncForms);
  radioByok.addEventListener('change', syncForms);

  formAgnes.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button[type=submit]');
    btn.disabled = true; btn.textContent = '保存中...';
    try {
        await api.saveApiKey({ provider: 'agnes' });
        if (gen !== generation) return;
        toast('已切换为平台免费通道', 'success');
        silkDrop('apistatus'); // 配置已变：重载后必须取新状态，不能吃旧快照
        scheduleReload(gen);
    } catch (err) {
      if (gen !== generation) return;
      toast(err.message, 'error');
      btn.disabled = false; btn.textContent = '使用平台免费通道';
    }
  });

  formByok.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      provider: 'byok',
      api_key: document.getElementById('api-key').value.trim() || undefined,
      api_base_url: document.getElementById('api-base-url').value.trim() || undefined,
      model_name: document.getElementById('model-name').value.trim() || undefined,
      // 三字段恒以字符串下发（'' = 显式清除；undefined 会被 JSON.stringify 丢弃、
      // billing 侧按「保留旧值」处理，表单清空输入的意图就无法触达了）
      vision_model_name: document.getElementById('vision-model-name').value.trim(),
      vision_api_base_url: document.getElementById('vision-api-base-url').value.trim(),
      vision_api_key: document.getElementById('vision-api-key').value.trim(),
    };
    if (!payload.api_key && !configured) { toast('API Key 不能为空', 'error'); return; }

    const btn = e.target.querySelector('button[type=submit]');
    btn.disabled = true; btn.textContent = '保存中...';
    try {
        await api.saveApiKey(payload);
        if (gen !== generation) return;
        toast('配置已保存', 'success');
        silkDrop('apistatus'); // 配置已变：重载后必须取新状态，不能吃旧快照
        scheduleReload(gen);
    } catch (err) {
      if (gen !== generation) return;
      toast(err.message, 'error');
      btn.disabled = false; btn.textContent = '保存';
    }
  });
}

// ============================================================
// 批改提示词模板（按模式独立：每个模式一套系统提示词，单独保存）
// ============================================================
/** { list: Map<genre, item>, current, saved } */
let promptState = null;

async function initPromptSection(gen = generation) {
  const select = document.getElementById('prompt-genre');
  const editor = document.getElementById('prompt-editor');
  const saveBtn = document.getElementById('btn-save-prompt');
  const resetBtn = document.getElementById('btn-reset-prompt');
  const dirtyBadge = document.getElementById('prompt-dirty');
  const updatedEl = document.getElementById('prompt-updated');
  const statusBadge = document.getElementById('prompt-status-badge');
  const descEl = document.getElementById('prompt-genre-desc');
  if (!select || !editor) return;

  let data;
  try {
    data = await api.getPrompts();
  } catch (err) {
    if (gen !== generation) return;
    descEl.textContent = `模板加载失败：${err.message}`;
    return;
  }
  if (gen !== generation) return;

  if (!data.prompts?.length) {
    descEl.textContent = '暂无可配置的模式';
    return;
  }

  promptState = {
    list: new Map(data.prompts.map(p => [p.genre, p])),
    current: data.prompts[0].genre,
    saved: '',
  };
  select.innerHTML = data.prompts
    .map(p => `<option value="${escapeHtml(p.genre)}">${escapeHtml(p.label)}</option>`)
    .join('');
  select.value = promptState.current;
  select.disabled = false;

  const isDirty = () => editor.value !== promptState.saved;

  const render = () => {
    const item = promptState.list.get(promptState.current);
    if (!item) return;
    promptState.saved = item.content;
    editor.value = item.content;
    editor.disabled = false;
    saveBtn.disabled = false;
    resetBtn.disabled = !item.is_custom;
    descEl.textContent = item.desc || '';
    statusBadge.innerHTML = item.is_custom
      ? '<span class="badge badge-completed">已自定义</span>'
      : '<span class="badge badge-pending">内置默认</span>';
    updatedEl.textContent = item.updated_at ? `上次保存 ${formatBeijingTime(item.updated_at)}` : '';
    dirtyBadge.hidden = true;
  };
  render();

  editor.addEventListener('input', () => { dirtyBadge.hidden = editor.value === promptState.saved; });

  // 切模式：有未保存改动先确认（各模式内容互不覆盖）
  select.addEventListener('change', () => {
    if (isDirty() && !confirm('当前模式有未保存的修改，切换模式会丢弃。继续？')) {
      select.value = promptState.current;
      return;
    }
    promptState.current = select.value;
    render();
  });

  saveBtn.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const genre = promptState.current;
    const item = promptState.list.get(genre);
    const content = editor.value.trim();
    if (!content.includes('{essay}')) {
      toast('提示词必须包含 {essay} 占位符', 'error');
      return;
    }
    btn.disabled = true; btn.textContent = '保存中...';
    try {
      const res = await api.savePrompt(genre, content);
      if (gen !== generation) return;
      if (item) {
        item.content = content;
        item.is_custom = true;
        item.updated_at = res.updated_at;
      }
      render();
      toast(`已保存「${item ? item.label : genre}」的提示词`, 'success');
    } catch (err) {
      if (gen === generation) toast(err.message, 'error');
    } finally {
      if (gen === generation && btn.isConnected) { btn.disabled = false; btn.textContent = '保存该模式'; }
    }
  });

  resetBtn.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const genre = promptState.current;
    const item = promptState.list.get(genre);
    if (!confirm(`恢复「${item ? item.label : genre}」为内置默认？其他模式的模板不受影响。`)) return;
    btn.disabled = true; btn.textContent = '恢复中...';
    try {
      await api.savePrompt(genre, '');
      if (gen !== generation) return;
      if (item) {
        item.content = item.default_content;
        item.is_custom = false;
        item.updated_at = null;
      }
      render();
      toast('已恢复内置默认', 'success');
    } catch (err) {
      if (gen === generation) toast(err.message, 'error');
    } finally {
      if (gen === generation && btn.isConnected) { btn.disabled = false; btn.textContent = '恢复默认'; }
    }
  });
}

// ============================================================
// notice.js — 公告栏（导航栏小铃铛 + 未读红点 + 弹出面板）
//
// 形态：默认只占导航栏一个小铃铛图标；有未读公告时图标右上角亮红点；点按展开
// 面板看全部公告（展开即视为已读，红点熄灭）。导航栏由 swup 持久化，本模块
// 常驻在 4 个 SPA 壳（index / essay / settings / admin）里，只在首次加载时挂载。
//
// 公告内容是前端静态数据（下方 NOTICES）：新增一条 = 往数组最前面加一个对象。
//   ⚠️ 改完必须同步 bump 各 HTML 里本文件的 `?v=`（见 CLAUDE.md「版本参数卫生」），
//   否则回访浏览器拿缓存里的旧副本，新公告要等缓存过期才出现。
// id 必须是全局唯一的新值——已读状态按 id 记在 localStorage（wa.notice.read.v1），
// 新 id 对所有老用户自动显示为未读。body 支持 **粗体** 与 ~~删除线~~ 两种标记
// （先转义再替换，不接受原始 HTML）。日后若要改成服务端下发 / 后台编辑，只需把
// NOTICES 换成接口数据，渲染与已读逻辑不变。
// ============================================================

/** 公告列表：数组顺序即展示顺序（新公告放最前） */
const NOTICES = [
  {
    id: '2026-12-05-scoring-v02',
    date: '2026-12-05',
    body: '近期评分架构更新至 v0.2.x，引入仿高考双专家评分机制，评分~~更低~~更稳定，评价更全面。',
  },
];

const READ_KEY = 'wa.notice.read.v1';

// ── 已读状态（localStorage 可能不可用：隐私模式 / 存储被禁 → 退化为仅本次会话有效）──
function readIds() {
  try {
    const v = JSON.parse(localStorage.getItem(READ_KEY));
    return Array.isArray(v) ? v.filter(x => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function saveIds(ids) {
  try {
    localStorage.setItem(READ_KEY, JSON.stringify(ids));
  } catch { /* 写不进去：红点下次进站会再亮一次，可接受 */ }
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** 公告正文：**粗体** → <strong>，~~删除线~~ → <del>（先转义，原始 HTML 不生效） */
function renderBody(text) {
  return escapeHtml(text)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>');
}

function renderList(freshIds) {
  if (!NOTICES.length) return '<div class="notice-empty">暂无公告</div>';
  const items = NOTICES.map(n => {
    const isNew = freshIds.has(n.id);
    return `<li class="notice-item${isNew ? ' is-new' : ''}">`
      + `<div class="notice-date">${escapeHtml(n.date)}</div>`
      + `<div class="notice-body">${renderBody(n.body)}</div>`
      + '</li>';
  }).join('');
  return '<div class="notice-head">公告</div>'
    + `<ul class="notice-list">${items}</ul>`;
}

// 铃铛图标（线性图标，currentColor 跟随主题色；静态常量，无用户输入）
const BELL_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"'
  + ' stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'
  + '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/>'
  + '<path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>';

function mount() {
  const right = document.querySelector('.navbar-right');
  if (!right || document.getElementById('notice-btn')) return;

  const wrap = document.createElement('div');
  wrap.className = 'notice-wrap';

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.id = 'notice-btn';
  btn.className = 'notice-btn';
  btn.setAttribute('aria-haspopup', 'dialog');
  btn.setAttribute('aria-expanded', 'false');
  btn.setAttribute('aria-controls', 'notice-panel');
  // 红点挂在图标容器上（而非按钮盒）：按钮热区在手机端会外扩到 44px，
  // 红点若按按钮盒定位会飘到离图标很远的地方
  const ico = document.createElement('span');
  ico.className = 'notice-ico';
  ico.innerHTML = BELL_SVG;   // 静态常量，无用户输入
  const dot = document.createElement('span');
  dot.className = 'notice-dot';
  dot.setAttribute('aria-hidden', 'true');
  dot.hidden = true;
  ico.appendChild(dot);
  btn.appendChild(ico);

  // 面板以导航栏为定位基准（CSS：.notice-panel { right: 24px; top: 100%+10px }），
  // 所以挂在导航栏上而不是铃铛旁边——铃铛是右区最左一项，以它为基准面板会伸出屏幕
  const nav = right.closest('.navbar') || right;
  const panel = document.createElement('div');
  panel.id = 'notice-panel';
  panel.className = 'notice-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', '公告');
  panel.tabIndex = -1;   // 展开时接焦点：读屏播报 dialog 名后即可朗读正文
  panel.hidden = true;

  wrap.appendChild(btn);
  right.prepend(wrap);   // 铃铛排在主题切换钮之前（会话态注入的余额 pill / 登录链接在其后）
  nav.appendChild(panel);

  let open = false;

  function syncDot() {
    const unread = NOTICES.some(n => !readIds().includes(n.id));
    dot.hidden = !unread;
    btn.setAttribute('aria-label', unread ? '公告（有未读）' : '公告');
  }

  function openPanel() {
    if (open) return;
    open = true;
    const read = new Set(readIds());
    const fresh = new Set(NOTICES.filter(n => !read.has(n.id)).map(n => n.id));
    panel.innerHTML = renderList(fresh);   // 本次展开里新公告带红点，关闭后不再标记
    panel.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    if (fresh.size) {
      for (const id of fresh) read.add(id);
      saveIds([...read]);   // 展开即已读：红点熄灭
    }
    syncDot();
    try { panel.focus({ preventScroll: true }); } catch { /* 老浏览器忽略 */ }
  }

  function closePanel(restoreFocus = false) {
    if (!open) return;
    open = false;
    panel.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
    if (restoreFocus) btn.focus();
  }

  btn.addEventListener('click', () => (open ? closePanel() : openPanel()));
  // 点面板外即收（捕获阶段：点击导航链接等先收再走）；键盘激活的外部点击由 click 兜底
  document.addEventListener('pointerdown', (e) => {
    if (open && !wrap.contains(e.target) && !panel.contains(e.target)) closePanel();
  }, true);
  document.addEventListener('click', (e) => {
    if (open && !wrap.contains(e.target) && !panel.contains(e.target)) closePanel();
  });
  // 键盘：Esc 关闭并把焦点还给铃铛；面板内没有可聚焦内容，Tab 在「铃铛 ↔ 面板」
  // 之间循环（焦点陷阱），焦点不会跑到面板外
  document.addEventListener('keydown', (e) => {
    if (!open || e.key !== 'Escape') return;
    e.preventDefault();
    closePanel(true);
  });
  wrap.addEventListener('keydown', (e) => {
    if (!open || e.key !== 'Tab') return;
    e.preventDefault();
    (document.activeElement === btn ? panel : btn).focus();
  });
  panel.addEventListener('keydown', (e) => {
    if (!open || e.key !== 'Tab') return;
    e.preventDefault();
    btn.focus();
  });
  // 焦点被外部脚本/辅助技术移出面板：关闭（relatedTarget 为 null 时不动）
  const onFocusOut = (e) => {
    if (open && e.relatedTarget && !wrap.contains(e.relatedTarget) && !panel.contains(e.relatedTarget)) closePanel();
  };
  wrap.addEventListener('focusout', onFocusOut);
  panel.addEventListener('focusout', onFocusOut);
  // 页面滚动即收：手机端下滑会收起导航栏，面板挂在导航栏里跟着滑走会变成
  // 「开着却看不见」；面板自身滚动（长列表）不算
  document.addEventListener('scroll', (e) => {
    if (open && !panel.contains(e.target)) closePanel();
  }, { capture: true, passive: true });
  // 前进/后退（swup 换页内容）时收起：面板内容是全局公告，与页面无关，
  // 但留着会盖住刚切过来的页面
  window.addEventListener('popstate', () => closePanel());

  syncDot();
}

mount();

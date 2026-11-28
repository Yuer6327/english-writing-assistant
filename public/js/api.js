// ============================================================
// api.js — 统一 API 客户端
// ============================================================

import { rollNumber } from './silk.js?v=20261121a';

const API_BASE = '/api';
const AUTH_BASE = 'https://auth.yuer6327.top';

/** 跳转统一认证平台（登录/注册/退出），登录后经 nx 机制跳回当前页 */
export function gotoAuth(action = 'login') {
  const next = encodeURIComponent(location.origin + location.pathname + location.search);
  location.href = `${AUTH_BASE}/${action}?next=${next}`;
}

/** 登录链接（用于游客模式下的「登录」按钮/横幅，保留当前页回跳） */
export function loginHref() {
  const next = encodeURIComponent(location.origin + location.pathname + location.search);
  return `${AUTH_BASE}/login?next=${next}`;
}

async function request(path, options = {}) {
  const resp = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    credentials: 'include',
  });

  // 401 → 跳统一认证登录（带 next 回跳）；必须中断调用方的成功路径。
  // /auth/me 是身份探测（getSession 专用）：401 交给它的分支降级为游客视图，
  // 不硬跳——否则悬停预热这类后台请求也会触发整页跳登录，超出用户预期
  if (resp.status === 401 && path !== '/auth/me') {
    const err = new Error('登录状态已失效，正在跳转登录');
    err.code = 'auth_required';
    err.status = 401;
    gotoAuth('login');
    throw err;
  }

  const contentType = resp.headers.get('content-type') || '';
  let data;
  try {
    if (!contentType.includes('application/json')) throw new Error('non-json');
    data = await resp.json();
  } catch {
    const err = new Error(resp.ok || resp.status >= 500 ? '服务超时或响应异常，请稍后重试' : `网络错误（HTTP ${resp.status}）`);
    err.code = 'invalid_response';
    err.status = resp.status;
    throw err;
  }
  if (!resp.ok) {
    // 附带后端 details（如 AI 校验失败原因），帮助用户定位问题；截断避免 toast 过长
    const detail = data.details ? `：${String(data.details).slice(0, 300)}` : '';
    const err = new Error(`${data.error || `HTTP ${resp.status}`}${detail}`);
    // 后端业务错误码（402 insufficient_balance / 409 model_disabled 等），前端据此分流
    err.code = data.code || null;
    err.status = resp.status;
    throw err;
  }
  return data;
}

// ── API 命名空间 ──
export const api = {
  // --- Auth（登录/注册/退出已上移统一认证平台）---
  me: () => request('/auth/me'),

  // --- AI 服务设置 ---
  saveApiKey: (payload) => request('/settings/api-keys', { method: 'POST', body: JSON.stringify(payload) }),
  getApiKeyStatus: () => request('/settings/api-keys/status'),

  // --- 提示词模板（按模式/题型独立）---
  getPrompts: () => request('/prompts'),
  getPrompt: (genre) => request(`/prompts/${encodeURIComponent(genre)}`),
  savePrompt: (genre, content) => request(`/prompts/${encodeURIComponent(genre)}`, { method: 'PUT', body: JSON.stringify({ content }) }),

  // --- 作文 ---
  getEssays: () => request('/essays'),
  createEssay: (payload) => request('/essays', { method: 'POST', body: JSON.stringify(payload) }),
  getEssay: (id) => request(`/essays/${id}`),
  updateEssay: (id, payload) => request(`/essays/${id}`, { method: 'PUT', body: JSON.stringify(payload) }),
  deleteEssay: (id) => request(`/essays/${id}`, { method: 'DELETE' }),

  // --- 稿件 ---
  createDraft: (essayId, payload) => request(`/essays/${essayId}/drafts`, { method: 'POST', body: JSON.stringify(payload) }),
  updateDraft: (draftId, text) => request(`/drafts/${draftId}`, { method: 'PUT', body: JSON.stringify({ text }) }),
  deleteDraft: (draftId) => request(`/drafts/${draftId}`, { method: 'DELETE' }),

  // --- 批改 / 精修 / 润色 / OCR ---
  reviewDraft: (draftId, modelId) => request(`/drafts/${draftId}/review`, {
    method: 'POST',
    body: JSON.stringify(modelId ? { model_id: modelId } : {}),
  }),

  /**
   * 批改（SSE 流式）：服务端每 10s 发心跳保活边缘连接，最终结果作为最后一个 data 事件
   * 下发（{status, body}）。onPing 在每次心跳时回调（用于展示已耗时）。
   * 非 SSE 的即时 JSON 响应（中间件 401/429 等）同样归一为 {status, body} 返回。
   */
  async reviewDraftStream(draftId, modelId, onPing) {
    const resp = await fetch(`${API_BASE}/drafts/${draftId}/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(modelId ? { model_id: modelId } : {}),
    });
    const ct = resp.headers.get('content-type') || '';
    if (!ct.includes('text/event-stream')) {
      const data = await resp.json().catch(() => ({}));
      if (resp.status === 401) { gotoAuth('login'); return new Promise(() => {}); }
      return { status: resp.status, body: data };
    }
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let final = null;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of frame.split('\n')) {
          if (line.startsWith('data: ')) {
            try { final = JSON.parse(line.slice(6)); } catch { /* 坏帧忽略 */ }
          } else if (line.startsWith(': ping') && onPing) {
            try { onPing(); } catch { /* 回调异常不阻断读取 */ }
          }
        }
      }
    }
    if (final && final.status === 401) { gotoAuth('login'); return new Promise(() => {}); }
    return final ?? { status: resp.status, body: {} };
  },
  polish: (essayId, payload) => request(`/essays/${essayId}/polish`, { method: 'POST', body: JSON.stringify(payload) }),
  ocr: (images, mode) => request('/ocr', { method: 'POST', body: JSON.stringify({ images, mode }) }),

  // --- 计费（余额 / 兑换码 / 用量）---
  // 管理代理（/api/billing/admin/*）已下线：计费管理迁统一认证后台
  // https://auth.yuer6327.top/admin（见 admin.js）。
  billing: {
    // fresh=true：服务端跳过 isolate 读缓存直查 billing（写操作后取真余额用；
    // 跨实例缓存不共享，常规读的陈旧窗口由响应里的 served_age_ms 印章如实标注）
    me: (fresh = false) => request(`/billing/me${fresh ? '?fresh=1' : ''}`),
    redeem: (code) => request('/billing/redeem', { method: 'POST', body: JSON.stringify({ code }) }),
    usage: (limit = 50) => request(`/billing/usage?limit=${limit}`),
  },

  // --- 管理后台（服务端 authMiddleware + role==='admin' 硬校验）---
  // 模型目录写操作透传 billing /internal/catalog-admin/*，actor 由服务端注入；
  // 错误码/状态（400 校验失败、409 被引用、402/503 计费不可用）由 request() 挂在 err 上
  admin: {
    overview: () => request('/admin/overview'),
    // fresh 仅用于写后的局部刷新（击穿 billing 30s 目录缓存）；普通加载走缓存
    services: (fresh = false) => request(`/admin/services${fresh ? '?fresh=1' : ''}`),
    updateService: (id, payload) => request(`/admin/services/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) }),
    createService: (payload) => request('/admin/services', { method: 'POST', body: JSON.stringify(payload) }),
    deleteService: (id) => request(`/admin/services/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    updateDefaults: (payload) => request('/admin/defaults', { method: 'PUT', body: JSON.stringify(payload) }),
    saveQuota: (quota) => request('/admin/quota', { method: 'PUT', body: JSON.stringify({ quota }) }),
    audit: (limit = 50) => request(`/admin/audit?limit=${limit}`),
  },
};

// ── Toast ──
// 成功/信息：3 秒自动消失（现状不变）。
// 报错：持久保留，需点击右上角 × 手动关闭（避免一闪而过错过失败原因）；
//      最多同时保留 3 条报错，超出移除最早的。
function dismissToast(el) {
  if (!el || el.classList.contains('toast-leaving')) return;
  el.classList.add('toast-leaving');
  const delay = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 180;
  setTimeout(() => el.remove(), delay);
}

export function toast(message, type = 'info') {
  let stack = document.getElementById('toast-stack');
  if (!stack) {
    stack = document.createElement('div');
    stack.id = 'toast-stack';
    document.body.appendChild(stack);
  }

  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.setAttribute('role', type === 'error' ? 'alert' : 'status');

  if (type === 'error') {
    el.classList.add('toast-persist');
    const text = document.createElement('span');
    text.className = 'toast-text';
    text.textContent = message;
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'toast-close';
    close.textContent = '×';
    close.setAttribute('aria-label', '关闭');
    close.addEventListener('click', () => dismissToast(el));
    el.append(text, close);

    const errors = stack.querySelectorAll('.toast-error');
    if (errors.length >= 3) errors[0].remove();
    stack.appendChild(el);
    return el;
  }

  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => dismissToast(el), 3000);
  return el;
}

// ── 会话 ──
// 会话在页面生命周期内只取一次并缓存：
//   1. 导航栏注入与页面 init 会同时要会话，缓存后只发一个请求；
//   2. 更重要——游客首次访问时若并发两个请求，服务端会各发一个新 wg cookie，
//      页面拿着 A 的会话却带着 B 的 cookie，数据就对不上了。
//   （登录/退出都会整页跳转，缓存不会过期；需要强制刷新用 getSession(true)）
let sessionCache = null;
let sessionPromise = null;
let sessionGen = 0;   // invalidateSession 递增：在途请求不得回写已作废的缓存
let sessionFetchedAt = 0;   // 最近一次会话【网络取回】时刻：primeSession 的 5s 手势新鲜窗口用

/** 会话探测（不跳转）：登录返回 logged_in:true，游客返回 logged_in:false + quota */
export function getSession(force = false) {
  if (!force && sessionCache) return Promise.resolve(sessionCache);
  if (!force && sessionPromise) return sessionPromise;
  const myGen = sessionGen;
  const p = (async () => {
    try {
      const me = await api.me();
      if (myGen === sessionGen) { sessionCache = me; sessionFetchedAt = Date.now(); }
      return me;
    } catch (err) {
      if (err.status === 401) {
        // 401 同样是一次有效身份答案（未登录/已失效），记入新鲜度窗口。
        // 注：/auth/me 挂 userMiddleware 且 fail-open，服务端恒 200——本分支当前
        // 不可达，纯纵深防御（未来若改挂 authMiddleware 自动生效）。落地值无 id：
        // silkScope(undefined) 早退、键落 'anon'——sessionStorage 本就按标签页
        // 隔离，anon 键不会跨标签页泄漏。
        if (myGen === sessionGen) { sessionCache = { logged_in: false }; sessionFetchedAt = Date.now(); }
        return { logged_in: false };
      }
      toast(`无法验证登录状态：${err.message}`, 'error');
      return null;
    } finally {
      if (myGen === sessionGen) {
        if (sessionCache) sessionPromise = null;
        // 失败（null）负缓存 5s：同一手势内悬停→按下→点击只发一次请求、弹一条
        // toast；期间 primeSession/getSession 共享本 Promise，不再作废重发
        else setTimeout(() => { if (sessionPromise === p) sessionPromise = null; }, 5_000);
      }
    }
  })();
  sessionPromise = p;
  return p;
}

/**
 * 需要登录的页面用：未登录直接跳统一认证（游客访问设置/管理页）。
 * 非强制取缓存：swup 切页启动时已 primeSession 重取（≤5s 手势新鲜窗口），
 * 整页直达时 bootstrap 的 injectNavbarSession 也已取过同一个请求——这里若用
 * force=true，每次进设置/管理页都会串行多等一个 /api/auth/me 往返，正是切页卡顿主力。
 */
export async function requireAuth() {
  const session = await getSession();
  if (!session) return null;
  if (session.logged_in) return session;
  gotoAuth('login');
  return null;
}

/**
 * 作废模块级会话缓存（primeSession 内部调用）：下一次 getSession 必发网络请求。
 * 会话 cookie 跨标签页共享，而本模块缓存只在本标签页内存里——另一标签页
 * 登出/换号后，本标签页若继续用旧缓存，silk 缓存会按旧身份键继续读写。
 * 作废后必伴一次重取（primeSession），保证 silkScope 的身份键始终与 cookie 真实身份一致。
 */
export function invalidateSession() {
  sessionGen++;
  sessionCache = null;
  sessionPromise = null;
}

/**
 * 导航手势会话预热（swup 在悬停驻留/按下/切页启动时调用）：把「会话确认」从
 * 串行挡路变并行隐形——/api/auth/me 与 HTML 拉取/退场动画并行，页面 init 的
 * getSession 拿到的已是就绪缓存或在途请求，切页不再有数据空窗。
 *   - 已有在途请求 → 直接共享（绝不并发第二个 /api/auth/me：游客并发会各拿
 *     一个新 wg cookie，页面拿 A 的会话带 B 的 cookie，数据就错位了）；
 *   - sessionCache 距【网络取回】<5s → 直接复用（手势窗口：悬停→点击实际 ≤2s，
 *     5s 足够覆盖；超过即作废重取，重取与退场动画并行不产生额外等待）；
 *   - 否则作废旧缓存并后台重取，返回该 Promise（调用方 fire-and-forget 即可）。
 * 身份安全性边界（≤5s 复用窗口 × 跨标签页换号，仅同设备物理用户可触发），三种
 * 已知表现：①短暂显示旧身份的 silk 快照；②后台复验把新 cookie 拉到的实时数据
 * 写进旧身份的 silk 键（下一次导航 >5s 时按真实身份整仓清理，自愈）；③窗口内
 * cookie 被服务端吊销时，fail-open 的数据接口返回游客数据、UI 短暂混合旧身份
 * 名与游客额度（鉴权路由则被 401 硬跳登录纠正）。客户端无法在不多打一次
 * /auth/me 的前提下检测该窗口内的 cookie 变化——这是「同一手势内至多取一次」
 * 的已知代价，三种表现均已在此明示。
 */
export function primeSession() {
  if (sessionPromise) return sessionPromise;
  if (sessionCache && Date.now() - sessionFetchedAt < 5_000) return null;
  invalidateSession();
  const p = getSession();
  if (p && typeof p.catch === 'function') p.catch(() => {});
  return p;
}

/**
 * 扣费操作成功后刷新导航栏余额 pill（批改/精修/润色结算完成后调用）。
 * 优先用批改/润色响应里 settle 回传的余额（balanceMicro，微积分）直接刷新——
 * 免掉每次扣费后整轮 /api/auth/me 重拉（2026-11-07 审查 #6）；
 * 未带余额（免费车道/旧响应）时回退 getSession(true) 全量刷新。
 * 数字变化走滚动动画（reduced-motion 直接落值）；顺带同步 sessionCache，
 * 页面后续逻辑读到的也是新余额。静默失败不打扰用户。
 */
export async function refreshBalancePill(balanceMicro) {
  const pill = document.getElementById('nav-balance-pill');
  if (!pill) return;
  const setBalance = (micro) => rollNumber(pill, micro / 10000, { decimals: 2, suffix: ' credit' });
  if (typeof balanceMicro === 'number') {
    setBalance(balanceMicro);
    if (sessionCache?.wallet) sessionCache.wallet.balance = balanceMicro;
    return;
  }
  try {
    const session = await getSession(true);
    if (typeof session?.wallet?.balance === 'number') setBalance(session.wallet.balance);
  } catch { /* 余额刷新失败不影响主流程 */ }
}

// ── HTML escape ──
// 注意短路条件：只对 null/undefined/'' 返回空串。不能用 !str——
// 数值 0 / false 是合法内容（额度 used=0、latest_score=0），吞掉会渲染出「/10 今日」缺 0
export function escapeHtml(str) {
  if (str === null || str === undefined || str === '') return '';
  // ' 也转义：属性上下文之外防未来回归（2026-11-06 审计建议）
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** 将 **粗体** 标记转为 <strong>（用于批改修改稿/精修片段渲染） */
export function renderBold(text) {
  return escapeHtml(text)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\n/g, '<br>');
}

// ── UTC 时间戳 → 北京时间（数据库 datetime('now') 存的是 UTC，前端默认按北京时区展示）──
export function formatBeijingTime(str) {
  if (!str) return '';
  const m = String(str).match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return String(str);
  const [, y, mo, d, h, mi, s] = m;
  const t = Date.UTC(+y, +mo - 1, +d, +h, +mi, +(s || 0)) + 8 * 3600 * 1000;
  const dt = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${p(dt.getUTCMonth() + 1)}-${p(dt.getUTCDate())} ${p(dt.getUTCHours())}:${p(dt.getUTCMinutes())}${s ? ':' + p(dt.getUTCSeconds()) : ''}`;
}

/** 词数（与服务端 countWords 一致：空白分词） */
export function countWords(text) {
  const t = (text || '').trim();
  if (!t) return 0;
  return t.split(/\s+/).length;
}

// ── 等第映射（25 分制；由分数推导，前端本地计算，旧批改记录同样适用）──
export function gradeFor(score) {
  if (typeof score !== 'number' || !Number.isFinite(score)) return null;
  if (score >= 20) return { grade: 'A', label: '优秀' };
  if (score >= 15) return { grade: 'B', label: '良好' };
  if (score >= 10) return { grade: 'C', label: '合格' };
  return { grade: 'D', label: '待提高' };
}

// ── 按需加载外部脚本（并发共享同一个加载 Promise）──
const scriptPromises = new Map();
/** 加载外部脚本；外部 CDN 一律带 integrity（SRI）——镜像被投毒时浏览器拒绝执行而非注入代码 */
export function loadScript(src, integrity) {
  if (scriptPromises.has(src)) return scriptPromises.get(src);
  const existing = document.querySelector(`script[src="${src}"]`);
  if (existing?.dataset.loaded === 'true') return Promise.resolve();
  const promise = new Promise((resolve, reject) => {
    const s = existing || document.createElement('script');
    s.addEventListener('load', () => { s.dataset.loaded = 'true'; resolve(); }, { once: true });
    s.addEventListener('error', () => {
      scriptPromises.delete(src);
      reject(new Error(`脚本加载失败${integrity ? '（校验不匹配或网络异常）' : ''}: ${src}`));
    }, { once: true });
    if (!existing) {
      if (integrity) {
        s.integrity = integrity;
        s.crossOrigin = 'anonymous';
      }
      s.src = src;
      s.async = true;
      document.head.appendChild(s);
    }
  });
  scriptPromises.set(src, promise);
  return promise;
}

// ── 图片压缩（拍照稿/题目图片上传通用）──
// 最长边 ≤1600px，质量逐档下调至 ≤300KB（data URL 长度），
// 兼顾手写识别清晰度与 D1 存储/请求体上限。
// 用途分档（2026-11-28 工单【C】）：opts.mime='image/webp' = 题目图（看图批改，三车道
// VLM 均支持，生产 11 张实测比 JPEG 再小 36%~48% 且笔画掩码 Dice 0.988~0.996 更保真）；
// 缺省 JPEG = 手写稿（走百度 OCR，按魔数识别格式，webp 支持不确定 → 不冒险）。
// ⚠️ canvas.toDataURL 在不支持该格式的浏览器会「静默回落 PNG」（更大）——必须探测
// 返回前缀，不是目标格式就退回 JPEG 路径。
export async function compressImageFile(file, opts = {}) {
  let mime = opts.mime === 'image/webp' ? 'image/webp' : 'image/jpeg';
  const img = await new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => { URL.revokeObjectURL(url); resolve(image); };
    image.onerror = () => { URL.revokeObjectURL(url); reject(new Error('无法读取该图片')); };
    image.src = url;
  });
  const MAX_EDGE = 1600;
  const MAX_CHARS = 300 * 1024;
  let { width, height } = img;
  if (width > MAX_EDGE || height > MAX_EDGE) {
    const scale = MAX_EDGE / Math.max(width, height);
    width = Math.round(width * scale);
    height = Math.round(height * scale);
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(img, 0, 0, width, height);
  if (mime === 'image/webp' && !canvas.toDataURL('image/webp', 0.9).startsWith('data:image/webp')) {
    mime = 'image/jpeg';   // 浏览器不支持 WebP 编码（静默回落 PNG）→ 退 JPEG
  }
  for (let q = 0.9; q >= 0.5; q -= 0.1) {
    const url = canvas.toDataURL(mime, q);
    if (url.length <= MAX_CHARS || q <= 0.5) return url;
  }
  return canvas.toDataURL(mime, 0.5);
}

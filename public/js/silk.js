// ============================================================
// silk.js — 丝滑数据层：缓存优先（SWR）+ 内容指纹 + 滚动数字 + 数据印章
// ============================================================
// 与统一认证平台同款处理逻辑：
//   1. 先显示缓存数据（用户自己的数据，sessionStorage，按会话身份隔离）；
//   2. 后台复验（revalidate）拿到新数据；
//   3. 内容指纹（FNV-1a）比对——没变化就一个字节都不动（无闪烁、无焦点丢失），
//      有变化才重渲染（滚动式更新）。
//
// 安全约定（改代码前必读）：
//   - 只缓存 GET 响应（列表/详情/状态），绝不缓存任何写操作结果；
//   - 全部走 sessionStorage（关标签页即清，不落 localStorage 长存）；
//   - 键按用户隔离（登录 id / guest:<wg>），身份切换时整仓清空——
//     换账号/登出后绝不能看到上一个身份的数据；
//   - 所有存储读写 try/catch 吞错（隐私模式配额满不影响主流程）。
// ============================================================

const PREFIX = 'wa.silk.v1.';
let currentScope = null;

function storage() {
  try { return window.sessionStorage; } catch { return null; }
}

/** 设定/校验数据归属身份。每个页面 init 在拿到 session 后调用一次。
 *  只清除「不属于当前身份」的缓存条目：
 *  - 同一身份刷新/复进：同前缀条目保留（缓存跨刷新存活，这正是丝滑的来源）；
 *  - 登出、换账号、游客轮换（id 变化）：旧身份条目整仓清空，绝不串数据。 */
export function silkScope(userId) {
  if (!userId) return;
  const s = storage();
  if (!s) return;
  if (currentScope === userId) return;
  const userPrefix = `${PREFIX}${userId}:`;
  const foreign = [];
  try {
    for (let i = 0; i < s.length; i++) {
      const k = s.key(i);
      if (k && k.startsWith(PREFIX) && !k.startsWith(userPrefix)) foreign.push(k);
    }
    for (const k of foreign) s.removeItem(k);
  } catch { /* ignore */ }
  currentScope = userId;
}

function fullKey(key) {
  return `${PREFIX}${currentScope || 'anon'}:${key}`;
}

/** 取缓存。maxAgeMs 超龄视为未命中（展示上限，防陈旧快照长期滞留）。 */
export function silkGet(key, { maxAgeMs = 10 * 60_000 } = {}) {
  const s = storage();
  if (!s) return null;
  let raw;
  try { raw = s.getItem(fullKey(key)); } catch { return null; }
  if (!raw) return null;
  let entry;
  try { entry = JSON.parse(raw); } catch {
    try { s.removeItem(fullKey(key)); } catch { /* ignore */ }
    return null;
  }
  if (!entry || typeof entry.t !== 'number' || entry.d === undefined) return null;
  const ageMs = Date.now() - entry.t;
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > maxAgeMs) return null;
  return { data: entry.d, ageMs };
}

/** 写缓存。静默失败（配额满/隐私模式）。 */
export function silkPut(key, data) {
  const s = storage();
  if (!s) return;
  try { s.setItem(fullKey(key), JSON.stringify({ t: Date.now(), d: data })); } catch { /* ignore */ }
}

/** 主动失效：写操作成功后调用（如兑换码到账、BYOK 保存），下次进页强制取新 */
export function silkDrop(key) {
  const s = storage();
  if (!s) return;
  try { s.removeItem(fullKey(key)); } catch { /* ignore */ }
}

// ── 内容指纹（与 auth 平台 util.ts 同款双轨 FNV-1a，输出 16 hex）──
export function fp(str) {
  let a = 0x811c9dc5, b = 0x01000193;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    a = Math.imul(a ^ ch, 0x01000193);
    b = Math.imul(b ^ (ch + i), 0x85ebca6b);
  }
  return ('0000000' + (a >>> 0).toString(16)).slice(-8) + ('0000000' + (b >>> 0).toString(16)).slice(-8);
}

/** 对任意可序列化数据直接取指纹 */
export function fpData(data) {
  return fp(JSON.stringify(data));
}

// ── 滚动数字：旧值 → 新值 ease-out cubic（reduced-motion 直接落值）──
export function rollNumber(el, to, { decimals = 0, suffix = '', dur = 300 } = {}) {
  if (!el) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const fmt = (v) => v.toFixed(decimals) + suffix;
  // 取消同一元素上一次未完成的滚动，避免并发两条 rAF 循环互相覆盖
  if (el._silkRaf) cancelAnimationFrame(el._silkRaf);
  el._silkRaf = 0;
  const from = parseFloat(String(el.textContent).replace(/[^\d.\-]/g, ''));
  if (!Number.isFinite(from) || from === to || reduced) { el.textContent = fmt(to); return; }
  const t0 = performance.now();
  const step = (t) => {
    const p = Math.min(1, (t - t0) / dur);
    const eased = 1 - Math.pow(1 - p, 3);
    el.textContent = fmt(from + (to - from) * eased);
    if (p < 1) el._silkRaf = requestAnimationFrame(step);
    else { el.textContent = fmt(to); el._silkRaf = 0; }
  };
  el._silkRaf = requestAnimationFrame(step);
}

// ── 数据印章：「缓存数据 · N 秒前」──
/** 渲染印章 HTML（ageMs>10s 才显示；其余时刻为占位空串）。调用后 bindStamp 绑定激活。
 *  用真 <button> 而非 span：键盘 Tab + Enter 可激活（CLAUDE.md「交互元素必须是真控件」），
 *  按钮的可访问名即印章文本，读屏直接播报数据年龄。 */
export function stampHtml(ageMs) {
  if (ageMs && ageMs > 10_000) {
    return `<button type="button" class="swr-stamp" data-swr-stamp title="当前显示的是缓存快照，点击立即刷新">缓存数据 · ${Math.round(ageMs / 1000)} 秒前</button>`;
  }
  return '';
}

/** 绑定印章点击 → 立即复验（fn 由调用方提供，通常是“强制重拉本页数据”） */
export function bindStamp(root, fn) {
  const el = root && (root.matches('[data-swr-stamp]') ? root : root.querySelector('[data-swr-stamp]'));
  if (!el || el.dataset.stampBound === '1') return;
  el.dataset.stampBound = '1';
  el.addEventListener('click', () => { try { fn(); } catch { /* ignore */ } });
}

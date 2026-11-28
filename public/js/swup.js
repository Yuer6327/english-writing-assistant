// ============================================================
// swup.js — 轻量 SPA 切页引擎（自研，零外部依赖）
// 基于 Swup 4 的设计模式，但不用 Swup 库本身（中国大陆网络 / 体积 / 可控性考虑）
//
// 实现：
//   - 拦截同源 SPA 导航链接：fetch 目标页 HTML → 交换 <main id="main"> → 目标页 init()
//   - 悬停 150ms / 键盘聚焦 / 按下即预取目标页壳，启动与回到前台后空闲预热全部
//     页面壳（htmlCache，TTL 120s、容量有界）——任意切页/前进后退零网络等待
//   - 支持 View Transitions API 的浏览器用同文档 VT 只形变 <main>
//     （#main 有 view-transition-name: main，导航栏/页脚保持静止），
//     其余浏览器退回旧的透明度过渡（page-leaving/page-entering）
//   - 导航栏 #site-nav 持久化，切页后按 URL 高亮；余额变化滚动更新
//   - 会话身份每次导航都经 primeSession 重取（悬停/按下即开始，与 HTML 拉取/
//     退场动画并行）：silk 身份键与真实 cookie 一致，且页面 init 不串行等网
//   - 离开页面的 module 若导出了 cleanup()，切换前调用，清理轮询/全局副作用
//   - 支持浏览器前进/后退（popstate）；过渡途中被 popstate 改道时放弃本次交换，
//     交给排队中的最新意图，避免 history 出现重复条目
//   - 非 SPA 页面（login/register 等，不在 SPA_PAGES）→ 完整跳转
//
// 页面约定（被 swup 管理的页面）：
//   - <body> 内直接放 <nav id="site-nav">…</nav> 和 <main id="main" data-page-module="/js/xx.js">
//   - 其余内容都在 <main> 内
//   - module 默认导出 { init, cleanup }，init 中通过 navigate() 做站内跳转
//   - api.js 的 401/硬跳转不受 swup 影响（完整页面刷新，可接受）
// ============================================================

// ── 被 swup 管理的页面集合（其余页面走完整刷新）──
// '/' 与 '/index.html' 同为作文列表页（Workers Assets 根路径即 index.html）
const SPA_PAGES = ['/', '/index.html', '/essay.html', '/settings.html', '/admin.html'];

// ── HTML 预取缓存：悬停/聚焦即拉取目标页，点击时零网络等待 ──
// 只预取 swup 会拦截的静态壳（<main> 骨架，不含任何用户数据），GET 无副作用、无 secret；
// 用户数据仍由页面模块按「缓存优先 + 复验」自管（见 silk.js）。
const htmlCache = new Map();   // fetchPath → { html, ts }
// 纯壳只在部署时变（用户数据从不来自壳，壳里只有骨架），20s→120s：
// 预热一次，两分钟内的任意切页/前进后退全部零网络命中
const HTML_TTL = 120_000;
const HTML_MAX = 12;
const htmlInflight = new Map();
const PF_DELAY = 150;
let pfTimer = null;
let pfPath = null;

function pfSlowNetwork() {
  const conn = navigator.connection;
  if (!conn) return false;
  return !!conn.saveData || /(^|\b)2g(\b|$)/i.test(conn.effectiveType || '');
}

/** 写入前先淘汰：容量有界（预取的 4 个纯壳——/ 与 /index.html 归一同键 + 实际导航过的带 query 壳都走这里） */
function htmlCacheSet(fetchPath, html) {
  if (htmlCache.size >= HTML_MAX && !htmlCache.has(fetchPath)) {
    let oldestKey = null, oldestTs = Infinity;
    for (const [k, v] of htmlCache) { if (v.ts < oldestTs) { oldestTs = v.ts; oldestKey = k; } }
    if (oldestKey) htmlCache.delete(oldestKey);
  }
  htmlCache.set(fetchPath, { html, ts: Date.now() });
}

// ── 壳的取用路径统一走无后缀形态：Workers Assets 会把 /xxx.html 307 到 /xxx，
//    而跟随重定向在部分环境（wrangler dev + localhost）会被浏览器在策略层掐断
//    （TCP 连接数为 0 的 Failed to fetch，本地实测稳定复现），生产也无谓多一跳。
//    规范化后预取与切页共用同一缓存键。只处理 swup 拦截的壳；绝不碰 /api/*。
function isShellPath(pathname) {
  if (SPA_PAGES.includes(pathname)) return true;
  // 无后缀形态（整页加载经 307 落地的 URL，如 /essay?id=N 的后退/前进）
  const np = pathname.replace(/\.html$/, '');
  return np === '/' || np === '/essay' || np === '/settings' || np === '/admin';
}

function shellFetchPath(path) {
  let full;
  try { full = new URL(path, location.href); } catch { return null; }
  if (!isShellPath(full.pathname)) return null;
  const np = full.pathname === '/index.html' ? '/' : full.pathname.replace(/\.html$/, '');
  return np + full.search;
}

function prefetchHtml(path) {
  const fetchPath = shellFetchPath(path);
  if (!fetchPath) return;
  const hit = htmlCache.get(fetchPath);
  if (hit && Date.now() - hit.ts < HTML_TTL) return;
  if (htmlInflight.has(fetchPath) || pfSlowNetwork()) return;
  // 在途登记的是 Promise 本身：切页冷路径可直接 await 同一请求，避免双发
  const p = fetch(fetchPath, { credentials: 'include', headers: { Accept: 'text/html' }, priority: 'low' })
    .then(resp => { if (!resp.ok) throw new Error(`HTTP ${resp.status}`); return resp.text(); })
    .then(text => { htmlCacheSet(fetchPath, text); })
    .catch(() => { /* 预取失败静默：点击时按常规路径拉取 */ })
    .finally(() => { htmlInflight.delete(fetchPath); });
  htmlInflight.set(fetchPath, p);
}

function schedulePrefetch(path, immediate = false) {
  if (!ready || pfSlowNetwork()) return;
  clearTimeout(pfTimer);
  pfPath = path;
  if (immediate) { prefetchHtml(path); primeSession(); return; }
  pfTimer = setTimeout(() => {
    if (pfPath === path) {
      prefetchHtml(path);
      // 会话预热与壳预取共用 150ms 驻留门禁：鼠标扫过导航栏不作废会话缓存
      primeSession();
    }
  }, PF_DELAY);
}

// ── module 加载 Promise 缓存：退场动画期间即可并行预载 ──
const moduleCache = new Map();
function preloadModule(src) {
  if (!src) return Promise.resolve(null);
  if (!moduleCache.has(src)) {
    moduleCache.set(src, import(src).catch(err => {
      moduleCache.delete(src);
      throw err;
    }));
  }
  return moduleCache.get(src);
}

// ── 当前页面状态 ──
let currentPath = shellFetchPath(location.pathname + location.search) ?? (location.pathname + location.search);
let currentCleanup = null;   // 当前页 module 导出的 cleanup()
let enteringTimer = null;    // 旧路径 page-entering 摘类定时器：连续切页时先清，防止砍断新一轮入场
let revealTimer = null;      // 入场压制窗口（#main.no-reveal）摘类定时器：重入先清
// 入场压制目标选择器：与 style.css 的 #main.no-reveal 规则保持逐字一致。
// 约定：.motion-reveal 只允许用在 #main 内（压制/豁免均按 main 作用域生效）
const REVEAL_SEL = '.motion-reveal, #main .container > .card, #session-banner > *, #wb-header > *, #wb-topic > *, #wb-draft-tabs > *, #wb-draft-panel > .card, #wb-review > *, #admin-root > *';
let navigating = false;
let pendingPath = null;      // 切页期间只保留最后一次导航意图
let ready = false;           // bootstrap 完成前，点击导航走完整刷新避免竞态

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
function waitForLeave(el, duration = 180) {
  if (reducedMotion.matches) return Promise.resolve();
  return new Promise(resolve => {
    let timer;
    const done = () => {
      clearTimeout(timer);
      el.removeEventListener('transitionend', onEnd);
      resolve();
    };
    const onEnd = e => { if (e.target === el && e.propertyName === 'opacity') done(); };
    el.addEventListener('transitionend', onEnd);
    timer = setTimeout(done, duration + 60); // CSS 未运行/后台标签页时兜底
  });
}

// ── 载入 <main> 对应的页面 module，执行 init() ──
async function loadCurrentPage(preloaded = null) {
  const main = document.getElementById('main');
  const src = main && main.dataset.pageModule;
  if (!src) return; // 非 SPA 页，无需处理
  // 记录进入 loader 时的期望路径：await 期间若发生任何切页（currentPath 变化），
  // 旧页 init 不得跑在新页 DOM 上——比较快照而非可变全局，消灭「新页已就位、比较值相等」的窄竞态
  const expectedPath = currentPath;
  const mod = await (preloaded || preloadModule(src));
  if (currentPath !== expectedPath) return;

  // cleanup 用具名导出：即使 init 仍在异步进行中（用户已切走），也能立即调用使其中止
  currentCleanup = mod.cleanup || null;
  if (mod.init) await mod.init();
}

// ── 切页：立即反馈；HTML/模块预载与视觉过渡并行，数据成功后才交换 DOM ──
// 预取命中 → 跳过网络等待直接进入过渡；支持 View Transitions 的浏览器
// 用同文档 VT 做主区域形变（导航栏/页脚保持静止），其余走旧版透明度过渡。
async function performTransition(rawToPath) {
  if (navigating) { pendingPath = rawToPath; return; }
  navigating = true;
  // 会话预热先行：/api/auth/me 与下方 HTML 拉取/退场动画并行（primeSession 有
  // 在途去重与 5s 手势新鲜窗口，悬停/按下已预热过就直接复用）。页面 init 的
  // getSession 因此不再串行等网——这是切页丝滑的关键一路。
  primeSession();
  const main = document.getElementById('main');
  const startPath = location.pathname + location.search;
  // 入场动画压制（CSS contentReveal 处有注）：换页期间内容不单独竖直浮起，
  // 由页面级推屏过渡一次性带入场——壳与内容分两波、方向各异正是「动画乱」的根源。
  // 窗口结束时先给已渲染元素打内联豁免再摘类：直接摘类会让已渲染元素动画
  // 回卷重播（闪灭重入）；之后的动态更新（批改完成/草稿切换）照常交错入场
  if (revealTimer) { clearTimeout(revealTimer); revealTimer = null; }
  main.classList.add('no-reveal');
  let toPath = null;
  let toHash = '';
  try {
    // 统一推无后缀规范 URL（/settings 而非 /settings.html）：与 Workers Assets
    // 的 307 规范形态一致——预取/切页/后退/同页判定共用一个缓存键与一种比较
    toPath = shellFetchPath(rawToPath);
    if (!toPath) throw new Error(`非壳路径：${rawToPath}`);
    const fetchPath = toPath;
    // 深链锚点（如余额 pill 的 #card-billing）不属于缓存键，单独携带：
    // 换页后滚到目标元素
    try { toHash = new URL(rawToPath, location.href).hash || ''; } catch { /* ignore */ }
    let html = null;
    const hit0 = htmlCache.get(fetchPath);
    if (hit0 && Date.now() - hit0.ts < HTML_TTL) {
      html = hit0.html;   // 保留条目：后退/前进复用，淘汰交给 TTL 与容量上限
    } else {
      main.setAttribute('aria-busy', 'true');
      main.classList.add('page-pending');
      // 按下/悬停的预取在途 → 先等同一请求完成再读缓存；仍无缓存才自己拉，
      // 自己拉也登记进 htmlInflight，与并发预取/切页去重
      const inflight = htmlInflight.get(fetchPath);
      if (inflight) await inflight;
      const hit = htmlCache.get(fetchPath);
      if (hit && Date.now() - hit.ts < HTML_TTL) {
        html = hit.html;
      } else {
        const p = fetch(fetchPath, { credentials: 'include', headers: { Accept: 'text/html' } })
          .then(resp => { if (!resp.ok) throw new Error(`HTTP ${resp.status}`); return resp.text(); })
          .then(text => { htmlCacheSet(fetchPath, text); return text; });
        htmlInflight.set(fetchPath, p);
        // finally 清理必须做：失败时被拒 Promise 滞留 map 会永久短路该路径的预取，
        // 并让后续每次切页都在 await inflight 处 reject → 整页刷新退化
        try { html = await p; } finally {
          if (htmlInflight.get(fetchPath) === p) htmlInflight.delete(fetchPath);
        }
      }
    }
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const newMain = doc.getElementById('main');
    if (!newMain) throw new Error('目标页没有 <main>');
    const modulePromise = preloadModule(newMain.dataset.pageModule);

    if (currentCleanup) {
      try { await currentCleanup(); } catch (e) { console.error('[swup] cleanup error:', e); }
    }
    currentCleanup = null;
    // 摘等待态时跳过透明度过渡：紧随其后的 VT 旧帧捕获会把过渡中间态
    // （半透明）冻进旧快照，让退场从「发灰」开始。顺手摘掉上一导航可能残留的
    // page-entering：其 fill-forwards 动画在层叠上压住 page-leaving 的 opacity:0，
    // 380ms 内连续切页会让退场动画失效
    main.style.transition = 'none';
    main.classList.remove('page-pending', 'page-entering');
    main.removeAttribute('aria-busy');
    void main.offsetWidth;
    main.style.transition = '';

    // 过渡途中被 popstate 改道（用户按了后退/前进）：放弃本次交换，
    // 交给 finally 里排队的最新意图，避免往改道后的 URL 上再 push 一条重复历史
    if (location.pathname + location.search !== startPath && pendingPath) return;

    // DOM 交换 + 路由状态：同步闭包，VT 的 updateCallback 与旧版路径共用
    const doSwap = () => {
      // 改道守卫必须设在交换本体首行：预检（下方）与 doSwap 之间还有 VT 回调/退场动画
      // 约 180-240ms 窗口，期间 popstate 改道后若无此复查会向改道后 URL 上 replaceState 污染历史
      if (location.pathname + location.search !== startPath && pendingPath) return;
      main.innerHTML = newMain.innerHTML;
      // innerHTML 不复制 <main> 自身属性
      main.dataset.pageModule = newMain.dataset.pageModule;
      const pushUrl = toPath + toHash;
      if (pushUrl !== location.pathname + location.search + location.hash) {
        // 仅 URL 形态差异（.html ↔ 无后缀：无 307 环境的 popstate 落地形态）→
        // replaceState 顶替规范形态，避免后退按钮卡在两条等价 URL 之间往复；
        // 起点 URL 已被 popstate 改动（无 pendingPath 的边缘情形）同样顶替，
        // 不再叠加一条历史；正常导航才 pushState
        const locNorm = shellFetchPath(location.pathname + location.search) ?? (location.pathname + location.search);
        if (locNorm === toPath || location.pathname + location.search !== startPath) {
          history.replaceState({ path: toPath }, '', pushUrl);
        } else {
          history.pushState({ path: toPath }, '', pushUrl);
        }
      }
      currentPath = toPath;
      document.title = doc.title;
      window.scrollTo(0, 0);
      highlightNav(toPath);
      // 键盘/读屏：切页后把焦点交回主区域，避免焦点残留在旧页已移除的元素上
      try { main.focus({ preventScroll: true }); } catch { /* 老浏览器忽略 */ }
      // 身份新鲜度由 performTransition 入口的 primeSession 保证：无缓存或超 5s
      // 手势窗口时本导航已网络重取；≤5s 复用期的身份边界见 api.js primeSession 注释。
      // 此处不再作废——页面 init 的 getSession 直接命中，silk 缓存数据可即时上屏
      // 入场、模块预载、页面数据初始化并行；不用数据等待拖住导航锁。
      // 模块加载失败（404/部署窗口/网络抖动）时 DOM 已换、URL 已就位：
      // reload 一次即完整落到新页。bootstrap 路径不 reload——持久性 404 会成刷新循环
      loadCurrentPage(modulePromise).catch(err => {
        console.error('[swup] page init failed, reload:', err);
        location.reload();
      });
      // 深链锚点滚动（余额 pill 的 #card-billing 等）：目标在静态壳内通常已就位，
      // 延迟一拍等布局稳定；元素不存在则留在顶部
      if (toHash) {
        setTimeout(() => document.getElementById(toHash.slice(1))?.scrollIntoView(), 180);
      }
      // 入场压制窗口（800ms > VT 全程 440ms）：期间渲染的内容不打动画，随揭幕
      // 一次性就位。窗口结束时给已渲染元素打内联豁免再摘类——豁免是关键一步，
      // 否则类摘除会让 animation 规则重新匹配、已渲染元素从 t=0 回卷重播。
      // 之后（用户停留期间的复验/批改完成等）插入的新元素照常交错入场
      if (revealTimer) clearTimeout(revealTimer);
      revealTimer = setTimeout(() => { revealTimer = null; settleRevealWindow(main); }, 800);
    };

    const useVT = !reducedMotion.matches && typeof document.startViewTransition === 'function';
    if (useVT) {
      // 内容入场由 #main.no-reveal 统一压制（挂载于过渡开始）：新快照拍到
      // 「内容完整可见」的页面，揭幕即全部就位。doSwap 内部抛错（如 Safari 的
      // pushState 频率配额）不能被 finished 静默吞掉：updateCallbackDone 失败
      // 即穿透到外层 catch 走完整刷新，保证 URL/状态不脱节
      const vt = document.startViewTransition(doSwap);
      await vt.updateCallbackDone;
      await vt.finished.catch(() => { /* VT 动画失败不影响已完成的 DOM 交换 */ });
    } else {
      main.classList.add('page-leaving');
      await waitForLeave(main);
      main.classList.remove('page-leaving');
      doSwap();
      main.classList.add('page-entering');
      // 入场交给 CSS 动画（page-in）：整段播完再摘类，避免「下一帧就摘类」
      // 让入场退化为瞬间弹出。句柄保存 + 重入先清：380ms 内连续切页时
      // 上一轮 timer 不得提前摘掉新一轮的类（.3s 动画被拦腰砍断会瞬间弹回）
      if (enteringTimer) clearTimeout(enteringTimer);
      enteringTimer = setTimeout(() => { main.classList.remove('page-entering'); enteringTimer = null; }, 380);
    }
  } catch (err) {
    console.error('[swup] transition failed, full reload:', err);
    location.href = rawToPath;   // toPath 可能尚未规范化成功（null），兜底必须用原始路径
  } finally {
    main.classList.remove('page-pending', 'page-leaving');
    main.removeAttribute('aria-busy');
    navigating = false;
    if (pendingPath) {
      const next = pendingPath;
      pendingPath = null;
      const nextN = shellFetchPath(next) ?? next;   // 队列里可能是原始形态，归一后再比
      if (nextN !== currentPath) performTransition(nextN);
      // 队列目标与当前页相同（放弃重导航）：也要收口压制窗口，否则 no-reveal
      // 滞留会让本页后续所有动态更新永久失去交错入场（防御性收口，见 P3-1）
      else settleRevealWindow(main);
    }
  }
}

/** 结束入场压制窗口：已渲染元素打内联豁免（防类摘除后回卷重播）→ 摘 no-reveal。
 *  供 doSwap 的 800ms 定时器与 finally 的跳过分支共用（幂等）。 */
function settleRevealWindow(main) {
  try { main.querySelectorAll(REVEAL_SEL).forEach(el => { el.style.animation = 'none'; }); } catch { /* ignore */ }
  main.classList.remove('no-reveal');
}

// ── 高亮导航栏当前项 ──
function highlightNav(path) {
  // Workers Assets 会把 /xxx.html 重定向为 /xxx，因此比较时两种形式都归一
  const norm = (p) => { const n = p.replace(/\.html$/, '') || '/'; return n === '/index' ? '/' : n; };
  const cur = norm(path.split('?')[0]);
  document.querySelectorAll('#site-nav a[data-nav]').forEach(a => {
    const href = a.getAttribute('href') || '';
    const target = norm(href);
    // 作文工作台 (/essay) 与列表页 (/) 同属"我的作文"导航
    const active = target === '/'
      ? (cur === '/' || cur === '/essay')
      : cur === target;
    a.classList.toggle('active', active);
    // 读屏软件靠 aria-current 识别"当前所在页"，单靠颜色不够
    if (active) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
}

// ── 退出登录：跳统一认证平台登出（全站会话失效），回到本站首页 ──
function setupLogout() {
  const btn = document.getElementById('logout-btn');
  if (!btn) return;
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    location.href = 'https://auth.yuer6327.top/logout?next=' + encodeURIComponent(location.origin + '/');
  });
}

// ── 拦截站内导航链接 ──
function shouldIntercept(href) {
  // 页内锚点 / 外链 / 协议链接不拦截
  if (!href || href.startsWith('#') || href.startsWith('http:') || href.startsWith('https:') || href.startsWith('//')) return false;
  const target = shellFetchPath(href);   // 非壳（含 /api/*、解析失败）一律不拦
  if (!target) return false;
  // 同一壳的两种 URL 形态（/essay.html?id=N ↔ /essay?id=N）互点不切换：
  // 归一化比较，避免无谓重渲染 + URL 形态翻转（翻转会让下次刷新多一跳 307）
  return target !== shellFetchPath(currentPath);
}

document.addEventListener('click', async (e) => {
  if (!ready || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const anchor = e.target.closest('a[href]');
  if (!anchor) return;
  const href = anchor.getAttribute('href');
  // 纯页内锚点 / 空 href：浏览器默认行为（skip-link 的跳转与焦点转移必须保留）
  if (!href || href.startsWith('#')) return;
  let full;
  try { full = new URL(href, location.href); } catch { return; }
  // 跨源绝对链接 / 新标签意图：绝不劫持（页脚外链、auth 后台链接的 pathname
  // 可能恰好落在壳集合里，只看 pathname 会把外站点击变成本地切页或杀掉链接）
  if (full.origin !== location.origin || anchor.target === '_blank') return;
  const target = shellFetchPath(href);
  if (!target) return;   // 非壳链接：交给浏览器默认行为
  if (target === shellFetchPath(currentPath)) {
    // 同一壳（含两种 URL 形态）：原地不动，绝不整页重载；带锚点则就地滚动
    e.preventDefault();
    if (full.hash) document.getElementById(full.hash.slice(1))?.scrollIntoView();
    return;
  }
  e.preventDefault(); // 即使正在切页，也不能退化成不可控的整页跳转
  await performTransition(href);
});

// ── 悬停/聚焦预取：指针停 150ms 或键盘聚焦到 SPA 链接 → 预拉目标页壳 ──
// 触屏（无 hover 能力）不预取，避免预取预算被误触消耗
document.addEventListener('pointerover', (e) => {
  if (!matchMedia('(hover: hover)').matches) return;
  const anchor = e.target.closest && e.target.closest('a[href]');
  if (!anchor || !shouldIntercept(anchor.getAttribute('href'))) { clearTimeout(pfTimer); pfPath = null; return; }
  schedulePrefetch(anchor.getAttribute('href')); // 驻留 150ms 后预取壳 + 预热会话
});
document.addEventListener('pointerout', (e) => {
  if (!matchMedia('(hover: hover)').matches) return;
  const anchor = e.target.closest && e.target.closest('a[href]');
  if (anchor) { clearTimeout(pfTimer); pfPath = null; }
});
document.addEventListener('focusin', (e) => {
  const anchor = e.target.closest && e.target.closest('a[href]');
  if (!anchor || !shouldIntercept(anchor.getAttribute('href'))) return;
  schedulePrefetch(anchor.getAttribute('href'), true); // 键盘导航无悬停延迟
});

// ── 按下即预取：触屏没有 hover，press→click 之间约 80-150ms 是仅有的预热窗口；
//    鼠标场景与悬停预取重复，但都被 TTL/在途去重挡住，无额外成本 ──
document.addEventListener('pointerdown', (e) => {
  if (!ready || e.button !== 0) return;
  const anchor = e.target.closest && e.target.closest('a[href]');
  if (!anchor) return;
  const href = anchor.getAttribute('href');
  if (!shouldIntercept(href)) return;
  prefetchHtml(href);
  primeSession();
});

// ── 空闲预热：启动/回到前台后把其余 SPA 页面壳一次拉齐（4 个纯壳共几 KB），
//    之后任意切页与前进/后退全部零网络等待；TTL 内重复调用自动跳过 ──
function warmAllShells() {
  if (!ready || pfSlowNetwork()) return;
  // 全部预热（含当前页壳——文档加载不走 swup，htmlCache 里没有它，
  // 不补上的话返回首页仍是冷缓存）；TTL/在途去重保证重复调用零成本
  for (const p of SPA_PAGES) prefetchHtml(p);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) warmAllShells(); });

// 供各页面 module 调用的导航（页面内生成的跳转，如"创建成功 → 阅读页"）
function navigate(path) {
  if (!ready) { location.href = path; return; }
  if (shouldIntercept(path)) performTransition(path);
  else location.href = path;
}
window.swupNavigate = navigate;

// ── 浏览器前进/后退 ──
window.addEventListener('popstate', async () => {
  if (!ready) { location.href = location.pathname + location.search; return; }
  const toPath = location.pathname + location.search;
  if (toPath === currentPath && !navigating) return;
  // 目标页不是壳（含无后缀形态，如整页加载落在 /essay?id=N 后按后退）→ 交由浏览器完整加载
  if (!isShellPath(location.pathname)) { location.href = toPath; return; }
  await performTransition(toPath); // 切页期间保留最新前进/后退意图，避免 URL 与内容脱节
});

// ── 初始化 ──
import { getSession, loginHref, primeSession } from './api.js?v=20261127a';
import { rollNumber } from './silk.js?v=20261121a';

// ── 导航栏会话态（navbar 持久化，查重防重复追加；本模块全站常驻）──
//   登录：余额 pill + 管理链接（admin）
//   游客：隐藏「设置/退出」，露出「登录」
const PILL_ID = 'nav-balance-pill';
const ADMIN_LINK_ID = 'nav-admin-link';
const LOGIN_LINK_ID = 'nav-login-link';

async function injectNavbarSession() {
  const right = document.querySelector('.navbar-right');
  if (!right) return;
  const session = await getSession();
  if (!session) return;

  const settingsLink = right.querySelector('a[href="/settings.html"]');
  const logoutLink = document.getElementById('logout-btn');

  if (!session.logged_in) {
    if (settingsLink) settingsLink.style.display = 'none';
    if (logoutLink) logoutLink.style.display = 'none';
    if (!document.getElementById(LOGIN_LINK_ID)) {
      const a = document.createElement('a');
      a.id = LOGIN_LINK_ID;
      a.href = loginHref();
      a.textContent = '登录';
      a.style.fontWeight = '600';
      a.setAttribute('rel', 'nofollow');
      right.appendChild(a);
    }
    return;
  }

  if (settingsLink) settingsLink.style.display = '';
  if (logoutLink) logoutLink.style.display = '';

  if (typeof session.wallet?.balance === 'number') {
    const balance = session.wallet.balance / 10000;
    let pill = document.getElementById(PILL_ID);
    if (!pill) {
      pill = document.createElement('a');
      pill.id = PILL_ID;
      pill.className = 'badge badge-completed';
      pill.href = '/settings.html#card-billing';
      pill.style.cssText = 'font-variant-numeric:tabular-nums;text-decoration:none';
      pill.dataset.v = String(balance);
      pill.textContent = `${balance.toFixed(2)} credit`;
      right.insertBefore(pill, settingsLink || right.lastElementChild);
    } else if (pill.dataset.v !== String(balance)) {
      // 余额变化 → 滚动式更新（reduced-motion 由 rollNumber 内直接落值）
      pill.dataset.v = String(balance);
      rollNumber(pill, balance, { decimals: 2, suffix: ' credit' });
    }
  }
  if (session.role === 'admin' && !document.getElementById(ADMIN_LINK_ID)) {
    const a = document.createElement('a');
    a.id = ADMIN_LINK_ID;
    a.href = '/admin.html';
    a.setAttribute('data-nav', '');
    a.textContent = '管理';
    right.insertBefore(a, settingsLink);
  }
}

(async function bootstrap() {
  // 会话与页面数据并行：导航栏的登录态/余额不必等作文列表加载完
  // （getSession 有缓存，和页面 init 复用同一个请求）
  injectNavbarSession();
  try {
    await loadCurrentPage();
  } catch (err) {
    console.error('[swup] init failed:', err);
  }
  highlightNav(currentPath);
  setupLogout();
  ready = true;
  // 空闲预热全部页面壳：主线程闲下来再拉，不与首屏数据抢带宽
  if ('requestIdleCallback' in window) requestIdleCallback(warmAllShells, { timeout: 4000 });
  else setTimeout(warmAllShells, 2500);
})();

// ============================================================
// mobile.js — 手机端增强层（2026-11-29）
// 触屏设备才激活交互；桌面只跑零副作用的滚动控制器与 PWA 捕获（不渲染任何 UI、
// 不加任何类），电脑端零影响。全部配合 public/css/mobile.css 工作
// （本文件只切 class/CSS 变量，动画与布局都在 CSS）。
// 职责：
//   1. html.is-touch 触屏标记
//   2. 滚动收缩控制器：下滑收起导航栏+收缩操作胶囊，上滑回弹（iOS 26 Safari
//      网址栏行为）；rAF 节流 passive 监听，只切 html class，动画交 CSS。
//      不设触屏门：类名 >640px 无 CSS 消费，桌面宽窗零影响，≤640 窄窗形态完整
//   3. iOS 键盘适配：visualViewport → html.kb-open/kb-open-soft + --kb-offset
//      （竖屏全量避让：弹窗上移+收缩；横屏/键盘占比过高只收导航）
//   4. 首页新建表单渐进披露（原生 details 包裹，仅触屏且 ≤640px）
//   5. PWA 安装引导：Android/桌面 Chrome beforeinstallprompt → 页脚入口
//      （仅触屏显示）；iOS 无该事件 → 首页一次性「添加到主屏幕」提示
// ============================================================

const isTouch = matchMedia('(hover: none) and (pointer: coarse)');

// ── 1. 触屏标记（调试/真机排查用：mobile.css 的生效门是 media query，不消费此类）──
if (isTouch.matches) document.documentElement.classList.add('is-touch');

// ── 2. 滚动收缩控制器 ──
// 阈值 10px 滞回（apple-design §10：约 10px 防抖再承诺方向）；y<40 视为页顶常开。
// transform/opacity 由 CSS 过渡完成；reduced-motion 被 style.css 全局降级块压成瞬时。
// 弹窗内滚动（.modal-body overflow）不改变 window.scrollY → 恒等 delta，不会误收。
// swup 切页 doSwap 的 scrollTo(0,0) 落在 y<40 → 强制展开，不会造成切页误收缩。
{
  const COLLAPSE_DELTA = 10;
  const TOP_EXPAND = 40;
  let lastY = window.scrollY;
  let ticking = false;
  const onScroll = () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      ticking = false;
      const y = window.scrollY;
      const root = document.documentElement;
      if (y < TOP_EXPAND) {
        root.classList.remove('nav-collapsed', 'nav-scrolled');
      } else {
        root.classList.add('nav-scrolled');
        if (y - lastY > COLLAPSE_DELTA) root.classList.add('nav-collapsed');
        else if (lastY - y > COLLAPSE_DELTA) root.classList.remove('nav-collapsed');
      }
      lastY = y;
    });
  };
  // capture：任何滚动容器（body 即滚动容器）都进同一控制器
  document.addEventListener('scroll', onScroll, { passive: true, capture: true });
  onScroll();   // 刷新落在页中时同步初始态
}

// ── 3. iOS 键盘适配 ──
// iOS 弹键盘不缩小 layout viewport（fixed/居中层会被键盘盖住下半部）。监听
// visualViewport：键盘高度 = innerHeight - vv.height，>150px 才认定（避免旋转/
// 工具栏折叠误触）。写入 --kb-offset 供 mobile.css 让弹窗整体上移+收缩高度；
// 顺带收起导航栏。桌面鼠标环境无键盘 → 不命中。
if (isTouch.matches && window.visualViewport) {
  const vv = window.visualViewport;
  const root = document.documentElement;
  const apply = () => {
    const clear = () => {
      root.style.removeProperty('--kb-offset');
      root.classList.remove('kb-open', 'kb-open-soft');
    };
    // iOS 捏合缩放只缩小 visual viewport（scale>1），innerHeight 不变——差值会超过
    // 阈值被误判成键盘（审计 P1-1）：缩放期间直接清态，不做键盘推断
    if (vv.scale > 1.01) { clear(); return; }
    const kb = Math.round(window.innerHeight - vv.height);
    if (kb <= 150) { clear(); return; }
    // 软档（只收导航、不缩弹窗几何）：横屏一律走软档——键盘动辄占屏 40%+，
    // 完整避让会把弹窗压成一条缝（standalone 全高下同样如此，审计 R3-P3-3）；
    // 竖屏键盘占屏 ≥55% 时同理。软档下弹窗自身滚动 + iOS 视口平移兜底
    const landscape = matchMedia('(orientation: landscape)').matches;
    if (landscape || kb >= window.innerHeight * 0.55) {
      root.style.removeProperty('--kb-offset');
      root.classList.remove('kb-open');
      root.classList.add('kb-open-soft');
      return;
    }
    root.style.setProperty('--kb-offset', `${kb}px`);
    root.classList.add('kb-open');
    root.classList.remove('kb-open-soft');
  };
  vv.addEventListener('resize', apply);
  vv.addEventListener('scroll', apply);   // 键盘/缩放平移同样重估（有 scale 守卫）
  // 极个别 WebKit 收键盘时 resize 事件丢失会滞留 kb-open（审计 P2-1）→
  // 失焦后延时复查兜底（状态每次全量重算，幂等）
  document.addEventListener('focusout', () => setTimeout(apply, 250));
  apply();
}

// ── 4. 首页新建表单渐进披露 ──
// 触屏且 ≤640px：把 #create-essay-form 包进原生 <details>（零 JS 依赖展开）。
// 卡片标题 h3 原样移进 <summary>——读屏按标题跳转不丢区块，也不产生双标题。
// 桌面 DOM 完全不动。swup 切页会换掉 #main 内容 → MutationObserver 在表单
// 重新出现时补折叠（有 .mobile-fold 守卫，不会重复包/自触发循环）。
if (isTouch.matches) {
  // 与 mobile.css A1 段同款复合条件：横屏 iPhone（高 ≤500）保持折叠，
  // 旋转中输入不丢焦点（纯宽度门会在旋转时反向展开表单）
  const mq = matchMedia('(max-width: 640px), (max-height: 500px) and (hover: none) and (pointer: coarse)');

  const foldForm = () => {
    const form = document.getElementById('create-essay-form');
    if (!form) return;
    if (form.closest('.mobile-fold')) return;   // 已折叠（防重复包/自触发循环）
    const fold = document.createElement('details');
    fold.className = 'mobile-fold';
    const summary = document.createElement('summary');
    const h3 = form.closest('.card')?.querySelector(':scope > h3');
    let savedMargin = '';
    if (h3) {
      // 原标题移入 summary（真实 heading）；h3 带内联 margin-bottom（index.html），
      // 折叠态由 summary 的 padding 控制间距——先存后清，展开时原样还原
      savedMargin = h3.style.marginBottom || '';
      h3.style.marginBottom = '';
      summary.appendChild(h3);
    } else {
      summary.textContent = '写一篇新作文';
    }
    form.parentNode.insertBefore(fold, form);
    fold.append(summary, form);
    fold.dataset.savedMargin = savedMargin;
  };
  const unfoldForm = () => {
    const form = document.getElementById('create-essay-form');
    if (form && form.parentElement && form.parentElement.classList.contains('mobile-fold')) {
      const foldEl = form.parentElement;
      const summary = foldEl.querySelector('summary');
      const h3 = summary?.querySelector('h3');
      if (h3) {
        h3.style.marginBottom = foldEl.dataset.savedMargin || '';   // 内联样式原样还原
        form.closest('.card')?.prepend(h3);                          // 标题放回卡首
      }
      foldEl.replaceWith(form);
    }
  };
  const applyFold = () => { mq.matches ? foldForm() : unfoldForm(); };

  applyFold();
  if (mq.addEventListener) mq.addEventListener('change', applyFold);
  // swup 切页返回首页后表单是新的（未折叠）→ 出现即补折
  const mo = new MutationObserver(() => { if (mq.matches) foldForm(); });
  mo.observe(document.body, { childList: true, subtree: true });
}

// ── 5. PWA 安装引导 ──
const isStandalone =
  matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
let deferredInstallPrompt = null;

function showInstallEntry() {
  if (!isTouch.matches) return;   // 桌面绝不显示安装 UI
  const footer = document.querySelector('.site-footer');
  if (!footer || document.getElementById('pwa-install-entry')) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.id = 'pwa-install-entry';
  btn.className = 'install-entry';
  const emoji = document.createElement('span');
  emoji.setAttribute('aria-hidden', 'true');   // 📲 不进读屏（HIG：装饰性 emoji 不播报）
  emoji.textContent = '📲';
  btn.append(emoji, '安装到主屏幕');
  btn.addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    const promptEvent = deferredInstallPrompt;
    deferredInstallPrompt = null;   // prompt() 每个事件实例只能调用一次（审计 R3-P2-1）
    try {
      promptEvent.prompt();
      try { await promptEvent.userChoice; } catch { /* 选择结果失效：静默 */ }
    } catch { /* 事件失效/非手势上下文：静默 */ }
    finally {
      // 无论安装/取消都收掉入口：事件已消耗，保留只会变成点了没反应的死键；
      // 取消后可经浏览器菜单「安装应用」或下次访问重新唤起
      btn.remove();
    }
  });
  footer.appendChild(btn);
}

// Android / 桌面 Chrome：安装事件被浏览器在时机成熟时派发；触屏设备拦下换成
// 自己的页脚入口。桌面 Chrome 不拦截（电脑端零影响——原生迷你安装条照常出现）。
if (!isStandalone) {
  window.addEventListener('beforeinstallprompt', (e) => {
    if (!isTouch.matches) return;   // 桌面：不 preventDefault，交给浏览器原生 UI
    e.preventDefault();
    deferredInstallPrompt = e;
    showInstallEntry();
  });
  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    document.getElementById('pwa-install-entry')?.remove();
  });
}

// iOS：无 beforeinstallprompt。首页玻璃胶囊提示「分享 → 添加到主屏幕」；
// 手动关闭后不再打扰；自动消失不计数但最多出现 3 次（慢读者重访不至于反复被弹）。
// 微信内置浏览器分享面板没有「添加到主屏幕」→ 明确排除，不给不可执行的指引（R2-P1-1）。
// 注：iPadOS 13+ 伪装 Mac UA 不命中 → iPad 不出提示（只损失提示，无误报，可接受）。
if (!isStandalone && isTouch.matches && /iphone|ipad|ipod/i.test(navigator.userAgent)
    && !/micromessenger|wechatdevtools/i.test(navigator.userAgent)
    && !localStorage.getItem('pwa-ios-hint-dismissed')
    && (+(localStorage.getItem('pwa-ios-hint-count') || 0) < 3)
    && /^\/(index\.html)?$/.test(location.pathname)) {
  setTimeout(() => {
    // 900ms 内用户可能已经 swup 切页（pathname 变了）或已安装（极边缘）→ 复查
    if (isStandalone || !/^\/(index\.html)?$/.test(location.pathname)) return;
    localStorage.setItem('pwa-ios-hint-count', String(+(localStorage.getItem('pwa-ios-hint-count') || 0) + 1));
    const hint = document.createElement('div');
    hint.className = 'pwa-ios-hint';
    const text = document.createElement('span');
    text.setAttribute('role', 'status');   // live region 只包文案（close 按钮不被卷入播报）
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'pwa-hint-close';
    close.textContent = '×';
    close.setAttribute('aria-label', '不再提示');
    const dismiss = () => {
      localStorage.setItem('pwa-ios-hint-dismissed', '1');
      cleanup();
    };
    close.addEventListener('click', dismiss);
    // Web Share API（参考 fuwari-cf ShareButton）：点按钮直接拉起系统共享面板，
    // 面板里选「添加到主屏幕」即可——省掉「找共享按钮 → 查看更多」的摸索。
    // 需用户手势内调用（此处即 click）；iOS Safari 12.2+ 支持；不可用时回落纯文案指引
    const canSystemShare = typeof navigator.share === 'function'
      && (!navigator.canShare || navigator.canShare({
        title: '小C-英语写作助手',
        url: location.origin + '/',
      }));
    if (canSystemShare) {
      text.innerHTML = '把小C装到主屏幕，像 App 一样用：在共享面板里选「添加到主屏幕」';
      const action = document.createElement('button');
      action.type = 'button';
      action.className = 'pwa-hint-action';
      const emoji = document.createElement('span');
      emoji.setAttribute('aria-hidden', 'true');
      emoji.textContent = '📲';
      action.append(emoji, '添加到主屏幕');
      action.addEventListener('click', async () => {
        try {
          await navigator.share({
            title: '小C-英语写作助手',
            text: '把小C装到主屏幕，像 App 一样用',
            url: location.origin + '/',
          });
          // 面板完成（无论是否真的添加）→ 提示已尽责，落盘关闭
          localStorage.setItem('pwa-ios-hint-dismissed', '1');
          cleanup();
        } catch (err) {
          // AbortError = 用户取消面板：横幅保留；其他失败（环境异常）：同样保留走手动路径
        }
      });
      hint.append(text, action, close);
    } else {
      // 无系统共享 API 的环境：纯文案指引（真机流程：共享 → 查看更多 → 添加到主屏幕）
      text.innerHTML = '像 App 一样用小C：点 <b>共享</b> → <b>查看更多</b> → <b>添加到主屏幕</b>';
      hint.append(text, close);
    }
    // 生命周期收尾：提示挂 body（fixed），swup 切页不会摘它——切到工作台会盖住
    // 会话横幅/登录 CTA（审计 R3-P2-1），开始滚动也会长期遮挡正文条带，
    // 因此「切页即收、滚动即收」；25s 兜底自动收起
    const navMo = new MutationObserver(() => {
      if (!/^\/(index\.html)?$/.test(location.pathname)) cleanup();
    });
    let scrollCleanupDone = false;
    const onScrollAway = () => {
      if (window.scrollY > 40) cleanup();
    };
    let autoTimer = null;
    function cleanup() {
      if (!hint.isConnected) return;
      hint.remove();
      navMo.disconnect();
      if (!scrollCleanupDone) {
        document.removeEventListener('scroll', onScrollAway, { capture: true });
        scrollCleanupDone = true;
      }
      clearTimeout(autoTimer);
    }
    navMo.observe(document.getElementById('main') || document.body, { attributes: true, attributeFilter: ['data-page-module'] });
    document.addEventListener('scroll', onScrollAway, { passive: true, capture: true });
    document.body.appendChild(hint);
    autoTimer = setTimeout(cleanup, 25000);   // 读文案→分享→找条目的动作链需要时间
  }, 900);
}

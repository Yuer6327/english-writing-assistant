// ============================================================
// admin.js — 管理后台（模型与车道 / 免费额度 / 本账号用量 / 审计日志）
// swup 管理：导出 init/cleanup。所有异步续段用 generation 守卫：
// 切页后旧请求的回写/提示必须全部丢弃。
//
// 数据来源：
//   · /api/admin/overview  一次拿全（quota + 目录 services + defaults + 标签组 groups）
//   · /api/admin/services  目录写操作后的局部刷新（透传 billing fresh=1）
//   · /api/admin/quota     免费额度保存（次数归本仓，标签组档位随请求下发）
//   · /api/billing/usage   本账号用量（只读）
// 地址契约见 docs/ADMIN-CONFIG.md §3.2 / §4.4 / §5.1。
// ============================================================

import { api, toast, requireAuth, escapeHtml, formatBeijingTime } from './api.js?v=20261128b';

let generation = 0;

// 初始快照：overview 一次拿全；服务目录写操作后只重拉 services() 局部刷新
let svcState = { services: [], defaults: {}, groups: [], catalogError: null };
let quotaCfg = null;

// UI 侧钳制上限：服务端 config-store 的 MAX_LIMIT = 200（超出会静默回落默认值，
// 所以前端必须同口径钳死）；token / 毫秒类数值用宽松上限。
const MAX_QUOTA = 200;
const MAX_NUM = 1_000_000;

const ACTION_LABELS = {
  'quota.update': '额度更新',
  'service.update': '更新服务',
  'service.create': '新增服务',
  'service.delete': '删除服务',
  'defaults.update': '默认项更新',
  'service.reset': '还原默认',
};

export function cleanup() {
  generation++;
  // 重置模块状态：下次 init 重新拉取；退场窗口里的陈旧数据不再参与渲染
  svcState = { services: [], defaults: {}, groups: [], catalogError: null };
  quotaCfg = null;
}

// ── 通用小工具 ──

function clampNumber(value, min, max, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** 空串 → undefined（JSON.stringify 会丢弃，让服务端按「不修改」处理） */
function optionalNumber(value, min, max) {
  const raw = String(value ?? '').trim();
  if (raw === '') return undefined;
  return clampNumber(raw, min, max);
}

function bySort(a, b) {
  return (a.sortOrder ?? 1000) - (b.sortOrder ?? 1000);
}

function tierBadge(tier) {
  if (tier === 'free') return '<span class="badge badge-completed">免费</span>';
  if (tier === 'free-quota') return '<span class="badge badge-pending">免费额度</span>';
  if (tier === 'paid') return '<span class="badge badge-new">付费</span>';
  return `<span class="badge">${escapeHtml(tier || '未知')}</span>`;
}

/** 行内档位选择：paid 始终可选（价格三个输入框就在同一行，保存时校验完整性）；
 *  allowPaid=false 仅保留给「没有价格输入框」的调用场景。 */
function tierOptions(tier, allowPaid = true) {
  return [['free', '免费'], ['free-quota', '免费额度'], ['paid', '付费']]
    .map(([v, label]) => {
      const disallowed = v === 'paid' && !allowPaid;
      return `<option value="${v}"${v === tier ? ' selected' : ''}${disallowed ? ' disabled' : ''}>${label}${disallowed ? '（需先有价格）' : ''}</option>`;
    })
    .join('');
}

/**
 * 按钮忙碌态 + 统一错误提示。busyText 为 null 时只禁用不改字（↑/↓ 这类图标按钮）。
 * 失败提示也受 generation 守卫——切页后不得再弹 toast。
 */
async function withBusy(gen, btn, busyText, fn) {
  const original = btn.textContent;
  btn.disabled = true;
  if (busyText) btn.textContent = busyText;
  try {
    await fn();
  } catch (err) {
    if (gen === generation) toast(err.message, 'error');
  } finally {
    if (gen === generation && btn.isConnected) {
      btn.disabled = false;
      if (busyText) btn.textContent = original;
    }
  }
}

// ============================================================
// 入口
// ============================================================

export async function init() {
  const gen = ++generation;
  const user = await requireAuth();
  if (!user || gen !== generation) return;

  const root = document.getElementById('admin-root');
  if (!root) return;

  if (user.role !== 'admin') {
    root.innerHTML = `
      <div class="card" style="text-align:center;padding:40px">
        <div style="font-size:36px;margin-bottom:12px">🔒</div>
        <div style="font-weight:600;margin-bottom:6px">无权限</div>
        <div style="font-size:13px;color:var(--text-soft)">本页面仅管理员可见。<a href="/">返回首页</a></div>
      </div>`;
    return;
  }

  root.innerHTML = shellHtml();
  // 监听一次性绑在壳上（表格/额度区只替换 innerHTML，壳节点不重建）
  bindServiceTable(gen, root);
  bindCreateForm(gen, root);
  bindUsageCard(gen, root);
  bindAuditCard(gen, root);

  try {
    const data = await api.admin.overview();
    if (gen !== generation) return;
    svcState = {
      services: Array.isArray(data.services) ? data.services : [],
      defaults: data.defaults || {},
      groups: Array.isArray(data.groups) ? data.groups : [],
      // billing 目录不可用时后端仍返回 200（额度可用），错误单独下发——必须如实展示
      catalogError: data.catalog_error || null,
    };
    quotaCfg = data.quota || null;
    renderServices(root);
    renderQuota(gen, root);
  } catch (err) {
    if (gen !== generation) return;
    const serviceStatus = root.querySelector('#service-status');
    const quotaStatus = root.querySelector('#quota-status');
    if (serviceStatus) serviceStatus.innerHTML = '<span class="badge badge-failed">加载失败</span>';
    if (quotaStatus) quotaStatus.innerHTML = '<span class="badge badge-failed">加载失败</span>';
    const servicesBody = root.querySelector('#services-body');
    if (servicesBody) servicesBody.innerHTML = `<tr><td colspan="8" style="padding:12px 8px;color:var(--text-light)">${escapeHtml(err.message)}</td></tr>`;
    const quotaBody = root.querySelector('#quota-body');
    if (quotaBody) quotaBody.innerHTML = `<div class="muted" style="font-size:13px">${escapeHtml(err.message)}</div>`;
    toast(err.message, 'error');
  }
}

// ============================================================
// 壳（四张卡）
// ============================================================

function shellHtml() {
  return `
    <!-- 1. 模型与车道 -->
    <div class="card" style="margin-bottom:20px">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:10px">
        <h3 style="margin:0">模型与车道</h3>
        <span id="service-status"><span class="spinner"></span></span>
      </div>
      <div class="chip-row" id="service-chips" style="margin-bottom:12px"></div>
      <div class="muted" style="font-size:11.5px;margin-bottom:8px">保存后本实例立即生效，其它实例最坏约 5 分钟（目录缓存）</div>
      <div style="overflow-x:auto">
        <table aria-label="模型与车道列表" style="width:100%;border-collapse:collapse;font-size:12px">
          <thead>
            <tr style="color:var(--text-light);text-align:left">
              <th scope="col" style="padding:4px 8px">显示名</th>
              <th scope="col" style="padding:4px 8px">车道</th>
              <th scope="col" style="padding:4px 8px">服务商</th>
              <th scope="col" style="padding:4px 8px">档位</th>
              <th scope="col" style="padding:4px 8px">启用</th>
              <th scope="col" style="padding:4px 8px">游客可用</th>
              <th scope="col" style="padding:4px 8px">密钥</th>
              <th scope="col" style="padding:4px 8px">操作</th>
            </tr>
          </thead>
          <tbody id="services-body">
            <tr><td colspan="8" style="padding:12px 8px"><span class="spinner"></span> 加载中...</td></tr>
          </tbody>
        </table>
      </div>
      ${createFormHtml()}
    </div>

    <!-- 2. 免费额度 -->
    <div class="card" style="margin-bottom:20px">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:12px">
        <h3 style="margin:0">免费额度</h3>
        <span id="quota-status"><span class="spinner"></span></span>
      </div>
      <div id="quota-body"><div class="muted" style="font-size:13px"><span class="spinner"></span> 加载中...</div></div>
    </div>

    <!-- 3. 本账号用量（只读） -->
    <div class="card" style="margin-bottom:20px">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:12px">
        <h3 style="margin:0">本账号用量（只读）</h3>
        <button type="button" class="btn btn-sm" id="btn-load-usage">加载最近 50 条</button>
      </div>
      <div id="usage-result"><div class="muted" style="font-size:13px">点击按钮加载本账号的计费用量与账单</div></div>
    </div>

    <!-- 4. 审计日志 -->
    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:12px">
        <h3 style="margin:0">审计日志</h3>
        <button type="button" class="btn btn-sm" id="btn-load-audit">加载最近 50 条</button>
      </div>
      <div id="audit-result"><div class="muted" style="font-size:13px">记录额度与模型配置的变更（前值 / 后值存于服务端审计表）</div></div>
    </div>
  `;
}

function createFormHtml() {
  return `
    <details style="margin-top:16px">
      <summary style="font-size:13px;cursor:pointer;color:var(--text-soft)">新增服务商 / 模型</summary>
      <form id="create-service-form" style="margin-top:14px" autocomplete="off">
        <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:12px">
          <div class="form-group" style="margin:0">
            <label class="form-label" for="cs-id">服务 ID</label>
            <input class="form-input" id="cs-id" placeholder="llm:my-model" required spellcheck="false" autocomplete="off">
          </div>
          <div class="form-group" style="margin:0">
            <label class="form-label" for="cs-lane">车道短名</label>
            <input class="form-input" id="cs-lane" placeholder="my-model" required spellcheck="false" autocomplete="off">
          </div>
          <div class="form-group" style="margin:0">
            <label class="form-label" for="cs-provider">服务商</label>
            <input class="form-input" id="cs-provider" placeholder="openai" required spellcheck="false" autocomplete="off">
          </div>
          <div class="form-group" style="margin:0">
            <label class="form-label" for="cs-display">显示名</label>
            <input class="form-input" id="cs-display" placeholder="我的模型" required>
          </div>
          <div class="form-group" style="margin:0">
            <label class="form-label" for="cs-base-url">API 地址</label>
            <input class="form-input" id="cs-base-url" placeholder="https://api.example.com/v1" required spellcheck="false" autocomplete="off">
          </div>
          <div class="form-group" style="margin:0">
            <label class="form-label" for="cs-model">上游模型</label>
            <input class="form-input" id="cs-model" placeholder="model-name" required spellcheck="false" autocomplete="off">
          </div>
          <div class="form-group" style="margin:0">
            <label class="form-label" for="cs-tier">档位</label>
            <select class="form-input" id="cs-tier">
              <option value="free">免费</option>
              <option value="free-quota">免费额度</option>
              <option value="paid">付费</option>
            </select>
          </div>
          <div class="form-group" style="margin:0">
            <label class="form-label" for="cs-key">API Key</label>
            <input type="password" class="form-input" id="cs-key" placeholder="留空 = 无 Key" autocomplete="new-password">
          </div>
          <div class="form-group" style="margin:0;grid-column:1/-1">
            <label class="form-label" for="cs-hint">选中提示（可选）</label>
            <input class="form-input" id="cs-hint" placeholder="显示在下拉选项下方的一句说明">
          </div>
          <div class="form-group" style="margin:0">
            <label class="form-label" for="cs-effort">思考强度</label>
            <select class="form-input" id="cs-effort">
              <option value="">（不设置）</option>
              <option value="low">low</option>
              <option value="high">high</option>
              <option value="xhigh">xhigh</option>
              <option value="max">max</option>
            </select>
          </div>
          <div class="form-group" style="margin:0">
            <label class="form-label" for="cs-max-factor">输出倍数</label>
            <input type="number" class="form-input" id="cs-max-factor" min="1" max="10" step="1" placeholder="1">
          </div>
          <div class="form-group" style="margin:0">
            <label class="form-label" for="cs-max-min">最小输出 tokens</label>
            <input type="number" class="form-input" id="cs-max-min" min="0" max="100000" step="1" placeholder="可选">
          </div>
          <div class="form-group" style="margin:0">
            <label class="form-label" for="cs-budget">时间预算（ms）</label>
            <input type="number" class="form-input" id="cs-budget" min="0" max="300000" step="1000" placeholder="可选">
          </div>
          <div class="form-group" style="margin:0">
            <label class="form-label" for="cs-thinking">思考预算 tokens</label>
            <input type="number" class="form-input" id="cs-thinking" min="0" max="200000" step="1" placeholder="可选">
          </div>
          <div class="form-group" style="margin:0">
            <label class="form-label" for="cs-image-tokens">图片 token 估算</label>
            <input type="number" class="form-input" id="cs-image-tokens" min="0" max="100000" step="1" placeholder="可选">
          </div>
        </div>

        <div class="chip-row" style="margin:14px 0">
          <label class="chip" style="cursor:pointer"><input type="checkbox" id="cs-vision"> 支持图片</label>
          <label class="chip" style="cursor:pointer"><input type="checkbox" id="cs-json-mode" checked> JSON 模式</label>
          <label class="chip" style="cursor:pointer"><input type="checkbox" id="cs-stream-only"> 仅流式</label>
          <label class="chip" style="cursor:pointer"><input type="checkbox" id="cs-no-retry"> 免重试</label>
          <label class="chip" style="cursor:pointer"><input type="checkbox" id="cs-guest"> 游客可用</label>
        </div>

        <div id="cs-price-row" style="display:none;margin-bottom:14px">
          <div style="font-size:13px;font-weight:600;margin-bottom:6px">价格（微积分 / 1k tokens，三档均填）</div>
          <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:12px">
            <div class="form-group" style="margin:0">
              <label class="form-label" for="cs-price-hit">输入（缓存命中）/1k</label>
              <input type="number" class="form-input" id="cs-price-hit" min="1" step="1" placeholder="正整数">
            </div>
            <div class="form-group" style="margin:0">
              <label class="form-label" for="cs-price-miss">输入（未命中）/1k</label>
              <input type="number" class="form-input" id="cs-price-miss" min="1" step="1" placeholder="正整数">
            </div>
            <div class="form-group" style="margin:0">
              <label class="form-label" for="cs-price-out">输出 /1k</label>
              <input type="number" class="form-input" id="cs-price-out" min="1" step="1" placeholder="正整数">
            </div>
          </div>
        </div>

        <div id="create-error" role="alert" style="display:none;color:var(--danger);font-size:13px;margin-bottom:8px"></div>
        <button type="submit" class="btn btn-primary">新增服务</button>
      </form>
    </details>
  `;
}

// ============================================================
// 1. 模型与车道
// ============================================================

function renderServices(root) {
  const status = root.querySelector('#service-status');
  if (status) {
    status.innerHTML = svcState.catalogError
      ? `<span class="badge badge-failed" title="${escapeHtml(svcState.catalogError)}">目录不可用</span>`
      : '';
  }
  const chips = root.querySelector('#service-chips');
  const body = root.querySelector('#services-body');
  if (!chips || !body) return;

  const defaults = svcState.defaults || {};
  const ordered = [...svcState.services].sort(bySort);

  const laneSvc = ordered.find((s) => s.lane === defaults.defaultLane);
  const freeSvc = ordered.find((s) => s.id === defaults.freeServiceId);
  chips.innerHTML = `
    <span class="chip">默认模型 <code>${escapeHtml(defaults.defaultLane || '—')}</code>${laneSvc ? ` · ${escapeHtml(laneSvc.displayName)}` : ''}</span>
    <span class="chip accent">免费模型 <code>${escapeHtml(freeSvc?.displayName || defaults.freeServiceId || '—')}</code></span>`;

  if (!ordered.length) {
    // 目录不可用时 defaults 仍是后端兜底值，继续展示会误导——只留错误说明
    chips.innerHTML = '';
    const emptyText = svcState.catalogError || '暂无服务（计费目录为空）';
    body.innerHTML = `<tr><td colspan="8" style="padding:12px 8px;color:var(--text-light)">${escapeHtml(emptyText)}</td></tr>`;
    return;
  }

  body.innerHTML = ordered.map((s, i) => serviceRowHtml(s, i, ordered.length, defaults)).join('');
}

function serviceRowHtml(s, index, total, defaults) {
  const id = escapeHtml(s.id);
  const name = escapeHtml(s.displayName || s.id);
  const isCustom = !!s.custom;
  const isFree = defaults.freeServiceId === s.id;
  const isDefaultLane = defaults.defaultLane === s.lane;
  // 免费模型必须能真的调通：启用 + 非付费档 + 无价 + 有 Key（无 Key 的自定义服务设成免费 = 全线 503）
  // 内部服务（hidden，如 decision:jev）不可选：/internal/catalog 过滤 hidden，设成免费会让目录里
  // 没有 lane='free' 的服务 → writing 侧 unknown_lane → 游客与余额 0 用户全部无法批改
  // （2026-12-05 实测）。服务端写时/读时均强拒，这里禁用只是体验。
  const freeEligible = !!s.enabled && s.tier !== 'paid' && !s.price && !!s.hasKey && !s.hidden;
  const freeTitle = isFree
    ? '当前已是免费模型'
    : (s.hidden ? '内部服务不可作为免费模型'
      : (!s.enabled ? '仅启用中的服务可设为免费模型'
        : (!s.hasKey ? '该服务尚未配置 API Key，设为免费会让批改全线 503'
          : (!freeEligible ? '仅免费档且无价的服务可设为免费模型' : ''))));
  const defaultTitle = isDefaultLane
    ? '已是默认车道'
    : (s.hidden ? '内部服务不可作为默认车道'
      : (!s.enabled ? '仅启用中的车道可设为默认' : (!s.lane ? '该服务当前没有对外车道，不能设为默认' : '')));

  const main = `
    <tr data-id="${id}">
      <td style="padding:6px 8px;border-bottom:1px solid var(--border);vertical-align:top">
        <input class="form-input" data-field="displayName" value="${escapeHtml(s.displayName || '')}" aria-label="显示名 ${name}" style="min-width:160px">
        <div class="muted" style="font-size:10.5px;margin-top:2px;font-family:var(--font-mono);word-break:break-all">${id}${isCustom ? ' · 自定义' : ''}</div>
      </td>
      <td style="padding:6px 8px;border-bottom:1px solid var(--border)"><code>${escapeHtml(s.lane || '')}</code></td>
      <td style="padding:6px 8px;border-bottom:1px solid var(--border)">${escapeHtml(s.provider || '')}</td>
      <td style="padding:6px 8px;border-bottom:1px solid var(--border)">${tierBadge(s.tier)}</td>
      <td style="padding:6px 8px;border-bottom:1px solid var(--border);text-align:center">
        <input type="checkbox" data-field="enabled" ${s.enabled ? 'checked' : ''} aria-label="启用 ${name}">
      </td>
      <td style="padding:6px 8px;border-bottom:1px solid var(--border);text-align:center">
        <input type="checkbox" data-field="guestAllowed" ${s.guestAllowed || isFree ? 'checked' : ''}
          aria-label="游客可用 ${name}"
          ${(s.tier === 'paid' || s.price) ? 'disabled title="付费服务不能开放给游客"'
            : (isFree ? 'disabled title="免费通道恒对游客开放（游客车道白名单里 free 是硬编码的）"' : '')}>
      </td>
      <td style="padding:6px 8px;border-bottom:1px solid var(--border);white-space:nowrap">${s.hasKey ? '已配置' : '<span class="muted">未配置</span>'}</td>
      <td style="padding:6px 8px;border-bottom:1px solid var(--border)">
        <div style="display:flex;gap:4px;flex-wrap:wrap">
          <button type="button" class="btn btn-sm btn-primary" data-action="save">保存</button>
          <button type="button" class="btn btn-sm" data-action="default" ${isDefaultLane || !s.enabled || !s.lane || s.hidden ? 'disabled' : ''}${defaultTitle ? ` title="${defaultTitle}"` : ''}>设为默认</button>
          <button type="button" class="btn btn-sm" data-action="free" ${isFree || !freeEligible ? 'disabled' : ''}${freeTitle ? ` title="${freeTitle}"` : ''}>设为免费</button>
          <button type="button" class="btn btn-sm" data-action="up" aria-label="上移 ${name}" ${index === 0 ? 'disabled' : ''}>↑</button>
          <button type="button" class="btn btn-sm" data-action="down" aria-label="下移 ${name}" ${index === total - 1 ? 'disabled' : ''}>↓</button>
          ${isCustom ? `<button type="button" class="btn btn-sm btn-danger" data-action="delete" aria-label="删除 ${name}">删除</button>` : ''}
          ${!isCustom && Array.isArray(s.overridden) && s.overridden.length
            ? `<button type="button" class="btn btn-sm" data-action="reset" title="清除本行所有运行时覆盖，回到代码默认（${escapeHtml(s.overridden.join('/'))}）">还原默认</button>`
            : ''}
        </div>
      </td>
    </tr>`;

  // 自定义服务的可编辑字段另起一行（内置服务只接受 displayName/enabled/guestAllowed 等覆盖字段）
  const extra = isCustom ? `
    <tr data-id="${id}">
      <td colspan="8" style="padding:0 8px 10px;border-bottom:1px solid var(--border)">
        <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end">
          <div class="form-group" style="margin:0">
            <label class="form-label" for="base-${id}">API 地址</label>
            <input class="form-input" id="base-${id}" data-field="baseUrl" value="${escapeHtml(s.baseUrl || '')}" style="min-width:240px" spellcheck="false" autocomplete="off">
          </div>
          <div class="form-group" style="margin:0">
            <label class="form-label" for="model-${id}">上游模型</label>
            <input class="form-input" id="model-${id}" data-field="upstreamModel" value="${escapeHtml(s.upstreamModel || '')}" style="min-width:160px" spellcheck="false" autocomplete="off">
          </div>
          <div class="form-group" style="margin:0">
            <label class="form-label" for="tier-${id}">档位</label>
            <select class="form-input" id="tier-${id}" data-field="tier" style="max-width:130px">${tierOptions(s.tier, true)}</select>
          </div>
          <div class="form-group" style="margin:0">
            <label class="form-label" for="key-${id}">API Key</label>
            <input type="password" class="form-input" id="key-${id}" data-field="apiKey" placeholder="留空 = 不修改" style="min-width:160px" autocomplete="new-password">
          </div>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end;margin-top:8px">
          <div class="form-group" style="margin:0">
            <label class="form-label" for="ph-${id}">输入命中 /1k（微积分）</label>
            <input type="number" min="0" step="1" class="form-input" id="ph-${id}" data-field="priceHit" value="${s.price ? s.price.inputHitPer1k : ''}" style="max-width:150px">
          </div>
          <div class="form-group" style="margin:0">
            <label class="form-label" for="pm-${id}">输入未命中 /1k</label>
            <input type="number" min="0" step="1" class="form-input" id="pm-${id}" data-field="priceMiss" value="${s.price ? s.price.inputMissPer1k : ''}" style="max-width:150px">
          </div>
          <div class="form-group" style="margin:0">
            <label class="form-label" for="po-${id}">输出 /1k</label>
            <input type="number" min="0" step="1" class="form-input" id="po-${id}" data-field="priceOut" value="${s.price ? s.price.outputPer1k : ''}" style="max-width:150px">
          </div>
          <span class="muted" style="font-size:11.5px">付费档必填三档；免费档保存时自动清空</span>
        </div>
      </td>
    </tr>` : '';

  return main + extra;
}

function bindServiceTable(gen, root) {
  root.addEventListener('click', async (e) => {
    // 切页退场窗口里点旧表格不发起写请求（generation 已前进 = 本页正在退场）
    if (gen !== generation) return;
    const btn = e.target.closest('#services-body button[data-action]');
    if (!btn || btn.disabled) return;
    const tr = btn.closest('tr[data-id]');
    if (!tr) return;
    const id = tr.dataset.id;
    const svc = svcState.services.find((s) => s.id === id);
    if (!svc) return;
    const action = btn.dataset.action;

    if (action === 'up' || action === 'down') {
      await moveService(gen, root, id, action === 'up' ? -1 : 1, btn);
      return;
    }

    if (action === 'default') {
      await withBusy(gen, btn, '保存中...', async () => {
        await api.admin.updateDefaults({ defaultLane: svc.lane });
        if (gen !== generation) return;
        toast('已设为默认车道', 'success');
        await refreshAfterWrite(gen, root);
      });
      return;
    }

    if (action === 'free') {
      await withBusy(gen, btn, '保存中...', async () => {
        await api.admin.updateDefaults({ freeServiceId: id });
        if (gen !== generation) return;
        toast('已设为免费模型', 'success');
        await refreshAfterWrite(gen, root);
      });
      return;
    }

    if (action === 'delete') {
      if (!confirm(`删除自定义服务「${svc.displayName || id}」？删除后不可恢复。`)) return;
      await withBusy(gen, btn, '删除中...', async () => {
        await api.admin.deleteService(id);
        if (gen !== generation) return;
        toast('已删除', 'success');
        await refreshAfterWrite(gen, root);
      });
      return;
    }

    if (action === 'reset') {
      if (!confirm(`还原「${svc.displayName || id}」为代码默认？将清除该服务的全部运行时覆盖（${(svc.overridden || []).join('、')}）。`)) return;
      await withBusy(gen, btn, '还原中...', async () => {
        await api.admin.updateService(id, { resetOverrides: true });
        if (gen !== generation) return;
        toast('已还原为代码默认', 'success');
        await refreshAfterWrite(gen, root);
      });
      return;
    }

    if (action === 'save') {
      // 同一 id 可能有两行（主行 + 自定义配置行），按 data-field 汇总取值
      const rows = [...root.querySelectorAll('#services-body tr[data-id]')].filter((r) => r.dataset.id === id);
      const field = (fieldName) => {
        for (const r of rows) {
          const el = r.querySelector(`[data-field="${fieldName}"]`);
          if (el) return el;
        }
        return null;
      };

      const displayName = field('displayName').value.trim();
      if (!displayName) { toast('显示名不能为空', 'error'); return; }
      const payload = {
        displayName,
        enabled: !!field('enabled').checked,
        guestAllowed: !!field('guestAllowed').checked,
      };
      // 免费通道恒对游客开放（游客白名单硬编码 free）；复选框是禁用的展示项，
      // 不把它作为覆盖字段提交，避免在内置服务表里留下一条无意义的 guest_allowed=1。
      if (svcState.defaults?.freeServiceId === id) delete payload.guestAllowed;
      if (svc.custom) {
        const baseUrl = field('baseUrl').value.trim();
        const upstreamModel = field('upstreamModel').value.trim();
        if (!baseUrl || !upstreamModel) { toast('API 地址与上游模型不能为空', 'error'); return; }
        payload.baseUrl = baseUrl;
        payload.upstreamModel = upstreamModel;
        payload.tier = field('tier').value;
        // 档位与价格必须一起提交：付费档缺价、免费档残留旧价，服务端都会 400
        if (payload.tier === 'paid') {
          const price = {
            inputHitPer1k: Number(field('priceHit').value),
            inputMissPer1k: Number(field('priceMiss').value),
            outputPer1k: Number(field('priceOut').value),
          };
          const ok = [price.inputHitPer1k, price.inputMissPer1k, price.outputPer1k]
            .every((n) => Number.isInteger(n) && n > 0);
          if (!ok) { toast('付费档必须填写完整的三档价格（正整数，微积分 / 1k tokens）', 'error'); return; }
          payload.price = price;
        } else {
          payload.price = null;   // 免费档显式清空价格（否则服务端拒绝）
        }
        const apiKey = field('apiKey').value.trim();
        if (apiKey) payload.apiKey = apiKey;   // 空 = 不修改（契约：传空串才是清除密钥）
      }

      await withBusy(gen, btn, '保存中...', async () => {
        await api.admin.updateService(id, payload);
        if (gen !== generation) return;
        toast('已保存', 'success');
        await refreshAfterWrite(gen, root);
      });
    }
  });

  // 档位切到 paid 时同步关掉「游客可用」：游客没有钱包，服务端会以 invalid_guest_lane 拒绝
  root.addEventListener('change', (e) => {
    const sel = e.target.closest('#services-body select[data-field="tier"]');
    if (!sel) return;
    const tr = sel.closest('tr[data-id]');
    if (!tr) return;
    const paid = sel.value === 'paid';
    // 免费通道的「游客可用」恒为勾选+禁用（白名单硬编码 free），档位切换不得把它放开
    const isFreeSvc = svcState.defaults?.freeServiceId === tr.dataset.id;
    for (const r of root.querySelectorAll('#services-body tr[data-id]')) {
      if (r.dataset.id !== tr.dataset.id) continue;
      const cb = r.querySelector('[data-field="guestAllowed"]');
      if (!cb) continue;
      cb.disabled = paid || isFreeSvc;
      if (paid) cb.checked = false;
    }
  });
}

/** 上/下移：与相邻服务交换 sortOrder。
 *  sortOrder 可能相等或缺失（自定义服务默认 1000）：此时先把整表重排为 10/20/…，
 *  再交换目标两条——之后每次移动都只需两条 PUT。 */
async function moveService(gen, root, id, dir, btn) {
  const ordered = [...svcState.services].sort(bySort);
  const idx = ordered.findIndex((s) => s.id === id);
  const j = idx + dir;
  if (idx < 0 || j < 0 || j >= ordered.length) return;

  const current = ordered.map((s, i) => (Number.isFinite(s.sortOrder) ? s.sortOrder : i * 10));
  const distinct = new Set(current).size === current.length;
  const updates = [];

  if (distinct) {
    updates.push([ordered[idx].id, current[j]], [ordered[j].id, current[idx]]);
  } else {
    const next = ordered.map((_, i) => (i + 1) * 10);
    [next[idx], next[j]] = [next[j], next[idx]];
    ordered.forEach((s, i) => {
      if (!Number.isFinite(s.sortOrder) || s.sortOrder !== next[i]) updates.push([s.id, next[i]]);
    });
  }

  await withBusy(gen, btn, null, async () => {
    for (const [sid, sortOrder] of updates) {
      await api.admin.updateService(sid, { sortOrder });
      if (gen !== generation) return;
    }
    await refreshAfterWrite(gen, root, '顺序已保存');
  });
}

/** 目录写操作后的局部刷新（services 比 overview 轻；fresh=1 击穿 billing 目录缓存看真值） */
async function reloadServices(gen, root) {
  const data = await api.admin.services(true);
  if (gen !== generation) return;
  svcState = {
    services: Array.isArray(data.services) ? data.services : [],
    defaults: data.defaults || {},
    groups: Array.isArray(data.groups) ? data.groups : svcState.groups,
    catalogError: null,
  };
  renderServices(root);
}

/** 写成功后的刷新：刷新失败只提示「写已成功、列表没刷新」，绝不回写成写失败 */
async function refreshAfterWrite(gen, root, label = '已保存') {
  try {
    await reloadServices(gen, root);
  } catch (err) {
    if (gen === generation) toast(`${label}，但列表刷新失败：${err.message}`, 'error');
  }
}

// ── 新增服务商 / 模型 ──

function bindCreateForm(gen, root) {
  const form = root.querySelector('#create-service-form');
  const priceRow = root.querySelector('#cs-price-row');
  const errBox = root.querySelector('#create-error');
  const tierSel = root.querySelector('#cs-tier');
  if (!form || !priceRow || !errBox || !tierSel) return;

  const guestCb = root.querySelector('#cs-guest');
  tierSel.addEventListener('change', () => {
    const paid = tierSel.value === 'paid';
    priceRow.style.display = paid ? 'block' : 'none';
    // 游客没有钱包：付费服务不能开放给游客（服务端同样强校验）
    if (guestCb) {
      guestCb.disabled = paid;
      if (paid) guestCb.checked = false;
    }
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errBox.style.display = 'none';

    const $ = (id) => root.querySelector(`#${id}`);
    const val = (id) => $(id).value.trim();

    const payload = {
      id: val('cs-id'),
      lane: val('cs-lane'),
      provider: val('cs-provider'),
      displayName: val('cs-display'),
      baseUrl: val('cs-base-url'),
      upstreamModel: val('cs-model'),
      tier: val('cs-tier'),
      vision: $('cs-vision').checked,
      jsonMode: $('cs-json-mode').checked,
      streamOnly: $('cs-stream-only').checked,
      noRetry: $('cs-no-retry').checked,
      guestAllowed: $('cs-guest').checked,
    };

    const apiKey = val('cs-key');
    if (apiKey) payload.apiKey = apiKey;
    const hint = val('cs-hint');
    if (hint) payload.hint = hint;
    const effort = val('cs-effort');
    if (effort) payload.reasoningEffort = effort;

    const numbers = [
      ['maxOutputFactor', 'cs-max-factor', 1, 10],
      ['maxOutputMin', 'cs-max-min', 0, 100000],
      ['budgetMs', 'cs-budget', 0, 300000],
      ['thinkingBudget', 'cs-thinking', 0, 200000],
      ['imageTokenEstimate', 'cs-image-tokens', 0, 100000],
    ];
    for (const [key, elId, min, max] of numbers) {
      const n = optionalNumber(val(elId), min, max);
      if (n !== undefined) payload[key] = n;
    }

    if (payload.tier === 'paid') {
      const price = {
        inputHitPer1k: optionalNumber(val('cs-price-hit'), 1, MAX_NUM),
        inputMissPer1k: optionalNumber(val('cs-price-miss'), 1, MAX_NUM),
        outputPer1k: optionalNumber(val('cs-price-out'), 1, MAX_NUM),
      };
      if (price.inputHitPer1k === undefined || price.inputMissPer1k === undefined || price.outputPer1k === undefined) {
        errBox.textContent = '付费档必须填写完整的三档价格（正整数，微积分 / 1k tokens）';
        errBox.style.display = 'block';
        return;
      }
      payload.price = price;
    }

    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    const original = btn.textContent;
    btn.textContent = '新增中...';
    try {
      await api.admin.createService(payload);
      if (gen !== generation) return;
      toast('已新增服务', 'success');
      form.reset();
      priceRow.style.display = 'none';
      // reset() 不会还原 disabled：付费档时禁用的「游客可用」必须重新启用
      if (guestCb) guestCb.disabled = false;
      form.closest('details').open = false;
      // 新增已成功：列表刷新失败只提示刷新问题，不回写成「新增失败」
      await refreshAfterWrite(gen, root, '已新增服务');
    } catch (err) {
      if (gen !== generation) return;
      errBox.textContent = err.message;
      errBox.style.display = 'block';
      toast(err.message, 'error');
    } finally {
      if (gen === generation && btn.isConnected) {
        btn.disabled = false;
        btn.textContent = original;
      }
    }
  });
}

// ============================================================
// 2. 免费额度
// ============================================================

function renderQuota(gen, root) {
  const box = root.querySelector('#quota-body');
  const status = root.querySelector('#quota-status');
  if (!box) return;

  if (!quotaCfg) {
    if (status) status.innerHTML = '<span class="badge badge-failed">不可用</span>';
    box.innerHTML = '<div class="muted" style="font-size:13px">额度配置暂不可用</div>';
    return;
  }
  if (status) status.innerHTML = '';

  const guest = quotaCfg.guest || {};
  const member = quotaCfg.member || {};
  // 'default' 组由 member 基线表达，服务端 clampQuotaConfig 会丢弃其覆盖——不渲染
  const groups = (Array.isArray(svcState.groups) ? svcState.groups : [])
    .filter((g) => String(g.group_key ?? g.key ?? '') !== 'default');
  const overrides = quotaCfg.groups || {};

  const numField = (id, value, max, label) => `
    <div>
      <label class="form-label" for="${id}">${label}</label>
      <input type="number" class="form-input" id="${id}" min="0" max="${max}" step="1"
        value="${clampNumber(value, 0, max)}" aria-label="${label}">
    </div>`;

  const guestFields = [
    ['reviews', '每日批改次数'],
    ['essays', '每日篇数'],
    ['drafts', '每篇稿数'],
    ['ocr', '每日 OCR'],
    ['longcat', '每日 LongCat'],
    ['ipReview', 'IP 兜底批改'],
    ['ipEssay', 'IP 兜底篇数'],
    ['ipOcr', 'IP 兜底 OCR'],
    ['ipLongcat', 'IP 兜底 LongCat'],
  ];

  const groupRows = groups.map((g) => {
    const key = String(g.group_key ?? g.key ?? '');
    const name = escapeHtml(g.name ?? key);
    const members = Array.isArray(g.members) ? g.members.length : clampNumber(g.members, 0, MAX_NUM);
    const cur = overrides[key]?.reviews;
    return `<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:8px">
        <span style="min-width:150px;font-size:13px">${name} <span class="muted">（${members} 人）</span></span>
        <input type="number" class="form-input" min="0" max="${MAX_QUOTA}" step="1" style="max-width:150px"
          data-group-key="${escapeHtml(key)}" value="${Number.isFinite(cur) ? clampNumber(cur, 0, MAX_QUOTA) : ''}"
          placeholder="不覆盖" aria-label="${name} 每日批改次数">
      </div>`;
  }).join('');

  box.innerHTML = `
    <div style="font-size:13px;font-weight:600;margin-bottom:8px">游客 <span class="muted" style="font-weight:400">（IP 兜底填 0 = 关闭该兜底；要关游客请把批改次数设为 0）</span></div>
    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:12px;margin-bottom:16px">
      ${guestFields.map(([k, label]) => numField(`q-guest-${k}`, guest[k], MAX_QUOTA, label)).join('')}
    </div>

    <div style="font-size:13px;font-weight:600;margin-bottom:8px">登录用户</div>
    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:12px;margin-bottom:16px">
      ${numField('q-member-reviews', member.reviews, MAX_QUOTA, '每日批改次数')}
    </div>

    ${groups.length ? `
      <div style="font-size:13px;font-weight:600;margin-bottom:8px">标签组档位 <span class="muted" style="font-weight:400">（留空 = 不覆盖；命中组取「登录用户基线」与该值的较大者，填小于基线的值不生效）</span></div>
      ${groupRows}` : ''}
    ${svcState.catalogError ? '<div class="muted" style="font-size:12px;margin-bottom:10px">标签组列表暂不可用：保存时保留现有档位不变</div>' : ''}

    <label class="chip" style="cursor:pointer;margin-bottom:4px">
      <input type="checkbox" id="q-allow-guest-longcat" ${quotaCfg.allowGuestLongcat ? 'checked' : ''}>
      游客可用 LongCat 体验档
    </label>

    <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-top:14px">
      <button type="button" class="btn btn-primary" id="btn-save-quota">保存额度</button>
      <span class="muted" style="font-size:12px" id="quota-note">保存后本实例立即生效，全站约 1 分钟内</span>
    </div>
  `;

  box.querySelector('#btn-save-quota').addEventListener('click', (e) => {
    saveQuota(gen, root, box, e.currentTarget);
  });
}

async function saveQuota(gen, root, box, btn) {
  // 空输入 = 保持当前值（不要静默变成 0——清空「每日篇数」想恢复默认，落库 0 会锁死游客）。
  // 只有显式填 0 才是「关闭」。
  const read = (id, max, cur) => {
    const el = box.querySelector(`#${id}`);
    if (!el || String(el.value).trim() === '') return clampNumber(cur, 0, max);
    return clampNumber(el.value, 0, max);
  };

  // 空 = 不覆盖：重建对象，绝不把已删除的旧档位带回去
  const groups = {};
  const renderedKeys = new Set();
  for (const input of box.querySelectorAll('[data-group-key]')) {
    const key = input.dataset.groupKey;
    renderedKeys.add(key);
    const raw = input.value.trim();
    if (raw === '') continue;   // 渲染出来的空值 = 管理员清除了该组覆盖
    groups[key] = { reviews: clampNumber(raw, 0, MAX_QUOTA) };
  }
  // 目录不可用时组行根本没渲染：未渲染的档位原样保留，绝不因「页面上看不见」被清空
  for (const [key, val] of Object.entries((quotaCfg && quotaCfg.groups) || {})) {
    if (key === 'default' || renderedKeys.has(key)) continue;
    const reviews = Number(val && val.reviews);
    if (Number.isFinite(reviews)) groups[key] = { reviews: clampNumber(reviews, 0, MAX_QUOTA) };
  }

  const g0 = (quotaCfg && quotaCfg.guest) || {};
  const m0 = (quotaCfg && quotaCfg.member) || {};
  const quota = {
    guest: {
      reviews: read('q-guest-reviews', MAX_QUOTA, g0.reviews),
      essays: read('q-guest-essays', MAX_QUOTA, g0.essays),
      drafts: read('q-guest-drafts', MAX_QUOTA, g0.drafts),
      ocr: read('q-guest-ocr', MAX_QUOTA, g0.ocr),
      longcat: read('q-guest-longcat', MAX_QUOTA, g0.longcat),
      ipReview: read('q-guest-ipReview', MAX_QUOTA, g0.ipReview),
      ipEssay: read('q-guest-ipEssay', MAX_QUOTA, g0.ipEssay),
      ipOcr: read('q-guest-ipOcr', MAX_QUOTA, g0.ipOcr),
      ipLongcat: read('q-guest-ipLongcat', MAX_QUOTA, g0.ipLongcat),
    },
    member: { reviews: read('q-member-reviews', MAX_QUOTA, m0.reviews) },
    groups,
    allowGuestLongcat: !!box.querySelector('#q-allow-guest-longcat')?.checked,
  };

  await withBusy(gen, btn, '保存中...', async () => {
    const res = await api.admin.saveQuota(quota);
    if (gen !== generation) return;
    quotaCfg = (res && res.quota) || quota;
    // 以服务端落库值回显（钳制 / 默认合并后的结果），所见即所存
    renderQuota(gen, root);
    const note = box.querySelector('#quota-note');
    if (note) note.textContent = '已保存 · 本实例立即生效，全站约 1 分钟内';
    // 重渲染换掉了保存按钮 → 焦点落到新的保存按钮上（键盘用户不丢位置）
    root.querySelector('#btn-save-quota')?.focus();
    toast('额度已保存', 'success');
  });
}

// ============================================================
// 3. 本账号用量（只读）
// ============================================================

function bindUsageCard(gen, root) {
  const btn = root.querySelector('#btn-load-usage');
  const box = root.querySelector('#usage-result');
  if (!btn || !box) return;

  btn.addEventListener('click', async () => {
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = '加载中...';
    try {
      const res = await api.billing.usage(50);
      if (gen !== generation) return;
      const rows = (res.usage || []).map((u) => `
        <tr>
          <td style="padding:4px 8px;border-bottom:1px solid var(--border);color:var(--text-light);white-space:nowrap">${escapeHtml(formatBeijingTime(u.created_at))}</td>
          <td style="padding:4px 8px;border-bottom:1px solid var(--border)">${escapeHtml(u.service)}</td>
          <td style="padding:4px 8px;border-bottom:1px solid var(--border);font-variant-numeric:tabular-nums">${((u.points_charged ?? 0) / 10000).toFixed(4)}</td>
          <td style="padding:4px 8px;border-bottom:1px solid var(--border)">${escapeHtml(u.status)}</td>
        </tr>`).join('');
      box.innerHTML = rows
        ? `<div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:12px">
            <thead><tr style="color:var(--text-light);text-align:left">
              <th scope="col" style="padding:4px 8px">时间</th><th scope="col" style="padding:4px 8px">服务</th>
              <th scope="col" style="padding:4px 8px">credit</th><th scope="col" style="padding:4px 8px">状态</th>
            </tr></thead><tbody>${rows}</tbody></table></div>`
        : '<div class="muted" style="font-size:13px">暂无用量记录</div>';
    } catch (err) {
      if (gen === generation) {
        box.innerHTML = `<div class="muted" style="font-size:13px;color:var(--danger)">${escapeHtml(err.message)}</div>`;
      }
    } finally {
      if (gen === generation && btn.isConnected) {
        btn.disabled = false;
        btn.textContent = '加载最近 50 条';
      }
    }
  });
}

// ============================================================
// 4. 审计日志
// ============================================================

function bindAuditCard(gen, root) {
  const btn = root.querySelector('#btn-load-audit');
  const box = root.querySelector('#audit-result');
  if (!btn || !box) return;

  btn.addEventListener('click', async () => {
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = '加载中...';
    try {
      const res = await api.admin.audit(50);
      if (gen !== generation) return;
      const rows = (res.audit || []).map((a) => {
        const source = a.source === 'catalog'
          ? '<span class="badge badge-new">模型</span>'
          : '<span class="badge badge-processing">额度</span>';
        const action = ACTION_LABELS[a.action] || a.action || '';
        return `
          <tr>
            <td style="padding:4px 8px;border-bottom:1px solid var(--border);color:var(--text-light);white-space:nowrap">${escapeHtml(formatBeijingTime(a.created_at))}</td>
            <td style="padding:4px 8px;border-bottom:1px solid var(--border)">${source}</td>
            <td style="padding:4px 8px;border-bottom:1px solid var(--border)" title="${escapeHtml(a.action || '')}">${escapeHtml(action)}</td>
            <td style="padding:4px 8px;border-bottom:1px solid var(--border);word-break:break-all">${escapeHtml(a.target || '—')}</td>
            <td style="padding:4px 8px;border-bottom:1px solid var(--border)">${escapeHtml(a.actor_name || a.actor || '')}</td>
          </tr>`;
      }).join('');
      box.innerHTML = rows
        ? `<div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:12px">
            <thead><tr style="color:var(--text-light);text-align:left">
              <th scope="col" style="padding:4px 8px">时间</th><th scope="col" style="padding:4px 8px">来源</th>
              <th scope="col" style="padding:4px 8px">操作</th><th scope="col" style="padding:4px 8px">对象</th>
              <th scope="col" style="padding:4px 8px">操作者</th>
            </tr></thead><tbody>${rows}</tbody></table></div>`
        : '<div class="muted" style="font-size:13px">暂无审计记录</div>';
    } catch (err) {
      if (gen === generation) {
        box.innerHTML = `<div class="muted" style="font-size:13px;color:var(--danger)">${escapeHtml(err.message)}</div>`;
      }
    } finally {
      if (gen === generation && btn.isConnected) {
        btn.disabled = false;
        btn.textContent = '加载最近 50 条';
      }
    }
  });
}

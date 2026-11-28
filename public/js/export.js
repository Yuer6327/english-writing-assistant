// ============================================================
// export.js — 批改报告导出（Word .docx / PDF）
// 纯前端生成，第三方库按需从 jsdmirror 镜像 CDN 加载（带 SRI）：
//   - Word：A4 排版报告，见 ./word-report.js（docx，与 PDF 同一版式语言）
//   - PDF ：A4 打印版报告，见 ./pdf-report.js（pdf-lib，非内嵌系统字体）
// 由 essay.js 调用 openExportModal({ getData })：单按钮 → 模态框选格式
// （默认 PDF）与稿件范围 → 导出。
// ============================================================

import { toast } from './api.js?v=20261128b';
import { buildPdfBlob } from './pdf-report.js?v=20261128b';
import { buildDocxBlob } from './word-report.js?v=20261128b';

// ============================================================
// 模态框
// ============================================================

let modalEl = null;
let modalReturnFocus = null;

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function onModalKeydown(e) {
  if (e.key === 'Escape') { e.preventDefault(); closeModal(); return; }
  if (e.key !== 'Tab' || !modalEl) return;
  // 焦点陷阱：Tab 在对话框内循环
  const nodes = [...modalEl.querySelectorAll(FOCUSABLE)].filter(n => n.offsetParent !== null);
  if (!nodes.length) return;
  const first = nodes[0];
  const last = nodes[nodes.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

/** 打开导出配置模态框。opts: { getData: async () => payload } */
export function openExportModal(opts) {
  closeModal(true);
  modalReturnFocus = document.activeElement;

  modalEl = document.createElement('div');
  modalEl.className = 'modal-overlay';
  modalEl.id = 'export-modal';
  modalEl.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true" aria-label="导出批改报告">
      <div class="modal-header">
        <span class="modal-title">导出批改报告</span>
        <button type="button" class="modal-close" data-export-close title="关闭" aria-label="关闭对话框">×</button>
      </div>
      <div class="modal-body">
        <fieldset style="border:0;padding:0;margin:0 0 16px">
          <legend class="form-label">格式</legend>
          <div class="export-options">
            <label class="export-option">
              <input type="radio" name="export-format" value="pdf" checked>
              <span class="opt-name">PDF</span>
              <span class="opt-desc">A4 排版，适合打印/归档</span>
            </label>
            <label class="export-option">
              <input type="radio" name="export-format" value="docx">
              <span class="opt-name">Word (.docx)</span>
              <span class="opt-desc">与 PDF 同一版式，可继续编辑</span>
            </label>
          </div>
        </fieldset>
        <fieldset style="border:0;padding:0;margin:0 0 16px">
          <legend class="form-label">包含稿件</legend>
          <div class="export-options">
            <label class="export-option">
              <input type="radio" name="export-scope" value="all" checked>
              <span class="opt-name">全部稿件</span>
              <span class="opt-desc">每稿全文+批改+进步对比</span>
            </label>
            <label class="export-option">
              <input type="radio" name="export-scope" value="latest">
              <span class="opt-name">仅最新稿</span>
              <span class="opt-desc">只导最新一稿及其批改</span>
            </label>
          </div>
        </fieldset>
        <button type="button" class="btn btn-primary btn-block" data-export-confirm>导出</button>
      </div>
    </div>`;
  document.body.appendChild(modalEl);
  requestAnimationFrame(() => modalEl?.classList.add('open'));

  modalEl.querySelectorAll('[data-export-close]').forEach(b => b.addEventListener('click', () => closeModal()));
  modalEl.addEventListener('mousedown', e => { if (e.target === modalEl) closeModal(); });
  document.addEventListener('keydown', onModalKeydown);

  const confirmBtn = modalEl.querySelector('[data-export-confirm]');
  try { confirmBtn.focus({ preventScroll: true }); } catch { /* 忽略 */ }

  confirmBtn.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const modal = modalEl;
    const format = modal.querySelector('input[name="export-format"]:checked').value;
    const scope = modal.querySelector('input[name="export-scope"]:checked').value;
    btn.disabled = true; btn.textContent = '生成中...';

    try {
      const payload = await opts.getData();
      const drafts = scope === 'latest' ? payload.drafts.slice(-1) : payload.drafts;
      const data = { ...payload, drafts };

      const blob = format === 'docx' ? await buildDocxBlob(data) : await buildPdfBlob(data);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = sanitizeFilename(`${data.title}-批改报告.${format === 'docx' ? 'docx' : 'pdf'}`);
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      closeModal();
    } catch (err) {
      if (modal === modalEl) {
        console.error('[export] 导出失败', err);
        toast(err?.message || '导出失败', 'error');
        btn.disabled = false; btn.textContent = '导出';
      }
    }
  });
}

function closeModal(immediate = false) {
  document.removeEventListener('keydown', onModalKeydown);
  // 焦点归还触发按钮
  const back = modalReturnFocus;
  modalReturnFocus = null;
  if (back && typeof back.focus === 'function' && back.isConnected) {
    try { back.focus({ preventScroll: true }); } catch { /* 忽略 */ }
  }
  const el = modalEl;
  modalEl = null;
  if (!el) return;
  if (immediate || matchMedia('(prefers-reduced-motion: reduce)').matches) { el.remove(); return; }
  el.classList.remove('open');
  el.classList.add('closing');
  setTimeout(() => el.remove(), 180);
}

function sanitizeFilename(name) {
  return String(name || 'report').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80);
}

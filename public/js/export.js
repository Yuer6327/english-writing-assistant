// ============================================================
// export.js — 批改报告导出（Word .docx / PDF）
// 纯前端生成，第三方库按需从 jsdmirror 镜像 CDN 加载（带 SRI）：
//   - Word：A4 排版报告，见 ./word-report.js（docx，与 PDF 同一版式语言）
//   - PDF ：A4 打印版报告，见 ./pdf-report.js（pdf-lib，非内嵌系统字体）
// 由 essay.js 调用 exportReportPdf / exportReportDocx(getData, btn)：
// 点击按钮即直接生成并下载。
// ============================================================

import { toast } from './api.js?v=20261101g';
import { buildPdfBlob } from './pdf-report.js?v=20261116a';
import { buildDocxBlob } from './word-report.js?v=20261120a';

/** 通用导出流程：getData → build → 下载。btn 传入触发按钮时自动做生成中禁用态。 */
async function exportReport(getData, btn, build, ext, mime) {
  const busy = !!btn && !btn.disabled;
  if (busy) {
    btn.disabled = true;
    btn.dataset.originalLabel = btn.textContent;
    btn.textContent = '生成中...';
  }
  try {
    const data = await getData();
    const blob = await build(data);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = sanitizeFilename(`${data.title}-批改报告.${ext}`);
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  } catch (err) {
    console.error(`[export] ${ext.toUpperCase()} 导出失败`, err);
    toast(err?.message || '导出失败', 'error');
  } finally {
    if (busy) {
      btn.disabled = false;
      btn.textContent = btn.dataset.originalLabel || '导出报告';
      delete btn.dataset.originalLabel;
    }
  }
}

/** 直接导出 PDF 报告并触发下载。 */
export function exportReportPdf(getData, btn = null) {
  return exportReport(getData, btn, buildPdfBlob, 'pdf');
}

/** 直接导出 Word (.docx) 报告并触发下载。 */
export function exportReportDocx(getData, btn = null) {
  return exportReport(getData, btn, buildDocxBlob, 'docx',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
}

function sanitizeFilename(name) {
  return String(name || 'report').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80);
}

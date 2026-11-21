// ============================================================
// word-report.js — 批改报告 Word (.docx) 导出（2026-11 重写）
// ============================================================
// 与 ./pdf-report.js 同一套报告数据（buildReportPayload），同一版式语言：
//   - 报告头 → 一、题目（+多稿得分总览表）→ 各稿一章（原文、得分与依据表、
//     突出优点/主要问题、问题清单、修改稿、提升建议、较上一稿）
//   - 字体分工与 PDF 一致：西文/数字 = Times New Roman，批改文字 = 宋体，
//     作文正文（题目/原文/修改稿）= 楷体（w:rFonts 四槽位写全，docx 不存在
//     「非内嵌」概念，查看器按名称取系统字体，Windows/macOS 皆自带）
//   - 颜色与 PDF 调色板一致（#3056D3 主色 / #2F6B3F 绿 / #D64545 红 / 深琥珀
//     #8A5A12 / 表头底 #F0F0F0 / 分隔线 #C9C9C9 #E6E6E6）
//   - A4 竖版、页边距按 PDF margin（56pt 左右、60pt 上、64pt 下）换算
//   - 行距对齐 PDF 的绝对 pt 行高：一律 w:lineRule="exact"（line=pt×20 twips）。
//     **不要用 lineRule="auto"**：auto 的倍数乘的是「字体自然行高」(~1.15×字号)
//     而非字号本身，整份报告会比 PDF 虚胖 15-30%（实测 4 页撑成 6 页）。
//   - 页脚：分隔线 + 「AI 免责声明」+ 右侧「第 X 页 / 共 Y 页」（PAGE/NUMPAGES
//     字段，Word 打印/打印预览自动刷新）；第 2 页起页眉重复作文标题
//   - **粗体** 标记段：修改稿里标蓝色（同 PDF markColor），其余标同色加粗
//   - 得分与依据表 / 问题清单支持跨页（表格天然支持，表头行 tableHeader 自动
//     重复）；数据行 cantSplit 对应 PDF「整行不拆页」语义；问题清单含列竖线
//   - 章节标题右缘彩色小字、页脚右侧页码：TabStopType.RIGHT + Tab。
//     **Tab 必须放进 TextRun 的 children**（docx 8.5 把段落级 Tab 序列化成裸
//     <w:tab/>，不合法 OOXML，Word 直接忽略——实测）。
// 旧版（ebb332e 前）导出空白的原因：children 构建链路断裂。本版所有 children
// 显式构建，生成前非空断言。
//
// 分层：renderReportDocx(data, deps) 为纯函数（deps 注入 docx 库对象），可在
// Node 侧直接驱动做回归；buildDocxBlob(data) 为浏览器壳（CDN 按需加载）。
// 由 export.js 调用 buildDocxBlob。

import { loadScript, gradeFor } from './api.js?v=20261121a';

// ── CDN 资源（带 SRI：镜像被投毒时浏览器拒绝执行）──
const DOCX_CDN = 'https://cdn.jsdmirror.com/npm/docx@8.5.0/build/index.umd.js';
/** SRI 与上面的固定版本 URL 一一对应；升级版本号必须同步重算（下载文件算 sha384） */
const SRI = {
  [DOCX_CDN]: 'sha384-4xaIisuLEy2lo2HkB2C4rEf7v8jbTb2kuogX6TkuEt9feTWKBSFSOzsqNNbV+sKh',
};

const _libs = { docx: null };

async function ensureDocx() {
  if (_libs.docx) return _libs.docx;
  if (window.docx) { _libs.docx = window.docx; return _libs.docx; }
  await loadScript(DOCX_CDN, SRI[DOCX_CDN]);
  _libs.docx = window.docx;
  if (!_libs.docx) throw new Error('Word 生成组件加载失败，请检查网络后重试');
  return _libs.docx;
}

/** 浏览器入口：按需加载 docx 后渲染。export.js 消费。 */
export async function buildDocxBlob(data) {
  const docx = await ensureDocx();
  // CJK 字体名按平台定制（与 pdf-report.js buildPdfBlob 同口径）：Apple 系用
  // Songti SC/Kaiti SC，其余用 SimSun/KaiTi
  const isApple = /Mac|iPhone|iPad|iPod/i.test(navigator.userAgent);
  const cjkFonts = isApple ? { song: 'Songti SC', kai: 'Kaiti SC' } : { song: 'SimSun', kai: 'KaiTi' };
  const images = Array.isArray(data.topic_images) ? data.topic_images : [];
  const topicImages = await Promise.all(images.map(ensureEmbeddableImage));
  return renderReportDocx(data, { docx, topicImages, cjkFonts });
}

/** data URL → { bytes, kind: 'png'|'jpg' }；其他格式经 canvas 解码转 PNG；失败返回 null */
async function ensureEmbeddableImage(dataUrl) {
  try {
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return null;
    const direct = parseImageDataUrl(dataUrl);
    if (direct && direct.kind) return direct;
    // 声明为 png/jpeg 之外（webp/gif/bmp…）或魔数不符：浏览器解码后转 PNG
    const blob = await (await fetch(dataUrl)).blob();
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width; canvas.height = bitmap.height;
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    const pngBlob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!pngBlob) return null;
    return { bytes: new Uint8Array(await pngBlob.arrayBuffer()), kind: 'png' };
  } catch { return null; }
}

/** 从图片字节解析像素尺寸（PNG IHDR / JPEG SOFn），未知格式返回 null */
function imageSizeFromBytes(bytes) {
  try {
    if (!bytes || bytes.length < 24) return null;
    // PNG：\x89PNG 固定头，IHDR 在第 16-24 字节（大端宽高）
    if (bytes[0] === 0x89 && bytes[1] === 0x50) {
      const w = (bytes[16] << 24 | bytes[17] << 16 | bytes[18] << 8 | bytes[19]) >>> 0;
      const h = (bytes[20] << 24 | bytes[21] << 16 | bytes[22] << 8 | bytes[23]) >>> 0;
      return w && h ? { w, h } : null;
    }
    // JPEG：逐段找 SOF0/SOF2 标记（0xFFC0/0xFFC2），段内第 5-9 字节是高/宽
    if (bytes[0] === 0xFF && bytes[1] === 0xD8) {
      let i = 2;
      while (i + 9 < bytes.length) {
        if (bytes[i] !== 0xFF) { i++; continue; }
        const marker = bytes[i + 1];
        if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
          const h = bytes[i + 5] << 8 | bytes[i + 6];
          const w = bytes[i + 7] << 8 | bytes[i + 8];
          return w && h ? { w, h } : null;
        }
        const len = bytes[i + 2] << 8 | bytes[i + 3];
        i += 2 + len;
      }
      return null;
    }
    return null;
  } catch { return null; }
}

/** 解 data URL 为字节；按魔数判定可嵌入格式（png/jpg 返回 kind，其余 kind=null 交 canvas 兜底） */
function parseImageDataUrl(dataUrl) {
  const m = /^data:image\/([a-z+.-]+);base64,(.*)$/i.exec(dataUrl);
  if (!m) return null;
  const bin = atob(m[2]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return { bytes, kind: 'png' };  // \x89PNG
  if (bytes[0] === 0xFF && bytes[1] === 0xD8) return { bytes, kind: 'jpg' };  // \xFF\xD8\xFF
  return { bytes, kind: null };
}

// ============================================================
// 渲染核心（纯函数，浏览器/Node 共用）
// ============================================================

const cnNum = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];

// ── 单位换算 ──
// docx 长度：1 pt = 20 twips；字号 size 以半点（half-point）计：1pt = 2 half-pt
const PT = 20;              // pt → twips
const hp = (ptSize) => Math.round(ptSize * 2);   // pt 字号 → half-point
const tw = (ptLen) => Math.round(ptLen * PT);    // pt 长度 → twips

/** 把含 **粗体** 标记的文本拆成 run 描述段：markBold=true 时 marked 段加粗（同色），
 *  否则 marked 段用 markColor 着色（修改稿蓝色改动点）。与 pdf-report splitMarked 同构。 */
function splitMarked(text, baseColor, markColor, markBold = false) {
  const segs = [];
  for (const p of String(text || '').split(/(\*\*[^*]+\*\*)/g)) {
    if (!p) continue;
    const m = p.match(/^\*\*([^*]+)\*\*$/);
    segs.push(m
      ? { text: m[1], color: markBold ? baseColor : markColor, bold: markBold }
      : { text: p, color: baseColor });
  }
  return segs.length ? segs : [{ text: '', color: baseColor }];
}

export async function renderReportDocx(data, { docx, topicImages = [], cjkFonts = { song: 'SimSun', kai: 'KaiTi' } }) {
  const {
    Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell,
    WidthType, BorderStyle, AlignmentType, LineRuleType, TabStopType,
    PageNumber, Header, Footer, ImageRun, ShadingType, VerticalAlign,
    TableLayoutType, Tab,
  } = docx;

  // ── 调色板（与 pdf-report.js C 完全一致，hex 形式）──
  const C = {
    ink: '000000',
    gray: '808080',
    line: 'C9C9C9',       // 分隔线
    lineSoft: 'E6E6E6',   // 弱分隔线
    headFill: 'F0F0F0',   // 表头底
    blue: '3056D3',       // 章节/总分/改动点
    green: '2F6B3F',
    red: 'D64545',
    amber: '8A5A12',
  };
  const GRADE_COLOR = { A: C.green, B: C.blue, C: C.amber, D: C.red };
  const SEV = {
    critical: { label: '硬伤', color: C.red },
    minor: { label: '错误', color: C.amber },
    polish: { label: '润色', color: C.gray },
  };

  // ── 字体 ──
  const SONG = cjkFonts.song, KAI = cjkFonts.kai;
  const SERIF = 'Times New Roman';
  /** 批改文字字体组（宋体 + TNR）：docx 需四槽位全写 */
  const fSong = { ascii: SERIF, hAnsi: SERIF, eastAsia: SONG, cs: SERIF };
  const fKai = { ascii: SERIF, hAnsi: SERIF, eastAsia: KAI, cs: SERIF };

  // ── 版面：A4 竖版，页边距与 PDF 一致（56pt 左右、60pt 上、64pt 下）──
  const PAGE = { w: tw(595.28), h: tw(841.89) };           // 11906 × 16838 twips
  const ML = tw(56), MR = tw(56), MT = tw(60), MB = tw(64);
  const CONTENT = PAGE.w - ML - MR;                        // 内容宽 twips
  const CONTENT_PT = CONTENT / PT;                         // 内容宽 pt（483.28）

  // ── 文本清洗（与 pdf-report cleanText/GLYPH_SUBS 一致，保证逐字一致可比）──
  const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const GLYPH_SUBS = {
    '→': '->', '←': '<-', '⇒': '=>', '↔': '<->',
    '①': '(1)', '②': '(2)', '③': '(3)', '④': '(4)', '⑤': '(5)', '⑥': '(6)',
    '⑦': '(7)', '⑧': '(8)', '⑨': '(9)', '⑩': '(10)', '⑪': '(11)', '⑫': '(12)',
    '⑬': '(13)', '⑭': '(14)', '⑮': '(15)', '⑯': '(16)', '⑰': '(17)', '⑱': '(18)',
    '⑲': '(19)', '⑳': '(20)',
    'Ⅰ': 'I', 'Ⅱ': 'II', 'Ⅲ': 'III', 'Ⅳ': 'IV', 'Ⅴ': 'V', 'Ⅵ': 'VI',
    '★': '*', '☆': '*', '■': '·', '□': '·', '▲': '·', '△': '·', '●': '·', '○': '·', '◆': '·', '◇': '·',
  };
  const cleanText = (s) => clean(s).replace(/[→←⇒↔①-⑳Ⅰ-Ⅵ★☆■□▲△●○◆◇]/g, (ch) => GLYPH_SUBS[ch] ?? ch);

  // ── 基础构件 ──
  /** TextRun 快捷方式。segs 为 splitMarked/cleanText 产物 */
  const run = (seg, { size, font = fSong, bold } = {}) => new TextRun({
    text: seg.text,
    color: seg.color,
    size: hp(size),
    font,
    bold: bold ?? seg.bold ?? false,
  });

  /** 段落构建器：linePt 为**绝对 pt 行高**（= PDF 的 baseline 间距），EXACT 精确呈现 */
  const para = (children, opts = {}) => new Paragraph({
    children,
    alignment: opts.align,
    spacing: {
      line: tw(opts.linePt ?? 10.5 * 1.55),
      lineRule: LineRuleType.EXACT,
      before: opts.beforePt ? tw(opts.beforePt) : 0,
      after: opts.afterPt ? tw(opts.afterPt) : 0,
    },
    ...(opts.keepNext ? { keepNext: true } : {}),
    ...(opts.keepLines ? { keepLines: true } : {}),
    ...(opts.indent ? { indent: opts.indent } : {}),
    ...(opts.border ? { border: opts.border } : {}),
    ...(opts.tabs ? { tabStops: opts.tabs } : {}),
    ...(opts.pageBreakBefore ? { pageBreakBefore: true } : {}),
  });

  /** 近零高度空段（表后间距等场景：after 提供间隙，行高 1pt 不占版面） */
  const spacer = (afterPt) => para([], { linePt: 1, afterPt });

  // ── 元素复刻（与 pdf-report 各绘制函数一一对应；linePt 全部取自 PDF 游标步进）──

  /** 章节标题（drawSectionHead）：黑色粗序号+标题 + 通栏细线 + 靠右彩色小字。
   *  PDF: cursor-12 → 13pt×1.4 行 → 分隔线 → cursor-12。Word 用段前 12pt +
   *  EXACT 18.2pt 行 + 底边框（space 6 ≈ 线下 12pt 视觉间隙的一半，线本身 1pt）。 */
  function sectionHead(numCn, title, suffixSegs = null) {
    const size = 13;
    const children = [
      new TextRun({ text: `${numCn}、`, size: hp(size), color: C.ink, bold: true, font: fSong }),
      new TextRun({ text: title, size: hp(size), color: C.ink, bold: true, font: fSong }),
    ];
    if (suffixSegs && suffixSegs.length) {
      // Tab 必须放进 TextRun.children（段落级 Tab 会序列化成裸 <w:tab/> 被 Word 忽略）
      children.push(new TextRun({ children: [new Tab()], size: hp(size), font: fSong }));
      for (const g of suffixSegs) children.push(new TextRun({ text: g.text, size: hp(9.5), color: g.color, font: fSong }));
    }
    return new Paragraph({
      children,
      keepNext: true,
      spacing: { line: tw(size * 1.4), lineRule: LineRuleType.EXACT, before: tw(12), after: tw(6) },
      border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: C.line, space: 4 } },
      ...(suffixSegs ? { tabStops: [{ type: TabStopType.RIGHT, position: CONTENT }] } : {}),
    });
  }

  /** 小节标题（drawSubHead）：黑色粗 11pt + 可选灰色小注。PDF: cursor-8 → 11pt×1.5 行。
   *  keepNext 保证不孤悬页底（对应 PDF keepWith 预留）。 */
  function subHead(text, note = null) {
    const children = [new TextRun({ text, size: hp(11), color: C.ink, bold: true, font: fSong })];
    if (note) children.push(new TextRun({ text: `　${note}`, size: hp(9), color: C.gray, font: fSong }));
    return new Paragraph({
      children,
      keepNext: true,
      spacing: { line: tw(11 * 1.5), lineRule: LineRuleType.EXACT, before: tw(8), after: 0 },
    });
  }

  /** 强调框（drawCallout）：左侧彩色竖条 + 彩色标签 + 黑色正文。
   *  PDF: 竖条 [marginL, marginL+2.5]，文本起点 marginL+2.5+9。Word: 左缩进 11.5pt，
   *  左边框（2.5pt 粗）space 10 → 边框中心 ≈ marginL+1.5，与 PDF 竖条中心 1.25 对齐。 */
  function callout(label, text, color) {
    const size = 10;
    const segs = [{ text: `${label}　`, color }, ...splitMarked(cleanText(text), C.ink, C.ink, true)];
    return new Paragraph({
      children: segs.map(sg => run(sg, { size, font: fSong })),
      indent: { left: tw(2.5 + 9) },
      border: { left: { style: BorderStyle.SINGLE, size: 20, color, space: 10 } },
      spacing: { line: tw(size * 1.5), lineRule: LineRuleType.EXACT, before: 0, after: tw(10) },
      keepLines: true,
    });
  }

  /** 灰色小注（drawFootnote）：8.5pt，行高 ×1.45 */
  function footnote(text) {
    return para([new TextRun({ text: cleanText(text), size: hp(8.5), color: C.gray, font: fSong })],
      { linePt: 8.5 * 1.45, afterPt: 4 });
  }

  /** 作文正文段（drawParas 的 essay 口径）：楷体 10.5pt、行高 16.5pt、段间 8pt */
  function bodyParas(text, { markedColor = null } = {}) {
    const out = [];
    const paras = String(text ?? '').split(/\n+/).map(cleanText).filter(Boolean);
    for (const p of paras) {
      const segs = markedColor ? splitMarked(p, C.ink, markedColor) : [{ text: p, color: C.ink }];
      out.push(para(segs.map(sg => run(sg, { size: 10.5, font: fKai })), { linePt: 16.5, afterPt: 8 }));
    }
    return out;
  }

  /** 悬挂缩进列表（drawHanging）：首行顶格（编号在段内），续行缩进；行高 size×1.55 */
  function hanging(segs, { size = 10, indent = 16, itemGap = 5 } = {}) {
    return para(segs.map(sg => run(sg, { size, font: fSong })), {
      linePt: size * 1.55,
      afterPt: itemGap,
      indent: { left: tw(indent), hanging: tw(indent) },
    });
  }

  // ── 表格 ──
  // cell：{ segs, align } 或 { paras: [segs...], align }
  /** 纯文本单元格（默认居中，对应 PDF 总览/依据表的 center） */
  const t = (text, color = C.ink, align = 'center') => ({ segs: [{ text: String(text ?? ''), color }], align });
  /** 多段单元格（问题清单三列，左对齐） */
  const tParas = (paras, align = 'left') => ({ paras, align });
  /** segs 单元格（给分依据列，左对齐） */
  const tSegs = (segs, align = 'left') => ({ segs, align });

  const BORDER_NIL = { style: BorderStyle.NIL };
  const bd = (style = BorderStyle.SINGLE, size = 4, color = C.lineSoft) => ({ style, size, color });

  /**
   * 构建 Word 表格（对应 pdf-report measureTable+draw）。
   * colW: pt 数组（按内容宽等比缩放）；header: 表头文本[]；rows: cell[][]；
   * grid: 'rows'(仅横线) | 'full'(含列竖线)；size: 字号 pt；行高 size×1.42 EXACT；
   * 表头行 tableHeader 跨页自动重复（对应 PDF 页断重画表头），数据行 cantSplit
   * 对应 PDF「整行不拆页」。
   */
  function buildTable({ colW, header, rows, size = 9.5, grid = 'rows' }) {
    const sum = colW.reduce((a, b) => a + b, 0);
    const widths = colW.map(w => Math.round((w / sum) * CONTENT));
    // 取整误差：最后一列吃差值
    const diff = CONTENT - widths.reduce((a, b) => a + b, 0);
    widths[widths.length - 1] += diff;

    const cellMargins = { top: 90, bottom: 90, left: 100, right: 100 };  // PDF padY 4.5pt / padX 5pt

    const mkCell = (cell, ci, opts = {}) => {
      const isHeader = !!opts.header;
      const align = (cell && cell.align) === 'center' ? AlignmentType.CENTER : AlignmentType.LEFT;
      let paras;
      if (cell && cell.paras) {
        paras = cell.paras.map(psegs => para(
          psegs.map(sg => run(sg, { size, font: fSong })),
          { linePt: size * 1.42, align, afterPt: 0 },
        ));
      } else {
        const segs = cell && cell.segs ? cell.segs : [{ text: String(cell ?? ''), color: C.ink }];
        paras = [para(segs.map(sg => run(sg, { size, font: fSong })), { linePt: size * 1.42, align, afterPt: 0 })];
      }
      return new TableCell({
        children: paras,
        width: { size: widths[ci], type: WidthType.DXA },
        margins: cellMargins,
        verticalAlign: VerticalAlign.CENTER,
        shading: isHeader ? { type: ShadingType.CLEAR, fill: C.headFill } : undefined,
        borders: isHeader ? { bottom: bd(BorderStyle.SINGLE, 6, C.line) } : undefined,
      });
    };

    const allRows = [];
    if (header) {
      allRows.push(new TableRow({
        tableHeader: true,
        cantSplit: true,
        children: header.map((txt, i) => mkCell({ segs: [{ text: String(txt), color: C.ink }], align: 'center' }, i, { header: true })),
      }));
    }
    for (const row of rows) {
      allRows.push(new TableRow({ cantSplit: true, children: row.map((cell, ci) => mkCell(cell, ci)) }));
    }

    return new Table({
      width: { size: CONTENT, type: WidthType.DXA },
      columnWidths: widths,
      layout: TableLayoutType.FIXED,
      alignment: AlignmentType.CENTER,
      borders: {
        top: bd(BorderStyle.SINGLE, 6, C.line),          // 表头顶线 0.8pt
        bottom: bd(BorderStyle.SINGLE, 4, C.lineSoft),   // 末行底线 0.5pt
        left: BORDER_NIL, right: BORDER_NIL,
        insideHorizontal: bd(BorderStyle.SINGLE, 4, C.lineSoft),
        insideVertical: grid === 'full' ? bd(BorderStyle.SINGLE, 4, C.lineSoft) : BORDER_NIL,
      },
      rows: allRows,
    });
  }

  // ============================================================
  // 报告正文
  // ============================================================

  const children = [];

  // ── 报告头：标题居中（17pt×1.5 行）+ 元信息灰字（9.5pt×1.8 行）──
  const titleLines = String(data.title || '批改报告').split(/\n+/).map(cleanText).filter(Boolean);
  titleLines.forEach((ln, idx) => {
    children.push(new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { line: tw(17 * 1.5), lineRule: LineRuleType.EXACT, before: 0, after: idx === titleLines.length - 1 ? tw(2) : 0 },
      children: [new TextRun({ text: ln, size: hp(17), color: C.ink, bold: true, font: fSong })],
    }));
  });

  const wl = data.word_limits || {};
  const wMin = wl.softMinWords ?? wl.minWords;
  const wMax = wl.softMaxWords ?? wl.maxWords;
  const range = wMin && wMax ? `词数要求 ${wMin}-${wMax} 词` : null;
  const dateStr = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: 'long', day: 'numeric',
  }).format(new Date());
  const meta = [data.genre_label, range, `${dateStr} 导出`].filter(Boolean).join(' · ');
  children.push(new Paragraph({
    alignment: AlignmentType.CENTER,
    spacing: { line: tw(9.5 * 1.8), lineRule: LineRuleType.EXACT, before: 0, after: tw(6) },
    children: [new TextRun({ text: meta, size: hp(9.5), color: C.gray, font: fSong })],
  }));

  // ── 一、题目（文字 + 配图同框；对应 PDF 题目边框盒）──
  children.push(sectionHead(cnNum[0], '题目'));
  const topicText = String(data.topic || '').trim();
  const topicImagesOk = (topicImages || []).filter(im => im && im.bytes && im.kind);

  if (topicText || topicImagesOk.length) {
    // 外框盒：单格表格（细边框 #E6E6E6，内边距 10pt；图片各自带框居中）
    const inner = [];
    // PDF 题目文字口径：10.5pt、行高 topicLh=16pt、段间 topicParaGap=4pt
    for (const p of topicText.split(/\n+/).map(cleanText).filter(Boolean)) {
      inner.push(para([{ text: p, color: C.ink }].map(sg => run(sg, { size: 10.5, font: fKai })), { linePt: 16, afterPt: 4 }));
    }
    // PDF 图片口径：宽 = min(内容宽, 原宽)×0.5（pt）；maxH 210pt；内宽收窄。
    // docx ImageRun transformation 单位是 px（1px=0.75pt），pt→px ×4/3
    for (const im of topicImagesOk) {
      // 尺寸来源优先级：调用方给的 w/h → 从图片字节解析（浏览器 shell 的
      // ensureEmbeddableImage 只产 bytes/kind，不解析尺寸）→ 都拿不到则跳过
      const dim = (im.w && im.h) ? { w: im.w, h: im.h } : imageSizeFromBytes(im.bytes);
      if (!dim) continue;
      const iw = dim.w, ih = dim.h;
      let wPt = Math.min(CONTENT_PT, iw) * 0.5;
      let hPt = wPt * (ih / iw);
      if (hPt > 210) { hPt = 210; wPt = hPt * (iw / ih); }
      const innerW = CONTENT_PT - 20;
      if (wPt > innerW) { wPt = innerW; hPt = wPt * (ih / iw); }
      inner.push(new Paragraph({
        alignment: AlignmentType.CENTER,
        // EXACT 行高即图片显示窗口：高度按渲染 px 反算 pt（1px=0.75pt）并留
        // 12pt 余量，防止取整误差导致图片底部被裁
        spacing: { line: tw(Math.round(Math.round(hPt / 0.75) * 0.75) + 12), lineRule: LineRuleType.EXACT, before: tw(8), after: tw(10) },
        children: [new ImageRun({
          type: im.kind === 'jpg' ? 'jpg' : 'png',
          // ImageRun 直接接受 Uint8Array；**勿用 Buffer.from**（浏览器无 Buffer 全局）。
          // **勿加 outline**：docx 8.5 的 outline 生成 <a:schemeClr/>（无 val 属性），
          // 真实 Word 判文件损坏拒开（实测）；PDF 版的 0.8pt 图片细框在 Word 版省略。
          data: im.bytes,
          transformation: { width: Math.round(wPt / 0.75), height: Math.round(hPt / 0.75) },
        })],
      }));
    }
    inner.push(para([], { linePt: 1, afterPt: 0 }));   // 收尾近零高度段（cell 最后须为 p）
    children.push(new Table({
      width: { size: CONTENT, type: WidthType.DXA },
      columnWidths: [CONTENT],
      layout: TableLayoutType.FIXED,
      alignment: AlignmentType.CENTER,
      borders: {
        top: bd(BorderStyle.SINGLE, 6, C.lineSoft), bottom: bd(BorderStyle.SINGLE, 6, C.lineSoft),
        left: bd(BorderStyle.SINGLE, 6, C.lineSoft), right: bd(BorderStyle.SINGLE, 6, C.lineSoft),
        insideHorizontal: BORDER_NIL, insideVertical: BORDER_NIL,
      },
      rows: [new TableRow({ children: [new TableCell({
        width: { size: CONTENT, type: WidthType.DXA },
        margins: { top: 200, bottom: 160, left: 200, right: 200 },
        children: inner,
      })] })],
    }));
    children.push(spacer(4));
  }

  // ── 多稿：各稿得分总览表 ──
  const drafts = Array.isArray(data.drafts) ? data.drafts : [];
  if (drafts.length > 1) {
    const rows = drafts.map((d, i) => {
      const r = d.review;
      const name = `第${cnNum[i] || i + 1}稿`;
      if (!r) {
        return [t(name), t('—', C.gray), t('—', C.gray), t('—', C.gray), t('—', C.gray), t('—', C.gray), t('未批改', C.gray)];
      }
      const g = gradeFor(r.score);
      const sub = r.subscores || {};
      const pen = typeof r.word_count_penalty === 'number' ? r.word_count_penalty : 0;
      return [
        t(name),
        t(sub.content ?? 0),
        t(sub.language ?? 0),
        t(sub.organization ?? 0),
        t(pen > 0 ? `-${pen}` : '0', pen > 0 ? C.red : C.gray),
        t(r.score ?? 0, C.blue),
        g ? t(`${g.grade}（${g.label}）`, GRADE_COLOR[g.grade]) : t('—', C.gray),
      ];
    });
    children.push(subHead('各稿得分总览'));
    children.push(buildTable({
      colW: [52, 62, 62, 62, 66, 62, 84],
      header: ['稿次', '内容 /10', '语言 /10', '结构 /5', '词数扣分', '总分 /25', '等第'],
      rows, size: 9.5,
    }));
    children.push(spacer(6));
  }

  if (!drafts.length) {
    children.push(footnote('本作文暂无稿件内容。'));
  }

  // ── 各稿章节 ──
  drafts.forEach((d, i) => {
    const r = d.review || null;
    const g = r ? gradeFor(r.score) : null;
    const chName = `第${cnNum[i] || i + 1}稿批改`;
    let suffix;
    if (r) {
      suffix = [
        { text: '总分 ', color: C.gray },
        { text: String(r.score ?? 0), color: C.blue },
        { text: ' · ', color: C.gray },
        ...(g ? [{ text: `${g.grade}（${g.label}）`, color: GRADE_COLOR[g.grade] }] : []),
      ];
    } else {
      suffix = [{ text: '未批改', color: C.gray }];
    }
    children.push(sectionHead(cnNum[i + 1] || String(i + 2), chName, suffix));

    // 原文（问题清单引用原句需对照）
    const metaBits = [`${d.word_count ?? 0} 词`];
    if (d.handwriting_score != null) metaBits.push(`书写质量 ${Math.round(d.handwriting_score * 100)}%`);
    children.push(subHead('原文', metaBits.join(' · ')));
    children.push(...bodyParas(d.text));

    if (!r) {
      children.push(footnote('本稿尚未批改，本节仅收录原文。'));
      return;
    }

    // 得分与依据表
    const basis = r.basis || {};
    const dimRows = [
      ['内容', 10, (r.subscores || {}).content, basis.content],
      ['语言', 10, (r.subscores || {}).language, basis.language],
      ['结构', 5, (r.subscores || {}).organization, basis.organization],
    ].map(([dim, full, val, txt]) => [
      t(dim), t(full), t(val ?? 0),
      tSegs(txt ? splitMarked(cleanText(txt), C.ink, C.ink, true) : [{ text: '—', color: C.gray }]),
    ]);
    const pen = typeof r.word_count_penalty === 'number' ? r.word_count_penalty : 0;
    const totalBasis = [
      ...(g ? [{ text: `${g.grade}（${g.label}）`, color: GRADE_COLOR[g.grade] }] : []),
      ...(pen > 0 ? [{ text: ` · 词数扣 ${pen} 分`, color: C.red }] : []),
      ...(!g && pen <= 0 ? [{ text: '—', color: C.gray }] : []),
    ];
    dimRows.push([
      t('总分'), t(25), t(r.score ?? 0, C.blue),
      tSegs(totalBasis),
    ]);
    children.push(subHead('得分与依据'));
    children.push(buildTable({
      colW: [56, 48, 48, 331],
      header: ['维度', '满分', '得分', '给分依据'],
      rows: dimRows, size: 9.5,
    }));
    children.push(spacer(4));

    // 突出优点 / 主要问题（评语惯用书面语，同 PDF drawCallout）
    if (r.highlight) children.push(callout('突出优点', r.highlight, C.green));
    if (r.priority) children.push(callout('主要问题', r.priority, C.red));

    // 问题清单（三列对照表，含列竖线 = PDF grid:'full'）
    if (r.issues && r.issues.length) {
      const rows = r.issues.map(iss => {
        const sev = SEV[iss.severity] || SEV.minor;
        const quoteTxt = cleanText(iss.quote) || '—';
        const quoteParas = [splitMarked(iss.quote ? `“${quoteTxt}”` : quoteTxt, C.ink, C.ink, true)];
        const probParas = [
          [{ text: sev.label, color: sev.color }, { text: ` · ${cleanText(iss.type) || '问题'}`, color: C.ink }],
        ];
        if (iss.explanation) probParas.push(splitMarked(cleanText(iss.explanation), C.ink, C.ink, true));
        if (iss.located === false) probParas.push([{ text: '（原文中未找到该句）', color: C.gray }]);
        const fixTxt = cleanText(iss.correction);
        const fixParas = [fixTxt ? splitMarked(fixTxt, C.ink, C.ink, true) : [{ text: '—', color: C.gray }]];
        return [tParas(quoteParas), tParas(probParas), tParas(fixParas)];
      });
      children.push(subHead('问题清单', `共 ${r.issues.length} 处`));
      children.push(buildTable({
        colW: [150, 185, 148],
        header: ['原句', '问题点', '建议修改'],
        rows, size: 9, grid: 'full',
      }));
      children.push(spacer(4));
    }

    // 修改稿（**标记** → 蓝色）
    if (r.revised_essay) {
      children.push(subHead('修改稿', '蓝色字为修改内容'));
      children.push(...bodyParas(r.revised_essay, { markedColor: C.blue }));
    }

    // 提升建议
    if (r.suggestions && r.suggestions.length) {
      children.push(subHead('提升建议'));
      r.suggestions.forEach((s, k) => {
        children.push(hanging(
          [{ text: `${k + 1}. `, color: C.ink }, ...splitMarked(cleanText(s), C.ink, C.ink, true)],
          { size: 10, indent: 16 },
        ));
      });
    }

    // 较上一稿
    if (r.improvement) {
      const imp = r.improvement;
      const delta = typeof imp.score_delta === 'number' ? imp.score_delta : 0;
      children.push(subHead('较上一稿'));
      // PDF: 13pt 大数字（红/绿）+ 9.5pt 灰说明，行高 ×1.6
      children.push(new Paragraph({
        spacing: { line: tw(13 * 1.6), lineRule: LineRuleType.EXACT, before: 0, after: tw(6) },
        children: [
          new TextRun({ text: `${delta >= 0 ? '+' : ''}${delta} 分`, size: hp(13), color: delta < 0 ? C.red : C.green, bold: true, font: fSong }),
          new TextRun({ text: '　与上一稿相比的总分变化', size: hp(9.5), color: C.gray, font: fSong }),
        ],
      }));
      const groups = [
        ['已解决', imp.fixed, C.green],
        ['仍存在', imp.remaining, C.gray],
        ['新出现', imp.regression, C.red],
      ];
      for (const [label, arr, color] of groups) {
        if (!Array.isArray(arr) || !arr.length) continue;
        // PDF: 标签行 9.5pt、行进 15pt
        children.push(new Paragraph({
          spacing: { line: tw(15), lineRule: LineRuleType.EXACT, before: tw(2), after: tw(3) },
          children: [new TextRun({ text: `${label}（${arr.length}）`, size: hp(9.5), color, font: fSong })],
        }));
        for (const item of arr) {
          children.push(hanging(
            [{ text: '· ', color: C.ink }, ...splitMarked(cleanText(item), C.ink, C.ink, true)],
            { size: 9.5, indent: 12, itemGap: 3 },
          ));
        }
      }
    }
  });

  // ============================================================
  // 组装文档：页脚（每页）+ 页眉（第 2 页起重复标题）
  // ============================================================

  if (!children.length) throw new Error('报告内容为空，无法导出 Word');

  const footer = new Footer({
    children: [new Paragraph({
      tabStops: [{ type: TabStopType.RIGHT, position: CONTENT }],
      border: { top: { style: BorderStyle.SINGLE, size: 5, color: C.lineSoft, space: 4 } },
      spacing: { line: tw(12), lineRule: LineRuleType.EXACT, before: 0, after: 0 },
      children: [
        new TextRun({ text: '英语作文批改助手 · 本报告由 AI 生成，仅供参考', size: hp(8), color: C.gray, font: fSong }),
        new TextRun({ children: [new Tab()], size: hp(8), font: fSong }),
        new TextRun({
          children: ['第 ', PageNumber.CURRENT, ' 页 / 共 ', PageNumber.TOTAL_PAGES, ' 页'],
          size: hp(8), color: C.gray, font: fSong,
        }),
      ],
    })],
  });

  // 第 2 页起页眉重复作文标题（titlePage=true 时 first 页眉/页脚独立）。
  // 与 PDF 页眉同口径：超内容宽 60% 逐字截断加省略号（宽度估算：CJK≈1×字号、
  // 其他≈0.5×字号），防止长标题在页眉换行把正文区下推
  const headerTitle = (String(data.title || '').trim() || '批改报告');
  const estW = (s, size) => [...s].reduce((w, ch) => w + (/[\u1100-\u11FF\u2E80-\uD7FF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/.test(ch) ? size : size * 0.5), 0);
  let headerText = headerTitle;
  {
    const maxW = CONTENT_PT * 0.6;
    if (estW(headerText, 8.5) > maxW) {
      while (estW(headerText + '…', 8.5) > maxW && headerText.length > 1) headerText = headerText.slice(0, -1);
      headerText += '…';
    }
  }
  const defaultHeader = new Header({
    children: [new Paragraph({
      alignment: AlignmentType.RIGHT,
      border: { bottom: { style: BorderStyle.SINGLE, size: 5, color: C.lineSoft, space: 2 } },
      spacing: { line: tw(12), lineRule: LineRuleType.EXACT, before: 0, after: 0 },
      children: [new TextRun({ text: headerText, size: hp(8.5), color: C.gray, font: fSong })],
    })],
  });
  const firstHeader = new Header({
    children: [new Paragraph({
      spacing: { line: tw(1), lineRule: LineRuleType.EXACT, before: 0, after: 0 },
      children: [],
    })],
  });

  const doc = new Document({
    creator: '英语作文批改助手',
    title: headerTitle,
    description: 'AI 批改报告（word-report.js）',
    sections: [{
      properties: {
        page: {
          size: { width: PAGE.w, height: PAGE.h },
          // header/footer 距页缘 32/30pt：单行页眉/页脚恰好落在 PDF 页眉线/页脚线附近
          margin: { top: MT, bottom: MB, left: ML, right: MR, header: tw(32), footer: tw(30) },
        },
        titlePage: true,
      },
      headers: { first: firstHeader, default: defaultHeader },
      footers: { first: footer, default: footer },
      children,
    }],
  });

  // 打包为 Blob。**必须用 toBlob**：Packer.toBuffer 硬编码 JSZip "nodebuffer"
  // 输出，浏览器无 Buffer 全局必然抛 "nodebuffer is not supported"（Node 24+
  // 有全局 Blob，toBlob 两边通用）；toBlob 已带正确的 docx MIME。
  const buf = await Packer.toBlob(doc);
  return buf;
}

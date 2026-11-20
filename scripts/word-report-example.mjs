// ============================================================
// scripts/word-report-example.mjs — Word 导出回归 + example 生成
// ============================================================
// 用法：node scripts/word-report-example.mjs [--open]
//
// 做四件事：
//   1. Node 驱动 word-report.js renderReportDocx（注入 node_modules/docx）生成
//      .wrangler/test/report-example.docx；同时驱动 pdf-report.js renderReport
//      生成 .wrangler/test/report-example.pdf（同一份数据，供逐页对照）。
//   2. OOXML 结构断言：解包检查字体四槽位、版式尺寸、页脚字段、表头重复等。
//   3. 若本机装有 Word（COM）：打开 docx → 另存 PDF（真实 Word 渲染，金标准）
//      → 验证 Word 打开无修复提示。
//   4. pdf.js 渲染 PNG（真实 Word 导出的 PDF，字形来自本机系统字体）供视觉审计。
//
// 关键内容断言基于共享数据 scripts/report-example-data.mjs。

import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testDir = path.join(root, '.wrangler', 'test');
mkdirSync(testDir, { recursive: true });

const { exampleData } = await import(new URL('./report-example-data.mjs', import.meta.url));

// 1×1 红色像素 PNG（data URL）：图片嵌入链路（ImageRun → media → 转换）回归用
const tinyPngDataUrl =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

// 示例「题目配图」：canvas 生成一张白底灰边简图（模拟拍照作文的题目截图场景）。
// 不用 tinyPng 直接当配图——1×1 纯色像素放大后会渲染成突兀的实心色块
function makeSampleTopicImage() {
  const { createCanvas } = require('@napi-rs/canvas');
  const canvas = createCanvas(400, 100);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 400, 100);
  ctx.strokeStyle = '#c9c9c9';
  ctx.lineWidth = 2;
  ctx.strokeRect(4, 4, 392, 92);
  ctx.fillStyle = '#333333';
  ctx.font = '16px sans-serif';
  ctx.fillText('Fig. 1  The Habit Loop', 20, 42);
  ctx.font = '12px sans-serif';
  ctx.fillText('cue -> routine -> reward', 20, 68);
  return canvas.toBuffer('image/png');
}
const sampleTopicPng = makeSampleTopicImage();

// ── 载入 docx（Node 侧用 node_modules 同版本；浏览器走 CDN UMD，见 word-report.js）──
const docx = require('docx');

// ── 把 public/js/word-report.js / pdf-report.js 当 ESM 载入（剥掉浏览器 import）──
// 约束：源码里的 import 必须是单行整行（当前两文件皆如此）；export 关键字由
// data: URL 的 ESM 能力原生容忍，无需剥除。
async function loadModule(rel, extraCode = '') {
  const src = readFileSync(path.join(root, rel), 'utf8').replace(/^import .*$/gm, '');
  return import('data:text/javascript;base64,' + Buffer.from(extraCode + src).toString('base64'));
}

// gradeFor 桩（与 api.js 语义一致；两个渲染模块都引用它）
const gradeForSrc = `
const gradeFor = (score) => {
  if (typeof score !== 'number' || !Number.isFinite(score)) return null;
  if (score >= 20) return { grade: 'A', label: '优秀' };
  if (score >= 15) return { grade: 'B', label: '良好' };
  if (score >= 10) return { grade: 'C', label: '合格' };
  return { grade: 'D', label: '待提高' };
};
`;

const wordMod = await loadModule('public/js/word-report.js', gradeForSrc);
const pdfMod = await loadModule('public/js/pdf-report.js', gradeForSrc);

// ── 1. 生成 docx + pdf（同一份数据；topic_images 用示例配图覆盖图片嵌入链路）──
const docxBlob = await wordMod.renderReportDocx(exampleData, {
  docx,
  topicImages: [{ bytes: new Uint8Array(sampleTopicPng), kind: 'png', w: 400, h: 100 }],
  cjkFonts: { song: 'SimSun', kai: 'KaiTi' },
});
const docxBytes = Buffer.from(await docxBlob.arrayBuffer());
const docxOut = path.join(testDir, 'report-example.docx');
writeFileSync(docxOut, docxBytes);
console.log('DOCX written:', docxOut, docxBytes.length, 'bytes');

const pdfBlob = await pdfMod.renderReport(exampleData, { PDFLib: require('pdf-lib'), topicImages: [] });
const pdfBytes = Buffer.from(await pdfBlob.arrayBuffer());
const pdfOut = path.join(testDir, 'report-example.pdf');
writeFileSync(pdfOut, pdfBytes);
console.log('PDF written:', pdfOut, pdfBytes.length, 'bytes');

// ── 2. OOXML 结构断言 ──
const JSZip = require('jszip');
const zip = await JSZip.loadAsync(docxBytes);
const docXml = await zip.file('word/document.xml').async('string');
const checks = [];
const assert = (name, cond) => { checks.push([name, !!cond]); };

// 内容完整性（关键文本全部在 document.xml 里）
for (const key of [
  '示例：The Power of Habits', '题目', '各稿得分总览', '第一稿批改', '第二稿批改',
  '得分与依据', '给分依据', '突出优点', '主要问题', '问题清单', '原句', '建议修改',
  '修改稿', '蓝色字为修改内容', '提升建议', '较上一稿', '与上一稿相比的总分变化',
  '已解决（3）', '仍存在（1）', '+4 分', 'The Power of Habits', '熬夜', 'In conclusion',
  'a case in point', 'Beyond academics',
]) {
  assert(`content: ${key}`, docXml.includes(key));
}
// **标记** 已拆干净（修改稿里不允许残留星号标记）
assert('no ** left', !docXml.includes('**'));
// 修改稿改动点为蓝色
assert('revised marks blue', docXml.includes('3056D3'));
// 字体四槽位
assert('font SimSun', docXml.includes('w:eastAsia="SimSun"'));
assert('font KaiTi', docXml.includes('w:eastAsia="KaiTi"'));
assert('font TNR ascii', docXml.includes('w:ascii="Times New Roman"'));
// 版面
assert('A4 pgSz', /<w:pgSz w:w="11906" w:h="16838"/.test(docXml));
assert('pgMar', /w:left="1120" w:header="720" w:footer="680"/.test(docXml.replace(/\s+/g, ' ')) || /w:left="1120"/.test(docXml));
assert('titlePg', docXml.includes('titlePg'));
// 表格：表头重复 + 表头底纹 + 总览表 7 列
assert('tblHeader', docXml.includes('w:tblHeader'));
assert('headFill', docXml.includes(`w:fill="F0F0F0"`));
assert('gridCols', (docXml.match(/<w:gridCol/g) || []).length >= 7);
// 图片嵌入：media 部件存在 + document.xml 引用（blip）
const mediaFiles = Object.keys(zip.files).filter(f => f.startsWith('word/media/'));
assert('media part', mediaFiles.length >= 1);
assert('media rels referenced', /r:embed="rId\d+"/.test(docXml));
// 页脚字段（在 footer*.xml）
const footerFiles = Object.keys(zip.files).filter(f => /^word\/footer\d+\.xml$/.test(f));
let footerXml = '';
for (const f of footerFiles) footerXml += await zip.file(f).async('string');
assert('footer PAGE', footerXml.includes('PAGE'));
assert('footer NUMPAGES', footerXml.includes('NUMPAGES'));
assert('footer disclaimer', footerXml.includes('本报告由 AI 生成，仅供参考'));
// 页眉（第 2 页起标题）
const headerFiles = Object.keys(zip.files).filter(f => /^word\/header\d+\.xml$/.test(f));
let headerXml = '';
for (const f of headerFiles) headerXml += await zip.file(f).async('string');
assert('header title', headerXml.includes('示例：The Power of Habits'));

let failed = 0;
for (const [name, ok] of checks) {
  if (!ok) { console.error('  ✗', name); failed++; }
}
console.log(`OOXML checks: ${checks.length - failed}/${checks.length} passed`);
if (failed) process.exit(1);

// ── 2b. 无 Buffer 沙箱打包断言（浏览器路径防回归）──
// 浏览器没有 Buffer 全局：历史上 Packer.toBuffer（JSZip nodebuffer）与
// Buffer.from(im.bytes) 在浏览器必然抛错而 Node 回归测不到。这里用 vm 起一个
// 无 Buffer 的 realm 加载 word-report.js 源码，mock 浏览器 API 后跑完整渲染。
{
  const vm = await import('node:vm');
  // 剥 import（行级）与 export 前缀：vm 以普通脚本执行，不认 ESM 语法
  const src = readFileSync(path.join(root, 'public/js/word-report.js'), 'utf8')
    .replace(/^import .*$/gm, '')
    .replace(/^export /gm, '') + gradeForSrc;
  const sandbox = {
    window: {}, navigator: { userAgent: 'NodeSandbox' },
    atob,   // ensureEmbeddableImage 解 data URL 需要（浏览器全局，沙箱须显式注入）
    fetch: async () => { throw new Error('no fetch in sandbox'); },
    createImageBitmap: async () => { throw new Error('no createImageBitmap'); },
    Blob: class { constructor(parts, opts) { this.parts = parts; this.type = opts?.type || ''; } },
    document: { createElement: () => { throw new Error('no dom'); } },
    URL,
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);   // 加载源码（renderReportDocx 成为沙箱全局）
  sandbox.docx = docx;             // 渲染调用要注入 docx 库
  // 图片直接注入宿主 realm 的 topicImages（沙箱 realm 里 new 的 Uint8Array 传给
  // 宿主 docx 后 instanceof 判定失败是 vm 跨 realm 特有限制，真实浏览器同 realm
  // 无此问题；data URL → bytes 的解析链路已由 ensureEmbeddableImage 主链路覆盖）
  sandbox.topicImages = [{
    bytes: new Uint8Array(sampleTopicPng),
    kind: 'png',
  }];
  const blob = await vm.runInContext(
    `(async () => renderReportDocx(${JSON.stringify(exampleData)}, { docx, topicImages: topicImages, cjkFonts: { song: 'SimSun', kai: 'KaiTi' } }))()`,
    sandbox, { timeout: 60000, breakOnSigint: true },
  );
  if (!blob || typeof blob.arrayBuffer !== 'function') {
    console.error('  ✗ sandbox (no-Buffer) pack FAILED — 浏览器导出路径回归');
    process.exit(1);
  }
  const ab = await blob.arrayBuffer();
  const head = Buffer.from(ab.slice(0, 2)).toString('latin1');
  if (head !== 'PK') { console.error('  ✗ sandbox blob is not a zip (PK) header'); process.exit(1); }
  // 沙箱产物与主链路产物大小应相近（docx 打包含创建时间戳与随机 media 文件名，
  // 不可能字节一致；但内容相同 → 大小差应在 1KB 内）
  const sandboxDocx = Buffer.from(ab);
  if (Math.abs(sandboxDocx.length - docxBytes.length) > 1024) {
    console.error('  ✗ sandbox docx size differs too much from main docx (', sandboxDocx.length, 'vs', docxBytes.length, ')');
    process.exit(1);
  }
  console.log(`Sandbox no-Buffer pack OK (${sandboxDocx.length} bytes, PK header, ~main ${docxBytes.length})`);
}

// ── 3. 真 Word 打开 + 另存 PDF（COM，金标准渲染）──
const wordPdf = path.join(testDir, 'report-example-word.pdf');
let usedWord = false;
try {
  execFileSync('powershell', ['-NoProfile', '-Command', `
$ErrorActionPreference = 'Stop'
$w = New-Object -ComObject Word.Application
$w.Visible = $false
$w.DisplayAlerts = 0
try {
  $d = $w.Documents.Open('${docxOut.replace(/\\/g, '\\\\')}', $false, $true)
  $d.ExportAsFixedFormat('${wordPdf.replace(/\\/g, '\\\\')}', 17)  # 17 = wdExportFormatPDF
  $d.Close($false)
} finally { $w.Quit() }
`], { stdio: 'inherit', timeout: 180000 });
  usedWord = existsSync(wordPdf);
  console.log(usedWord ? 'Word COM render OK →' : 'WORD COM SKIPPED（运行了但没产出 PDF，PNG 回退为 pdf-lib 版渲染，字形非真机）:', wordPdf);
} catch (e) {
  // 注意：usedWord=false 时下方 PNG 是 pdf-lib 产物渲染（Node 无系统字体，字形空），
  // 不能当真机渲染证据使用
  console.log('WORD COM SKIPPED（本机无 Word 或转换失败，PNG 回退为 pdf-lib 版渲染）:', e.message.split('\n')[0]);
}

// ── 4. pdf.js 渲染 PNG（优先用真实 Word 导出的 PDF；否则回退 pdf-lib 产物）──
const pdfjs = require('pdfjs-dist/legacy/build/pdf.js');
const { createCanvas } = await import('@napi-rs/canvas');
// pdf.js 3.11 在渲染含图像对象的页面（真 Word PDF 带 docx 图片）时会用内部
// canvasFactory require 'canvas' 包（未安装）——注入 @napi-rs/canvas 实现
class NapiCanvasFactory {
  create(w, h) { const c = createCanvas(w, h); return { canvas: c, context: c.getContext('2d') }; }
  reset(cc, w, h) { cc.canvas.width = w; cc.canvas.height = h; }
  destroy(cc) { cc.canvas.width = 0; cc.canvas.height = 0; }
}
const canvasFactory = new NapiCanvasFactory();
const renderTarget = usedWord ? wordPdf : pdfOut;
const doc = await pdfjs.getDocument({
  data: new Uint8Array(readFileSync(renderTarget)),
  cMapUrl: path.relative(process.cwd(), path.join(root, 'node_modules/pdfjs-dist/cmaps')).replace(/\\/g, '/') + '/',
  cMapPacked: true,
  useSystemFonts: true,
  canvasFactory,
}).promise;
console.log('render target:', path.basename(renderTarget), 'pages:', doc.numPages);

let allText = '';
for (let i = 1; i <= doc.numPages; i++) {
  const page = await doc.getPage(i);
  const tc = await page.getTextContent();
  allText += tc.items.map(it => it.str).join('');
  const viewport = page.getViewport({ scale: 1.6 });
  const canvas = createCanvas(viewport.width, viewport.height);
  const ctx = canvas.getContext('2d');
  await page.render({ canvasContext: ctx, viewport, background: '#ffffff', canvasFactory }).promise;
  const png = path.join(testDir, `report-example-word-p${i}.png`);
  writeFileSync(png, canvas.toBuffer('image/png'));
}
console.log('PNG pages rendered:', doc.numPages);

// 关键内容断言（渲染后的文本层；Word 转 PDF 的文本层与 docx 内容一致）
const flat = allText.replace(/\s+/g, '');
const musts = ['示例：ThePowerofHabits', '题目', '各稿得分总览', '第一稿批改', '第二稿批改',
  '得分与依据', '突出优点', '主要问题', '问题清单', '修改稿', '提升建议', '较上一稿',
  '+4分', '本报告由AI生成', 'Goodhabits', '熬夜'.length ? '熬夜' : '', 'Inconclusion'];
const missing = musts.filter(m => m && !flat.includes(m));
if (missing.length) { console.error('MISSING TEXT:', missing); process.exit(1); }
console.log('ALL KEY TEXT PRESENT ✓');
console.log('EXAMPLE DONE →', testDir);

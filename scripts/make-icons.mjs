// ============================================================
// make-icons.mjs — PWA 图标全套切片（2026-11-29）
// 用仓库已有 devDependency @napi-rs/canvas（Skia）本地生成，零新增依赖、零外呼。
//
// 用法：node scripts/make-icons.mjs [源图路径]（相对路径按仓库根解析）
//   源图默认 scripts/assets/icon-source.png（当前=博客 gravatar 头像，用户拍板暂用，
//   未来换品牌图标 = 覆盖该文件后重跑本脚本）。源图放 scripts/assets/ 而非
//   public/——纯生成源，不需要被部署发布。
//   ⚠️ 换图时产物 URL 不变：iOS/Android 对主屏图标缓存持久，老用户看不到新图——
//   重掷品牌图标时应同步给 manifest icons src 与 HTML apple-touch-icon 加 ?v= 戳。
//
// 产物（全部进 public/icons/，边缘直出零计费）：
//   apple-touch-icon.png    180×180  iOS 添加到主屏幕（full-bleed 方形，iOS 自裁圆角）
//   icon-192/512.png        any      Android/桌面 Chrome 常规图标
//   icon-maskable-192/512   maskable Android 自适应图标（图形内缩 10%，白底，圆裁不伤主体）
// ============================================================
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = resolve(ROOT, 'public/icons');
const SRC = process.argv[2] ? resolve(ROOT, process.argv[2]) : resolve(ROOT, 'scripts/assets/icon-source.png');

const img = await loadImage(SRC);
console.log(`源图：${SRC}（${img.width}×${img.height}）`);

/** cover 裁切绘制：按比例铺满 size×size，居中裁掉多余部分 */
function drawCover(ctx, size) {
  const scale = Math.max(size / img.width, size / img.height);
  const w = img.width * scale;
  const h = img.height * scale;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
}

/** 生成一张图标 */
function make(size, { maskable = false } = {}) {
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext('2d');
  if (maskable) {
    // maskable 安全区：外围各 10% 不得放关键内容（Android 圆形/圆角裁切）。
    // 白底 + 主体缩到中央 80%——头像类源图最稳妥的通用处理。
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, size, size);
    const inner = size * 0.8;
    const scale = Math.max(inner / img.width, inner / img.height);
    const w = img.width * scale;
    const h = img.height * scale;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
  } else {
    drawCover(ctx, size);
  }
  return canvas.toBuffer('image/png');
}

mkdirSync(OUT_DIR, { recursive: true });
const outputs = [
  ['apple-touch-icon.png', 180, {}],
  ['icon-192.png', 192, {}],
  ['icon-512.png', 512, {}],
  ['icon-maskable-192.png', 192, { maskable: true }],
  ['icon-maskable-512.png', 512, { maskable: true }],
];
for (const [name, size, opts] of outputs) {
  writeFileSync(resolve(OUT_DIR, name), make(size, opts));
  console.log(`✓ ${name}（${size}×${size}${opts.maskable ? ' maskable' : ''}）`);
}

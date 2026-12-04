// ============================================================
// inflight.ts — heavy 请求并发锁（同用户在飞 1 笔）
// 模块级 Map（Workers 每 isolate 各一份，近似保护够用）；
// 免费档与付费档占用，BYOK 不占。TTL 防 isolate 异常终止后永久残留。
// ============================================================

const inflight = new Map<string, { ts: number; token: string }>();
// 必须 ≥ 最深批改链总时长。v0.2 P6 各阶段预算放宽后链最坏 ~32min（Workflow ai-chain step timeout）。
// 锁先于请求过期的话，长思考请求运行中途同用户可并发第二笔（双倍烧上游）。40min = 最坏链 + 缓冲。
// ⚠️ 须与 billing HOLD_TTL_MS 联动——改一个必须同步改另一个（billing 侧已同步为 40min，
// 见 Yuer6327-billing/src/wallet.ts:21；长链跑到一半预扣就过期被 cron 释放，settle 时余额可能已被花掉）。
const LOCK_TTL_MS = 40 * 60_000;

export function tryAcquire(userId: string): string | null {
  // 惰性清扫：过期条目原本只在同一用户再次 acquire 时被覆盖，
  // 其他用户的条目会一直留到 isolate 回收——顺带删掉，防长命 isolate 缓慢膨胀
  const now = Date.now();
  for (const [k, v] of inflight) {
    if (now - v.ts >= LOCK_TTL_MS) inflight.delete(k);
  }
  const current = inflight.get(userId);
  if (current && now - current.ts < LOCK_TTL_MS) return null;
  const token = crypto.randomUUID();
  inflight.set(userId, { ts: now, token });
  return token;
}

export function releaseSlot(userId: string, token: string | null): void {
  if (token && inflight.get(userId)?.token === token) inflight.delete(userId);
}

/** 只查不占：批改（P2 起锁在 D1 任务行）提交时尽力互查本 isolate 内的 polish/OCR 在飞锁。
 *  已知不对称（审计 R1-B 🟡-2）：polish/OCR → 批改方向由润色/OCR 侧 hasRunningReviewJob
 *  可靠互斥（D1）；反向（润色/OCR 运行中提交批改）只有本函数的同 isolate 尽力互查，
 *  跨 isolate 存在双烧窗口（与旧全 Map 时代同级、非回归）。闭合需 polish/OCR 也落 D1
 *  运行行——低频短任务，暂不做。 */
export function peekInflight(userId: string): boolean {
  const v = inflight.get(userId);
  return !!v && Date.now() - v.ts < LOCK_TTL_MS;
}

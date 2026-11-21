// ============================================================
// swr.ts — isolate 内存 TTL 缓存（stale-while-revalidate 语义）
// ============================================================
// 与统一认证平台（auth.yuer6327.top）同款处理逻辑：
// 读路径先回缓存（TTL 内免一次 billing binding 往返），过期走 fetcher 复验；
// 计费绑定抖动时按 STALE_FALLBACK_MAX_MS 回退旧值，保证页面仍可渲染。
//
// 一致性边界（审计要点）：
//   - isolate 内存缓存只在单实例内有效，多实例各存各的；跨实例的读不一致
//     最长窗口 = TTL（45s）。缓存的是「读视图」，金额类展示可接受；
//   - 一切写路径（settle/release/redeem/byokSet，见 utils/billing.ts）成功后
//     统一 swrClearAll()，本实例内的缓存立即失效——绝不展示写操作前的旧余额。
// ============================================================

interface Entry<T> { value: T; ts: number; }

const store = new Map<string, Entry<unknown>>();
const MAX_ENTRIES = 300;
const STALE_FALLBACK_MAX_MS = 10 * 60_000;

export function swrGet<T>(key: string, ttlMs: number): { value: T; ageMs: number } | null {
  const e = store.get(key) as Entry<T> | undefined;
  if (!e) return null;
  const ageMs = Date.now() - e.ts;
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > ttlMs) return null;
  return { value: e.value, ageMs };
}

/** 不看 TTL：仅用于故障回退（调用方自行校验 ageMs 上限） */
export function swrGetStale<T>(key: string): { value: T; ageMs: number } | null {
  const e = store.get(key) as Entry<T> | undefined;
  if (!e) return null;
  return { value: e.value, ageMs: Date.now() - e.ts };
}

export function swrPut<T>(key: string, value: T): void {
  if (store.size >= MAX_ENTRIES) {
    // 先清过期，仍超限再淘汰最旧一半，保证内存有界
    const now = Date.now();
    for (const [k, v] of store) {
      if (now - v.ts > STALE_FALLBACK_MAX_MS) store.delete(k);
    }
    if (store.size >= MAX_ENTRIES) {
      const half = Math.floor(MAX_ENTRIES / 2);
      let n = 0;
      for (const k of store.keys()) {
        store.delete(k);
        if (++n >= half) break;
      }
    }
  }
  store.set(key, { value, ts: Date.now() });
}

/** SWR 包装：新鲜缓存直接回；过期/未命中走 fetcher 并写回；fetcher 失败且存在
 *  旧值（≤10min）→ 回退旧值（ageMs 为真实年龄），否则原样抛出。 */
export async function swrWrap<T>(key: string, ttlMs: number, fetcher: () => Promise<T>): Promise<{ value: T; ageMs: number }> {
  const fresh = swrGet<T>(key, ttlMs);
  if (fresh) return fresh;
  try {
    const value = await fetcher();
    swrPut(key, value);
    return { value, ageMs: 0 };
  } catch (err) {
    const stale = swrGetStale<T>(key);
    if (stale && stale.ageMs <= STALE_FALLBACK_MAX_MS) return stale;
    throw err;
  }
}

/** 全量失效（写路径成功后调用） */
export function swrClearAll(): void {
  store.clear();
}

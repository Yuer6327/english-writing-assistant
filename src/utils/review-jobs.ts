// ============================================================
// review-jobs.ts — 批改任务账本（P1/P2，2026-11-28）
// 批改迁 Cloudflare Workflows 后：POST 立即返回 job_id，工作流异步执行并在此表落状态。
// 本表同时承担并发锁（uq_review_jobs_running 部分唯一索引，跨 isolate 可靠），
// 替代旧进程内 Map 的 review 锁位（polish/OCR 仍用 Map + 本表运行中查询互查）。
// 状态机：running → complete | failed | canceled；finalize 只允许一次（幂等）。
// ============================================================

import type { Env } from '../types';
import * as billing from './billing';

export interface ReviewJobRow {
  id: string;
  user_id: string;
  essay_id: number;
  draft_id: number;
  mode: string;
  lane: string;
  status: 'running' | 'complete' | 'failed' | 'canceled';
  hold_id: string | null;
  hold_mode: string;
  started_at: number;
  finished_at: number | null;
  result_json: string | null;
  error: string | null;
  review_id: number | null;
  /** v0.2 P2：批改阶段（纯观测，前端动画信号源；不参与状态机/锁/对账） */
  stage: ReviewStage | null;
  /** v0.2 P3：三发评价要点 JSON（纯观测，前端批改中思考流；不参与状态机/锁/对账） */
  thoughts: string | null;
}

/** 批改阶段（v0.2 P2）。前端「两位评分员小人思考」动画按它切换画面；
 *  `arbitrating` = 两发评分差异 >2，喊第三位小人出场。 */
export type ReviewStage =
  | 'queued'        // 已入队，工作流未起跑
  | 'detecting'     // 注入检测（jev 判定引擎 / agnes 回落）
  | 'toning'        // 定调：jev 印象分
  | 'evaluating'    // 三发分项独立评价（内容 / 语言 / 结构）
  | 'scoring'       // 两发带评价的独立评分
  | 'arbitrating'   // 差异 >2 → 权威评分（第三位小人）
  | 'writing'       // 主调用：按定档写 basis / issues / 修改稿
  | 'persisting';   // 结算 + 落库

/**
 * 写阶段（v0.2 P2）。**纯观测、绝不阻塞批改**：任何失败都吞掉只记日志——
 * 动画信号丢了只是退回「无阶段」的旧体验，绝不能因此让批改失败或变慢。
 * 不加 status 条件：stage 与状态机正交（running 行随时可写；终态行写了也无害）。
 */
export async function setReviewStage(env: Env, id: string, stage: ReviewStage): Promise<void> {
  try {
    await env.DB.prepare('UPDATE review_jobs SET stage = ?, updated_at = ? WHERE id = ?')
      .bind(stage, Date.now(), id).run();
  } catch (err) {
    console.error(`[review-jobs] stage 写入失败（忽略，不影响批改）:`,
      err instanceof Error ? err.message : err);
  }
}

/** 三发分项评价的维度名（与 services/review-job.ts 的 evalSpecs 同源语义） */
export type ThoughtDim = 'content' | 'language' | 'organization';

/** thoughts 列的 JSON 形态：每维一段已截断的要点摘要（前端展示用） */
export interface ReviewThoughts {
  content?: string;
  language?: string;
  organization?: string;
}

/** 单维要点摘要的长度上限（字符）。防 D1 行膨胀：三条合计 ≤ 约 1.2KB */
const THOUGHT_MAX_LEN = 400;

/** thoughts 里各维度的 JSON 路径（键名只在类型联合里，路径整体作为绑定参数，不拼进 SQL 文本） */
const THOUGHT_PATH: Record<ThoughtDim, string> = {
  content: '$.content', language: '$.language', organization: '$.organization',
};

/**
 * 写「评价要点」（v0.2.3）：让前端在批改中就能把评分员的观察打进气泡。
 * **纯观测、绝不阻塞批改**：与 setReviewStage 同策略——任何失败都吞掉只记日志，
 * 信号丢了只是退回「批改中气泡留白」的旧体验，绝不能因此让批改失败或变慢。
 *
 * 写入是**单条 SQL 原子合并**（json_set）：三发评价同一批返回，调用方在同一事件循环里
 * 连发三次写入。任何「先读后写」的合并在这里都必然丢数据——三次读全都早于任何一次写，
 * 后写的整列覆盖先写的，最后只剩一维（2026-12-05 线上实测：三发评价全部成功，
 * thoughts 里却只有 organization）。单条语句由数据库串行执行，天然无竞态，
 * 不需要事务或行锁，调用点也无需 await。
 * - json_quote 必须加：json_set 把文本值当 JSON 解析，普通句子会报 malformed JSON；
 * - 起点不是「合法的 JSON 对象」（NULL / 空串 / 脏数据 / 数组 / 标量）时从 '{}' 起算
 *   （json_valid 必须写在 json_type 前面短路：json_type 遇到非法 JSON 会抛错）；
 * - job 行不存在（已清扫/已删）→ 更新 0 行，无副作用。
 */
export async function appendReviewThought(
  env: Env, id: string, dim: ThoughtDim, text: string,
): Promise<void> {
  try {
    await env.DB.prepare(
      `UPDATE review_jobs
          SET thoughts = json_set(
                CASE WHEN json_valid(thoughts) AND json_type(thoughts) = 'object' THEN thoughts ELSE '{}' END,
                ?, json_quote(?)),
              updated_at = ?
        WHERE id = ?`,
    ).bind(THOUGHT_PATH[dim], text.slice(0, THOUGHT_MAX_LEN), Date.now(), id).run();
  } catch (err) {
    console.error(`[review-jobs] thoughts 写入失败（忽略，不影响批改）:`,
      err instanceof Error ? err.message : err);
  }
}

/** 解析 thoughts 列：脏数据一律回落空对象（观测字段，绝不能因解析失败影响批改或轮询） */
export function parseThoughts(v: unknown): ReviewThoughts {
  if (typeof v !== 'string' || !v) return {};
  try {
    const j = JSON.parse(v) as Record<string, unknown>;
    if (!j || typeof j !== 'object') return {};
    const out: ReviewThoughts = {};
    for (const dim of ['content', 'language', 'organization'] as const) {
      if (typeof j[dim] === 'string' && j[dim]) out[dim] = j[dim] as string;
    }
    return out;
  } catch { return {}; }
}

/** running 任务的超时兜底线：v0.2 P6 各阶段预算放宽后链最坏 ~32min（Workflow step timeout），
 *  40min 之内必已完成或已 errored（工作流 run() 的 catch 会 finalize）；超线即视为引擎侧异常（卡死/丢实例）。
 *  ⚠️ 必须 > Workflow ai-chain step timeout（32min），否则清扫会抢在链完成前把它标 failed。 */
export const REVIEW_JOB_STALE_MS = 40 * 60_000;
/** 已结束任务（含 result_json 大对象）的保留期：前端早已消费，48h 后修剪防表无限增长。 */
export const REVIEW_JOB_PRUNE_MS = 48 * 3600_000;

/** 创建批改任务行（并即获取并发锁）：同用户已有 platform 批改在飞时 UNIQUE 冲突上抛。
 *  id = UUID，同时用作 workflow instance id（字符规则兼容）。 */
export async function createReviewJob(
  env: Env,
  p: { userId: string; essayId: number; draftId: number; mode: 'platform' | 'byok'; lane: string; holdId: string | null; holdMode: string; startedAt: number },
): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO review_jobs (id, user_id, essay_id, draft_id, mode, lane, status, hold_id, hold_mode, started_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?)`,
  ).bind(id, p.userId, p.essayId, p.draftId, p.mode, p.lane, p.holdId, p.holdMode, p.startedAt, Date.now()).run();
  return id;
}

/** 终态化（幂等）：只有 running 行会被更新——persist 步与兜底 catch / cron 清扫并发时先到先得。
 *  返回是否真的发生了终态迁移（false = 行已是终态/不存在）。 */
export async function finalizeReviewJob(
  env: Env,
  id: string,
  status: 'complete' | 'failed' | 'canceled',
  resultJson?: string,
  errorBody?: Record<string, unknown>,
): Promise<boolean> {
  const r = await env.DB.prepare(
    `UPDATE review_jobs SET status = ?, result_json = ?, error = ?, finished_at = ?, updated_at = ?
     WHERE id = ? AND status = 'running'`,
  ).bind(status, resultJson ?? null, errorBody ? JSON.stringify(errorBody) : null, Date.now(), Date.now(), id).run();
  return !!r.meta.changes;
}

/** 晚到 persist 的自愈（审计 R2 🟠-1 窗口 3）：清扫已把 running 标成 failed、链却仍完成
 *  并落库了 review（markJobReviewId 不看 status 照常回填）→ finalize 'complete' 会落 0 行。
 *  此处允许 failed → complete 的单向翻正（仅当 review_id 非空，即 review 确在库）。
 *  返回是否翻正成功。 */
export async function recoverToComplete(env: Env, id: string, resultJson: string): Promise<boolean> {
  const r = await env.DB.prepare(
    `UPDATE review_jobs SET status = 'complete', result_json = ?, error = NULL, finished_at = ?, updated_at = ?
     WHERE id = ? AND status = 'failed' AND review_id IS NOT NULL`,
  ).bind(resultJson, Date.now(), Date.now(), id).run();
  return !!r.meta.changes;
}

/** 查任务（可选 owner 校验；job 不存在或非本人一律 404 语义）。 */
export async function getReviewJob(env: Env, id: string, userId?: string): Promise<ReviewJobRow | null> {
  const row = await env.DB.prepare(
    `SELECT id, user_id, essay_id, draft_id, mode, lane, status, hold_id, hold_mode,
            started_at, finished_at, result_json, error, review_id, stage, thoughts
     FROM review_jobs WHERE id = ?`,
  ).bind(id).first<ReviewJobRow>();
  if (!row) return null;
  if (userId && row.user_id !== userId) return null;
  return row;
}

/** persist 步在 review INSERT 成功后立即回填 review_id（对账依据；best-effort，D1 抖动
 *  时 run() catch / 清扫会看到 NULL 走 failed 路径——窗口极窄且随后的重试 finalize 兜底）。 */
export async function markJobReviewId(env: Env, id: string, reviewId: number): Promise<void> {
  await env.DB.prepare('UPDATE review_jobs SET review_id = ?, updated_at = ? WHERE id = ?')
    .bind(reviewId, Date.now(), id).run();
}

/** 统一的「失败收口」：review 已落库（review_id 非空）时绝不许标 failed——标了用户就会重试，
 *  付费车道裸 INSERT 再次扣费（审计 R1-B 🟠-1）。此时补一个最小 complete 体：
 *  {review_id, persisted:true, recovered:true}——前端 finishReview 只按 review_id reload 详情，
 *  无需 result 字段即可正确渲染。review 未落库才标 failed。
 *  审计 R2 🟠-1 窗口 1：对账 SELECT 失败 ≠ 查不到——抛错时上抛（调用方各自的容错策略处理：
 *  run() catch 静默留 running 下轮重试、cron 逐 job 容错、GET 返回 running），**绝不在未知态
 *  标 failed**。返回最终状态 {status, resultJson}（供 GET 用真实终态而非陈旧快照，🟡-2）。 */
export async function finalizeJobAfterFailure(
  env: Env, id: string, errorBody: Record<string, unknown>,
): Promise<{ status: 'complete' | 'failed'; resultJson: string | null }> {
  const row = await env.DB.prepare(
    'SELECT review_id FROM review_jobs WHERE id = ?',
  ).bind(id).first<{ review_id: number | null }>();
  if (row?.review_id) {
    const resultJson = JSON.stringify({ review_id: row.review_id, persisted: true, recovered: true });
    await finalizeReviewJob(env, id, 'complete', resultJson);
    console.error(`[review-jobs] job ${id} 的 review 已落库但收尾中断 → 补记 complete（recovered）`);
    return { status: 'complete', resultJson };
  }
  await finalizeReviewJob(env, id, 'failed', undefined, errorBody);
  return { status: 'failed', resultJson: null };
}

/** 同用户是否有 platform 批改在飞（polish/OCR 与批改互斥的成本闸，跨 isolate 可靠）。 */
export async function hasRunningReviewJob(env: Env, userId: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS x FROM review_jobs WHERE user_id = ? AND status = 'running' AND mode = 'platform' LIMIT 1`,
  ).bind(userId).first<{ x: number }>();
  return !!row;
}

/** 取同用户在飞的 platform 批改任务（429 响应携带 active_job_id，前端可订阅它的进度）。 */
export async function getRunningReviewJob(env: Env, userId: string): Promise<Pick<ReviewJobRow, 'id' | 'started_at'> | null> {
  return await env.DB.prepare(
    `SELECT id, started_at FROM review_jobs WHERE user_id = ? AND status = 'running' AND mode = 'platform'
     ORDER BY started_at DESC LIMIT 1`,
  ).bind(userId).first<{ id: string; started_at: number }>();
}

/** 删除刚创建还未派发的任务行（工作流实例创建失败时的回滚；正常终态走 finalize 不走这里）。 */
export async function deleteReviewJob(env: Env, id: string): Promise<void> {
  await env.DB.prepare('DELETE FROM review_jobs WHERE id = ? AND status = ?').bind(id, 'running').run();
}

/** cron / GET 懒清扫：超时 running 行终态化 + 释放预扣 + 尽力取消实例；超保留期行修剪。
 *  运行中实例的取消是尽力而为（引擎不保证中断在途 fetch——#30659；上游调用自带 deadline，
 *  白烧有上界）。review 已落库的行走 finalizeJobAfterFailure 补记 complete（绝不标 failed，
 *  审计 R1-B 🟠-1）。返回处理数量供日志观测。 */
export async function sweepReviewJobs(env: Env): Promise<{ finalized: number; pruned: number }> {
  let finalized = 0;
  const stale = await env.DB.prepare(
    `SELECT id, user_id, hold_id, hold_mode, review_id FROM review_jobs
     WHERE status = 'running' AND started_at < ?`,
  ).bind(Date.now() - REVIEW_JOB_STALE_MS).all<{ id: string; user_id: string; hold_id: string | null; hold_mode: string; review_id: number | null }>();
  for (const j of stale.results) {
    // 逐 job 容错：单个 job 的对账 SELECT 抛错（未知态）只跳过它，下轮重扫（审计 R2 🟠-1 窗口 1）
    try {
      await finalizeJobAfterFailure(env, j.id,
        { error: '批改任务超时（后台执行未在预期时间内完成），请重试', code: 'job_stale' });
    } catch (err) {
      console.error(`[review-jobs] job ${j.id} 终态化对账失败（留待下轮）:`, err instanceof Error ? err.message : err);
      continue;
    }
    if (j.hold_mode === 'hold' && j.hold_id) {
      await billing.releaseQuietly(env, j.hold_id, j.user_id);
    }
    // review 已落库的实例不取消（让它把 persist 收尾做完；超时护栏由 deadline 保证）
    if (!j.review_id) {
      try {
        const inst = await env.REVIEW_WORKFLOW.get(j.id);
        // cancel() 在现行运行时存在；安装版 workers-types 的 WorkflowInstance 类型滞后 → 结构化断言
        await (inst as unknown as { cancel: () => Promise<void> }).cancel();
      } catch { /* 实例不存在/已结束——目标状态已达成 */ }
    }
    finalized++;
  }
  const pruned = await env.DB.prepare(
    `DELETE FROM review_jobs WHERE status != 'running' AND finished_at < ?`,
  ).bind(Date.now() - REVIEW_JOB_PRUNE_MS).run();
  if (finalized || pruned.meta.changes) {
    console.log(`[review-jobs] 清扫：终态化 ${finalized}，修剪 ${pruned.meta.changes}`);
  }
  return { finalized, pruned: pruned.meta.changes };
}

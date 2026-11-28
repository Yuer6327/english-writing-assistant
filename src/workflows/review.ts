// ============================================================
// workflows/review.ts — 批改工作流入口（P2 迁移，2026-11-28）
// 三步编排：prepare（可重试纯读）→ ai-chain（禁自动重试的攻防+评分链）→ persist（幂等落库）。
// 拆分原则与每步的 retries/timeout 论证见 services/review-job.ts 头注。
// instance id = review_jobs.id（UUID），job 行是权威状态（本实例的 output 仅作观测）。
// ============================================================

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import type { Env } from '../types';
import { prepareReview, runReviewChain, persistReview, type ReviewJobParams, type ReviewPrep, type ReviewChainState } from '../services/review-job';
import { finalizeReviewJob } from '../utils/review-jobs';
import * as billing from '../utils/billing';
import { friendlyAIError } from '../utils/ai';

/** 批改工作流：三步编排 prepare → ai-chain → persist（论证见 services/review-job.ts 头注）。
 *  instance id = review_jobs.id（UUID）；job 行是前端可见的权威状态，本实例 output 仅作观测。
 *  ⚠️ 类型注记：安装版 workers-types 的 run(event, step) 是 GA 前旧签名；现行运行时是
 *  run(event, env, ctx)（官方 get-started）。为同时满足类型与运行时：env 走基类保证的
 *  this.env（构造函数注入，与参数序无关）；step 用可选第三参 + 兜底解析（旧运行时则落在
 *  第二参）。 */
export class ReviewWorkflow extends WorkflowEntrypoint<Env, ReviewJobParams> {
  async run(
    event: WorkflowEvent<ReviewJobParams>,
    runtimeEnvOrStep?: Env | WorkflowStep,
    runtimeCtx?: { step: WorkflowStep },
  ) {
    const env: Env = this.env ?? (runtimeEnvOrStep as Env);
    // 现行 GA 运行时：ctx.step；防御性兜底旧签名（第二参即 step）
    const step: WorkflowStep = runtimeCtx?.step ?? (runtimeEnvOrStep as WorkflowStep);
    const p = event.payload;
    try {
      // step 1：纯读 + 配置解析。可安全重试（billing/D1 瞬时抖动）。
      // （回调返回标注 Promise<any>：安装版 workers-types 的 do 泛型要求 Serializable<T> 且
      //  与我们的形状不兼容——实际对象全是可结构化克隆的纯数据，类型滞后所致，运行时无差别。）
      const prep: ReviewPrep = await step.do('prepare', {
        retries: { limit: 2, delay: '2 seconds' },
        timeout: '1 minute',
      }, (): Promise<any> => prepareReview(env, p));
      if (prep.fail) {
        // 提交与执行之间的竞态（稿件被删 / 配置失效）：释放预扣 + job 终态 failed
        await finalizeReviewJob(env, p.jobId, 'failed', undefined, prep.fail.body);
        await billing.releaseQuietly(env, p.holdInfo.holdId, p.userId);
        return prep.fail;
      }
      // step 2：AI 链。retries limit=0 —— 重试语义由链内既有策略承担（主调用严格重试一次、
      // 超时/配置类不重试、aux fail-open），step 级重试会造成整链双烧。delay 为类型必填、
      // limit=0 时永不生效。
      // timeout 取 13 分钟：链最坏 ~12.4min（辅助 cap ~145s + 主调用 budgetMs 600s）+ 步开销。
      const chain: ReviewChainState = await step.do('ai-chain', {
        retries: { limit: 0, delay: '1 second' },
        timeout: '13 minutes',
      }, (): Promise<any> => runReviewChain(env, p, prep));
      // step 3：结算 + 落库 + 计次 + job 终态（persistReview 内部已含失败处理）。
      const resp = await step.do('persist', {
        retries: { limit: 0, delay: '1 second' },
        timeout: '3 minutes',
      }, (): Promise<any> => persistReview(env, p, prep, chain)) as { status: number; body: Record<string, unknown> };
      return resp;
    } catch (err) {
      // 兜底：任何步骤意外失败（含引擎中断）都保证 job 行终态化 + 释放预扣。
      // finalize 幂等（只更新 running 行）；releaseQuietly 对已结算/不存在 hold 是 no-op。
      console.error('[review-job] 工作流意外失败:', err instanceof Error ? err.message : err);
      await finalizeReviewJob(env, p.jobId, 'failed', undefined, { error: friendlyAIError(err) }).catch(() => {});
      await billing.releaseQuietly(env, p.holdInfo.holdId, p.userId).catch(() => {});
      // 上抛让 instance 置为 errored（平台侧可排查）；job 行是前端可见的权威状态
      throw err;
    }
  }
}

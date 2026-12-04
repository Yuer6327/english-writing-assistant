// ============================================================
// workflows/review.ts — 批改工作流入口（P2 迁移，2026-11-28）
// 三步编排：prepare（可重试纯读）→ ai-chain（禁自动重试的攻防+评分链）→ persist（幂等落库）。
// 拆分原则与每步的 retries/timeout 论证见 services/review-job.ts 头注。
// instance id = review_jobs.id（UUID），job 行是权威状态（本实例的 output 仅作观测）。
// ============================================================

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import type { Env } from '../types';
import { prepareReview, runReviewChain, persistReview, type ReviewJobParams, type ReviewPrep, type ReviewChainState } from '../services/review-job';
import { finalizeJobAfterFailure, setReviewStage } from '../utils/review-jobs';
import * as billing from '../utils/billing';
import { friendlyAIError } from '../utils/ai';

/** 批改工作流：三步编排 prepare → ai-chain → persist（论证见 services/review-job.ts 头注）。
 *  instance id = review_jobs.id（UUID）；job 行是前端可见的权威状态，本实例 output 仅作观测。
 *  ⚠️ 类型注记（审计 R1-B 🟡-6 修正）：安装版 workers-types 的 WorkflowEntrypoint.run 声明
 *  为 (event, step)，env 恒由基类构造注入（this.env）——本实现因此不依赖第二参的语义：
 *  env 只取 this.env，step 的解析对两种参数序（现行 GA 与旧签名）都成立。入口做 env 形状
 *  断言，未来运行时再变会显式报错而非静默错绑。 */
export class ReviewWorkflow extends WorkflowEntrypoint<Env, ReviewJobParams> {
  async run(
    event: WorkflowEvent<ReviewJobParams>,
    runtimeEnvOrStep?: Env | WorkflowStep,
    runtimeCtx?: { step: WorkflowStep },
  ) {
    const env: Env = this.env ?? (runtimeEnvOrStep as Env);
    // env 形状断言：绑定异常（运行时变更/错绑）在此显式报错，而不是让所有 job 静默 failed
    if (!env || typeof (env as unknown as { DB?: { prepare?: unknown } }).DB?.prepare !== 'function') {
      throw new Error('[review-job] 工作流 env 注入异常（DB 绑定缺失）');
    }
    // step 解析：现行 GA（如传第三参）用 ctx.step；旧签名序下第二参即 step
    const step: WorkflowStep = runtimeCtx?.step ?? (runtimeEnvOrStep as WorkflowStep);
    const p = event.payload;
    try {
      // v0.2 P2：stage 是纯观测信号（前端动画），写失败已在 setReviewStage 内吞掉，绝不阻塞批改。
      await setReviewStage(env, p.jobId, 'queued');
      // step 1：纯读 + 配置解析。可安全重试（billing/D1 瞬时抖动）。
      // （回调返回标注 Promise<any>：安装版 workers-types 的 do 泛型要求 Serializable<T> 且
      //  与我们的形状不兼容——实际对象全是可结构化克隆的纯数据，类型滞后所致，运行时无差别。）
      const prep: ReviewPrep = await step.do('prepare', {
        retries: { limit: 2, delay: '2 seconds' },
        timeout: '1 minute',
      }, (): Promise<any> => prepareReview(env, p));
      if (prep.fail) {
        // 提交与执行之间的竞态（稿件被删 / 配置失效 / 排队超时）：释放预扣 + job 终态 failed
        //（此时尚无任何上游调用与落库，review_id 必为空 → 助手按 failed 收口）
        await finalizeJobAfterFailure(env, p.jobId, prep.fail.body);
        await billing.releaseQuietly(env, p.holdInfo.holdId, p.userId);
        return prep.fail;
      }
      // step 2：AI 链。retries limit=0 —— 重试语义由链内既有策略承担（主调用严格重试一次、
      // 超时/配置类不重试、aux fail-open），step 级重试会造成整链双烧。delay 为类型必填、
      // limit=0 时永不生效。
      // timeout 13min → 32min（v0.2 P6）：各阶段预算放宽后链最坏时长变长
      // （题图 90s + 检测 60s×2 + 定调 45s + 评价 180s + 评分 180s + 仲裁 180s + 主调用 600s ≈ 23min，
      //  加上 step 开销与 D1 往返）；必须 > 链总天花板 CHAIN_CEILING_MS（30min）才不会白跑。
      const chain: ReviewChainState = await step.do('ai-chain', {
        retries: { limit: 0, delay: '1 second' },
        timeout: '32 minutes',
      }, (): Promise<any> => runReviewChain(env, p, prep));
      // step 3：结算 + 落库 + 计次 + job 终态（persistReview 内部已含失败处理）。
      await setReviewStage(env, p.jobId, 'persisting');
      const resp = await step.do('persist', {
        retries: { limit: 0, delay: '1 second' },
        timeout: '3 minutes',
      }, (): Promise<any> => persistReview(env, p, prep, chain)) as { status: number; body: Record<string, unknown> };
      return resp;
    } catch (err) {
      // 兜底：任何步骤意外失败（含引擎中断）都保证 job 行终态化 + 释放预扣。
      // finalizeJobAfterFailure：review 已落库（review_id 回填过）→ 补记 complete 而非 failed
      //（标 failed 会诱导重试 = 付费双烧，审计 R1-B 🟠-1）；finalize 幂等（只更新 running 行）；
      // releaseQuietly 对已结算/不存在 hold 是 no-op。
      console.error('[review-job] 工作流意外失败:', err instanceof Error ? err.message : err);
      await finalizeJobAfterFailure(env, p.jobId, { error: friendlyAIError(err) }).catch(() => {});
      await billing.releaseQuietly(env, p.holdInfo.holdId, p.userId).catch(() => {});
      // 上抛让 instance 置为 errored（平台侧可排查）；job 行是前端可见的权威状态
      throw err;
    }
  }
}

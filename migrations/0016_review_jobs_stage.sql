-- 2026-12-04（v0.2 P2）：批改任务阶段列 —— 前端「两位评分员小人思考」动画的信号源。
-- 背景：review_jobs 只有 status（running/终态）+ started_at，前端轮询拿不到任何阶段信息，
-- 动画只能做成定时轮播的纯视觉演出。Workflow 内部有 prepare/ai-chain/persist 三个 step 名，
-- 但从未持久化也未对外暴露。
-- stage 是**纯观测字段**：不参与状态机判定、不影响并发锁、不影响 settle/对账，
-- 写失败绝不能阻塞批改（写入全部 try/catch 吞掉）。
-- 幂等：ALTER TABLE ADD COLUMN 重复执行报 duplicate column name，migrate.js 已列为可容错。
ALTER TABLE review_jobs ADD COLUMN stage TEXT;

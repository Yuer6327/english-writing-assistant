// ============================================================
// sample/seed.ts — 新用户注册时预置"完整批改流程"示例作文
// 2026-11-28 工单【D】起改为「骨架行 + content_key」：正文/批改结果存代码常量
// （seed-content.ts 单源），行内只存哨兵与元数据；用户一编辑即 copy-on-write 落真实正文。
// 每用户仍持有自己的 6 行（1 essay + 2 drafts + 2 reviews + 1 polishes）+ 1 行 user_flags，
// 归属/删除/计数/排序/导出全部照旧；frontend 零特殊处理。
// essays.topic_text 保持写真值（261B，3 个读点含注入扫描基准，不值得动——工单 §6.5 取舍）。
// ============================================================

import { V2_TOPIC_TEXT, V2_DRAFT_1, V2_DRAFT_2, V2_REVIEW_1, V2_REVIEW_2, seedReviewRef } from './seed-content';

const wc = (s: string): number => s.trim().split(/\s+/).length;

/** 为新用户预置示例作文（完整批改流程演示）；失败仅记日志，不影响注册 */
export async function seedSampleEssay(db: D1Database, userId: string): Promise<void> {
  const title = '示例：The Power of Habits';
  // 父行定位子查询：essays 用 (user_id, title)（seed 仅在用户 0 篇作文时执行，判定唯一），
  // drafts 用 (essay_id, version)（0003 起 UNIQUE(essay_id, version)，判定确定）
  const essayIdSub = '(SELECT id FROM essays WHERE user_id = ? AND title = ?)';
  const draftIdSub = (v: number) =>
    `(SELECT id FROM drafts WHERE essay_id = ${essayIdSub} AND version = ${v})`;
  try {
    // 全部行同一 batch（D1 batch = 单事务、顺序执行）：此前 5 条顺序写，isolate 中途被回收
    // 会留下永久半成品（seeded 标记已提交、示例作文缺批改/润色且永不重试）
    await db.batch([
      db.prepare(
        `INSERT INTO essays (user_id, title, genre, topic_text, topic_images, custom_prompt)
         VALUES (?, ?, 'sh-gaokao-essay', ?, NULL, NULL)`,
      ).bind(userId, title, V2_TOPIC_TEXT),
      // 一稿骨架：text=''，正文在 SEED_CONTENT['seed:v2:draft:1']；word_count 独立列写真值
      db.prepare(
        `INSERT INTO drafts (essay_id, user_id, version, text, source, word_count, handwriting_score, content_key)
         VALUES (${essayIdSub}, ?, 1, '', 'text', ?, NULL, 'seed:v2:draft:1')`,
      ).bind(userId, title, userId, wc(V2_DRAFT_1)),
      // 批改骨架：result=合法 JSON 哨兵（绝不为空串——json_extract 对非法 JSON 抛错）、
      // score 独立列写真值（列表徽章读 r.score）、reviewed_text=NULL（不误报「已修改」）。
      // 绑定序 = 占位符出现序：draftIdSub 内的 essayIdSub(userId,title) → 外层 essayIdSub
      // (userId,title) → user_id → result → score，共 7 个（审计 R1 🔴：曾漏内层一对）
      db.prepare(
        `INSERT INTO reviews (draft_id, essay_id, user_id, result, score, model, reviewed_text, content_key)
         VALUES (${draftIdSub(1)}, ${essayIdSub}, ?, ?, ?, '示例数据（注册预置）', NULL, 'seed:v2:review:1')`,
      ).bind(userId, title, userId, title, userId, seedReviewRef('seed:v2:review:1'), V2_REVIEW_1.score),
      db.prepare(
        `INSERT INTO drafts (essay_id, user_id, version, text, source, word_count, handwriting_score, content_key)
         VALUES (${essayIdSub}, ?, 2, '', 'text', ?, NULL, 'seed:v2:draft:2')`,
      ).bind(userId, title, userId, wc(V2_DRAFT_2)),
      db.prepare(
        `INSERT INTO reviews (draft_id, essay_id, user_id, result, score, model, reviewed_text, content_key)
         VALUES (${draftIdSub(2)}, ${essayIdSub}, ?, ?, ?, '示例数据（注册预置）', NULL, 'seed:v2:review:2')`,
      ).bind(userId, title, userId, title, userId, seedReviewRef('seed:v2:review:2'), V2_REVIEW_2.score),
      // 精修骨架：polishes.result 只写不读（工单 E5.3），存摘要；fragment 一并置空。
      // 绑定序：essayIdSub(userId,title) → draftIdSub(2) 内的 essayIdSub(userId,title) →
      // user_id → result，共 6 个（审计 R1 🔴：曾漏内层一对）
      db.prepare(
        `INSERT INTO polishes (essay_id, draft_id, user_id, mode, fragment, instruction, result)
         VALUES (${essayIdSub}, ${draftIdSub(2)}, ?, 'fragment', '', '让结尾更有力量', ?)`,
      ).bind(userId, title, userId, title, userId,
        JSON.stringify({ v: 2, kind: 'polish-summary', mode: 'fragment', versions: 3, seed: true })),
    ]);
  } catch (err: any) {
    console.error(`[sample-essay] 预置示例作文失败（不影响注册）: ${err?.message ?? err}`);
    // batch 是原子的（要么全成要么全无）：清掉 seeded 标记让下次访问重试，不留永久半成品
    await db.prepare("DELETE FROM user_flags WHERE user_id = ? AND flag = 'seeded'")
      .bind(userId).run().catch(() => {});
  }
}

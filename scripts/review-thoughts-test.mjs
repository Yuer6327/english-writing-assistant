// thoughts 观测列写入回归（无需任何 AI 调用、无网络）：用 Node 内置 SQLite 复刻 D1 的
// 「一次调用一条语句」语义，验证 appendReviewThought 在线上时序下不丢维度。
//
// 线上时序（2026-12-05 实测丢数据）：三发分项评价同一批返回，调用方在同一个事件循环里
// 连发三次写入。任何「先读后写」的合并在这里都必然丢——三次读全都早于任何一次写。
// 文件里的「反证」一节用旧实现在同一适配器上重放，确认测试本身能复刻这个交错。
//
// 运行：npm run thoughts:test（先 esbuild 打包再跑；需 Node ≥ 22.5 的 node:sqlite，否则跳过）
import { appendReviewThought, parseThoughts } from '../src/utils/review-jobs.ts';

let fail = 0;
const check = (name, cond, extra = '') => {
  if (!cond) fail++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
};

let DatabaseSync;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  console.log('SKIP  thoughts:test 需要 node:sqlite（Node ≥ 22.5），当前 Node 不支持，未执行\n');
  process.exit(0);
}

/** D1 绑定的最小等价物：prepare().bind().run()/first()。语句在方法调用时同步执行，
 *  方法本身返回 Promise——await 之间就是并发交错点，与 D1 一致。 */
const mkEnv = () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE review_jobs (
    id TEXT PRIMARY KEY, stage TEXT, thoughts TEXT, updated_at INTEGER NOT NULL)`);
  const prepare = (sql) => ({
    bind: (...args) => ({
      run: async () => db.prepare(sql).run(...args),
      first: async () => db.prepare(sql).get(...args) ?? null,
    }),
  });
  const insert = (id, thoughts) =>
    db.prepare('INSERT INTO review_jobs (id, stage, thoughts, updated_at) VALUES (?, ?, ?, ?)').run(id, 'evaluating', thoughts, 0);
  const row = (id) => db.prepare('SELECT stage, thoughts, updated_at FROM review_jobs WHERE id = ?').get(id) ?? null;
  return { db, env: { DB: { prepare } }, insert, row };
};

console.log('=== thoughts 观测列：并发写入 ===');
{
  const { env, insert, row } = mkEnv();
  insert('job-1', null);
  // 反证：旧实现（读-改-写）在同一时序下只剩最后一维——证明本适配器确实复刻了并发交错
  const legacy = async (id, dim, text) => {
    const r = await env.DB.prepare('SELECT thoughts FROM review_jobs WHERE id = ?').bind(id).first();
    if (!r) return;
    const prev = r.thoughts ? JSON.parse(r.thoughts) : {};
    await env.DB.prepare('UPDATE review_jobs SET thoughts = ? WHERE id = ?')
      .bind(JSON.stringify({ ...prev, [dim]: text }), id).run();
  };
  await Promise.all([legacy('job-1', 'content', 'c'), legacy('job-1', 'language', 'l'), legacy('job-1', 'organization', 'o')]);
  check('反证：旧读-改-写同序只剩最后一维（适配器确实复刻了交错）',
    row('job-1').thoughts === '{"organization":"o"}', row('job-1').thoughts);

  insert('job-2', null);
  const C = '1. 第二段只写了结果，没有写出你是怎样意识到问题的';
  const L = '1. which left me exhausted 离先行词太远\n2. very 堆砌';
  const O = '1. 第三段缺少过渡';
  await Promise.all([
    appendReviewThought(env, 'job-2', 'content', C),
    appendReviewThought(env, 'job-2', 'language', L),
    appendReviewThought(env, 'job-2', 'organization', O),
  ]);
  const got = parseThoughts(row('job-2').thoughts);
  check('三发评价同一事件循环并发写入 → 三个维度都在',
    got.content === C && got.language === L && got.organization === O, Object.keys(got).join(','));
  check('只动 thoughts 与 updated_at，不动 stage', row('job-2').stage === 'evaluating' && row('job-2').updated_at > 0);
}
{
  const { env, insert, row } = mkEnv();
  insert('job-3', null);
  // 三发到达顺序对调（后两发先落）：结果不应依赖到达顺序
  await Promise.all([
    appendReviewThought(env, 'job-3', 'organization', 'o'),
    appendReviewThought(env, 'job-3', 'language', 'l'),
    appendReviewThought(env, 'job-3', 'content', 'c'),
  ]);
  const got = parseThoughts(row('job-3').thoughts);
  check('到达顺序对调 → 三个维度仍在', got.content === 'c' && got.language === 'l' && got.organization === 'o');
  // 同一维度重写：替换、不重复、其它维保留
  await appendReviewThought(env, 'job-3', 'language', 'l2');
  const again = parseThoughts(row('job-3').thoughts);
  check('同一维度重写 → 替换且其它维保留',
    again.language === 'l2' && again.content === 'c' && again.organization === 'o');
}

console.log('\n=== thoughts 观测列：起点与取值边界 ===');
{
  const starts = [['NULL', null], ['空串', ''], ['脏 JSON', '{bad'], ['数组', '[]'], ['标量', '123'], ['已有对象', '{"content":"旧"}']];
  for (const [name, start] of starts) {
    const { env, insert, row } = mkEnv();
    insert('job-x', start);
    await appendReviewThought(env, 'job-x', 'language', '新');
    const got = parseThoughts(row('job-x').thoughts);
    const keepOld = name === '已有对象';
    check(`起点=${name} → ${keepOld ? '在原对象上追加' : '从空对象起算'}`,
      got.language === '新' && (keepOld ? got.content === '旧' : Object.keys(got).length === 1), row('job-x').thoughts);
  }
}
{
  // json_set 会把文本值当 JSON 解析：形似 JSON / 以数字开头的句子必须原样成为字符串
  const weird = ['{"a":1}', '123', 'true', 'null', '1. 第二段只写了结果', 'a"b\nc {x} <tag>'];
  for (const w of weird) {
    const { env, insert, row } = mkEnv();
    insert('job-w', null);
    await appendReviewThought(env, 'job-w', 'content', w);
    check(`形似 JSON 的文本原样保存 ${JSON.stringify(w).slice(0, 24)}`, parseThoughts(row('job-w').thoughts).content === w, row('job-w').thoughts);
  }
}
{
  const { env, insert, row } = mkEnv();
  insert('job-t', null);
  await appendReviewThought(env, 'job-t', 'content', '长'.repeat(450));
  check('单维截断到 400 字符', parseThoughts(row('job-t').thoughts).content.length === 400);

  // 只发一条语句，且是 UPDATE（没有「先 SELECT 再在 JS 里合并」的读-改-写）
  const seenSql = [];
  const seenArgs = [];
  const spy = { DB: { prepare: (sql) => { seenSql.push(sql); return { bind: (...args) => { seenArgs.push(args); return env.DB.prepare(sql).bind(...args); } }; } } };
  await appendReviewThought(spy, 'job-t', 'organization', 'x');
  check('只发一条 UPDATE 语句（无读-改-写）', seenSql.length === 1 && /^\s*UPDATE review_jobs/.test(seenSql[0]));
  check('维度路径与文本都走绑定参数（不拼进 SQL 文本）',
    seenArgs[0][0] === '$.organization' && seenArgs[0][1] === 'x' && !/organization/.test(seenSql[0]));
}

console.log('\n=== thoughts 观测列：失败一律吞掉（纯观测，绝不阻塞批改）===');
{
  const { env, row } = mkEnv();
  await appendReviewThought(env, 'no-such-job', 'content', 'x');           // 行不存在
  check('job 行不存在 → 不抛、不建行', row('no-such-job') === null);

  const errs = [];
  const origErr = console.error;
  console.error = (...a) => errs.push(a.map(String).join(' '));
  try {
    await appendReviewThought({ DB: { prepare: () => { throw new Error('D1 down'); } } }, 'job-1', 'content', 'x');
  } finally { console.error = origErr; }
  check('写库抛错 → 吞掉并记一条错误日志', errs.length === 1 && /thoughts 写入失败/.test(errs[0]));
}

console.log(`\n${fail === 0 ? 'ALL PASS' : `${fail} FAILED`}\n`);
process.exit(fail === 0 ? 0 : 1);

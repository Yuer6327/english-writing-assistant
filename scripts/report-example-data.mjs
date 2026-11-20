// ============================================================
// report-example-data.mjs — 报告导出回归/example 的共享测试数据
// ============================================================
// 数据复刻仓库根目录「样稿-批改报告.pdf」（The Power of Habits，两稿），
// 天然覆盖：多稿得分总览、跨页表格（得分与依据/问题清单）、**标记**段、
// 突出优点/主要问题、修改稿蓝色改动点、提升建议、较上一稿正负对比。
// PDF 与 Word 两条渲染链共用同一份数据，保证「同一输入」可比。

export const exampleData = {
  kind: 'report',
  title: '示例：The Power of Habits',
  genre_label: '上海高考大作文',
  total: 25,
  topic: 'Directions: Write an English composition in 200-500 words on the topic "The Power of Habits". Your school newspaper is inviting students to share their views on how good habits shape our lives. Include specific examples from your own experience or observations.',
  topic_images: [],
  word_limits: { minWords: 200, maxWords: 500 },
  drafts: [
    {
      version: 1,
      word_count: 200,
      handwriting_score: 0.82,
      text: 'Good habits are very important in our life. As a student, I have deep experience about it.\n\nTwo years ago, I was used to staying up late to play mobile phone. So I always felt tired in class and my grade dropped quickly. My teacher talked with me and suggested me to make a study plan. Since then, I go to bed before 11 o\'clock and read English every morning. Gradually, my spirit becomes better and I make a great progress in study. Besides, I started to review my notes for twenty minutes before dinner and kept my phone in another room while studying. At first, I found it difficult to sit still, but after a month I could finish my homework earlier and even had time to read a short English story. These small changes taught me that a habit is not a sudden decision but a daily choice, and real progress comes from repeating that choice even when I do not feel like it.\n\nIn conclude, good habits can help us become a better person. It is never too late to start a good habit. If we keep doing small things every day, we will success one day.',
      review: {
        score: 15,
        subscores: { content: 6, language: 6, organization: 3 },
        word_count_penalty: 0,
        priority: '先清零 will success、In conclude 这类语法硬伤——阅卷中它们直接压档，比词汇升级更急。',
        highlight: '第二段 "a habit is not a sudden decision but a daily choice" 的抽象-具象对照是全文最亮的一句，保留这种表达意识。',
        basis: {
          content: '有实例（个人经历：熬夜->上课疲惫->成绩下滑->制定计划后的转变），有对策（制定学习计划、睡前复习、手机放另一个房间）；但论据只覆盖学习一个维度，展开不够充分 -> 定档 6。',
          language: '不影响理解的错误约 6 处（was used to / suggested me to / a great progress / In conclude / will success / experience about），无影响理解的错误；词汇停留在初中层（important / good / better 反复出现）-> 定档 6。',
          organization: '三段完整、有 Since then / Gradually / In conclusion 等过渡 -> 3（衔接手段仍偏单一）。',
        },
        issues: [
          { type: '语法', severity: 'critical', quote: 'I was used to staying up late to play mobile phone', correction: 'I used to stay up late scrolling on my phone.', explanation: '"was used to doing" 意为"已习惯于做某事"（状态），表达"过去常常做"应用 "used to do"；"play mobile phone" 是中式直译。' },
          { type: '搭配', severity: 'critical', quote: 'suggested me to make a study plan', correction: 'My teacher advised me to make a study plan.', explanation: 'suggest 不接 "sb to do" 结构，应用 "suggest that sb (should) do"，或直接改用 advise。' },
          { type: '语法', severity: 'critical', quote: 'I make a great progress in study', correction: 'I have made great progress in my studies.', explanation: 'progress 是不可数名词，不能用 "a" 修饰；"in study" 生硬，常用 "in my studies"。' },
          { type: '词汇', severity: 'critical', quote: 'In conclude', correction: 'In conclusion, good habits can help us become better people.', explanation: 'conclude 是动词，"总之"应为介词短语 "In conclusion"。' },
          { type: '语法', severity: 'critical', quote: 'we will success one day', correction: 'we will succeed one day.', explanation: 'success 是名词，作谓语应用动词 succeed，或改写为 "success will come"。' },
          { type: '搭配', severity: 'minor', quote: 'I have deep experience about it', correction: 'I have learned this from my own experience.', explanation: '"experience about" 搭配不当，且"深有体会"直译痕迹重。' },
        ],
        revised_essay: 'Good habits **play a significant role in shaping our lives**, and my own experience **is a good case in point**.\n\nTwo years ago, I **used to stay up late scrolling on my phone**, which **left me exhausted in class and caused my grades to decline**. After a talk with my teacher, I **made a study plan and stuck to it**: going to bed before 11 and reading English every morning. Gradually, **not only did I become more energetic, but I also made great progress in my studies**. **Besides, I set aside twenty minutes before dinner to review my notes and kept my phone out of reach while working. At first, sitting still felt unbearable, but within a month I was finishing my homework earlier and even had time to read a short English story. These small changes taught me that a habit is not a sudden decision but a daily choice, and that real progress comes from repeating that choice even when motivation fades.**\n\n**In conclusion**, good habits are the **stepping stones to a better self**. It is never too late to start. **As long as we keep doing small things consistently**, we will **succeed** one day.',
        suggestions: [
          '词汇升级：把 important/good/better 替换为四级词汇，如 significant / beneficial / rewarding。',
          '句式多样化：至少一处倒装（Not only did I ...）加一处非谓语（..., which left me ...）。',
          '消灭硬伤：used to do / succeed（动词）/ In conclusion 三个考点整理进错题本。',
        ],
        improvement: null,
      },
    },
    {
      version: 2,
      word_count: 200,
      handwriting_score: null,
      text: 'Good habits play a significant role in shaping our lives, and my own experience is a good case in point.\n\nTwo years ago, I used to stay up late scrolling on my phone, which left me exhausted in class and caused my grades to decline. After a talk with my teacher, I made a study plan and stuck to it: going to bed before 11 and reading English every morning. Gradually, not only did I become more energetic, but I also made great progress in my studies. Besides, I set aside twenty minutes before dinner to review my notes and kept my phone out of reach while working. At first, sitting still felt unbearable, but within a month I was finishing my homework earlier and even had time to read an English novel. That simple routine slowly became almost automatic. These small changes taught me that a habit is not a sudden decision but a daily choice, and real progress comes from repeating that choice even when motivation fades.\n\nIn conclusion, good habits are the stepping stones to a better self. It is never too late to start. If we keep doing small things every day, success will come naturally.',
      review: {
        score: 19,
        subscores: { content: 8, language: 7, organization: 4 },
        word_count_penalty: 0,
        priority: '补一个非学习维度的例证（运动、阅读均可），把内容分从 8 顶到 9。',
        highlight: '"not only did I become more energetic" 的倒装用得准确自然，句式意识已经上线。',
        basis: {
          content: '有实例（熬夜->成绩下滑->制定计划->转变的完整因果链），有对策（学习计划、睡前复习、手机管理）；仍缺一个非学习维度的例证 -> 定档 8。',
          language: '不影响理解的错误 0 处，不影响理解的润色级建议 2 处；词汇升级到四级+（significant / decline / energetic），倒装与非谓语运用自然 -> 定档 7。',
          organization: '三段完整、衔接得当、结尾呼应主题 -> 4。',
        },
        issues: [
          { type: '句式', severity: 'polish', quote: 'If we keep doing small things every day, success will come naturally.', correction: 'As long as we keep doing small things consistently, we will naturally succeed one day.', explanation: '表达正确，但作为全文结尾可再凝练有力，例如用 As long as 收束。' },
          { type: '词汇', severity: 'polish', quote: 'a good case in point', correction: '...and my own experience is a case in point.', explanation: '词汇使用得当；可去掉 good 避免语义重复，直接用 is a case in point 作表语。' },
        ],
        revised_essay: 'Good habits **play a significant role in shaping our lives**, and my own experience is **a case in point**.\n\nTwo years ago, I **used to stay up late scrolling on my phone**, which left me exhausted in class and caused my grades to decline. After a talk with my teacher, I made a study plan and stuck to it: going to bed before 11 and reading English every morning. Gradually, **not only did I become more energetic, but I also made great progress in my studies**. **Beyond academics, a habit of jogging every weekend has kept me both healthy and refreshed. Meanwhile, I set aside twenty minutes before dinner to review my notes and kept my phone out of reach while working. At first, sitting still felt unbearable, but within a month I was finishing my homework earlier and even had time to read an English novel. That simple routine slowly became almost automatic, and these small changes taught me that real progress comes from repeating a daily choice even when motivation fades.**\n\n**In conclusion**, good habits are the **stepping stones to a better self**. It is never too late to start. **As long as we keep doing small things consistently, we will naturally succeed one day.**',
        suggestions: [
          '补充一个非学习维度例证（运动/阅读/时间管理），体现习惯对生活整体的塑造。',
          '结尾句用 As long as ... 收束，比 if 条件句更有力量。',
          '保持已掌握的倒装、非谓语结构，考场上先写对再写难。',
        ],
        improvement: {
          score_delta: 4,
          fixed: [
            'used to do 与 was used to doing 的混用已纠正',
            'suggest / advise 搭配错误已清除',
            'progress 不可数、In conclusion、succeed 动词用法均已修正',
          ],
          remaining: ['内容仍集中在学习维度，缺少第二角度例证'],
          regression: [],
        },
      },
    },
  ],
};

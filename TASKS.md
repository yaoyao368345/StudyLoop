# TASKS — NotebookLM Quiz → Gemini 复盘桥接修复清单

> 已结合 Advisor `after-plan` 审查结论调整顺序：先固化 manifest 与测试校验框架（T01），再抽离共享严格解析器与拦截器（T02），再前置完成后台跨帧消息路由与设置迁移（T03），最后完成 `nlm_bridge.js` 全题型错题检测与全链路端到端验证（T04）。

- [x] **T01**: 修复 `manifest.json` 沙箱 iframe 注入配置并建立自动化校验脚本 `scripts/verify.mjs` 与轻量测试夹具
  - **目标**：
    1. 在 `manifest.json` 中为 NotebookLM 与 `https://*.usercontent.goog/*` 的 `content_scripts` 启用 `"match_origin_as_fallback": true`（移除冲突的 `match_about_blank`），升级版本至 `0.3.0`；提前预留 `content/quiz_parser.js` 在 T02 引入（T01 保持 `manifest.json` 引用与现有文件严格一致，所有引用文件真实存在）。
    2. 创建 `scripts/verify.mjs`，依次执行：(a) `manifest.json` 合法性、必需权限、`match_origin_as_fallback` 与引用文件存在性校验；(b) 全量 `.js`/`.mjs` 语法检查（`node --check`）与单文件行数检查（`< 1000` 行）；(c) 运行 `node --test tests/*.test.mjs`。
    3. 创建 `tests/manifest.test.mjs` 验证 AC-01，并创建轻量测试夹具 `tests/helpers/mini_dom.mjs` 与 `tests/helpers/vm_env.mjs`（支持 `node:vm` 直接加载真实生产脚本）。
  - **涉及路径**：`manifest.json`、`scripts/verify.mjs`、`tests/manifest.test.mjs`、`tests/helpers/mini_dom.mjs`、`tests/helpers/vm_env.mjs`
  - **对应 AC**：`AC-01`、`AC-07`
  - **验收命令**：`node scripts/verify.mjs`

- [!] **T02**: 抽离共享严格题库解析模块 `content/quiz_parser.js` 并重构 `content/nlm_interceptor.js`（零误报 + 全题型 + 握手重放）
  - **未解决 Blockers（第 5 轮审查达上限）**：
    - `content/quiz_parser.js:340-345`：显式 `quiz.questions` 中所有题目均仅含 `question + options/choices`（无 `isCorrect`/`answer`/`explanation` 强信号）但带 `questionNumber` 与 `quizTotal` 时捕获 0 题。
    - `content/quiz_parser.js:325-334`：父容器声明 `quizId: "A"`、数组中部分元素省略 `quizId` 继承父级而另一些显式声明 `quizId: "B"` 时，未按继承后 ID 拆分为两套题库。
    - `content/quiz_parser.js:465-469`：`computeQuizSignature` 按数组物理下标采样，同一完整题库以 `[2,1]` 乱序传输时签名与 `[1,2]` 不同。
  - **目标**：
    1. 创建无外部依赖的浏览器共享模块 `content/quiz_parser.js`（挂载到 `globalThis.__NLM_QUIZ_PARSER__`），集中实现严格测验题库解析：
       - 杜绝主页面非测验对象误报（禁止仅凭 `{ title, text }` + 泛化 `hint`/`explanation` 误判；数组模式要求具备明确测验特征占比，单元素命中不足以放宽整数组）。
       - 完整支持选择题、填空题、简答题/开放题（含 `answerOptions`/`options`/`choices`、`blanks`/`acceptedAnswers`/`correctAnswer`/`questionParts`/`segments`、`modelAnswer`/`sampleAnswer`/`expectedAnswer`），输出 1..N `questionNumber`、`quizTotal` 与稳定 `quizSignature`。
    2. 在 `manifest.json` 中为 NotebookLM/`*.usercontent.goog` 的 `MAIN` 与 `ISOLATED` 两个条目都在主脚本前注入 `content/quiz_parser.js`。
    3. 重构 `content/nlm_interceptor.js` 复用 `globalThis.__NLM_QUIZ_PARSER__`，并在内存中缓存最近捕获的题库载荷，监听同帧 `ISOLATED` 发来的 `NLM_BRIDGE_READY` 握手信号立即重放（消除 `document_start` 早于 `document_idle` 丢题竞态）。
    4. 新增 `tests/interceptor.test.mjs`（通过 `vm_env` 直接运行真实 `quiz_parser.js` + `nlm_interceptor.js`），覆盖：主页面非测验 `batchexecute`（含 `{ title, text, hint }` 列表）严格 0 题、26 题混合题型（选择+填空+简答）完整 1..26 提取、以及 `postMessage` / `data-app-data` 与 `NLM_BRIDGE_READY` 握手重放。
  - **涉及路径**：`manifest.json`、`content/quiz_parser.js`、`content/nlm_interceptor.js`、`tests/interceptor.test.mjs`
  - **对应 AC**：`AC-01`、`AC-02`、`AC-03`、`AC-07`
  - **验收命令**：`node scripts/verify.mjs`

- [x] **T03**: 完善 `background/background.js` 与 `popup/popup.js` 跨帧心跳/全帧扫描路由及默认全量导出设置迁移
  - **目标**：
    1. 在 `background/background.js` 中锁定并实现完整跨帧消息契约：
       - `FRAME_HEARTBEAT` → 转发 `TOP_FRAME_HEARTBEAT` 到同标签页 `frameId: 0`。
       - `FRAME_QUIZ_UPDATE` → 转发 `TOP_MERGE_FRAME_QUESTIONS` 到同标签页 `frameId: 0`。
       - `REQUEST_FULL_TAB_SCAN` → 支持 `msg.tabId ?? sender?.tab?.id`，若均缺失则回退查询当前激活的 NotebookLM 标签页，然后广播 `FORCE_SCAN_DOM` 到该标签页所有帧并返回顶层汇总结果。
    2. 在 `background/background.js` 实现设置版本迁移（`settingsVersion: 2`）：若已存 `settings` 缺少 `settingsVersion` 或 `< 2`，将 `onlyWrong` 迁移重置为 `false` 并写回 `settingsVersion: 2`；之后用户手动切换 `onlyWrong: true/false` 正常持久化不被覆盖。
    3. 清理 `background/background.js` 中吞错的空 `catch`，关键通信失败记录 `console.warn("[NLM-Quiz-Bridge]", ...)`。
    4. 更新 `popup/popup.js` 的「扫描当前页」按钮调用 `REQUEST_FULL_TAB_SCAN`（显式传入 `tab.id`），触发全帧扫描后刷新状态。
    5. 新增 `tests/background.test.mjs`（`vm_env` 直接加载真实 `background.js` 与 `popup.js`）覆盖设置迁移、手动切换持久化、默认全量 Markdown/JSON 导出（含对/错/未答与原始题号）、`FRAME_HEARTBEAT` 转发、以及 `popup`（无 `sender.tab`）触发 `REQUEST_FULL_TAB_SCAN`。
  - **涉及路径**：`background/background.js`、`popup/popup.js`、`tests/background.test.mjs`
  - **对应 AC**：`AC-05`、`AC-06`、`AC-07`
  - **验收命令**：`node scripts/verify.mjs`

- [ ] **T04**: 重构 `content/nlm_bridge.js` 实现顶层零误报隔离、全题型 DOM 错题精准识别与子帧心跳端到端闭环
  - **目标**：
    1. 复用 `globalThis.__NLM_QUIZ_PARSER__` 消除重复解析代码，确保 `content/nlm_bridge.js` 精简清晰且 `< 1000` 行，关键通信不吞错。
    2. **顶层零误报**：`IS_TOP_FRAME === true` 时严禁执行 DOM 测验卡片扫描（彻底杜绝主页面 `listbox`/`radiogroup`/`<textarea>` 产生假题目），仅聚合子帧上报与严格网络题库；启动时向同帧 `MAIN` 发送 `NLM_BRIDGE_READY` 触发题库重放。
    3. **整套题库替换防累加**：收到新的完整题库（`questions.length >= 2` 且 `quizSignature` 变化或题干重叠率低）时自动替换当前会话题目而非累加，彻底杜绝 `2 + 26 = 28` 及切换测验串题。
    4. **全题型子帧 DOM 错题检测**：
       - **选择题**：同时支持 `<button>`、`[role="radio"]`、`[role="option"]` 与 `<div>` 选项卡片（按 `A.`–`F.` 前缀或选项结构识别）；先剥离选项卡片内反馈文案再提取选项正文；严格执行判定优先级：**显式错题反馈（`不太对`/`Not quite`/`回答错误`/`✗`） > 显式答对反馈（`答对了`/`回答正确`/`That's right`）**，明确区分答错时展示标答的 `正确答案`/`Right answer`，即使 `✓ 正确答案` 在 DOM 顺序早于 `✗ 不太对` 也能准确判为 `isCorrect = false`，并将前者记为 `correctAnswer`、后者记为 `userChoice`。
       - **填空题**：读取 `<input>` 值作为 `userChoice`，识别反馈区 `不太对`/`答对了`/`正确答案是：...`，清理 KaTeX `.katex-mathml`。
       - **简答题**：读取 `<textarea>` 与 `[contenteditable="true"]` 值作为 `userChoice`，识别「正确 / 错误 / 不太对 / 部分正确 / 不太准确 / 需要改进 / 参考答案 / 解析」等评分反馈并准确记录对错与解析。
       - **进度题号对齐与事件监听**：`detectProgressBadge` 支持拆分在多个子 `<span>` 中的 `3/26`、`4/26`；补充 `input` 与 `data-*` 属性监听。
    5. **子帧心跳与权限诊断**：子帧初始化、扫描、DOM 变更时发送 `FRAME_HEARTBEAT`；顶层帧接收 `TOP_FRAME_HEARTBEAT` 记录活跃子帧状态；点击「扫描当前页」且无活跃子帧心跳、题数为 0 时，弹出明确诊断提示（提醒先打开测验，并检查扩展权限中 `*.usercontent.goog` 是否已开启）。
    6. 新增 `tests/bridge.test.mjs`（`vm_env` + `mini_dom` 直接运行真实脚本），覆盖：顶层主页含 `listbox`/`radiogroup`/`<textarea>` 严格 0 题、选项 A=`✓ 正确答案` 在前 + 选项 C=`✗ 不太对` 在后的 `<div>` 选择题卡片判错、拆分 `4/26` + KaTeX 填空题判错、简答题 `<textarea>` 与 `contenteditable` 判错/判对、新题库替换防累加、以及无子帧心跳诊断提示与 `FRAME_HEARTBEAT` 端到端闭环。
  - **涉及路径**：`content/nlm_bridge.js`、`tests/bridge.test.mjs`
  - **对应 AC**：`AC-02`、`AC-03`、`AC-04`、`AC-05`、`AC-07`
  - **验收命令**：`node scripts/verify.mjs`

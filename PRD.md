# PRD — NotebookLM Quiz → Gemini 复盘桥接（Firefox 扩展修复版）

## 1. 背景与当前故障
用户在 Firefox 162（MV3）打开 NotebookLM（`notebook.google.com` / `notebooklm.google.com`）的 Studio 测验（渲染在 `https://*.scf.usercontent.goog/notebooklm-apps/shim.html` 及其内部沙箱 `srcdoc`/`blob:` iframe 中）时，存在以下核心故障：

1. **未打开测验即误报假题目**：刚进入笔记本主页面、尚未打开任何测验时，悬浮条即显示 `2 题 · 0 错`（主页面 `[role="listbox"]` / `[role="radiogroup"]` UI 控件或非测验 `batchexecute` JSON 被误识别为测验题），导致打开 26 题测验后总数变成错误的 `28 题`。
2. **总题数不准与跨测验串题**：无法保证当前打开的测验总题数与页面进度（如 `3/26`、`4/26`）严格一致；支持选择题、填空题、简答题等混合题型且切换不同测验时不应叠加旧测验或主页面噪声。
3. **所有题型错题均检测不到（始终 `0 错`）**：
   - `manifest.json` 缺少 `match_origin_as_fallback: true`，导致内容脚本无法注入 `shim.html` 内部不透明源（opaque-origin）沙箱 `srcdoc` / `blob:` iframe。
   - 选择题、填空题、简答题的 DOM 卡片结构未全面适配（例如选项为卡片容器而非 `<button>`，选择题答错时同一卡片同时显示红色 `✗ 不太对` 与绿色 `✓ 正确答案`，填空题/简答题使用 `<input>`/`<textarea>` 并显示 `✗ 不太对` / `正确答案是：...` / `答对了`）。
4. **默认导出范围**：用户需要导出当前测验页面的**全部题目**（含已作答对题、错题与未作答题），而不是仅发错题；同时保留可选的「仅发错题」开关且默认关闭（`onlyWrong: false`）。

## 2. 功能与验收标准（Acceptance Criteria）

- **AC-01（沙箱 iframe 注入配置正确）**：
  - `manifest.json` 的 `host_permissions` 包含 `https://notebooklm.google.com/*`、`https://notebook.google.com/*`、`https://*.usercontent.goog/*`、`https://gemini.google.com/*`。
  - NotebookLM 与 `https://*.usercontent.goog/*` 的 `content_scripts`（`MAIN` 与 `ISOLATED`）均启用 `"all_frames": true` 与 `"match_origin_as_fallback": true`（且不残留与之冲突的 `match_about_blank`），使内容脚本可注入 `shim.html` 内部沙箱 `srcdoc`/`blob:` 子帧。
- **AC-02（零误报：未打开测验时严格为 0 题）**：
  - 在 NotebookLM 主页面（未打开任何 Studio 测验时），顶层帧 DOM 扫描不得抓取主页面的 `[role="listbox"]`、`[role="radiogroup"]`、侧边栏或按钮列表作为测验题。
  - 网络/消息拦截解析器不得将不含明确测验特征的非测验对象（如笔记本列表、来源元数据、提示卡片）误识别为测验题；仅当数据具有明确测验题库结构时才提取。
- **AC-03（全题型准确计数与测验切换隔离）**：
  - 从同一套测验载荷中可完整提取全部题型：选择题（`answerOptions` / `options` / `choices`）、填空题（含 `blanks` / `acceptedAnswers` / `correctAnswer` / `questionParts`）、简答题/开放题（含 `modelAnswer` / `sampleAnswer` / `expectedAnswer` / `explanation` / `rationale`），并按 1..N 保留 `questionNumber` 与 `quizTotal`。
  - 捕获到新的一整套测验题库（与现有题库重叠率低或题库签名不同）时，自动替换当前会话题目而非无限累加，避免 `2 + 26 = 28` 或切换测验串题。
- **AC-04（选择题、填空题、简答题的作答与错题精准检测）**：
  - **选择题**：无论选项 DOM 是 `<button>`、`[role="radio"]`、`[role="option"]` 还是 `<div>` 选项卡片，均能识别各选项；当卡片内某一选项出现 `不太对` / `Not quite` / 错误图标或红色错误样式、另一选项出现 `正确答案` / `Right answer` / 正确图标时，准确判定 `isCorrect = false`，并将前者记为 `userChoice`、后者记为 `correctAnswer`；当所选选项出现 `答对了` / `回答正确` / `That's right`（且无 `不太对`）时，准确判定 `isCorrect = true`。
  - **填空题**：读取卡片内 `<input>` 的用户输入值作为 `userChoice`，识别下方反馈框中的 `不太对` / `Not quite` / `错误`（判定 `isCorrect = false`）或 `答对了` / `正确` / `That's right`（判定 `isCorrect = true`），并提取 `正确答案是：...` 与解析文本。
  - **简答题**：读取卡片内 `<textarea>` 或可编辑区域的作答文本作为 `userChoice`，识别评分反馈（正确/错误/部分正确/不太对/不太准确/需要改进/参考答案/解析）并准确标记对错状态与解析。
  - **进度题号对齐**：支持从 `3/26`、`4/26`（包括拆分在多个子 `<span>` 中的 `3` `/` `26`）提取 `questionNumber` 与 `quizTotal`，优先按 `questionNumber` 合并到已捕获题库，不受 KaTeX/LaTeX 渲染差异影响。
- **AC-05（跨帧通信与状态同步 + 诊断可见性）**：
  - 子帧（测验 iframe）在启动、DOM 变化、点击、输入、回车提交及收到 `FORCE_SCAN_DOM` 时均通过 `background.js` 向顶层帧上报捕获到的题库与作答结果，并上报子帧活跃心跳。
  - 顶层帧悬浮条与扩展弹窗实时显示当前准确的总题数与错题数；若点击「扫描当前页」时未检测到任何活跃测验子帧，给出明确提示（提醒打开测验或检查 `*.usercontent.goog` 站点权限）。
- **AC-06（默认发送全部题目且支持一键复盘）**：
  - `DEFAULT_SETTINGS.onlyWrong` 默认值为 `false`，且通过设置版本迁移确保旧版自动落盘的 `onlyWrong: true` 不会在用户未手动勾选时继续强制覆盖（或首次升级到新版本时重置为默认全部题目，同时保留用户之后手动切换「仅发错题」的持久化能力）。
  - 导出 Markdown / JSON 默认包含当前测验页面的全部题目（含正确、错误、未作答状态与原始题号），支持发送到 Gemini、复制到剪贴板、下载附件。
- **AC-07（全量自动化验证通过）**：
  - 提供独立可复用的核心解析与 DOM 识别测试套件（`tests/*.test.mjs`），使用 Node 内置 `node --test` 覆盖 AC-01 至 AC-06 的真实模拟场景（含主页面零误报、26 题混合题型、选择题双反馈卡片、填空题 `4/26`、简答题、跨测验切换、默认全量导出）。

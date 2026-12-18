# StudyLoop — NotebookLM & Gemini 学习助手

专为 **Firefox 128+（Manifest V3）** 构建的学习工作流扩展，目前支持将 NotebookLM Studio 测验的完整题目与作答记录一键同步并发送到 Gemini 进行针对性复盘，后续将逐步扩展更多学习辅助功能。

## 当前功能

- **多题型捕获**：通过网络拦截 + DOM 扫描，支持单选、多选、填空、简答及 KaTeX 公式题；自动适配 `scf.usercontent.goog` 与 `blob:` 测验子帧。
- **一键遍历全部**：从摘要页（自动扫描「答对」「答错」页签）或任意题号出发，自动翻阅全部题目并记录每道题的真实作答（含多选题 `· 您的回答` 勾选状态与 `N 个正确，共 M 个` 判定）。
- **乱序选项对齐与多选差错**：自动将页面随机打乱的选项字母映射回题库顺序；多选错题在导出时自动标注 **漏选（少选）** 与 **多选（错选）** 明细。
- **一键发送到 Gemini**：支持导出全部题目（默认）或仅错题，导出为 Markdown / JSON，自动切换 Gemini 同名笔记本并上传附件、填入可自定义复盘指令模板。
- **M3 原生界面与双载体**：自动跟随深/浅色模式；页内悬浮条在未开测验时自动收起为迷你药丸、进入测验自动展开；同时支持工具栏 Popup 与 Firefox 原生侧边栏（`sidebar_action`），内置错题预览、正确率统计与快捷 Prompt 预设。

## 安装步骤（Firefox 临时加载）

1. 在 Firefox 地址栏打开 `about:debugging#/runtime/this-firefox`。
2. 点击 **临时载入附加组件…（Load Temporary Add-on…）**。
3. 选中本仓库根目录的 `manifest.json`。
4. **权限确认（重要）**：右键扩展图标 → **管理扩展** → **权限**，确认开启以下站点访问权限：
   - `notebooklm.google.com`
   - `notebook.google.com`
   - `*.usercontent.goog`（测验子帧所在域名，必开）
   - `gemini.google.com`

> 提示：Firefox 正式版重启后会卸载临时附加组件；如需长期保留，可使用 Firefox Developer Edition / Nightly，或将扩展文件打包后上传至 AMO 选择「自用（Unlisted）」自动签名生成 `.xpi`。

## 本地校验与测试

零外部运行时依赖，使用 Node.js 内置测试运行器：

```bash
node scripts/verify.mjs
```

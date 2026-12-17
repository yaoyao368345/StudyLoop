# TechStack — NotebookLM Quiz → Gemini 复盘桥接（Firefox MV3）

## 运行环境与平台约束
- **目标浏览器**：Firefox 128+（Manifest V3，使用标准 `browser.*` Promise API，兼容 `chrome.*` 回退）。
- **语言与构建**：原生 JavaScript（无打包器、无第三方运行时依赖），浏览器直接加载 `manifest.json` 与脚本文件。
- **权限与内容脚本结构**：
  - `manifest.json`：MV3，`background.scripts` 事件页，`content_scripts` 区分 `MAIN`（`nlm_interceptor.js`）与 `ISOLATED`（`nlm_bridge.js`、`gemini_injector.js`），NotebookLM 与 `https://*.usercontent.goog/*` 启用 `all_frames: true` + `match_origin_as_fallback: true`。
  - `background/background.js`：会话存储、Markdown/JSON 报告生成、跨帧消息中继（`FRAME_QUIZ_UPDATE` / `FRAME_HEARTBEAT` / `REQUEST_FULL_TAB_SCAN`）、Gemini 标签页调度。
  - `content/nlm_interceptor.js`：`MAIN` world 拦截 `fetch`、`XMLHttpRequest`、`postMessage` 测验题库数据。
  - `content/nlm_bridge.js`：`ISOLATED` world 顶层悬浮条 + 子帧嵌入式数据提取与全题型 DOM 作答/错题监听。
  - `content/gemini_injector.js`：Gemini 页面笔记本匹配、附件/内联注入。
  - `popup/popup.html`、`popup/popup.js`、`popup/popup.css`：扩展弹窗管理。

## 本地验证与测试命令
- **Node.js**：系统已安装 Node.js（支持 `node --check` 与内置 `node:test`、`node:assert/strict`）。
- **全量验收命令**（`scripts/verify.mjs`）：
  ```bash
  node scripts/verify.mjs
  ```
  该命令依次执行：
  1. 校验 `manifest.json` 合法性、必需字段、权限、所有引用文件存在性及 `match_origin_as_fallback` 配置。
  2. 对全部 `.js` / `.mjs` 文件执行 `node --check` 语法检查。
  3. 运行 `node --test tests/*.test.mjs` 全部自动化单元测试与 DOM/消息流集成测试。

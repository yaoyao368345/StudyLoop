# NotebookLM Quiz → Gemini 复盘桥接（Firefox 扩展 v0.1.0）

专为 **Firefox 128+（Manifest V3）** 适配的版本：采用 `browser.*` Promise API、`background.scripts` 事件页与 `browser_specific_settings.gecko` 配置，支持直接打包加载或解压加载。

## 安装步骤（Firefox 临时加载测试）

> 本压缩包根目录直接包含 `manifest.json`，**无需解压**即可直接加载（也可以解压后选择 `manifest.json`）。

1. 在 Firefox 地址栏打开 `about:debugging#/runtime/this-firefox`。
2. 点击 **临时载入附加组件…（Load Temporary Add-on…）**。
3. 直接选中本 `notebooklm-gemini-quiz-bridge-firefox.zip` 文件（或解压后选中里面的 `manifest.json`）。
4. **重要（Firefox MV3 权限）**：首次安装后，如发现页面未生效，请右键扩展图标 → **管理扩展** → **权限**，确认已勾选允许访问 `notebooklm.google.com`、`notebook.google.com` 和 `gemini.google.com`。

> 提示：Firefox 正式版重启后会卸载临时附加组件；如需长期保留，可使用 Firefox Developer Edition / Nightly（在 `about:config` 中将 `xpinstall.signatures.required` 设为 `false` 后直接拖入安装），或上传到 AMO 选择“自用（Unlisted）”自动签名生成 `.xpi`。

## 使用流程

1. 打开 `notebooklm.google.com` 或 `notebook.google.com`，进入任意笔记本打开 Studio 测验并作答。
2. 扩展通过 **网络拦截 + DOM 监听** 自动记录题目、你的选择、对错状态与解析；也可点击右下角悬浮条的 **扫描当前页** 补抓。
3. 点击 **发给 Gemini 复盘**：自动切换到 `gemini.google.com` 并匹配侧边栏同名笔记本，尝试将 `quiz_result_<笔记本名>.md`（或 `.json`）上传为附件并填入复盘指令（若被拦截则自动降级为内联文本）。

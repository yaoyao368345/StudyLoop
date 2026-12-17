# AGENTS.md — 仓库工程规范

1. **零外部依赖**：扩展运行时代码必须为原生 ES2022 浏览器 JS，不引入打包工具或 npm 运行时依赖，确保 Firefox `about:debugging` 可直接加载 `manifest.json`。
2. **代码边界**：
   - 不要把测试辅助代码或 Node 专属 API 混入 `manifest.json` 声明的浏览器脚本；测试通过 `node:vm` 或纯函数导出（安全兼容浏览器 IIFE）在 `tests/*.test.mjs` 中直接运行真实脚本。
   - 不在生产代码中使用空 `catch` 吞掉关键通信错误；必要时使用 `console.warn("[NLM-Quiz-Bridge]", ...)` 暴露诊断信息（绝不影响宿主页面正常运行）。
   - 单文件不超过 1000 行，保持结构清晰、无 dead code。
3. **验证要求**：每次任务完成后必须跑通 `node scripts/verify.mjs`（包含 manifest 校验、全量 JS 语法检查、全部 `node --test` 用例）。
4. **Git 规范**：按 `TASKS.md` 单线串行提交，不创建临时分支，提交前确保工作区无临时调试残留文件。

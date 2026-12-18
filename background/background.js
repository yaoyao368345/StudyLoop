/**
 * background/background.js (Firefox Manifest V3 Event Page)
 * 使用标准 browser.* Promise API，负责：
 * 1. 存储各笔记本的测验数据
 * 2. 将测验结果格式化为 Markdown / JSON
 * 3. 打开或切换到 Gemini 标签页并下发注入任务
 */

const api = typeof browser !== "undefined" ? browser : chrome;

const DEFAULT_SETTINGS = {
  settingsVersion: 2,
  format: "md", // "md" | "json"
  onlyWrong: false,
  autoSelectNotebook: true,
  autoSend: false,
  promptTemplate:
    "请结合当前笔记本中的原始资料，针对我刚上传的完整测验题目与作答结果做深度复盘：\n1. 优先逐题剖析我做错的题目（指出具体混淆的概念和原资料中的对应依据）；\n2. 梳理整套测验涵盖的核心知识点与易错点（包括已做对和尚未作答的题目）；\n3. 针对薄弱环节，出 3 道同考点但换场景的变式自测题（先不出答案，等我作答后再批改）。"
};

async function getSettings() {
  const { settings } = await api.storage.sync.get("settings");
  if (settings && !(Number(settings.settingsVersion) >= DEFAULT_SETTINGS.settingsVersion)) {
    const migrated = {
      ...DEFAULT_SETTINGS,
      ...settings,
      onlyWrong: DEFAULT_SETTINGS.onlyWrong,
      settingsVersion: DEFAULT_SETTINGS.settingsVersion
    };
    await api.storage.sync.set({ settings: migrated });
    return migrated;
  }
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

const NO_WRONG_QUESTIONS_NOTE = "未检测到明确标记为“错误”的题目，已自动附上全部已捕获题目。";

function sortQuestions(questions) {
  return [...(questions || [])].sort((a, b) =>
    (Number(a.questionNumber) || Infinity) - (Number(b.questionNumber) || Infinity)
  );
}

function getMultiSelectDiff(q) {
  if (q.isCorrect !== false || !q.userChoice) return null;
  const opts = q.options || [];
  const correctOpts = opts.filter((o) => o.isCorrect === true);
  const isMulti = correctOpts.length >= 2 || q.userChoice.includes("；") || (q.correctAnswer || "").includes("；");
  if (!isMulti) return null;
  const parseLabels = (str) => String(str || "").split("；")
    .map((p) => p.trim().match(/^([A-F])[.、)）:\s]/i)?.[1]?.toUpperCase()).filter(Boolean);
  const chosen = new Set(parseLabels(q.userChoice));
  const expected = new Set(correctOpts.length ? correctOpts.map((o) => o.label) : parseLabels(q.correctAnswer));
  if (!chosen.size || !expected.size) return null;
  const fmt = (label) => {
    const opt = opts.find((o) => o.label === label);
    return opt ? `${opt.label}. ${opt.text}` : label;
  };
  const missing = [...expected].filter((l) => !chosen.has(l)).sort().map(fmt);
  const extra = [...chosen].filter((l) => !expected.has(l)).sort().map(fmt);
  return missing.length || extra.length ? { missing, extra } : null;
}

function buildMarkdownReport(session, onlyWrong) {
  const all = sortQuestions(session.questions);
  const filtered = onlyWrong ? all.filter((q) => q.isCorrect === false) : all;
  const targetList = filtered.length > 0 ? filtered : all;
  const fallbackNote =
    onlyWrong && filtered.length === 0
      ? `> 注：${NO_WRONG_QUESTIONS_NOTE}\n\n`
      : "";

  const stats = session.stats || {
    total: all.length,
    answered: all.filter((q) => q.userChoice || typeof q.isCorrect === "boolean").length,
    correct: all.filter((q) => q.isCorrect === true).length,
    wrong: all.filter((q) => q.isCorrect === false).length
  };

  const lines = [
    `# NotebookLM 测验复盘数据：${session.notebookTitle || "未命名笔记本"}`,
    "",
    `- **导出时间**：${new Date().toLocaleString("zh-CN")}`,
    `- **测验统计**：共 ${stats.total} 题 ｜ 已作答 ${stats.answered} 题 ｜ 正确 ${stats.correct} 题 ｜ 错误 ${stats.wrong} 题`,
    `- **包含范围**：${onlyWrong && filtered.length > 0 ? `仅错题（${targetList.length} 题）` : `全部题目（${targetList.length} 题）`}`,
    "",
    fallbackNote
  ];

  targetList.forEach((q, idx) => {
    const statusText =
      q.isCorrect === true ? "✅ 正确" : q.isCorrect === false ? "❌ 错误" : "⬜ 未判定/未作答";
    const numLabel = q.questionNumber || idx + 1;
    lines.push(`## 第 ${numLabel} 题（${statusText}）`);
    lines.push(`**题干**：${q.question}`);
    if (q.options?.length) {
      lines.push("**选项**：");
      q.options.forEach((opt) => {
        lines.push(`- ${opt.label}. ${opt.text}`);
      });
    }
    if (q.userChoice) lines.push(`- **我的作答**：${q.userChoice}`);
    const multiDiff = getMultiSelectDiff(q);
    if (multiDiff) {
      const parts = [];
      if (multiDiff.missing.length) parts.push(`漏选（少选）：${multiDiff.missing.join("；")}`);
      if (multiDiff.extra.length) parts.push(`多选（错选）：${multiDiff.extra.join("；")}`);
      lines.push(`- **多选差错**：${parts.join(" ｜ ")}`);
    }
    if (q.correctAnswer) lines.push(`- **标准答案**：${q.correctAnswer}`);
    if (q.explanation) lines.push(`- **原解析**：${q.explanation}`);
    if (q.hint) lines.push(`- **提示**：${q.hint}`);
    lines.push("");
  });

  return lines.join("\n").trim() + "\n";
}

function buildJsonReport(session, onlyWrong) {
  const all = sortQuestions(session.questions);
  const filtered = onlyWrong ? all.filter((q) => q.isCorrect === false) : all;
  const items = (filtered.length > 0 ? filtered : all).map((q) => {
    const multiDiff = getMultiSelectDiff(q);
    return multiDiff ? { ...q, multiDiff } : q;
  });
  return JSON.stringify(
    {
      notebookTitle: session.notebookTitle,
      exportedAt: new Date().toISOString(),
      stats: session.stats,
      filterMode: onlyWrong && filtered.length > 0 ? "wrong_only" : "all",
      ...(onlyWrong && filtered.length === 0 ? { note: NO_WRONG_QUESTIONS_NOTE } : {}),
      items
    },
    null,
    2
  );
}

function sanitizeFileName(name) {
  return (name || "quiz")
    .replace(/[\\/:*?"<>|\s]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
}

async function openOrFocusGeminiAndInject(transferPayload) {
  await api.storage.local.set({ pendingTransfer: transferPayload });

  const existingTabs = await api.tabs.query({ url: "https://gemini.google.com/*" });
  let targetTab = existingTabs[0];

  if (targetTab) {
    await api.tabs.update(targetTab.id, { active: true });
    if (targetTab.windowId) {
      await api.windows.update(targetTab.windowId, { focused: true });
    }
    try {
      await api.tabs.sendMessage(targetTab.id, {
        type: "INJECT_QUIZ_PAYLOAD",
        payload: transferPayload
      });
    } catch (err) {
      console.warn("[NLM-Quiz-Bridge]", "Gemini 消息发送失败，将重新加载标签页重试", err);
      await api.tabs.reload(targetTab.id);
    }
  } else {
    targetTab = await api.tabs.create({
      url: "https://gemini.google.com/app",
      active: true
    });
  }

  return { ok: true, tabId: targetTab.id };
}

async function relayToTopFrame(msg, sender) {
  const tabId = sender?.tab?.id;
  if (tabId == null) return { ok: false, error: "缺少标签页上下文" };

  const typeMap = {
    FRAME_HEARTBEAT: "TOP_FRAME_HEARTBEAT",
    FRAME_QUIZ_UPDATE: "TOP_MERGE_FRAME_QUESTIONS",
    FRAME_CRAWL_PROGRESS: "TOP_CRAWL_PROGRESS"
  };
  const message = msg.type === "FRAME_HEARTBEAT"
    ? {
        type: typeMap[msg.type],
        payload: {
          ...(msg.payload || {}),
          frameId: sender?.frameId ?? null,
          receivedAt: Date.now()
        }
      }
    : { type: typeMap[msg.type], payload: msg.payload };
  const response = await api.tabs.sendMessage(tabId, message, { frameId: 0 });
  if (response?.ok === false) throw new Error(response.error || "顶层帧拒绝了消息");
  return { ok: true };
}

async function resolveNotebookTabId(msg, sender) {
  const explicit = [msg.tabId, msg.payload?.tabId].find((id) => Number.isInteger(id) && id >= 0)
    ?? sender?.tab?.id;
  if (explicit != null) return { tabId: explicit };
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (tab?.id == null || !/^https:\/\/notebook(lm)?\.google\.com\//i.test(tab.url)) {
    return { error: "当前标签页不是 NotebookLM 页面" };
  }
  return { tabId: tab.id };
}

async function requestFullTabScan(msg, sender) {
  const { tabId, error } = await resolveNotebookTabId(msg, sender);
  if (error) return { ok: false, error };

  // Omit frameId so the quiz iframe scans while the top frame returns the aggregate.
  const response = await api.tabs.sendMessage(tabId, { type: "FORCE_SCAN_DOM" });
  if (!response || response.ok === false) {
    throw new Error(response?.error || "NotebookLM 顶层帧未返回扫描结果");
  }
  return response;
}

async function broadcastCrawl(msg, sender, type) {
  const { tabId, error } = await resolveNotebookTabId(msg, sender);
  if (error) return { ok: false, error };
  const response = await api.tabs.sendMessage(tabId, { type }).catch((err) => {
    console.warn("[NLM-Quiz-Bridge]", type, err);
    return null;
  });
  return response?.ok ? response : { ok: type === "STOP_CRAWL_ALL", error: response?.error || "未检测到活跃测验页面，请先打开测验" };
}

api.runtime.onMessage.addListener((msg, sender) => {
  return (async () => {
    if (msg.type === "FRAME_HEARTBEAT" || msg.type === "FRAME_QUIZ_UPDATE" || msg.type === "FRAME_CRAWL_PROGRESS") {
      return relayToTopFrame(msg, sender);
    }

    if (msg.type === "REQUEST_FULL_TAB_SCAN") {
      return requestFullTabScan(msg, sender);
    }

    if (msg.type === "REQUEST_CRAWL_ALL") {
      return broadcastCrawl(msg, sender, "START_CRAWL_ALL");
    }

    if (msg.type === "CANCEL_CRAWL_ALL") {
      return broadcastCrawl(msg, sender, "STOP_CRAWL_ALL");
    }

    if (msg.type === "SAVE_QUIZ_SESSION") {
      const session = msg.payload;
      const { quizSessions = {} } = await api.storage.local.get("quizSessions");
      quizSessions[session.notebookId] = session;
      await api.storage.local.set({ quizSessions });
      return { ok: true };
    }

    if (msg.type === "GET_ALL_SESSIONS") {
      const { quizSessions = {} } = await api.storage.local.get("quizSessions");
      const settings = await getSettings();
      return { ok: true, quizSessions, settings };
    }

    if (msg.type === "SAVE_SETTINGS") {
      const current = await getSettings();
      const merged = {
        ...current,
        ...(msg.payload || {}),
        settingsVersion: DEFAULT_SETTINGS.settingsVersion
      };
      await api.storage.sync.set({ settings: merged });
      return { ok: true, settings: merged };
    }

    if (msg.type === "DELETE_SESSION") {
      const { quizSessions = {} } = await api.storage.local.get("quizSessions");
      delete quizSessions[msg.payload.notebookId];
      await api.storage.local.set({ quizSessions });
      return { ok: true };
    }

    if (msg.type === "EXPORT_SESSION_CONTENT") {
      const { quizSessions = {} } = await api.storage.local.get("quizSessions");
      const session = quizSessions[msg.payload.notebookId];
      if (!session) {
        return { ok: false, error: "未找到该笔记本的测验记录" };
      }
      const settings = await getSettings();
      const onlyWrong = typeof msg.payload.onlyWrong === "boolean" ? msg.payload.onlyWrong : settings.onlyWrong;
      const format = msg.payload.format || settings.format;
      const content = format === "json" ? buildJsonReport(session, onlyWrong) : buildMarkdownReport(session, onlyWrong);
      const ext = format === "json" ? "json" : "md";
      const fileName = `quiz_result_${sanitizeFileName(session.notebookTitle)}.${ext}`;
      return { ok: true, content, fileName, mimeType: format === "json" ? "application/json" : "text/markdown" };
    }

    if (msg.type === "SEND_TO_GEMINI") {
      const { quizSessions = {} } = await api.storage.local.get("quizSessions");
      const session = quizSessions[msg.payload.notebookId];
      if (!session || !(session.questions || []).length) {
        return { ok: false, error: "当前没有可发送的测验数据，请先在 NotebookLM 扫描或做题" };
      }

      const settings = await getSettings();
      const onlyWrong = typeof msg.payload.onlyWrong === "boolean" ? msg.payload.onlyWrong : settings.onlyWrong;
      const format = msg.payload.format || settings.format;
      const fileContent =
        format === "json" ? buildJsonReport(session, onlyWrong) : buildMarkdownReport(session, onlyWrong);
      const ext = format === "json" ? "json" : "md";
      const fileName = `quiz_result_${sanitizeFileName(session.notebookTitle)}.${ext}`;

      const transferPayload = {
        id: `tx_${Date.now()}`,
        createdAt: Date.now(),
        notebookTitle: session.notebookTitle,
        fileName,
        mimeType: format === "json" ? "application/json" : "text/markdown",
        fileContent,
        promptText: settings.promptTemplate,
        autoSelectNotebook: settings.autoSelectNotebook,
        autoSend: settings.autoSend
      };

      return await openOrFocusGeminiAndInject(transferPayload);
    }

    return { ok: false, error: "未知消息类型" };
  })().catch((err) => {
    console.warn("[NLM-Quiz-Bridge]", "处理消息失败", msg?.type, err);
    return { ok: false, error: err?.message || String(err) };
  });
});

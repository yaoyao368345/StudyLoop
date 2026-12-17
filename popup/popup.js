/**
 * popup/popup.js (Firefox)
 * 使用标准 browser.* Promise API 管理已捕获测验列表与发送配置
 */

const api = typeof browser !== "undefined" ? browser : chrome;

let sessionsMap = {};
let selectedNotebookId = null;

const elSessionList = document.getElementById("session-list");
const elOnlyWrong = document.getElementById("opt-only-wrong");
const elAutoNotebook = document.getElementById("opt-auto-notebook");
const elAutoSend = document.getElementById("opt-auto-send");
const elPrompt = document.getElementById("prompt-template");
const elStatus = document.getElementById("status-msg");

const btnScanTab = document.getElementById("btn-scan-tab");
const btnSend = document.getElementById("btn-send-gemini");
const btnCopy = document.getElementById("btn-copy");
const btnDownload = document.getElementById("btn-download");
const btnDelete = document.getElementById("btn-delete");

function setStatus(text, isError = false) {
  elStatus.textContent = text;
  elStatus.className = isError ? "status-msg error" : "status-msg";
}

function getSelectedFormat() {
  const checked = document.querySelector('input[name="format"]:checked');
  return checked ? checked.value : "md";
}

function updateActionButtons() {
  const hasSelection = Boolean(selectedNotebookId && sessionsMap[selectedNotebookId]);
  btnSend.disabled = !hasSelection;
  btnCopy.disabled = !hasSelection;
  btnDownload.disabled = !hasSelection;
  btnDelete.disabled = !hasSelection;
}

function renderSessions() {
  const list = Object.values(sessionsMap).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  if (list.length === 0) {
    selectedNotebookId = null;
    elSessionList.innerHTML = `<div class="empty">暂无测验记录。请先在 NotebookLM Studio 中打开测验并作答。</div>`;
    updateActionButtons();
    return;
  }

  if (!selectedNotebookId || !sessionsMap[selectedNotebookId]) {
    selectedNotebookId = list[0].notebookId;
  }

  elSessionList.innerHTML = "";
  for (const s of list) {
    const item = document.createElement("div");
    item.className = `session-item ${s.notebookId === selectedNotebookId ? "active" : ""}`;
    const stats = s.stats || { total: (s.questions || []).length, wrong: 0 };
    const timeStr = s.updatedAt ? new Date(s.updatedAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) : "";

    item.innerHTML = `
      <div class="session-name"></div>
      <div class="session-meta">
        <span>共 ${stats.total} 题 · 错 ${stats.wrong} 题</span>
        <span>${timeStr}</span>
      </div>
    `;
    item.querySelector(".session-name").textContent = s.notebookTitle || "未命名笔记本";
    item.onclick = () => {
      selectedNotebookId = s.notebookId;
      renderSessions();
    };
    elSessionList.appendChild(item);
  }
  updateActionButtons();
}

async function saveSettings() {
  await api.runtime.sendMessage({
    type: "SAVE_SETTINGS",
    payload: {
      onlyWrong: elOnlyWrong.checked,
      autoSelectNotebook: elAutoNotebook.checked,
      autoSend: elAutoSend.checked,
      format: getSelectedFormat(),
      promptTemplate: elPrompt.value
    }
  });
}

async function loadState() {
  const res = await api.runtime.sendMessage({ type: "GET_ALL_SESSIONS" });
  if (!res?.ok) return res;
  sessionsMap = res.quizSessions || {};
  const settings = res.settings || {};

  elOnlyWrong.checked = Boolean(settings.onlyWrong);
  elAutoNotebook.checked = Boolean(settings.autoSelectNotebook);
  elAutoSend.checked = Boolean(settings.autoSend);
  elPrompt.value = settings.promptTemplate || "";

  const formatRadio = document.querySelector(`input[name="format"][value="${settings.format || "md"}"]`);
  if (formatRadio) formatRadio.checked = true;

  renderSessions();
  return res;
}

[elOnlyWrong, elAutoNotebook, elAutoSend].forEach((el) => {
  el.addEventListener("change", saveSettings);
});
document.querySelectorAll('input[name="format"]').forEach((el) => {
  el.addEventListener("change", saveSettings);
});
let promptSaveTimer = null;
elPrompt.addEventListener("input", () => {
  clearTimeout(promptSaveTimer);
  promptSaveTimer = setTimeout(saveSettings, 350);
});

btnScanTab.addEventListener("click", async () => {
  try {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    if (tab?.id == null || !/^https:\/\/notebook(lm)?\.google\.com\//i.test(tab.url)) {
      setStatus("请先切到 NotebookLM 页面再点击扫描", true);
      return;
    }
    const res = await api.runtime.sendMessage({ type: "REQUEST_FULL_TAB_SCAN", tabId: tab.id });
    if (!res || res.ok === false) throw new Error(res?.error || "后台未返回扫描结果");
    const refreshed = await loadState();
    if (!refreshed?.ok) throw new Error(refreshed?.error || "无法刷新测验会话");

    const total = res.total ?? res.count ?? 0;
    let summary = "";
    if (total > 0) {
      // Older content scripts omit wrong; use the refreshed session for this notebook.
      const pathname = new URL(tab.url).pathname;
      const notebookId = pathname.match(/\/notebook\/([^/?#]+)/)?.[1] ?? `page_${pathname.replace(/\W+/g, "_")}`;
      const session = sessionsMap[notebookId];
      const wrong = res.wrong ?? session?.stats?.wrong
        ?? session?.questions?.filter((q) => q.isCorrect === false).length ?? 0;
      summary = `已捕获 ${total} 题（其中 ${wrong} 错）`;
    }

    if (res.subframeActive === false) {
      const prefix = summary ? `${summary}，但` : "";
      setStatus(`${prefix}未检测到活跃测验子帧。请先打开测验，或检查 *.usercontent.goog 站点权限。`, true);
    } else if (summary) {
      setStatus(`扫描完成，${summary}`);
    } else {
      setStatus("当前页面未检测到测验卡片");
    }
  } catch (err) {
    console.warn("[NLM-Quiz-Bridge]", "扫描当前页失败", err);
    setStatus(`扫描失败：${err?.message || String(err)}`, true);
  }
});

btnSend.addEventListener("click", async () => {
  if (!selectedNotebookId) return;
  await saveSettings();
  setStatus("正在打开 Gemini 并注入测验附件...");
  const res = await api.runtime.sendMessage({
    type: "SEND_TO_GEMINI",
    payload: {
      notebookId: selectedNotebookId,
      onlyWrong: elOnlyWrong.checked,
      format: getSelectedFormat()
    }
  });
  if (res?.ok) {
    setStatus("已发送，正在跳转 Gemini...");
  } else {
    setStatus(res?.error || "发送失败", true);
  }
});

btnCopy.addEventListener("click", async () => {
  if (!selectedNotebookId) return;
  const res = await api.runtime.sendMessage({
    type: "EXPORT_SESSION_CONTENT",
    payload: {
      notebookId: selectedNotebookId,
      onlyWrong: elOnlyWrong.checked,
      format: getSelectedFormat()
    }
  });
  if (res?.ok) {
    await navigator.clipboard.writeText(res.content);
    setStatus("已复制到剪贴板");
  } else {
    setStatus(res?.error || "复制失败", true);
  }
});

btnDownload.addEventListener("click", async () => {
  if (!selectedNotebookId) return;
  const res = await api.runtime.sendMessage({
    type: "EXPORT_SESSION_CONTENT",
    payload: {
      notebookId: selectedNotebookId,
      onlyWrong: elOnlyWrong.checked,
      format: getSelectedFormat()
    }
  });
  if (res?.ok) {
    const blob = new Blob([res.content], { type: res.mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = res.fileName;
    a.click();
    URL.revokeObjectURL(url);
    setStatus(`已下载 ${res.fileName}`);
  } else {
    setStatus(res?.error || "下载失败", true);
  }
});

btnDelete.addEventListener("click", async () => {
  if (!selectedNotebookId) return;
  await api.runtime.sendMessage({
    type: "DELETE_SESSION",
    payload: { notebookId: selectedNotebookId }
  });
  selectedNotebookId = null;
  await loadState();
  setStatus("已删除该测验记录");
});

loadState();

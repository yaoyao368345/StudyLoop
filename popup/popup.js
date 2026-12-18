/**
 * popup/popup.js (Firefox MV3 — Popup & Sidebar 共用)
 * 使用标准 browser.* Promise API 管理已捕获测验列表、错题预览、模板与发送配置
 */

const api = typeof browser !== "undefined" ? browser : chrome;
const isSidebar = typeof location !== "undefined" && /[?&]mode=sidebar(?:&|$)/.test(location.search || "");

if (isSidebar) {
  document.body.classList.add("is-sidebar");
}

const PROMPT_PRESETS = {
  deep:
    "请结合当前笔记本中的原始资料，针对我刚上传的完整测验题目与作答结果做深度复盘：\n1. 优先逐题剖析我做错的题目（指出具体混淆的概念和原资料中的对应依据）；\n2. 梳理整套测验涵盖的核心知识点与易错点（包括已做对和尚未作答的题目）；\n3. 针对薄弱环节，出 3 道同考点但换场景的变式自测题（先不出答案，等我作答后再批改）。",
  socratic:
    "请结合当前笔记本中的原始资料，用苏格拉底式提问带我复盘附件中的错题：先不要直接给出完整解析，每次只针对 1 道错题提出 1 个引导性问题，等我回答后再逐步推进。",
  anki:
    "请把附件中的错题及核心易错点提炼为可直接导入 Anki 的问答卡片（每张包含：正面精炼问题或挖空、背面结论与 1 句关键原理，保留必要的 LaTeX 公式）。"
};

const TYPE_LABELS = {
  choice: "选择",
  fill_in_blank: "填空",
  short_answer: "简答"
};

let sessionsMap = {};
let selectedNotebookId = null;

const elSubtitle = document.getElementById("panel-subtitle");
const elOverview = document.getElementById("active-overview");
const elOverviewTitle = document.getElementById("overview-title");
const elOverviewMeta = document.getElementById("overview-meta");
const elOverviewRate = document.getElementById("overview-rate");
const elBarCorrect = document.getElementById("bar-correct");
const elBarWrong = document.getElementById("bar-wrong");
const elStatTotal = document.getElementById("stat-total");
const elStatCorrect = document.getElementById("stat-correct");
const elStatWrong = document.getElementById("stat-wrong");

const elSessionList = document.getElementById("session-list");
const elWrongList = document.getElementById("wrong-list");
const elWrongCount = document.getElementById("tab-wrong-count");
const elOnlyWrong = document.getElementById("opt-only-wrong");
const elAutoNotebook = document.getElementById("opt-auto-notebook");
const elAutoSend = document.getElementById("opt-auto-send");
const elPrompt = document.getElementById("prompt-template");
const elStatus = document.getElementById("status-msg");

const btnScanTab = document.getElementById("btn-scan-tab");
const btnToggleSidebar = document.getElementById("btn-toggle-sidebar");
const btnCrawlTab = document.getElementById("btn-crawl-tab");
const btnSend = document.getElementById("btn-send-gemini");
const btnCopy = document.getElementById("btn-copy");
const btnDownload = document.getElementById("btn-download");
const btnDelete = document.getElementById("btn-delete");

if (btnToggleSidebar) {
  if (isSidebar) {
    btnToggleSidebar.hidden = true;
  } else {
    btnToggleSidebar.addEventListener("click", async () => {
      try {
        if (api.sidebarAction?.toggle) {
          await api.sidebarAction.toggle();
          window.close?.();
        } else {
          setStatus("当前浏览器不支持侧边栏 API", true);
        }
      } catch (err) {
        console.warn("[NLM-Quiz-Bridge]", "切换侧边栏失败", err);
        setStatus(`无法打开侧边栏：${err?.message || String(err)}`, true);
      }
    });
  }
}

function setStatus(text, isError = false) {
  elStatus.textContent = text;
  elStatus.className = isError ? "status-msg error" : "status-msg";
}

function getSelectedFormat() {
  const checked = document.querySelector('input[name="format"]:checked');
  return checked ? checked.value : "md";
}

function getSessionStats(session) {
  const questions = session?.questions || [];
  const total = session?.stats?.total ?? questions.length;
  const correct = session?.stats?.correct ?? questions.filter((q) => q.isCorrect === true).length;
  const wrong = session?.stats?.wrong ?? questions.filter((q) => q.isCorrect === false).length;
  return { total, correct, wrong };
}

function computeMultiDiff(q) {
  if (q.isCorrect !== false || !q.userChoice) return null;
  const opts = q.options || [];
  const correctOpts = opts.filter((o) => o.isCorrect === true);
  const isMulti = correctOpts.length >= 2 || q.userChoice.includes("；") || (q.correctAnswer || "").includes("；");
  if (!isMulti) return null;
  const parseLabels = (str) => String(str || "").split("；")
    .map((p) => p.trim().match(/^([A-F])[.、)）:\s]/i)?.[1]?.toUpperCase())
    .filter(Boolean);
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

function formatTime(ts) {
  if (!ts) return "";
  return new Date(ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

function updateActionButtons() {
  const session = selectedNotebookId ? sessionsMap[selectedNotebookId] : null;
  const hasSelection = Boolean(session);
  btnSend.disabled = !hasSelection;
  btnCopy.disabled = !hasSelection;
  btnDownload.disabled = !hasSelection;
  btnDelete.disabled = !hasSelection;
  if (session) {
    const { total, wrong } = getSessionStats(session);
    const count = elOnlyWrong.checked && wrong > 0 ? wrong : total;
    btnSend.textContent = count > 0 ? `一键发送到 Gemini 复盘（${count} 题）` : "一键发送到 Gemini 复盘";
  } else {
    btnSend.textContent = "一键发送到 Gemini 复盘";
  }
}

function renderOverview(session) {
  if (!elOverview) return;
  if (!session) {
    elOverview.hidden = true;
    if (elSubtitle) elSubtitle.textContent = "NotebookLM & Gemini 学习助手";
    return;
  }
  const title = session.notebookTitle || "未命名笔记本";
  const { total, correct, wrong } = getSessionStats(session);
  const graded = correct + wrong;
  const rate = graded > 0 ? Math.round((correct / graded) * 100) : null;
  const timeStr = formatTime(session.updatedAt);

  elOverview.hidden = false;
  elOverviewTitle.textContent = title;
  elOverviewMeta.textContent = timeStr ? `更新于 ${timeStr} · Studio 测验` : "Studio 测验";
  elOverviewRate.textContent = rate === null ? "待批改" : `${rate}%`;
  elOverviewRate.className = rate === null ? "rate-pill neutral" : "rate-pill";
  if (elBarCorrect) elBarCorrect.style.width = total > 0 ? `${(correct / total) * 100}%` : "0%";
  if (elBarWrong) elBarWrong.style.width = total > 0 ? `${(wrong / total) * 100}%` : "0%";
  elStatTotal.textContent = String(total);
  elStatCorrect.textContent = String(correct);
  elStatWrong.textContent = String(wrong);
  if (elSubtitle && isSidebar) elSubtitle.textContent = `当前：${title}`;
}

function renderWrongList(session) {
  const wrongQuestions = (session?.questions || [])
    .filter((q) => q.isCorrect === false)
    .sort((a, b) => (Number(a.questionNumber) || Infinity) - (Number(b.questionNumber) || Infinity));

  if (elWrongCount) {
    elWrongCount.textContent = String(wrongQuestions.length);
    elWrongCount.hidden = wrongQuestions.length === 0;
  }
  if (!elWrongList) return;
  elWrongList.innerHTML = "";
  if (wrongQuestions.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-card";
    empty.textContent = session
      ? "当前会话暂无错题记录。若尚未抓取作答，请点击下方「遍历全部」。"
      : "暂无错题记录。请先在 NotebookLM 完成测验并点击扫描。";
    elWrongList.appendChild(empty);
    return;
  }

  for (const [idx, q] of wrongQuestions.entries()) {
    const card = document.createElement("div");
    card.className = "wrong-item";
    const diff = computeMultiDiff(q);
    const isMulti = Boolean(diff) || (q.options || []).filter((o) => o.isCorrect === true).length >= 2;
    const typeLabel = q.questionType === "choice" && isMulti ? "多选" : (TYPE_LABELS[q.questionType] || "题目");

    const head = document.createElement("div");
    head.className = "wrong-head";
    const num = document.createElement("span");
    num.className = "wrong-num";
    num.textContent = `#${q.questionNumber || idx + 1} · ${typeLabel}`;
    head.appendChild(num);

    const tags = document.createElement("div");
    tags.className = "wrong-tags";
    if (diff?.missing.length) {
      const tag = document.createElement("span");
      tag.className = "pill warn";
      tag.textContent = "漏选";
      tags.appendChild(tag);
    }
    if (diff?.extra.length || !diff?.missing.length) {
      const tag = document.createElement("span");
      tag.className = "pill err";
      tag.textContent = diff?.extra.length ? "多选" : "答错";
      tags.appendChild(tag);
    }
    head.appendChild(tags);
    card.appendChild(head);

    const stem = document.createElement("div");
    stem.className = "wrong-stem";
    stem.textContent = q.question || "";
    card.appendChild(stem);

    const detail = document.createElement("div");
    detail.className = "wrong-detail";
    const addLine = (label, value, cls = "") => {
      if (!value) return;
      const line = document.createElement("div");
      if (cls) line.className = cls;
      const strong = document.createElement("strong");
      strong.textContent = label;
      line.appendChild(strong);
      line.appendChild(document.createTextNode(value));
      detail.appendChild(line);
    };
    addLine("我的作答：", q.userChoice || "（未抓取到作答）");
    if (diff?.missing.length) addLine("漏选（少选）：", diff.missing.join("；"), "diff-miss");
    if (diff?.extra.length) addLine("多选（错选）：", diff.extra.join("；"), "diff-extra");
    if (!diff && q.correctAnswer) addLine("标准答案：", q.correctAnswer);
    card.appendChild(detail);

    elWrongList.appendChild(card);
  }
}

function renderSessions() {
  const list = Object.values(sessionsMap).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  if (list.length === 0) {
    selectedNotebookId = null;
    elSessionList.innerHTML = `<div class="empty">暂无测验记录。请先在 NotebookLM Studio 中打开测验并作答。</div>`;
    renderOverview(null);
    renderWrongList(null);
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
    const stats = getSessionStats(s);
    const timeStr = formatTime(s.updatedAt);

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

  const active = sessionsMap[selectedNotebookId];
  renderOverview(active);
  renderWrongList(active);
  updateActionButtons();
}

function syncPresetChips() {
  const val = (elPrompt?.value || "").trim();
  document.querySelectorAll(".chip[data-preset]").forEach((chip) => {
    const key = chip.getAttribute("data-preset");
    chip.classList.toggle("active", Boolean(key && PROMPT_PRESETS[key] && PROMPT_PRESETS[key].trim() === val));
  });
}

function switchTab(tabId) {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    const active = btn.getAttribute("data-tab") === tabId;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  });
  document.querySelectorAll(".tab-pane").forEach((pane) => {
    const active = pane.getAttribute("data-pane") === tabId;
    pane.classList.toggle("active", active);
    pane.hidden = !active;
  });
}

document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const tabId = btn.getAttribute("data-tab");
    if (tabId) switchTab(tabId);
  });
});

document.querySelectorAll(".chip[data-preset]").forEach((chip) => {
  chip.addEventListener("click", () => {
    const key = chip.getAttribute("data-preset");
    if (!key || !PROMPT_PRESETS[key]) return;
    elPrompt.value = PROMPT_PRESETS[key];
    syncPresetChips();
    void saveSettings();
    setStatus(`已切换为「${chip.textContent.trim()}」模板`);
  });
});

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

  syncPresetChips();
  renderSessions();
  return res;
}

elOnlyWrong.addEventListener("change", () => {
  updateActionButtons();
  void saveSettings();
});
[elAutoNotebook, elAutoSend].forEach((el) => {
  el.addEventListener("change", saveSettings);
});
document.querySelectorAll('input[name="format"]').forEach((el) => {
  el.addEventListener("change", saveSettings);
});
let promptSaveTimer = null;
elPrompt.addEventListener("input", () => {
  syncPresetChips();
  clearTimeout(promptSaveTimer);
  promptSaveTimer = setTimeout(saveSettings, 350);
});

async function getActiveNotebookTab() {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (tab?.id == null || !/^https:\/\/notebook(lm)?\.google\.com\//i.test(tab.url || "")) {
    return null;
  }
  return tab;
}

btnScanTab.addEventListener("click", async () => {
  try {
    const tab = await getActiveNotebookTab();
    if (!tab) {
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

if (btnCrawlTab) {
  btnCrawlTab.addEventListener("click", async () => {
    try {
      const tab = await getActiveNotebookTab();
      if (!tab) {
        setStatus("请先切到 NotebookLM 页面再开始遍历", true);
        return;
      }
      setStatus("正在启动自动遍历全部题目...");
      const res = await api.runtime.sendMessage({ type: "REQUEST_CRAWL_ALL", tabId: tab.id });
      if (res?.ok) {
        setStatus("已开始遍历，完成后将自动同步数据");
      } else {
        setStatus(res?.error || "未检测到活跃测验页面，请先打开测验", true);
      }
    } catch (err) {
      console.warn("[NLM-Quiz-Bridge]", "启动遍历失败", err);
      setStatus(`遍历失败：${err?.message || String(err)}`, true);
    }
  });
}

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

api.storage?.onChanged?.addListener((changes, area) => {
  if ((area === "local" && changes.quizSessions) || (area === "sync" && changes.settings)) {
    void loadState();
  }
});

loadState();

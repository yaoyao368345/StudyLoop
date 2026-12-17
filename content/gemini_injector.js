/**
 * content/gemini_injector.js (Firefox ISOLATED world on gemini.google.com)
 * 接收测验复盘载荷：
 * 1. 可选自动在左侧“笔记本”栏匹配并切换到同名笔记本
 * 2. 尝试通过 DataTransfer 模拟拖拽 / input[type=file] 上传虚拟附件
 * 3. 若 Firefox 拦截合成文件上传，自动优雅降级为内联粘贴，绝不静默失败
 * 4. 向 Gemini 富文本输入框填入复盘指令
 */
(() => {
  if (window.__GEMINI_QUIZ_INJECTOR_INSTALLED__) return;
  window.__GEMINI_QUIZ_INJECTOR_INSTALLED__ = true;

  const api = typeof browser !== "undefined" ? browser : chrome;
  let lastHandledTxId = null;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function showBanner(message, isError = false) {
    let el = document.getElementById("nlm-gemini-bridge-banner");
    if (!el) {
      el = document.createElement("div");
      el.id = "nlm-gemini-bridge-banner";
      Object.assign(el.style, {
        position: "fixed",
        top: "16px",
        right: "20px",
        zIndex: "2147483645",
        padding: "10px 16px",
        borderRadius: "10px",
        fontSize: "13px",
        fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", sans-serif',
        boxShadow: "0 6px 20px rgba(0,0,0,0.18)",
        maxWidth: "360px",
        lineHeight: "1.45",
        transition: "opacity 0.2s ease"
      });
      document.body.appendChild(el);
    }
    el.style.background = isError ? "#b3261e" : "#1a73e8";
    el.style.color = "#ffffff";
    el.textContent = message;
    el.style.opacity = "1";
    clearTimeout(el.__timer);
    el.__timer = setTimeout(() => {
      el.style.opacity = "0";
    }, 4200);
  }

  async function waitForEditor(timeoutMs = 10000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const editor =
        document.querySelector('rich-textarea [contenteditable="true"]') ||
        document.querySelector('div.ql-editor[contenteditable="true"]') ||
        document.querySelector('[role="textbox"][contenteditable="true"]');
      if (editor) return editor;
      await sleep(250);
    }
    return null;
  }

  async function trySelectMatchingNotebook(notebookTitle) {
    if (!notebookTitle || notebookTitle === "未命名笔记本") return false;
    const targetNorm = notebookTitle.trim().toLowerCase();

    const currentHeadings = Array.from(document.querySelectorAll("h1, h2, [role='heading']"));
    if (currentHeadings.some((h) => (h.textContent || "").trim().toLowerCase() === targetNorm)) {
      return true;
    }

    const sidebarCandidates = Array.from(
      document.querySelectorAll(
        "nav a, nav button, aside a, aside button, [role='navigation'] a, [role='navigation'] button, [role='listitem']"
      )
    );

    const matched = sidebarCandidates.find((el) => {
      const txt = (el.textContent || "").trim().toLowerCase();
      return txt === targetNorm || (txt.length > 0 && targetNorm.includes(txt) && txt.length >= 2);
    });

    if (matched) {
      matched.click();
      showBanner(`已自动切换到笔记本「${notebookTitle}」，正在载入测验附件...`);
      await sleep(1200);
      return true;
    }
    return false;
  }

  async function tryAttachVirtualFile(fileName, content, mimeType, editorEl) {
    const file = new File([content], fileName, { type: mimeType || "text/markdown" });
    const dt = new DataTransfer();
    dt.items.add(file);

    // 方式 1：尝试通过现有 file input 注入
    const fileInputs = Array.from(document.querySelectorAll('input[type="file"]'));
    for (const input of fileInputs) {
      try {
        input.files = dt.files;
        input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
        await sleep(500);
        if (document.body.textContent?.includes(fileName)) {
          return true;
        }
      } catch {
        // 继续尝试方式 2
      }
    }

    // 方式 2：向编辑器或其容器派发 dragenter / dragover / drop
    const dropTargets = [
      editorEl?.closest("rich-textarea"),
      editorEl?.closest("form"),
      editorEl?.parentElement,
      editorEl,
      document.querySelector("main")
    ].filter(Boolean);

    for (const target of dropTargets) {
      try {
        for (const evtName of ["dragenter", "dragover", "drop"]) {
          const evt = new DragEvent(evtName, {
            bubbles: true,
            cancelable: true,
            dataTransfer: dt
          });
          target.dispatchEvent(evt);
        }
        await sleep(600);
        if (document.body.textContent?.includes(fileName)) {
          return true;
        }
      } catch {
        // 忽略
      }
    }

    // 方式 3：尝试 ClipboardEvent(paste)
    try {
      editorEl.focus();
      const pasteEvent = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: dt
      });
      editorEl.dispatchEvent(pasteEvent);
      await sleep(500);
      if (document.body.textContent?.includes(fileName)) {
        return true;
      }
    } catch {
      // 忽略
    }

    return false;
  }

  function insertPromptText(editorEl, text) {
    editorEl.focus();
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(editorEl);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);

    const inserted = document.execCommand("insertText", false, text);
    if (!inserted) {
      editorEl.textContent = text;
    }
    editorEl.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
  }

  async function handleTransfer(payload) {
    if (!payload || payload.id === lastHandledTxId) return;
    if (Date.now() - (payload.createdAt || 0) > 120_000) return;

    lastHandledTxId = payload.id;
    await api.storage.local.remove("pendingTransfer");

    showBanner("正在准备测验复盘数据...");

    if (payload.autoSelectNotebook) {
      await trySelectMatchingNotebook(payload.notebookTitle);
    }

    const editor = await waitForEditor(10000);
    if (!editor) {
      showBanner("未找到 Gemini 输入框，请手动打开对话后在扩展弹窗复制数据。", true);
      return;
    }

    const attached = await tryAttachVirtualFile(
      payload.fileName,
      payload.fileContent,
      payload.mimeType,
      editor
    );

    if (attached) {
      insertPromptText(editor, payload.promptText);
      showBanner(`已上传附件 ${payload.fileName} 并填入复盘指令，确认后按回车发送。`);
    } else {
      const combined = `${payload.promptText}\n\n---\n\n${payload.fileContent}`;
      insertPromptText(editor, combined);
      showBanner("已自动转为内联填入测验数据与复盘指令，确认后按回车发送。");
    }

    if (payload.autoSend) {
      await sleep(500);
      const sendBtn =
        document.querySelector('button[aria-label*="Send" i]') ||
        document.querySelector('button[aria-label*="发送"]');
      if (sendBtn && !sendBtn.disabled) {
        sendBtn.click();
      }
    }
  }

  api.runtime.onMessage.addListener((msg) => {
    if (msg.type === "INJECT_QUIZ_PAYLOAD") {
      handleTransfer(msg.payload);
      return Promise.resolve({ ok: true });
    }
  });

  api.storage.local.get("pendingTransfer").then(({ pendingTransfer }) => {
    if (pendingTransfer) {
      handleTransfer(pendingTransfer);
    }
  });
})();

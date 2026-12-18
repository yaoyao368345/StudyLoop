import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { Document } from "./helpers/mini_dom.mjs";
import { createVmEnv } from "./helpers/vm_env.mjs";
import { verifyManifest } from "../scripts/verify.mjs";

const popupHtml = readFileSync(new URL("../popup/popup.html", import.meta.url), "utf8");

test("manifest declares sidebar_action alongside action popup", () => {
  const manifest = verifyManifest();
  assert.equal(manifest.sidebar_action?.default_panel, "popup/popup.html?mode=sidebar");
  assert.equal(manifest.action?.default_popup, "popup/popup.html");
});

test("floating bar auto-collapses when idle, auto-expands on quiz heartbeat, and respects manual minimize", async (t) => {
  const top = createVmEnv({
    url: "https://notebooklm.google.com/notebook/demo-ui",
    browserOptions: {
      runtime: {
        async sendMessage(msg) {
          if (msg.type === "GET_ALL_SESSIONS") return { ok: true, quizSessions: {}, settings: { onlyWrong: false } };
          return { ok: true };
        }
      }
    }
  });
  t.after(() => top.dispose());
  top.runScript("content/quiz_parser.js");
  top.runScript("content/nlm_bridge.js");
  await setImmediate();

  const bar = top.document.getElementById("nlm-quiz-bridge-bar");
  assert.ok(bar.classList.contains("collapsed"), "should start collapsed as mini pill when idle");

  await top.browser.runtime.onMessage.dispatch({ type: "TOP_FRAME_HEARTBEAT", payload: {} });
  assert.equal(bar.classList.contains("collapsed"), false, "should auto-expand when quiz iframe heartbeat arrives");

  bar.querySelector(".nlm-qb-min").onclick();
  assert.ok(bar.classList.contains("collapsed"), "should collapse when user clicks minimize");

  await top.browser.runtime.onMessage.dispatch({ type: "TOP_FRAME_HEARTBEAT", payload: {} });
  assert.ok(bar.classList.contains("collapsed"), "should stay collapsed on subsequent heartbeats after manual minimize");

  bar.querySelector(".nlm-qb-toggle").onclick();
  assert.equal(bar.classList.contains("collapsed"), false, "should expand when user clicks mini pill");
});

test("popup renders overview stats, wrong multi-select diff, presets, and toggles Firefox sidebar", async (t) => {
  let sidebarToggled = false;
  const session = {
    notebookId: "nb1",
    notebookTitle: "LED 与稳压管",
    updatedAt: Date.now(),
    stats: { total: 4, answered: 4, correct: 2, wrong: 2 },
    questions: [
      { questionNumber: 1, question: "单选对题", isCorrect: true },
      { questionNumber: 2, question: "单选对题2", isCorrect: true },
      {
        questionNumber: 3,
        questionType: "choice",
        question: "多选错题题干",
        options: [
          { label: "A", text: "正确一", isCorrect: true },
          { label: "B", text: "正确二", isCorrect: true },
          { label: "C", text: "干扰项", isCorrect: false }
        ],
        userChoice: "B. 正确二；C. 干扰项",
        correctAnswer: "A. 正确一；B. 正确二",
        isCorrect: false
      },
      {
        questionNumber: 4,
        questionType: "short_answer",
        question: "简答错题",
        userChoice: "不清楚",
        correctAnswer: "标准原理",
        isCorrect: false
      }
    ]
  };
  const saved = [];
  const popup = createVmEnv({
    document: new Document(popupHtml),
    url: "moz-extension://test/popup/popup.html",
    browserOptions: {
      runtime: {
        async sendMessage(msg) {
          if (msg.type === "GET_ALL_SESSIONS") return { ok: true, quizSessions: { nb1: session }, settings: { onlyWrong: false, format: "md" } };
          if (msg.type === "SAVE_SETTINGS") { saved.push(msg.payload); return { ok: true }; }
          return { ok: true };
        }
      }
    }
  });
  t.after(() => popup.dispose());
  popup.browser.sidebarAction = { async toggle() { sidebarToggled = true; } };
  popup.runScript("popup/popup.js");
  await setImmediate();

  assert.equal(popup.document.getElementById("overview-title").textContent, "LED 与稳压管");
  assert.equal(popup.document.getElementById("overview-rate").textContent, "50%");
  assert.equal(popup.document.getElementById("tab-wrong-count").textContent, "2");
  assert.match(popup.document.getElementById("wrong-list").textContent, /漏选（少选）：A\. 正确一/);
  assert.match(popup.document.getElementById("wrong-list").textContent, /多选（错选）：C\. 干扰项/);

  popup.document.querySelector('.chip[data-preset="socratic"]').click();
  await setImmediate();
  assert.match(popup.document.getElementById("prompt-template").value, /苏格拉底/);
  assert.ok(saved.length >= 1);

  popup.document.getElementById("btn-toggle-sidebar").click();
  await setImmediate();
  assert.equal(sidebarToggled, true);
});

test("sidebar mode applies is-sidebar body class and hides sidebar toggle button", async (t) => {
  const sidebar = createVmEnv({
    document: new Document(popupHtml),
    url: "moz-extension://test/popup/popup.html?mode=sidebar",
    browserOptions: {
      runtime: {
        async sendMessage(msg) {
          if (msg.type === "GET_ALL_SESSIONS") return { ok: true, quizSessions: {}, settings: {} };
          return { ok: true };
        }
      }
    }
  });
  t.after(() => sidebar.dispose());
  sidebar.runScript("popup/popup.js");
  await setImmediate();

  assert.ok(sidebar.document.body.classList.contains("is-sidebar"));
  assert.equal(sidebar.document.getElementById("btn-toggle-sidebar").hidden, true);
});

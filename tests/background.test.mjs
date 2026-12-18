import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { Document } from "./helpers/mini_dom.mjs";
import { createVmEnv } from "./helpers/vm_env.mjs";

const warningPrefix = "[NLM-Quiz-Bridge]";
const popupHtml = readFileSync(new URL("../popup/popup.html", import.meta.url), "utf8");

function loadBackground(t, browserOptions) {
  const env = createVmEnv({ browserOptions });
  t.after(() => env.dispose());
  env.runScript("background/background.js");
  return { ...env, dispatch: env.browser.runtime.onMessage.dispatch };
}

test("旧设置只迁移一次，之后保留手动切换的仅错题设置", async (t) => {
  const oldSettings = {
    onlyWrong: true,
    format: "json",
    promptTemplate: "custom",
    autoSelectNotebook: false,
    autoSend: true
  };
  const { browser, dispatch } = loadBackground(t, { sync: { settings: oldSettings } });
  const migrated = { ...oldSettings, onlyWrong: false, settingsVersion: 2 };
  const state = await dispatch({ type: "GET_ALL_SESSIONS" });
  assert.equal(state.ok, true);
  assert.deepEqual(state.settings, migrated);
  assert.deepEqual(await browser.storage.sync.get("settings"), { settings: migrated });

  for (const onlyWrong of [true, false]) {
    const expected = { ...migrated, onlyWrong };
    const saved = await dispatch({
      type: "SAVE_SETTINGS",
      payload: { onlyWrong, settingsVersion: 1 }
    });
    assert.deepEqual(saved, { ok: true, settings: expected });
    assert.deepEqual((await dispatch({ type: "GET_ALL_SESSIONS" })).settings, expected);
    assert.deepEqual(await browser.storage.sync.get("settings"), { settings: expected });
  }
});

test("无效的设置版本执行迁移，高版本保留仅错题偏好", async (t) => {
  for (const [version, expectedVersion, onlyWrong] of [
    [1, 2, false],
    ["invalid", 2, false],
    ["2", "2", true],
    [3, 3, true]
  ]) {
    const { browser, dispatch } = loadBackground(t, {
      sync: { settings: { settingsVersion: version, onlyWrong: true } }
    });
    const { settings } = await dispatch({ type: "GET_ALL_SESSIONS" });
    assert.equal(settings.settingsVersion, expectedVersion);
    assert.equal(settings.onlyWrong, onlyWrong);
    const stored = (await browser.storage.sync.get("settings")).settings;
    assert.equal(stored.settingsVersion, expectedVersion);
    assert.equal(stored.onlyWrong, onlyWrong);
  }
});

test("Markdown 与 JSON 默认按原始题号导出全部，筛选无错题时回退并提示", async (t) => {
  const { dispatch } = loadBackground(t);
  const questions = [
    { questionNumber: 10, question: "简答题", isCorrect: null },
    { questionNumber: 4, question: "填空题", isCorrect: false },
    { questionNumber: 3, question: "选择题", isCorrect: true }
  ];
  const notebookId = "quiz-notebook";
  const session = { notebookId, notebookTitle: "测试笔记", questions };
  assert.deepEqual(await dispatch({ type: "SAVE_QUIZ_SESSION", payload: session }), { ok: true });

  async function exportReport(options) {
    const result = await dispatch({ type: "EXPORT_SESSION_CONTENT", payload: { notebookId, ...options } });
    assert.equal(result.ok, true);
    return result.content;
  }

  const headings = (markdown) => markdown.match(/^## 第 .*$/gm);
  assert.deepEqual(headings(await exportReport({ format: "md" })), [
    "## 第 3 题（✅ 正确）",
    "## 第 4 题（❌ 错误）",
    "## 第 10 题（⬜ 未判定/未作答）"
  ]);
  const allJson = JSON.parse(await exportReport({ format: "json" }));
  assert.equal(allJson.filterMode, "all");
  assert.deepEqual(allJson.items, [questions[2], questions[1], questions[0]]);

  assert.deepEqual(headings(await exportReport({ format: "md", onlyWrong: true })), [
    "## 第 4 题（❌ 错误）"
  ]);
  const wrongJson = JSON.parse(await exportReport({ format: "json", onlyWrong: true }));
  assert.equal(wrongJson.filterMode, "wrong_only");
  assert.deepEqual(wrongJson.items, [questions[1]]);

  await dispatch({
    type: "SAVE_QUIZ_SESSION",
    payload: { ...session, questions: [questions[0], questions[2]] }
  });
  const fallbackMarkdown = await exportReport({ format: "md", onlyWrong: true });
  assert.match(fallbackMarkdown, /已自动附上全部已捕获题目/);
  assert.deepEqual(headings(fallbackMarkdown), [
    "## 第 3 题（✅ 正确）", "## 第 10 题（⬜ 未判定/未作答）"
  ]);
  const fallbackJson = JSON.parse(await exportReport({ format: "json", onlyWrong: true }));
  assert.match(fallbackJson.note, /已自动附上全部已捕获题目/);
  assert.equal(fallbackJson.filterMode, "all");
  assert.deepEqual(fallbackJson.items, [questions[2], questions[0]]);
});

test("跨帧心跳与题目更新只转发到同标签页顶层帧，并报告通信失败", async (t) => {
  let fail = false;
  const { calls, dispatch, warnings } = loadBackground(t, {
    tabs: {
      async sendMessage() {
        if (fail) throw new Error("顶层帧不可达");
      }
    }
  });
  const sender = { tab: { id: 42 }, frameId: 7 };
  const heartbeat = {
    type: "FRAME_HEARTBEAT",
    payload: { frameId: 99, receivedAt: -1, frameUrl: "https://quiz.usercontent.goog/" }
  };
  const update = {
    type: "FRAME_QUIZ_UPDATE",
    payload: { questions: [{ questionNumber: 3, question: "题干" }] }
  };

  const before = Date.now();
  assert.deepEqual(await dispatch(heartbeat, sender), { ok: true });
  const { receivedAt } = calls.tabMessages[0].message.payload;
  assert.ok(receivedAt >= before && receivedAt <= Date.now());
  assert.deepEqual(calls.tabMessages[0], {
    tabId: 42,
    message: {
      type: "TOP_FRAME_HEARTBEAT",
      payload: { frameUrl: heartbeat.payload.frameUrl, frameId: 7, receivedAt }
    },
    options: { frameId: 0 }
  });
  assert.deepEqual(await dispatch(update, sender), { ok: true });
  assert.deepEqual(calls.tabMessages[1], {
    tabId: 42,
    message: { type: "TOP_MERGE_FRAME_QUESTIONS", payload: update.payload },
    options: { frameId: 0 }
  });
  assert.deepEqual(await dispatch({ type: "FRAME_HEARTBEAT" }, { tab: { id: 0 } }), { ok: true });
  assert.equal(calls.tabMessages[2].tabId, 0);
  assert.equal(calls.tabMessages[2].message.payload.frameId, null);

  fail = true;
  for (const message of [heartbeat, update]) {
    assert.deepEqual(await dispatch(message, sender), { ok: false, error: "顶层帧不可达" });
    assert.deepEqual(await dispatch(message), { ok: false, error: "缺少标签页上下文" });
  }
  assert.equal(calls.tabMessages.length, 5);
  assert.deepEqual(warnings.map(([prefix, , type]) => [prefix, type]), [
    [warningPrefix, heartbeat.type],
    [warningPrefix, update.type]
  ]);
});

test("全帧扫描按显式 ID、发送方、激活页的顺序路由并透传顶层统计", async (t) => {
  const stats = { ok: true, total: 4, wrong: 1, count: 2, subframeActive: true };
  let activeTab = { id: 9, url: "https://notebook.google.com/notebook/demo" };
  let fail = false;
  const { browser, calls, dispatch, warnings } = loadBackground(t, {
    tabs: {
      async query() { return [activeTab]; },
      async sendMessage() {
        if (fail) throw new Error("扫描消息不可达");
        return stats;
      }
    }
  });
  // Record the actual argument count, since the tabs mock always includes an options field.
  const sendMessage = browser.tabs.sendMessage;
  browser.tabs.sendMessage = (...args) => {
    assert.equal(args.length, 2);
    return sendMessage(...args);
  };

  const scan = { type: "REQUEST_FULL_TAB_SCAN" };
  assert.deepEqual(await dispatch({ ...scan, tabId: 4 }), stats);
  assert.deepEqual(await dispatch({ ...scan, tabId: 5, payload: { tabId: 6 } }, { tab: { id: 7 } }), stats);
  assert.deepEqual(await dispatch({ ...scan, tabId: 1.5, payload: { tabId: 6 } }, { tab: { id: 7 } }), stats);
  assert.deepEqual(await dispatch({ ...scan, tabId: "5", payload: { tabId: -1 } }, { tab: { id: 7 } }), stats);
  assert.deepEqual(calls.tabQueries, []);

  assert.deepEqual(await dispatch(scan), stats);
  assert.deepEqual(calls.tabQueries, [{ active: true, currentWindow: true }]);
  assert.deepEqual(calls.tabMessages, [4, 5, 6, 7, 9].map((tabId) => ({
    tabId, message: { type: "FORCE_SCAN_DOM" }, options: undefined
  })));

  activeTab = { id: 10, url: "https://example.com/?next=https://notebooklm.google.com/" };
  assert.deepEqual(await dispatch(scan), { ok: false, error: "当前标签页不是 NotebookLM 页面" });
  assert.equal(calls.tabMessages.length, 5);

  fail = true;
  assert.deepEqual(await dispatch({ ...scan, tabId: 4 }), { ok: false, error: "扫描消息不可达" });
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0][0], warningPrefix);
  assert.equal(warnings[0][2], scan.type);
});

test("真实弹窗扫描后刷新会话并展示当前页统计、权限提示或通信错误", async (t) => {
  const notebookId = "demo";
  let activeTab = { id: 12, url: "https://notebooklm.google.com/notebook/demo" };
  let stats = { ok: true, total: 4, wrong: 1, subframeActive: true };
  let fail = false;
  const background = loadBackground(t, {
    tabs: {
      async sendMessage() {
        if (fail) throw new Error("扫描连接断开");
        if (stats.total > 0) {
          await background.dispatch({
            type: "SAVE_QUIZ_SESSION",
            payload: { notebookId, notebookTitle: "刷新后的测验", stats: { total: 4, wrong: 1 } }
          });
        }
        return stats;
      }
    }
  });
  const popup = createVmEnv({
    document: new Document(popupHtml),
    browserOptions: {
      tabs: { async query() { return [activeTab]; } },
      runtime: { sendMessage: background.dispatch }
    }
  });
  t.after(() => popup.dispose());
  popup.runScript("popup/popup.js");
  await setImmediate();

  const scanButton = popup.document.querySelector("#btn-scan-tab");
  const status = popup.document.querySelector("#status-msg");
  const sessionList = popup.document.querySelector("#session-list");
  assert.match(sessionList.textContent, /暂无测验记录/);

  scanButton.click();
  await setImmediate();
  assert.deepEqual(popup.calls.runtimeMessages, [
    { type: "GET_ALL_SESSIONS" },
    { type: "REQUEST_FULL_TAB_SCAN", tabId: 12 },
    { type: "GET_ALL_SESSIONS" }
  ]);
  assert.deepEqual(popup.calls.tabMessages, []);
  assert.equal(sessionList.querySelector(".session-name").textContent, "刷新后的测验");
  assert.equal(status.textContent, "扫描完成，已捕获 4 题（其中 1 错）");

  stats = { ok: true, total: 4, subframeActive: true };
  scanButton.click();
  await setImmediate();
  assert.equal(status.textContent, "扫描完成，已捕获 4 题（其中 1 错）");

  stats = { ok: true, total: 26, wrong: 2, subframeActive: false };
  scanButton.click();
  await setImmediate();
  assert.match(status.textContent, /已捕获 26 题（其中 2 错）.*未检测到活跃测验子帧/);
  assert.match(status.textContent, /打开测验.*\*\.usercontent\.goog 站点权限/);
  assert.ok(status.classList.contains("error"));

  stats = { ok: true, total: 0, wrong: 0, subframeActive: false };
  scanButton.click();
  await setImmediate();
  assert.match(status.textContent, /先打开测验.*\*\.usercontent\.goog 站点权限/);

  fail = true;
  scanButton.click();
  await setImmediate();
  assert.match(status.textContent, /扫描失败.*扫描连接断开/);
  assert.ok(status.classList.contains("error"));
  assert.equal(popup.warnings.length, 1);
  assert.equal(popup.warnings[0][0], warningPrefix);

  activeTab = { id: 13, url: "https://notebooklm.google.com.example.com/" };
  const messageCount = popup.calls.runtimeMessages.length;
  scanButton.click();
  await setImmediate();
  assert.match(status.textContent, /请先切到 NotebookLM 页面/);
  assert.equal(popup.calls.runtimeMessages.length, messageCount);
});

test("多选错题在 Markdown 和 JSON 导出中明确列出漏选（少选）与多选（错选）", async (t) => {
  const background = loadBackground(t, { tabs: { async query() { return []; }, async create() { return { id: 9 }; } } });
  const options = [
    { label: "A", text: "串联电流相同", isCorrect: true },
    { label: "B", text: "电压高于总压降", isCorrect: true },
    { label: "C", text: "并联各配电阻", isCorrect: true },
    { label: "D", text: "并联共用电阻", isCorrect: false }
  ];
  await background.dispatch({
    type: "SAVE_QUIZ_SESSION",
    payload: {
      notebookId: "ms", notebookTitle: "多选导出测试",
      questions: [
        { questionNumber: 1, question: "少选", options, userChoice: "B. 电压高于总压降；C. 并联各配电阻", correctAnswer: "A. 串联电流相同；B. 电压高于总压降；C. 并联各配电阻", isCorrect: false },
        { questionNumber: 2, question: "多选且少选", options, userChoice: "B. 电压高于总压降；D. 并联共用电阻", correctAnswer: "A. 串联电流相同；B. 电压高于总压降；C. 并联各配电阻", isCorrect: false },
        { questionNumber: 3, question: "多选", options, userChoice: "A. 串联电流相同；B. 电压高于总压降；C. 并联各配电阻；D. 并联共用电阻", correctAnswer: "A. 串联电流相同；B. 电压高于总压降；C. 并联各配电阻", isCorrect: false },
        { questionNumber: 4, question: "全对", options, userChoice: "A. 串联电流相同；B. 电压高于总压降；C. 并联各配电阻", correctAnswer: "A. 串联电流相同；B. 电压高于总压降；C. 并联各配电阻", isCorrect: true }
      ]
    }
  });
  await background.dispatch({ type: "SEND_TO_GEMINI", payload: { notebookId: "ms", onlyWrong: false } });
  const { pendingTransfer: md } = await background.browser.storage.local.get("pendingTransfer");
  assert.match(md.fileContent, /第 1 题[\s\S]*- \*\*多选差错\*\*：漏选（少选）：A\. 串联电流相同\n/);
  assert.match(md.fileContent, /第 2 题[\s\S]*- \*\*多选差错\*\*：漏选（少选）：A\. 串联电流相同；C\. 并联各配电阻 ｜ 多选（错选）：D\. 并联共用电阻\n/);
  assert.match(md.fileContent, /第 3 题[\s\S]*- \*\*多选差错\*\*：多选（错选）：D\. 并联共用电阻\n/);
  const q4Section = md.fileContent.split("## 第 4 题")[1];
  assert.doesNotMatch(q4Section, /多选差错/);

  await background.dispatch({ type: "SAVE_SETTINGS", payload: { format: "json" } });
  await background.dispatch({ type: "SEND_TO_GEMINI", payload: { notebookId: "ms", onlyWrong: false } });
  const { pendingTransfer: js } = await background.browser.storage.local.get("pendingTransfer");
  const parsed = JSON.parse(js.fileContent);
  assert.deepEqual(parsed.items[0].multiDiff, { missing: ["A. 串联电流相同"], extra: [] });
  assert.deepEqual(parsed.items[1].multiDiff, { missing: ["A. 串联电流相同", "C. 并联各配电阻"], extra: ["D. 并联共用电阻"] });
  assert.deepEqual(parsed.items[2].multiDiff, { missing: [], extra: ["D. 并联共用电阻"] });
  assert.equal(parsed.items[3].multiDiff, undefined);
});

import assert from "node:assert/strict";
import { setImmediate, setTimeout } from "node:timers/promises";
import test from "node:test";
import { createVmEnv } from "./helpers/vm_env.mjs";

const parser = "content/quiz_parser.js";
const interceptor = "content/nlm_interceptor.js";
const bridge = "content/nlm_bridge.js";
const tabId = 31;
const notebookId = "t04";
const notebookUrl = `https://notebooklm.google.com/notebook/${notebookId}`;
const quizUrl = "https://quiz.scf.usercontent.goog/notebooklm-apps/shim.html";

function connectTab(t, html = "") {
  const frames = new Map();
  const background = createVmEnv({
    browserOptions: {
      tabs: {
        async sendMessage(id, message, options) {
          assert.equal(id, tabId);
          const targets = options?.frameId === undefined ? [...frames.values()] : [frames.get(options.frameId)];
          const responses = await Promise.all(targets.map((frame) => frame.browser.runtime.onMessage.dispatch(message)));
          assert.ok(responses.filter((response) => response !== undefined).length <= 1);
          return responses.find((response) => response !== undefined);
        }
      }
    }
  });
  t.after(() => background.dispose());
  background.runScript("background/background.js");

  function addFrame(frameId, markup) {
    const frame = createVmEnv({
      html: markup,
      url: frameId ? quizUrl : notebookUrl,
      top: frames.get(0)?.window,
      subframe: Boolean(frameId),
      xhr: () => ({ body: frame.nextQuiz }),
      browserOptions: {
        runtime: {
          sendMessage(message) {
            return background.browser.runtime.onMessage.dispatch(message, { tab: { id: tabId }, frameId });
          }
        }
      }
    });
    frames.set(frameId, frame);
    t.after(() => frame.dispose());
    frame.runScript(parser);
    frame.runScript(interceptor);
    return frame;
  }

  const top = addFrame(0, html);
  return {
    top, background, addFrame,
    scan: () => top.browser.runtime.sendMessage({ type: "REQUEST_FULL_TAB_SCAN" }),
    session: async () => (await background.browser.storage.local.get("quizSessions")).quizSessions?.[notebookId],
    badge: () => top.document.querySelector(".nlm-qb-badge").textContent,
    toast: () => top.document.querySelector("#nlm-quiz-bridge-toast").textContent
  };
}

function capture(frame, quiz) {
  frame.nextQuiz = quiz;
  frame.run(`{
    const request = new XMLHttpRequest();
    request.open("GET", "/_/NotebookLM/batchexecute", false);
    request.send();
  }`);
  return setImmediate();
}

function makeQuiz(prefix, length) {
  return {
    questions: Array.from({ length }, (_, index) => {
      const question = `${prefix}第 ${index + 1} 题`;
      if (index === 3) return { question, blanks: ["1.3"], acceptedAnswers: ["1.3"] };
      if (index === 4) return { question, type: "short_answer", modelAnswer: "漏电保护器切断电源" };
      return { question, answerOptions: ["第一种方案", "第二种方案", "第三种方案"], correctAnswerIndex: 0 };
    })
  };
}

const wrongChoice = `
  <article><div>3/26</div><h2>以下哪个是正确选项？</h2>
    <div id="options" style="display:none">
      <div>A. 第一种方案<div>✓ 正确答案</div><p>这里是 A 的解析。</p></div>
      <div>B、第二种方案</div>
      <div>C) 第三种方案<div>✗ 不太对</div><p>这里是 C 的解析。</p></div>
    </div>
  </article>`;
const rightChoice = `
  <article><div>2/26</div><h2>哪个操作可以消除干扰？</h2>
    <div role="radiogroup">
      <button role="radio" aria-checked="true">A 第一种方案<span>✓ 答对了</span></button>
      <button role="radio">B 第二种方案</button>
    </div>
  </article>`;
const fillCard = `
  <article><div><span>4</span><span>/</span><span>26</span></div>
    <p>由 <span class="katex"><span class="katex-mathml">重复公式<annotation>LaTeX 源码</annotation></span><span>U=IR</span></span>
    可求得电流为 <input value="1.2"> A。<mat-icon>edit</mat-icon></p>
    <p>系统会在测验结束时对此类问题进行评分</p>
    <div>✗ 不太对 正确答案是：1.3。根据欧姆定律，电流等于电压除以电阻。</div>
  </article>`;

function matchingChoiceBank(prefix = "第一套", length = 26) {
  const quiz = makeQuiz(prefix, length);
  quiz.questions[2].question = "以下哪个是正确选项？";
  return quiz;
}

async function waitFor(check) {
  for (let i = 0; i < 80; i += 1) {
    const result = await check();
    if (result) return result;
    await setTimeout(10);
  }
  assert.fail("Timed out waiting for the bridge update");
}

test("T04 AC-02 keeps top-frame controls and embedded quiz data out of DOM scans", async (t) => {
  const tab = connectTab(t, `
    <div>1/2</div><h2>NotebookLM 工作区</h2>
    <div role="listbox"><div role="option">来源一</div><div role="option">来源二</div></div>
    <div role="radiogroup"><div role="radio">快速模式</div><div role="radio">详细模式</div></div>
    <div><button>A. 导入来源</button><button>B. 创建笔记</button></div>
    <input value="搜索来源"><textarea>主页提示词</textarea>`);
  const queries = [];
  const document = tab.top.document;
  const query = document.querySelectorAll.bind(document);
  document.querySelectorAll = (selector) => {
    queries.push(selector);
    return query(selector);
  };
  document.body.setAttribute("data-app-data", JSON.stringify(makeQuiz("主页数据", 2)));
  tab.top.runScript(bridge);
  tab.top.window.dispatchEvent(new tab.top.window.MessageEvent("message", {
    source: {}, data: {
      source: "NLM_QUIZ_BRIDGE_MAIN", type: "QUIZ_BANK_CAPTURED", payload: makeQuiz("其他窗口", 2)
    }
  }));

  assert.deepEqual(await tab.scan(), { ok: true, count: 0, total: 0, wrong: 0, subframeActive: false });
  assert.equal(tab.badge(), "0 题 · 0 错");
  assert.equal(document.getElementById("nlm-qb-only-wrong").checked, false);
  assert.equal(await tab.session(), undefined);
  assert.ok(queries.every((selector) => !/listbox|radiogroup|textarea|data-app-data/.test(selector)), queries.join("\n"));
});

test("T04 AC-04 resolves reversed choice feedback and strips option explanations", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const child = tab.addFrame(1, wrongChoice);
  child.runScript(bridge);
  assert.equal((await tab.scan()).wrong, 1);
  assert.equal(tab.badge(), "1 题 · 1 错");
  const [wrong] = (await tab.session()).questions;
  assert.equal(wrong.questionNumber, 3);
  assert.equal(wrong.isCorrect, false);
  assert.equal(wrong.userChoice, "C. 第三种方案");
  assert.equal(wrong.correctAnswer, "A. 第一种方案");
  assert.equal(wrong.explanation, "这里是 C 的解析。");
  assert.deepEqual(wrong.options.map(({ text }) => text), ["第一种方案", "第二种方案", "第三种方案"]);

  child.document.body.innerHTML = rightChoice;
  await waitFor(async () => (await tab.session())?.questions.find((q) => q.questionNumber === 2));
  const [right, previous] = (await tab.session()).questions;
  assert.equal(right.isCorrect, true);
  assert.equal(right.userChoice, right.correctAnswer);
  assert.equal(right.userChoice, "A. 第一种方案");
  assert.equal(previous.isCorrect, false);
  assert.equal(tab.badge(), "2 题 · 1 错");
});

test("T04 AC-04 cleans KaTeX and merges a split 4/26 fill card into its numbered bank", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const child = tab.addFrame(1, fillCard);
  const quiz = makeQuiz("电路测验", 26);
  quiz.questions[3].question = "由 $U=IR$ 可求得电流为 ____ A。";
  // The child sends the inline-script bank before the visible card update.
  const script = child.document.createElement("script");
  script.textContent = "window.quiz = " + JSON.stringify(quiz);
  child.document.body.appendChild(script);
  child.runScript(bridge);
  assert.equal((await tab.scan()).total, 26);
  const session = await tab.session();
  const result = session.questions[3];
  assert.equal(result.question, quiz.questions[3].question);
  assert.equal(result.questionNumber, 4);
  assert.equal(result.quizTotal, 26);
  assert.equal(result.questionType, "fill_in_blank");
  assert.equal(result.userChoice, "1.2");
  assert.equal(result.correctAnswer, "1.3");
  assert.equal(result.isCorrect, false);
  assert.match(result.explanation, /^根据欧姆定律/);
  const domUpdate = child.calls.runtimeMessages.find((msg) => msg.payload?.source === "dom");
  assert.equal(domUpdate.payload.questions[0].question, "由 U=IR 可求得电流为 ____ A。");
  assert.match(child.calls.runtimeMessages.find((msg) => msg.payload?.source === "app-data").payload.quizSignature, /^26:/);
});

test("T04 AC-04 captures textarea and contenteditable grades through input and DOM changes", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const child = tab.addFrame(1, `
    <article><div>5/26</div><h2>简述漏电保护的作用。</h2><textarea></textarea>
    <aside>部分正确 / 不太准确<div>参考答案：漏电时切断供电。</div><div>解析：需指出动作条件。</div></aside></article>`);
  child.document.querySelector("textarea").value = "保护负载";
  child.runScript(bridge);
  const first = await waitFor(async () => (await tab.session())?.questions[0]);
  assert.equal(first.questionType, "short_answer");
  assert.equal(first.question, "简述漏电保护的作用。");
  assert.equal(first.userChoice, "保护负载");
  assert.equal(first.isCorrect, false);
  assert.equal(first.correctAnswer, "漏电时切断供电");
  assert.equal(first.explanation, "需指出动作条件。");

  child.document.body.innerHTML = `
    <article><div>6/26</div><h2>为什么要接地？</h2><div contenteditable="true">降低触电风险</div>
    <aside>完全正确<div>Model answer: 降低触电风险</div></aside></article>`;
  const second = await waitFor(async () => (await tab.session())?.questions.find((q) => q.questionNumber === 6));
  assert.equal(second.questionType, "short_answer");
  assert.equal(second.question, "为什么要接地？");
  assert.equal(second.userChoice, "降低触电风险");
  assert.equal(second.correctAnswer, "降低触电风险");
  assert.equal(second.isCorrect, true);

  child.document.body.innerHTML = `
    <article><div>7/26</div><h2>如何减少浪涌？</h2><textarea></textarea></article>`;
  const textarea = child.document.querySelector("textarea");
  await waitFor(async () => (await tab.session())?.questions.find((q) => q.questionNumber === 7));
  textarea.value = "使用保护器";
  textarea.dispatchEvent(new child.window.InputEvent("input", { bubbles: true }));
  await waitFor(async () => (await tab.session())?.questions.find((q) => q.questionNumber === 7)?.userChoice === "使用保护器");
});

test("T04 AC-03 preserves submitted answers on replay and replaces the bank on quiz change", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const quiz = matchingChoiceBank();
  await capture(tab.top, quiz);
  const child = tab.addFrame(1, wrongChoice);
  child.runScript(bridge);
  assert.equal((await tab.scan()).wrong, 1);
  const first = (await tab.session()).questions[2];
  assert.equal(first.explanation, "这里是 C 的解析。");
  await capture(tab.top, quiz);
  const replay = await tab.session();
  assert.deepEqual(replay.stats, { total: 26, answered: 1, correct: 0, wrong: 1 });
  assert.equal(replay.questions[2].userChoice, first.userChoice);
  assert.equal(replay.questions[2].isCorrect, first.isCorrect);
  assert.equal(replay.questions[2].explanation, first.explanation);

  await capture(tab.top, makeQuiz("第二套", 15));
  assert.deepEqual(await tab.scan(), { ok: true, count: 0, total: 15, wrong: 0, subframeActive: true });
  const replacement = await tab.session();
  assert.deepEqual(replacement.questions.map((q) => q.questionNumber), Array.from({ length: 15 }, (_, i) => i + 1));
  assert.ok(replacement.questions.every((q) => q.question.startsWith("第二套") && !q.userChoice));
  assert.equal(tab.badge(), "15 题 · 0 错");
});

test("T04 AC-05 diagnoses missing iframe permissions with both zero and existing questions", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const scanButton = () => tab.top.document.getElementById("nlm-qb-scan");
  await scanButton().onclick();
  assert.match(tab.toast(), /未检测到活跃测验子帧.*先打开测验.*\*\.usercontent\.goog 站点权限/);
  assert.equal(tab.badge(), "0 题 · 0 错");

  await capture(tab.top, makeQuiz("父帧题库", 2));
  const toast = tab.top.document.getElementById("nlm-quiz-bridge-toast");
  toast.textContent = "";
  toast.classList.remove("show");
  await scanButton().onclick();
  assert.equal(tab.toast(), "已捕获 2 题（0 错），但未检测到活跃测验子帧。请先打开测验，或检查 *.usercontent.goog 站点权限。");
  assert.equal(toast.classList.contains("show"), true);
  assert.equal(tab.badge(), "2 题 · 0 错");
});

test("T04 AC-05 replays an early MAIN capture and relays heartbeat and answers across frames", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const child = tab.addFrame(6, wrongChoice);
  const quiz = matchingChoiceBank("子帧早期题库");
  await capture(child, quiz);
  assert.equal(await tab.session(), undefined);
  assert.equal(child.messages.filter((msg) => msg.type === "QUIZ_BANK_CAPTURED").length, 1);

  child.runScript(bridge);
  const scan = await tab.scan();
  assert.equal(scan.ok, true);
  assert.equal(scan.total, 26);
  assert.equal(scan.wrong, 1);
  assert.equal(scan.subframeActive, true);
  assert.ok(child.messages.some((msg) =>
    msg.type === "NLM_BRIDGE_READY" && msg.source === "NLM_QUIZ_BRIDGE_ISOLATED"));
  assert.equal(child.messages.filter((msg) => msg.type === "QUIZ_BANK_CAPTURED").length, 2);
  const heartbeats = child.calls.runtimeMessages.filter((msg) => msg.type === "FRAME_HEARTBEAT");
  assert.equal(heartbeats.length, 2);
  assert.ok(heartbeats.every(({ payload }) => payload.frameUrl === quizUrl && Number.isFinite(payload.timestamp)));
  const routed = tab.background.calls.tabMessages;
  assert.ok(routed.some(({ message, options }) => message.type === "TOP_FRAME_HEARTBEAT" &&
    message.payload.frameId === 6 && options.frameId === 0));
  assert.ok(routed.some(({ message, options }) => message.type === "TOP_MERGE_FRAME_QUESTIONS" &&
    message.payload.source === "network" && options.frameId === 0));
  assert.ok(routed.some(({ message, options }) => message.type === "FORCE_SCAN_DOM" && options === undefined));
  assert.equal(tab.badge(), "26 题 · 1 错");
  assert.deepEqual([...tab.top.warnings, ...child.warnings, ...tab.background.warnings], []);
});

test("T04 AC-03 never relabels a stale card when the same child captures a new 26-question bank", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const child = tab.addFrame(1, wrongChoice);
  const first = matchingChoiceBank("旧测验");
  await capture(child, first);
  child.runScript(bridge);
  assert.equal((await tab.scan()).wrong, 1);

  const next = makeQuiz("新测验", 26);
  const updatesBeforeSwitch = child.calls.runtimeMessages.length;
  const inspections = [];
  const query = child.document.querySelectorAll.bind(child.document);
  child.document.querySelectorAll = (selector) => {
    inspections.push(selector);
    return query(selector);
  };
  await capture(child, next);
  assert.equal(inspections.length, 0, "MAIN switch must not immediately rescan the old markup");
  const signedBank = child.calls.runtimeMessages.slice(updatesBeforeSwitch).find(({ payload }) => payload?.source === "network");
  assert.ok(signedBank?.payload.quizSignature);
  assert.equal((await tab.session()).stats.wrong, 0);
  assert.equal((await tab.scan()).wrong, 0);
  assert.ok(inspections.length > 0, "FORCE_SCAN_DOM must inspect the child");
  assert.equal(child.calls.runtimeMessages.slice(updatesBeforeSwitch).filter(({ payload }) => payload?.source === "dom").length, 0);
  assert.equal(tab.badge(), "26 题 · 0 错");
  assert.ok((await tab.session()).questions.every((q) => q.question.startsWith("新测验")));

  child.document.querySelector("h2").textContent = next.questions[2].question;
  assert.equal((await tab.scan()).wrong, 1);
  assert.ok(child.calls.runtimeMessages.slice(updatesBeforeSwitch).some(({ payload }) =>
    payload?.source === "dom" && payload.quizSignature === signedBank.payload.quizSignature &&
    payload.questions[0].question === next.questions[2].question));
});

test("T04 AC-04 infers a clicked button against the bank and gives explicit errors priority", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  await capture(tab.top, makeQuiz("选择题反馈", 2));
  const child = tab.addFrame(1, `
    <article><div>2/2</div><h2>选择题反馈第 2 题</h2>
      <div><button id="a">第一种方案</button><button id="b">第二种方案</button></div>
    </article>`);
  child.runScript(bridge);
  child.document.getElementById("a").click();
  await waitFor(async () => (await tab.session())?.questions[1].isCorrect === true);
  assert.equal((await tab.session()).questions[1].userChoice, "A. 第一种方案");
  const a = child.document.getElementById("a");
  const b = child.document.getElementById("b");
  a.setAttribute("class", "correct");
  a.setAttribute("aria-pressed", "true");
  b.setAttribute("style", "color: rgb(200, 20, 20)");
  b.innerHTML = "第二种方案<mat-icon>cancel</mat-icon>";
  await waitFor(async () => (await tab.session())?.questions[1].isCorrect === false);
  const result = (await tab.session()).questions[1];
  assert.equal(result.userChoice, "B. 第二种方案");
  assert.equal(result.correctAnswer, "A. 第一种方案");
});

test("T04 AC-03 replaces colliding signatures when only the three sampled stems match", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const first = matchingChoiceBank("旧题库");
  const second = makeQuiz("另一套题库", 26);
  for (const index of [0, 13, 25]) second.questions[index] = first.questions[index];
  await capture(tab.top, first);
  const iframe = tab.addFrame(1, wrongChoice);
  iframe.document.body.setAttribute("data-app-data", JSON.stringify(first));
  iframe.runScript(bridge);
  assert.equal((await tab.scan()).wrong, 1);

  await capture(tab.top, second);
  const banks = tab.top.messages.filter(({ type, payload }) => type === "QUIZ_BANK_CAPTURED" && payload.questions.length === 26);
  const oldBank = banks.find(({ payload }) => payload.questions[1].question === first.questions[1].question);
  const newBank = banks.find(({ payload }) => payload.questions[1].question === second.questions[1].question);
  assert.ok(oldBank && newBank, "Both complete banks must be captured by MAIN");
  assert.equal(oldBank.payload.quizSignature, newBank.payload.quizSignature);
  const beforeReplay = iframe.calls.runtimeMessages.length;
  assert.deepEqual(await tab.scan(), { ok: true, count: 0, total: 26, wrong: 0, subframeActive: true });
  assert.ok(iframe.calls.runtimeMessages.slice(beforeReplay).some(({ payload }) =>
    payload?.source === "dom" && payload.quizSignature === newBank.payload.quizSignature &&
    payload.questions[0].isCorrect === false));
  const session = await tab.session();
  assert.deepEqual(session.questions.map(({ question }) => question), second.questions.map(({ question }) => question));
  assert.ok(session.questions.every((question) => !question.userChoice && question.isCorrect === null));
});

test("T04 AC-03 rejects unsigned old iframe grades at the same number and accepts the current stem", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  await capture(tab.top, matchingChoiceBank());
  const child = tab.addFrame(1, wrongChoice);
  child.runScript(bridge);
  assert.equal((await tab.scan()).wrong, 1);

  const next = makeQuiz("接地保护测试", 26);
  next.questions[2].question = "接地保护装置应当怎样测试？";
  await capture(tab.top, next);
  const updateCount = child.calls.runtimeMessages.length;
  assert.equal((await tab.scan()).wrong, 0);
  const staleUpdates = child.calls.runtimeMessages.slice(updateCount).filter(({ payload }) => payload?.source === "dom");
  assert.ok(staleUpdates.some(({ payload }) => !payload.quizSignature &&
    payload.questions[0].questionNumber === 3 && payload.questions[0].isCorrect === false));
  const newQuestion = (await tab.session()).questions[2];
  assert.equal(newQuestion.isCorrect, null);
  assert.equal(newQuestion.userChoice, "");
  assert.equal(newQuestion.explanation, "");

  child.document.querySelector("h2").textContent = "第 3 题：接地保护装置应当怎样测试？";
  assert.equal((await tab.scan()).wrong, 1);
  const graded = (await tab.session()).questions[2];
  assert.equal(graded.question, next.questions[2].question);
  assert.equal(graded.userChoice, "C. 第三种方案");
});

test("T04 AC-04 grades positive written feedback independently of answer and explanation text", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const child = tab.addFrame(1, `
    <article><div>5/26</div><h2>校验码有什么作用？</h2><textarea>检测传输错误</textarea>
    <aside>答对了！解析：校验码能检测传输错误。</aside></article>`);
  child.runScript(bridge);
  const first = await waitFor(async () => (await tab.session())?.questions[0]);
  assert.equal(first.isCorrect, true);
  assert.equal(first.explanation, "校验码能检测传输错误。");
  assert.equal(tab.badge(), "1 题 · 0 错");
  child.document.querySelector("aside").textContent = "回答正确！参考答案：错误检测。解析：Not quite 是一道例题的反馈。";
  await waitFor(async () => (await tab.session())?.questions[0].correctAnswer === "错误检测");
  assert.equal((await tab.session()).questions[0].isCorrect, true);
});

test("T04 AC-04 preserves true/false and fraction option bodies", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const child = tab.addFrame(1, `
    <article><div>1/3</div><h2>交流电的频率是固定的吗？</h2>
      <div role="radiogroup">
        <button>正确<div>✓ 正确答案</div></button>
        <button>错误<div>✗ 不太对</div></button>
      </div>
    </article>`);
  child.runScript(bridge);
  const first = await waitFor(async () => (await tab.session())?.questions[0]);
  assert.deepEqual(first.options.map(({ text }) => text), ["正确", "错误"]);
  assert.equal(first.userChoice, "B. 错误");
  assert.equal(first.correctAnswer, "A. 正确");
  assert.equal(first.isCorrect, false);

  child.document.body.innerHTML = `
    <article><h2>哪个分数大于三分之一？</h2>
      <div role="listbox">
        <div role="option">1/2</div>
        <div role="option">1/3</div>
        <div role="option">1/4</div>
      </div><div>2/3</div>
    </article>`;
  const second = await waitFor(async () => (await tab.session())?.questions.find((q) => q.questionNumber === 2));
  assert.deepEqual(second.options.map(({ text }) => text), ["1/2", "1/3", "1/4"]);
  assert.equal(second.quizTotal, 3);
  assert.equal(second.isCorrect, null);
});

test("T04 AC-04 detects unlabeled div options via grades with no verdict text", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const child = tab.addFrame(1, `
    <article><div>3/26</div><h2>用什么器件保护电路？</h2>
      <div id="choices">
        <div style="border-color: rgb(35, 155, 70)">保险丝<mat-icon>check_circle</mat-icon></div>
        <div>普通电阻</div>
        <div style="background-color: rgb(190, 40, 35)">电感线圈<mat-icon>cancel</mat-icon></div>
      </div>
    </article>`);
  child.runScript(bridge);
  const result = await waitFor(async () => (await tab.session())?.questions[0]);
  assert.equal(result.isCorrect, false);
  assert.equal(result.userChoice, "C. 电感线圈");
  assert.equal(result.correctAnswer, "A. 保险丝");
  assert.deepEqual(result.options.map(({ text }) => text), ["保险丝", "普通电阻", "电感线圈"]);

  const beforeColorOnlyScan = child.calls.runtimeMessages.length;
  child.document.querySelectorAll("mat-icon").forEach((icon) => icon.remove());
  await tab.scan();
  assert.ok(child.calls.runtimeMessages.slice(beforeColorOnlyScan).some(({ payload }) => payload?.source === "dom" &&
    payload.questions[0].isCorrect === false && payload.questions[0].userChoice === "C. 电感线圈"));
});

test("T04 AC-03 hard-rejects a different signature even when the stem and two options agree", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const oldQuiz = matchingChoiceBank("旧版本");
  const newQuiz = matchingChoiceBank("新版本");
  newQuiz.questions[2].answerOptions = ["第一种方案", "第二种方案", "新第三种方案"];
  const child = tab.addFrame(1, wrongChoice);
  await capture(child, oldQuiz);
  child.runScript(bridge);
  assert.equal((await tab.scan()).wrong, 1);
  await capture(tab.top, newQuiz);
  const currentSignature = tab.top.messages.find(({ type, payload }) =>
    type === "QUIZ_BANK_CAPTURED" && payload.questions.length === 26).payload.quizSignature;
  const start = child.calls.runtimeMessages.length;
  assert.equal((await tab.scan()).wrong, 0);
  const oldReport = child.calls.runtimeMessages.slice(start).find(({ payload }) => payload?.source === "dom").payload;
  assert.ok(oldReport.quizSignature && oldReport.quizSignature !== currentSignature);
  assert.equal(oldReport.questions[0].question, newQuiz.questions[2].question);
  assert.equal((await tab.session()).questions[2].isCorrect, null);
  // The same card without a signature meets the 2/3 option threshold. This ensures
  // the preceding rejection exercised the signature gate.
  await child.browser.runtime.sendMessage({ type: "FRAME_QUIZ_UPDATE", payload: { ...oldReport, quizSignature: undefined } });
  assert.equal((await tab.session()).questions[2].isCorrect, false);
});

test("T04 AC-03 rejects a one-character stem change and requires option overlap for every DOM report", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const quiz = matchingChoiceBank("材料测验");
  const currentStem = "以下哪种材料的导电性最好？";
  quiz.questions[2].question = currentStem;
  await capture(tab.top, quiz);
  const child = tab.addFrame(1, wrongChoice.replace("以下哪个是正确选项？", "以下哪种材料的导电性最差？"));
  child.runScript(bridge);
  assert.equal((await tab.scan()).wrong, 0);
  const unsigned = child.calls.runtimeMessages.find(({ payload }) => payload?.source === "dom").payload;
  assert.equal(unsigned.quizSignature, undefined);
  assert.equal(unsigned.questions[0].isCorrect, false);

  const currentSignature = tab.top.messages.find(({ type, payload }) =>
    type === "QUIZ_BANK_CAPTURED" && payload.questions.length === 26).payload.quizSignature;
  for (const quizSignature of [undefined, currentSignature]) {
    const report = { ...unsigned.questions[0], question: currentStem,
      options: [{ label: "A", text: "铜" }, { label: "B", text: "铝" }, { label: "C", text: "第三种方案" }] };
    await child.browser.runtime.sendMessage({ type: "FRAME_QUIZ_UPDATE", payload: { ...unsigned, quizSignature, questions: [report] } });
    assert.equal((await tab.session()).questions[2].isCorrect, null);
  }
  const writtenReport = { ...unsigned.questions[0], question: currentStem, questionType: "short_answer", options: [] };
  await child.browser.runtime.sendMessage({
    type: "FRAME_QUIZ_UPDATE",
    payload: { ...unsigned, quizSignature: currentSignature, questions: [writtenReport] }
  });
  assert.equal((await tab.session()).questions[2].isCorrect, null);

  child.document.querySelector("h2").textContent = currentStem;
  assert.equal((await tab.scan()).wrong, 1);
});

test("T04 AC-04 merges an unsigned Unicode square root and extracts a fill stem outside its input wrapper", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const quiz = makeQuiz("平方根测验", 26);
  quiz.questions[3].question = String.raw`求 $\sqrt{9}$ = ____`;
  quiz.questions[3].acceptedAnswers = ["3"];
  await capture(tab.top, quiz);
  const child = tab.addFrame(1, `
    <article><div>4/26</div><div>求 <span class="katex"><span class="katex-mathml">sqrt 9</span>√9</span> =</div>
      <div><input value="2"></div><aside>✗ 不太对<div>正确答案是：3。</div></aside>
    </article>`);
  child.runScript(bridge);
  assert.equal((await tab.scan()).wrong, 1);
  const payload = child.calls.runtimeMessages.find(({ payload }) => payload?.source === "dom").payload;
  assert.equal(payload.quizSignature, undefined);
  assert.equal(payload.questions[0].question, "求 √9 = ____");
  const question = (await tab.session()).questions[3];
  assert.equal(question.question, quiz.questions[3].question);
  assert.equal(question.userChoice, "2");
  assert.equal(question.correctAnswer, "3");
  assert.equal(question.isCorrect, false);
});

test("T04 AC-04 infers signed numeric choices without confusing A. -1 and B. 1", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const quiz = makeQuiz("符号测验", 2);
  quiz.questions[1] = { question: "其中哪个是负数？", answerOptions: ["-1", "1"], correctAnswerIndex: 0 };
  await capture(tab.top, quiz);
  const child = tab.addFrame(1, `
    <article><div>2/2</div><h2>其中哪个是负数？</h2>
      <div><button>A. −1</button><button id="positive">B. 1</button></div>
    </article>`);
  child.runScript(bridge);
  child.document.getElementById("positive").click();
  assert.equal((await tab.scan()).wrong, 1);
  const question = (await tab.session()).questions[1];
  assert.equal(question.userChoice, "B. 1");
  assert.equal(question.correctAnswer, "A. -1");
  assert.equal(question.isCorrect, false);
});

test("T04 AC-04 preserves '不正确' in unanswered choices and separates adjacent English feedback spans", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const child = tab.addFrame(1, `
    <article><div>1/2</div><h2>选择适合的描述。</h2>
      <div><div aria-label="A. 接线不正确">A. 接线不正确</div><div>B. <span>不正确</span></div></div>
    </article>`);
  child.runScript(bridge);
  assert.equal((await tab.scan()).wrong, 0);
  const [unanswered] = (await tab.session()).questions;
  assert.deepEqual(unanswered.options.map(({ text }) => text), ["接线不正确", "不正确"]);
  assert.equal(unanswered.isCorrect, null);
  assert.equal(unanswered.userChoice, "");

  child.document.body.innerHTML = `
    <article><div>2/2</div><h2>Which material conducts electricity?</h2>
      <div><div>Copper<span>Right answer</span></div><div>Rubber<span>Not quite</span></div></div>
    </article>`;
  assert.equal((await tab.scan()).wrong, 1);
  const [, graded] = (await tab.session()).questions;
  assert.deepEqual(graded.options.map(({ text }) => text), ["Copper", "Rubber"]);
  assert.equal(graded.isCorrect, false);
  assert.equal(graded.userChoice, "B. Rubber");
  assert.equal(graded.correctAnswer, "A. Copper");
});

test("T04 AC-04 captures graded short-answer card with '您的回答' and case-insensitive math stem", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const quiz = makeQuiz("LED与稳压管", 26);
  quiz.questions[6] = {
    question: "为什么不能将 LED 直接接在电压高于其正向压降 $V_F$ 的理想电压源两端？",
    type: "short_answer",
    modelAnswer: "LED 的伏安特性呈现指数曲线"
  };
  await capture(tab.top, quiz);
  const child = tab.addFrame(1, `
    <article>
      <div>7/26</div>
      <div>为什么不能将 LED 直接接在电压高于其正向压降 <span class="katex"><span class="katex-mathml">V_f</span><span class="katex-html">V<span>f</span></span></span> 的理想电压源两端？</div>
      <div class="answer-box"><div>您的回答</div><div>没有限流电阻，LED会烧毁</div></div>
      <div class="feedback-box"><div>✗ 不太对</div><p>虽然你提到了缺少限流电阻会导致 LED 烧毁，但缺少底层原理说明。</p></div>
      <div class="sample-box"><div>正确答案示例</div><p>LED 的伏安特性呈现指数曲线。</p><div>解析</div><p>LED 导通后伏安特性极其陡峭。</p></div>
    </article>`);
  child.runScript(bridge);
  const result = await tab.scan();
  assert.equal(result.total, 26);
  assert.equal(result.wrong, 1);
  const q7 = (await tab.session()).questions[6];
  assert.equal(q7.isCorrect, false);
  assert.equal(q7.userChoice, "没有限流电阻，LED会烧毁");
  assert.match(q7.correctAnswer, /伏安特性呈现指数曲线/);
  assert.match(q7.explanation, /伏安特性极其陡峭/);
});

test("T04 AC-04 strips google-symbols icons (more_vert/close/check) and matches real 3/26 blob card", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const quiz = makeQuiz("LED与稳压管", 26);
  quiz.questions[2] = {
    question: "在 $9\\ \\text{V}$ 电源下点亮一颗蓝光 LED（$V_f = 3.0\\ \\text{V}$），要求电流为 $10\\ \\text{mA}$。",
    questionType: "choice",
    answerOptions: [
      { text: "约 $90.0\\ \\text{mW}$", isCorrect: false },
      { text: "约 $52.9\\ \\text{mW}$", isCorrect: true },
      { text: "约 $60.0\\ \\text{mW}$", isCorrect: false }
    ]
  };
  await capture(tab.top, quiz);
  const child = tab.addFrame(1, `
    <div class="quiz-card">
      <div><span>3/26</span><span class="google-symbols" aria-hidden="true">more_vert</span></div>
      <div>在 9 V 电源下点亮一颗蓝光 LED（Vf=3.0 V），要求电流为 10 mA。</div>
      <div class="opts">
        <div>A.约 90.0 mW<span class="google-symbols" aria-hidden="true">close</span><span>不太对</span><div>这是误将电源电压全压计算出的总功率。</div></div>
        <div>B.约 52.9 mW<span class="google-symbols" aria-hidden="true">check</span><span>正确答案</span><div>理论计算约 52.9 mW。</div></div>
        <div>C.约 60.0 mW</div>
      </div>
    </div>`);
  child.runScript(bridge);
  const result = await tab.scan();
  assert.equal(result.total, 26);
  assert.equal(result.wrong, 1);
  const q3 = (await tab.session()).questions[2];
  assert.equal(q3.isCorrect, false);
  assert.equal(q3.userChoice, "A. 约 90.0 mW");
  assert.equal(q3.correctAnswer, "B. 约 52.9 mW");
});

test("T04 AC-04 batch-captures all wrong and right items from the summary page", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const quiz = makeQuiz("LED测验", 26);
  await capture(tab.top, quiz);
  const child = tab.addFrame(1, `
    <div class="summary">
      <div>您的得分 19/26 (73%)</div>
      <div>查看 <button>答对(19)</button><button>答错(7)</button><button>跳过(0)</button></div>
      <div>答错 (7)</div>
      <button>3.LED测验第 3 题</button>
      <button>4.LED测验第 4 题</button>
      <button>7.LED测验第 7 题</button>
      <div>答对 (19)</div>
      <button>1.LED测验第 1 题</button>
    </div>`);
  child.runScript(bridge);
  const result = await tab.scan();
  assert.equal(result.total, 26);
  assert.equal(result.wrong, 3);
  const qs = (await tab.session()).questions;
  assert.equal(qs[0].isCorrect, true);
  assert.equal(qs[2].isCorrect, false);
  assert.equal(qs[3].isCorrect, false);
  assert.equal(qs[6].isCorrect, false);
});

test("T04 AC-04 captures graded fill-in-the-blank card without input (问题4:, inline 1.2, AI grading notice)", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const quiz = makeQuiz("LED与稳压管", 26);
  quiz.questions[3] = {
    question: "单片机 $3.3\\ \\text{V}$ 引脚驱动一颗黄绿光 LED（$V_f = 2.0\\ \\text{V}$），串联了一只 $1\\ \\text{k}\\Omega$ 的限流电阻，此时通过 LED 的工作电流为 ____ mA。",
    type: "fill_in_blank",
    acceptedAnswers: ["1.3"]
  };
  await capture(tab.top, quiz);
  const child = tab.addFrame(1, `
    <div class="quiz-card">
      <div>4/26</div>
      <div class="body">
        <div>问题4:单片机 3.3 V 引脚驱动一颗黄绿光 LED（Vf=2.0 V），串联了一只 1 kΩ 的限流电阻，此时通过 LED 的工作电流为 1.2 mA。</div>
        <div>AI会在测验结束时对此类问题进行评分</div>
        <div><span class="google-symbols">close</span>不太对<div>正确答案是：1.3。根据欧姆定律...</div></div>
      </div>
    </div>`);
  child.runScript(bridge);
  const result = await tab.scan();
  assert.equal(result.total, 26);
  assert.equal(result.wrong, 1);
  const q4 = (await tab.session()).questions[3];
  assert.equal(q4.isCorrect, false);
  assert.equal(q4.correctAnswer, "1.3");
});

test("T04 AC-04 handles KaTeX fraction (annotation and reversed .mfrac .vlist) on Q22", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const quiz = makeQuiz("稳压测验", 26);
  quiz.questions[21] = {
    question: "在稳压二极管限流电阻计算公式 $R = \\frac{V_{in}-V_Z}{I_Z+I_L}$ 中，字母符号 $I_L$ 代表的是负载所需的 ____ 电流。",
    type: "fill_in_blank",
    acceptedAnswers: ["最大"]
  };
  await capture(tab.top, quiz);
  // Case A: KaTeX output:"html" where .mfrac .vlist renders denominator before numerator
  const child = tab.addFrame(1, `
    <div class="quiz-card">
      <div>22/26</div>
      <div>
        <div>问题22:在稳压二极管限流电阻计算公式 <span class="katex"><span class="katex-html">R=<span class="mfrac"><span class="vlist"><span>Iz+IL</span><span></span><span>Vin-Vz</span></span></span></span></span> 中，字母符号 IL 代表的是负载所需的 最小 电流。</div>
        <div>AI会在测验结束时对此类问题进行评分</div>
        <div><span class="google-symbols">close</span>不太对<div>正确答案是：最大。</div></div>
      </div>
    </div>`);
  child.runScript(bridge);
  const result = await tab.scan();
  assert.equal(result.total, 26);
  assert.equal(result.wrong, 1);
  const q22 = (await tab.session()).questions[21];
  assert.equal(q22.isCorrect, false);
  assert.equal(q22.correctAnswer, "最大");
});

test("T04 AC-04 accepts graded choice cards when unselected options carry plain rationale lines", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const quiz = makeQuiz("LED与稳压管", 26);
  quiz.questions[0] = {
    question: "使用 $5\\ \\text{V}$ 电源驱动绿光 LED，应选择多大阻值？",
    questionType: "choice",
    answerOptions: [
      { text: "$150\\ \\Omega$", isCorrect: false, rationale: "阻值偏小会导致电流超过 15 mA。" },
      { text: "$220\\ \\Omega$", isCorrect: true, rationale: "计算得 200 Ω，往大取 E12 为 220 Ω。" },
      { text: "$330\\ \\Omega$", isCorrect: false, rationale: "阻值偏大，亮度会降低。" },
      { text: "$1\\ \\text{k}\\Omega$", isCorrect: false, rationale: "电流过小，LED 几乎不亮。" }
    ]
  };
  quiz.questions[1] = {
    question: "选择正确数值",
    questionType: "choice",
    answerOptions: [
      { text: "1", isCorrect: true },
      { text: "2", isCorrect: false },
      { text: "3", isCorrect: false }
    ]
  };
  await capture(tab.top, quiz);
  // 3/4 unselected options have plain rationale divs with NO 不太对/正确答案 header.
  const child = tab.addFrame(1, `
    <div class="quiz-card">
      <div>1/26</div>
      <div>使用 5 V 电源驱动绿光 LED，应选择多大阻值？</div>
      <div class="opts">
        <div>A. 150 Ω<div>阻值偏小会导致电流超过 15 mA。</div></div>
        <div>B. 220 Ω<span class="google-symbols">check</span><span>答对了</span><div>计算得 200 Ω，往大取 E12 为 220 Ω。</div></div>
        <div>C. 330 Ω<span>阻值偏大，亮度会降低。</span></div>
        <div>D. 1 kΩ<div>电流过小，LED 几乎不亮。</div></div>
      </div>
    </div>`);
  child.runScript(bridge);
  await tab.scan();
  const q1 = (await tab.session()).questions[0];
  assert.equal(q1.isCorrect, true);
  assert.equal(q1.userChoice, "B. 220 Ω");
  // Prefix without matching rationale/newline must NOT match "10" to "1".
  child.document.body.innerHTML = `
    <div class="quiz-card">
      <div>2/26</div>
      <div>选择正确数值</div>
      <div class="opts">
        <div>A. 10<span class="google-symbols">check</span><span>答对了</span></div>
        <div>B. 20</div>
        <div>C. 30</div>
      </div>
    </div>`;
  await tab.scan();
  assert.equal((await tab.session()).questions[1].isCorrect, null);
});

test("T04 AC-04 handles graded multi-select cards without flipping right answers via '不正确' distractor badge", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const quiz = makeQuiz("LED与稳压管", 26);
  quiz.questions[5] = {
    question: "关于 LED 的发光特性，下列说法正确的有哪些？",
    questionType: "choice",
    answerOptions: [
      { text: "蓝光 LED 压降约 3.0 V", isCorrect: true },
      { text: "红光 LED 压降约 1.8 V", isCorrect: true },
      { text: "红光压降高于蓝光压降", isCorrect: false }
    ]
  };
  await capture(tab.top, quiz);
  assert.equal((await tab.session()).questions[5].correctAnswer, "A. 蓝光 LED 压降约 3.0 V；B. 红光 LED 压降约 1.8 V");
  const child = tab.addFrame(1, `
    <div class="quiz-card">
      <div>6/26</div>
      <div>关于 LED 的发光特性，下列说法正确的有哪些？</div>
      <div class="opts">
        <div role="checkbox" aria-checked="true">正确 蓝光 LED 压降约 3.0 V</div>
        <div role="checkbox" aria-checked="true">正确 红光 LED 压降约 1.8 V</div>
        <div role="checkbox" aria-checked="false" aria-label="不正确 红光压降高于蓝光压降"><span class="google-symbols">close</span>不正确 红光压降高于蓝光压降</div>
      </div>
      <div class="feedback">✓ 答对了</div>
    </div>`);
  child.runScript(bridge);
  await tab.scan();
  const q6 = (await tab.session()).questions[5];
  assert.equal(q6.isCorrect, true);
  assert.equal(q6.userChoice, "A. 蓝光 LED 压降约 3.0 V；B. 红光 LED 压降约 1.8 V");
  assert.equal(q6.correctAnswer, "A. 蓝光 LED 压降约 3.0 V；B. 红光 LED 压降约 1.8 V");
});

test("T04 AC-04 remaps shuffled DOM option letters to bank order and skips standalone multi-select badge line", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const quiz = makeQuiz("LED与稳压管", 26);
  // Bank order: A = 220 Ω (correct), B = 150 Ω, C = 330 Ω
  quiz.questions[0] = {
    question: "应选择多大阻值？",
    questionType: "choice",
    answerOptions: [
      { text: "$220\\ \\Omega$", isCorrect: true },
      { text: "$150\\ \\Omega$", isCorrect: false },
      { text: "$330\\ \\Omega$", isCorrect: false }
    ]
  };
  // Multi-select with separate-line 正确/不正确 badge
  quiz.questions[5] = {
    question: "下列说法正确的有哪些？",
    questionType: "choice",
    answerOptions: [
      { text: "选项一", isCorrect: true },
      { text: "选项二", isCorrect: true },
      { text: "选项三", isCorrect: false }
    ]
  };
  await capture(tab.top, quiz);
  // DOM shuffled: A = 150 Ω, B = 220 Ω (chosen), C = 330 Ω
  const child = tab.addFrame(1, `
    <div class="quiz-card">
      <div>1/26</div>
      <div>应选择多大阻值？</div>
      <div class="opts">
        <div>A. 150 Ω<div>偏小。</div></div>
        <div>B. 220 Ω<span class="google-symbols">check</span><span>答对了</span></div>
        <div>C. 330 Ω<div>偏大。</div></div>
      </div>
    </div>`);
  child.runScript(bridge);
  await tab.scan();
  const q1 = (await tab.session()).questions[0];
  assert.equal(q1.isCorrect, true);
  assert.equal(q1.userChoice, "A. 220 Ω");
  assert.equal(q1.correctAnswer, "A. 220 Ω");

  // Multi-select where 正确/不正确 is in its own <div> line and options are shuffled
  child.document.body.innerHTML = `
    <div class="quiz-card">
      <div>6/26</div>
      <div>下列说法正确的有哪些？</div>
      <div class="opts">
        <div role="checkbox" aria-checked="true"><div>正确</div><div>选项二</div><div>解析二</div></div>
        <div role="checkbox" aria-checked="false"><div>不正确</div><div>选项三</div><div>解析三</div></div>
        <div role="checkbox" aria-checked="true"><div>正确</div><div>选项一</div><div>解析一</div></div>
      </div>
      <div class="feedback">✓ 答对了</div>
    </div>`;
  await tab.scan();
  const q6 = (await tab.session()).questions[5];
  assert.equal(q6.isCorrect, true);
  assert.equal(q6.userChoice, "A. 选项一；B. 选项二");
  assert.equal(q6.correctAnswer, "A. 选项一；B. 选项二");
});

test("T04 AC-04 captures real graded multi-select '· 您的回答' and '2 个正确，共 3 个' (missing, extra, both, all right)", async (t) => {
  const tab = connectTab(t);
  tab.top.runScript(bridge);
  const quiz = makeQuiz("LED与稳压管", 26);
  quiz.questions[10] = {
    question: "关于多颗 LED 连接方式的电路设计原则，下列描述正确的有哪些？",
    questionType: "choice",
    answerOptions: [
      { text: "串联接法下所有 LED 流过的电流严格相同。", isCorrect: true },
      { text: "串联接法要求电源电压必须高于所有串联 LED 的 $V_f$ 之和。", isCorrect: true },
      { text: "多颗 LED 并联使用时，应当为每颗 LED 各自单独配置一只限流电阻。", isCorrect: true },
      { text: "多颗 LED 并联时共用一只限流电阻可以节省成本。", isCorrect: false }
    ]
  };
  await capture(tab.top, quiz);
  // Missing A (少选): picked B, C; 2 个正确，共 3 个
  const child = tab.addFrame(1, `
    <div class="quiz-card">
      <div>11/26</div>
      <h2>关于多颗 LED 连接方式的电路设计原则，下列描述正确的有哪些？</h2>
      <div>请选择所有适用选项</div>
      <div class="opts">
        <div><span class="google-symbols">check</span><div>正确</div><div>串联接法下所有 LED 流过的电流严格相同。</div><span class="google-symbols">expand_more</span></div>
        <div><span class="google-symbols">check</span><div>正确</div><div>串联接法要求电源电压必须高于所有串联 LED 的 Vf 之和。 · <strong>您的回答</strong></div><span class="google-symbols">expand_more</span></div>
        <div><span class="google-symbols">check</span><div>正确</div><div>多颗 LED 并联使用时，应当为每颗 LED 各自单独配置一只限流电阻。</div><div>·</div><div>您的回答</div></div>
        <div><span class="google-symbols">close</span><div>不正确</div><div>多颗 LED 并联时共用一只限流电阻可以节省成本。</div></div>
      </div>
      <div>2 个正确，共 3 个</div>
    </div>`);
  child.runScript(bridge);
  await tab.scan();
  let q11 = (await tab.session()).questions[10];
  assert.equal(q11.isCorrect, false);
  assert.equal(
    q11.userChoice,
    "B. 串联接法要求电源电压必须高于所有串联 LED 的 Vf 之和。；C. 多颗 LED 并联使用时，应当为每颗 LED 各自单独配置一只限流电阻。"
  );

  // Extra D (多选): picked A, B, C, D; even if score says 3/3, picking wrong D makes isCorrect=false
  child.document.body.innerHTML = `
    <div class="quiz-card">
      <div>11/26</div>
      <h2>关于多颗 LED 连接方式的电路设计原则，下列描述正确的有哪些？</h2>
      <div>请选择所有适用选项</div>
      <div class="opts">
        <div><span class="google-symbols">check</span><div>正确</div><div>串联接法下所有 LED 流过的电流严格相同。 · 您的回答</div></div>
        <div><span class="google-symbols">check</span><div>正确</div><div>串联接法要求电源电压必须高于所有串联 LED 的 Vf 之和。 · 您的回答</div></div>
        <div><span class="google-symbols">check</span><div>正确</div><div>多颗 LED 并联使用时，应当为每颗 LED 各自单独配置一只限流电阻。 · 您的回答</div></div>
        <div><span class="google-symbols">close</span><div>不正确</div><div>多颗 LED 并联时共用一只限流电阻可以节省成本。 · 您的回答</div></div>
      </div>
      <div>3 个正确，共 3 个</div>
    </div>`;
  await tab.scan();
  q11 = (await tab.session()).questions[10];
  assert.equal(q11.isCorrect, false);
  assert.match(q11.userChoice, /^A\..+；B\..+；C\..+；D\./);

  // All right (全对): picked A, B, C; 3 个正确，共 3 个
  child.document.body.innerHTML = child.document.body.innerHTML.replace(
    "节省成本。 · 您的回答", "节省成本。"
  );
  await tab.scan();
  q11 = (await tab.session()).questions[10];
  assert.equal(q11.isCorrect, true);
  assert.match(q11.userChoice, /^A\..+；B\..+；C\./);
  assert.doesNotMatch(q11.userChoice, /D\./);
});

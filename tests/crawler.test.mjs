import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import test from "node:test";
import { createVmEnv } from "./helpers/vm_env.mjs";

const parser = "content/quiz_parser.js";
const crawler = "content/quiz_crawler.js";
const interceptor = "content/nlm_interceptor.js";
const bridge = "content/nlm_bridge.js";
const tabId = 41;
const notebookId = "crawl";
const notebookUrl = `https://notebooklm.google.com/notebook/${notebookId}`;
const quizUrl = "blob:https://quiz.scf.usercontent.goog/test-crawl";

function setupTab(t) {
  const frames = new Map();
  const background = createVmEnv({
    browserOptions: {
      tabs: {
        async sendMessage(id, message, options) {
          assert.equal(id, tabId);
          const targets = options?.frameId === undefined ? [...frames.values()] : [frames.get(options.frameId)];
          const responses = await Promise.all(targets.map((f) => f.browser.runtime.onMessage.dispatch(message)));
          return responses.find((r) => r !== undefined);
        }
      }
    }
  });
  t.after(() => background.dispose());
  background.runScript("background/background.js");

  function addFrame(frameId, html = "") {
    const frame = createVmEnv({
      html,
      url: frameId ? quizUrl : notebookUrl,
      top: frames.get(0)?.window,
      subframe: Boolean(frameId),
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
    frame.runScript(crawler);
    frame.runScript(interceptor);
    return frame;
  }

  const top = addFrame(0);
  top.runScript(bridge);
  return {
    top, background, addFrame,
    session: async () => (await background.browser.storage.local.get("quizSessions")).quizSessions?.[notebookId],
    toast: () => top.document.querySelector("#nlm-quiz-bridge-toast")?.textContent || "",
    crawlBtn: () => top.document.querySelector("#nlm-qb-crawl")
  };
}

function mountMockQuizApp(child, initialPage = "summary") {
  let page = initialPage;
  const pages = {
    summary: `
      <div>
        <div>您的得分 1/3 (33%)</div>
        <button id="review">查看</button>
        <div>答错 (2)</div>
        <button class="item">1.第一题是什么？</button>
        <button class="item">3.第三题简答？</button>
      </div>`,
    1: `
      <div class="card">
        <div>1/3</div>
        <div>第一题是什么？</div>
        <div class="opts">
          <div>A. 错误项<span class="google-symbols">close</span><span>不太对</span></div>
          <div>B. 正确项<span class="google-symbols">check</span><span>正确答案</span></div>
        </div>
        <button id="prev" disabled>上一个</button>
        <button id="next">下一个</button>
        <button id="sum">摘要</button>
      </div>`,
    2: `
      <div class="card">
        <div>2/3</div>
        <div>第二题答案是 42。</div>
        <div><span class="google-symbols">check</span>答对了</div>
        <button id="prev">上一个</button>
        <button id="next">下一个</button>
        <button id="sum">摘要</button>
      </div>`,
    3: `
      <div class="card">
        <div>3/3</div>
        <div>第三题简答？</div>
        <div><div>您的回答</div><div>我的简答内容</div></div>
        <div><div>✗ 不太对</div><p>缺少原理。</p></div>
        <button id="prev">上一个</button>
        <button id="next" disabled>下一个</button>
        <button id="sum">摘要</button>
      </div>`
  };

  function render() {
    child.document.body.innerHTML = pages[page];
    const r = child.document.querySelector("#review");
    if (r) r.onclick = () => { page = 1; render(); };
    const p = child.document.querySelector("#prev");
    if (p && !p.disabled) p.onclick = () => { page = Math.max(1, page - 1); render(); };
    const n = child.document.querySelector("#next");
    if (n && !n.disabled) n.onclick = () => { page = Math.min(3, page + 1); render(); };
    const s = child.document.querySelector("#sum");
    if (s) s.onclick = () => { page = "summary"; render(); };
  }
  render();
  return { getPage: () => page };
}

test("crawler traverses all 3 questions from summary page, records user answers, and returns to summary", async (t) => {
  const tab = setupTab(t);
  const child = tab.addFrame(1);
  const app = mountMockQuizApp(child, "summary");
  child.runScript(bridge);

  tab.crawlBtn().click();
  for (let i = 0; i < 40; i += 1) {
    await setTimeout(120);
    if (tab.toast().includes("遍历完成")) break;
  }

  assert.match(tab.toast(), /遍历完成/);
  assert.equal(app.getPage(), "summary");
  const session = await tab.session();
  assert.equal(session.questions.length, 3);
  assert.equal(session.questions[0].isCorrect, false);
  assert.equal(session.questions[0].userChoice, "A. 错误项");
  assert.equal(session.questions[1].isCorrect, true);
  assert.equal(session.questions[2].isCorrect, false);
  assert.equal(session.questions[2].userChoice, "我的简答内容");
});

test("crawler rewinds when starting mid-quiz (page 2/3) and visits every question", async (t) => {
  const tab = setupTab(t);
  const child = tab.addFrame(1);
  mountMockQuizApp(child, 2);
  child.runScript(bridge);

  tab.crawlBtn().click();
  for (let i = 0; i < 40; i += 1) {
    await setTimeout(120);
    if (tab.toast().includes("遍历完成")) break;
  }

  assert.match(tab.toast(), /遍历完成/);
  const session = await tab.session();
  assert.equal(session.questions.length, 3);
  assert.equal(session.questions[0].userChoice, "A. 错误项");
  assert.equal(session.questions[2].userChoice, "我的简答内容");
});

test("crawler shows helpful toast when no quiz iframe is open", async (t) => {
  const tab = setupTab(t);
  tab.crawlBtn().click();
  await setTimeout(100);
  assert.match(tab.toast(), /未检测到活跃测验页面/);
  assert.equal(tab.crawlBtn().textContent, "遍历全部");
});

test("crawler scans both 答错 and 答对 summary tabs and preserves verdict when card lacks explicit grade", async (t) => {
  const tab = setupTab(t);
  const child = tab.addFrame(1);
  let view = "summary";
  let filter = "wrong";
  function render() {
    if (view === "summary") {
      child.document.body.innerHTML = `
        <div>
          <div>您的得分 1/2 (50%)</div>
          <button id="review">查看</button>
          <button id="tab-right" role="tab" aria-selected="${filter === "right"}">答对 (1)</button>
          <button id="tab-wrong" role="tab" aria-selected="${filter === "wrong"}">答错 (1)</button>
          <button id="tab-skip" role="tab" aria-selected="false">跳过 (0)</button>
          <div>${filter === "right" ? "答对 (1)" : "答错 (1)"}</div>
          <button class="item">${filter === "right" ? "1.多选题第一题？" : "2.多选题第二题？"}</button>
        </div>`;
      child.document.querySelector("#tab-right").onclick = () => { filter = "right"; render(); };
      child.document.querySelector("#tab-wrong").onclick = () => { filter = "wrong"; render(); };
      child.document.querySelector("#review").onclick = () => { view = 1; render(); };
    } else if (view === 1) {
      child.document.body.innerHTML = `
        <div class="card">
          <div>1/2</div>
          <div>多选题第一题？</div>
          <div>
            <div role="checkbox" aria-checked="true">正确 选项甲</div>
            <div role="checkbox" aria-checked="true">正确 选项乙</div>
            <div role="checkbox" aria-checked="false" aria-label="不正确 选项丙">不正确 选项丙</div>
          </div>
          <button id="next">下一个</button>
          <button id="sum">摘要</button>
        </div>`;
      child.document.querySelector("#next").onclick = () => { view = 2; render(); };
      child.document.querySelector("#sum").onclick = () => { view = "summary"; render(); };
    } else {
      child.document.body.innerHTML = `
        <div class="card">
          <div>2/2</div>
          <div>多选题第二题？</div>
          <div>
            <div role="checkbox" aria-checked="true">正确 选项甲</div>
            <div role="checkbox" aria-checked="false">不正确 选项乙</div>
          </div>
          <button id="next" disabled>下一个</button>
          <button id="sum">摘要</button>
        </div>`;
      child.document.querySelector("#sum").onclick = () => { view = "summary"; render(); };
    }
  }
  render();
  child.runScript(bridge);

  tab.crawlBtn().click();
  for (let i = 0; i < 40; i += 1) {
    await setTimeout(120);
    if (tab.toast().includes("遍历完成")) break;
  }
  assert.match(tab.toast(), /遍历完成/);
  const session = await tab.session();
  assert.equal(session.questions[0].isCorrect, true);
  assert.equal(session.questions[0].userChoice, "A. 选项甲；B. 选项乙");
  assert.equal(session.questions[1].isCorrect, false);
  assert.equal(session.questions[1].userChoice, "A. 选项甲");
});

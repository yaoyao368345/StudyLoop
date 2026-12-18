/* ISOLATED world helper: walks every question in a NotebookLM Studio quiz iframe. */
(() => {
  if (globalThis.__NLM_QUIZ_CRAWLER__) return;

  const REVIEW_BTN = /^(?:查看|查看测验|Review|Review quiz)$/i;
  const FIRST_ITEM = /^1[.、)）:]\s*\S/;
  const ANY_ITEM = /^\d{1,3}[.、)）:]\s*\S/;
  const PREV_BTN = /^(?:上一个|上一题|Previous|Prev)$/i;
  const NEXT_BTN = /^(?:下一个|下一题|Next)$/i;
  const SUMMARY_BTN = /^(?:摘要|查看摘要|Summary|View summary)$/i;
  const RIGHT_TAB = /^(?:答对|正确|Correct)\s*(?:[（(]\s*(\d+)\s*[)）])?$/i;
  const WRONG_TAB = /^(?:答错|错误|Incorrect|Wrong)\s*(?:[（(]\s*(\d+)\s*[)）])?$/i;
  const BTN_SELECTOR = 'button, [role="button"], [role="tab"], [role="radio"]';

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const norm = (str) => String(str || "").replace(/\s+/g, " ").trim();
  const isDisabled = (el) =>
    !el || el.disabled === true || el.getAttribute("disabled") !== null || el.getAttribute("aria-disabled") === "true";

  function createCrawler({
    queryAllDeep, detectProgressBadge, isSummaryPage, scanCurrent, reportProgress, waitMs = 180
  }) {
    let running = false;
    let cancelled = false;

    function findButton(pattern) {
      for (const el of queryAllDeep(BTN_SELECTOR, document)) {
        if (el.closest?.("#nlm-quiz-bridge-bar") || isDisabled(el)) continue;
        const clone = el.cloneNode(true);
        clone.querySelectorAll?.('mat-icon, .google-symbols, [class*="symbol" i], svg, .katex-mathml').forEach((n) => n.remove());
        if (pattern.test(norm(clone.textContent))) return el;
      }
      return null;
    }

    async function waitFor(predicate, timeoutMs = 1800, stepMs = 50) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (cancelled) return false;
        if (predicate()) return true;
        await sleep(stepMs);
      }
      return Boolean(!cancelled && predicate());
    }

    function hasQuizUi() {
      return Boolean(isSummaryPage() || detectProgressBadge(document));
    }

    async function run() {
      const visited = new Set();
      let total = 0;
      const startedOnSummary = Boolean(isSummaryPage());
      const finish = async (extra = {}) => {
        running = false;
        await reportProgress({ current: visited.size, total, done: true, cancelled, ...extra });
      };

      const recordCurrent = async (num, knownTotal) => {
        if (knownTotal) total = Math.max(total, knownTotal);
        if (visited.has(num)) return;
        await sleep(waitMs);
        if (cancelled) return;
        await scanCurrent();
        visited.add(num);
        await reportProgress({ current: visited.size, total, page: num, done: false });
      };

      if (startedOnSummary) {
        await scanCurrent();
        for (const tabPattern of [WRONG_TAB, RIGHT_TAB]) {
          const tab = findButton(tabPattern);
          const count = tab?.textContent?.match(/[（(]\s*(\d+)\s*[)）]/)?.[1];
          const active = tab?.getAttribute("aria-selected") === "true" || tab?.getAttribute("aria-pressed") === "true";
          if (tab && !active && count !== "0") {
            tab.click();
            await sleep(waitMs);
            if (cancelled) return finish();
            await scanCurrent();
          }
        }
        const entry = findButton(REVIEW_BTN) || findButton(FIRST_ITEM) || findButton(ANY_ITEM);
        if (!entry) return finish({ error: "未能找到进入题目的按钮" });
        entry.click();
        const entered = await waitFor(() => Boolean(detectProgressBadge(document)), 2200);
        if (!entered) return finish({ error: cancelled ? "" : "未能从摘要页进入题目" });
      }

      const initial = detectProgressBadge(document);
      if (!initial) return finish({ error: "未检测到当前题号" });
      total = initial.quizTotal;

      // If starting mid-quiz (e.g. from question 7/26), rewind to 1/N while scanning visited items.
      for (let guard = 0; guard < total + 2 && !cancelled; guard += 1) {
        const cur = detectProgressBadge(document);
        if (!cur || cur.questionNumber <= 1) break;
        await recordCurrent(cur.questionNumber, cur.quizTotal);
        const prev = findButton(PREV_BTN);
        if (!prev) break;
        const before = cur.questionNumber;
        prev.click();
        const moved = await waitFor(() => {
          const next = detectProgressBadge(document);
          return Boolean(next && next.questionNumber !== before);
        });
        if (!moved) break;
      }

      // Walk forward through every remaining question.
      for (let guard = 0; guard < total + 4 && !cancelled; guard += 1) {
        const cur = detectProgressBadge(document);
        if (!cur) break;
        await recordCurrent(cur.questionNumber, cur.quizTotal);
        if (visited.size >= total || cur.questionNumber >= total) break;
        const nextBtn = findButton(NEXT_BTN);
        if (!nextBtn) break;
        const before = cur.questionNumber;
        nextBtn.click();
        const moved = await waitFor(() => {
          const next = detectProgressBadge(document);
          return Boolean(isSummaryPage() || (next && next.questionNumber !== before));
        });
        if (!moved) break;
      }

      if (startedOnSummary && !cancelled && !isSummaryPage()) {
        const summaryBtn = findButton(SUMMARY_BTN);
        if (summaryBtn) {
          summaryBtn.click();
          await waitFor(() => Boolean(isSummaryPage()), 1500);
          await scanCurrent();
        }
      }
      await finish();
    }

    return {
      hasQuizUi,
      isRunning: () => running,
      start() {
        if (!hasQuizUi()) return false;
        if (running) return true;
        running = true;
        cancelled = false;
        void run();
        return true;
      },
      stop() {
        cancelled = true;
      }
    };
  }

  globalThis.__NLM_QUIZ_CRAWLER__ = Object.freeze({ createCrawler });
})();

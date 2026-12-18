/* ISOLATED world: aggregate in the top frame and inspect quiz cards in subframes. */
(() => {
  if (window.__NLM_QUIZ_BRIDGE_INSTALLED__) return;
  const parser = globalThis.__NLM_QUIZ_PARSER__;
  const warn = (...args) => console.warn("[NLM-Quiz-Bridge]", ...args);
  if (!parser) {
    warn("Quiz parser unavailable");
    return;
  }
  window.__NLM_QUIZ_BRIDGE_INSTALLED__ = true;

  const api = typeof browser !== "undefined" ? browser : chrome;
  const IS_TOP_FRAME = window === window.top;
  const {
    normalizeText, canonicalStemKey, choiceOptionKey, sameStem, cardMatchesQuestion, findQuestion,
    optionPrefix, stripOptionPrefix, inferChoiceVerdict, remapChoiceAnswer
  } = parser;
  const state = {
    notebookId: IS_TOP_FRAME ? getNotebookId() : null,
    questions: [],
    quizSignature: "",
    quizTotal: null,
    lastSubframeHeartbeatAt: null,
    onlyWrong: false,
    collapsedMode: "auto",
    crawl: null
  };
  let receivedCount = 0;
  let pendingSave = Promise.resolve();
  let pendingRelay = Promise.resolve();
  let frameBank = null;
  let barEl;
  let toastEl;

  function getNotebookId() {
    return location.pathname.match(/\/notebook\/([^/?#]+)/)?.[1] ??
      `page_${location.pathname.replace(/\W+/g, "_")}`;
  }

  function getNotebookTitle() {
    for (const selector of ['input[aria-label*="title" i], input[aria-label*="标题"]',
      "header h1", '[role="heading"][aria-level="1"]', "h1"]) {
      const el = document.querySelector(selector);
      const title = normalizeText(el?.value || el?.textContent);
      if (title && title.length < 100 && !/notebooklm|gemini notebook/i.test(title)) return title;
    }
    return document.title.replace(/\s*[-–|·]\s*(NotebookLM|Gemini Notebook).*$/i, "").trim() || "未命名笔记本";
  }

  async function sendMessage(type, payload) {
    try {
      const response = await api.runtime.sendMessage(payload === undefined ? { type } : { type, payload });
      if (!response?.ok) throw new Error(response?.error || "未收到确认");
      return response;
    } catch (error) {
      warn(type, error);
      return { ok: false, error: error.message || String(error) };
    }
  }

  const byQuestionNumber = (a, b) =>
    (a.questionNumber ?? Infinity) - (b.questionNumber ?? Infinity);

  function resetForNotebook() {
    const notebookId = getNotebookId();
    if (notebookId === state.notebookId) return;
    Object.assign(state, {
      notebookId, questions: [], quizSignature: "", quizTotal: null,
      lastSubframeHeartbeatAt: null, collapsedMode: "auto", crawl: null
    });
    renderFloatingBar();
  }

  function upsertQuestion(incoming, source, verifyDomCard) {
    let question = findQuestion(incoming, state.questions);
    if (verifyDomCard && !cardMatchesQuestion(incoming, question)) {
      console.info("[NLM-Quiz-Bridge] top rejected dom card:", {
        num: incoming.questionNumber, domType: incoming.questionType, bankType: question?.questionType,
        domStem: canonicalStemKey(incoming.question), bankStem: canonicalStemKey(question?.question || ""),
        domOpts: incoming.options?.length ?? 0, bankOpts: question?.options?.length ?? 0
      });
      return false;
    }
    if (!question && !normalizeText(incoming.question)) return false;
    if (!question) {
      question = {
        id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        question: incoming.question, options: [], userChoice: "", correctAnswer: "",
        explanation: "", hint: "", isCorrect: null
      };
      state.questions.push(question);
    }
    question.questionNumber ??= incoming.questionNumber ?? null;
    question.quizTotal = incoming.quizTotal ?? question.quizTotal ?? null;
    if (source !== "dom" || !question.source) {
      question.question = incoming.question || question.question;
      question.questionType = incoming.questionType || question.questionType;
      question.source = source;
    }
    if (incoming.options?.length && (source !== "dom" || question.options.length === 0)) {
      question.options = source === "dom"
        ? incoming.options.map(({ label, text, isCorrect }) => ({ label, text, isCorrect }))
        : incoming.options;
      if (source !== "dom" && question.userChoice) question.userChoice = remapChoiceAnswer(question.userChoice, question.options);
    }
    const remap = source === "dom" && question.questionType === "choice" && question.options.length > 0;
    const incomingCorrect = remap ? remapChoiceAnswer(incoming.correctAnswer, question.options) : incoming.correctAnswer;
    const incomingUser = remap ? remapChoiceAnswer(incoming.userChoice, question.options) : incoming.userChoice;
    if (incomingCorrect && (!question.correctAnswer || typeof incoming.isCorrect === "boolean")) {
      question.correctAnswer = incomingCorrect;
    }
    if (incoming.explanation && (!question.explanation || typeof incoming.isCorrect === "boolean")) {
      question.explanation = incoming.explanation;
    }
    question.hint ||= incoming.hint || "";

    if (typeof incoming.isCorrect === "boolean") {
      question.isCorrect = incoming.isCorrect;
      question.userChoice = incomingUser || question.userChoice;
    } else if ((question.isCorrect === null || !question.userChoice) && incomingUser) {
      question.userChoice = incomingUser;
    }
    if (question.isCorrect === null && question.userChoice && question.correctAnswer &&
        (incoming.inferChoice || question.choiceClicked)) {
      question.isCorrect = inferChoiceVerdict(question.userChoice, question.correctAnswer, question.options);
    }
    if (question.isCorrect === null && incoming.inferChoice) question.choiceClicked = true;
    if (question.isCorrect !== null) delete question.choiceClicked;
    question.updatedAt = Date.now();
    return true;
  }

  function aggregate({ questions, source = questions?.[0]?.source, quizSignature, quizTotal } = {}) {
    if (!Array.isArray(questions) || !questions.length) return;
    resetForNotebook();
    source ||= "dom";
    if (source === "dom" && state.quizSignature && quizSignature && state.quizSignature !== quizSignature) return;
    const bank = source === "network" || source === "app-data";
    const ordered = questions.filter((q) => q && typeof q.question === "string").sort(byQuestionNumber);
    if (!ordered.length) return;
    quizTotal ??= Math.max(...ordered.map((q) => q.quizTotal ?? 0)) || null;
    const complete = bank && isCompleteBank(ordered, quizTotal);
    if (complete) {
      const incomingSignature = quizSignature || parser.computeQuizSignature(ordered, quizTotal ?? undefined);
      const stems = new Map();
      for (const { question } of state.questions) {
        const key = canonicalStemKey(question);
        if (key) stems.set(key, (stems.get(key) ?? 0) + 1);
      }
      let common = 0;
      for (const { question } of ordered) {
        const key = canonicalStemKey(question);
        const remaining = stems.get(key);
        if (remaining) {
          stems.set(key, remaining - 1);
          common += 1;
        }
      }
      const compared = state.quizSignature ? Math.max(state.questions.length, ordered.length)
        : Math.min(state.questions.length, ordered.length);
      const overlap = common / Math.max(1, compared);
      if (overlap < 0.5 || (incomingSignature && state.quizSignature && incomingSignature !== state.quizSignature)) {
        state.questions = [];
      } else if (!state.quizSignature) {
        state.questions = state.questions.filter((question) => question.source !== "dom" ||
          cardMatchesQuestion(question, findQuestion(question, ordered)));
      }
      state.quizSignature = incomingSignature;
      state.quizTotal = quizTotal ?? ordered.length;
    } else if (state.quizTotal != null && quizTotal != null && state.quizTotal !== quizTotal) {
      return;
    }

    const verifyDomCard = source === "dom" && Boolean(state.quizSignature);
    const count = ordered.reduce((sum, question) => sum + Number(upsertQuestion(question, source, verifyDomCard)), 0);
    if (!count) return;
    receivedCount += count;
    state.questions.sort(byQuestionNumber);
    saveSession();
    renderFloatingBar();
  }

  function isCompleteBank(questions, quizTotal) {
    return questions.length >= 2 &&
      (quizTotal == null || parser.hasCompleteQuestionNumbers(questions, quizTotal) ||
        (quizTotal === questions.length && questions.every((q) => q.questionNumber == null)));
  }

  function getStats() {
    return {
      total: state.questions.length,
      answered: state.questions.filter((q) => q.userChoice || q.isCorrect !== null).length,
      correct: state.questions.filter((q) => q.isCorrect === true).length,
      wrong: state.questions.filter((q) => q.isCorrect === false).length
    };
  }

  function saveSession() {
    const session = {
      notebookId: state.notebookId, notebookTitle: getNotebookTitle(), notebookUrl: location.href,
      updatedAt: Date.now(), stats: getStats(), questions: structuredClone(state.questions)
    };
    pendingSave = pendingSave.then(() => sendMessage("SAVE_QUIZ_SESSION", session));
    return pendingSave;
  }

  const icons = 'mat-icon, .material-icons, .material-symbols-outlined, .material-symbols-rounded, .material-symbols-sharp, .google-symbols, [class*="google-symbol" i], [class*="material-symbol" i], svg';
  const noise = `${icons}, .katex-mathml, annotation, script, style`;
  const optionControls = 'button, [role="button"], [role="radio"], [role="option"], [role="checkbox"]';
  const ariaGroups = '[role="radiogroup"], [role="listbox"]';
  const textEntries = 'textarea, [contenteditable="true"]';
  const blankInputs = 'input:not([type="checkbox" i]):not([type="radio" i]):not([type="hidden" i])';
  const entrySelector = `${textEntries}, ${blankInputs}`;
  const progressPattern = /^(\d{1,3})\s*\/\s*(\d{1,3})$/;
  const incorrect = /不太对|回答错误|答错了|不正确|\b(?:Not quite|Incorrect|Wrong)\b|[✗✕✖❌]/i;
  const writtenIncorrect = /错误(?=$|[！!。:：\s])|部分正确|不太准确|需要改进|不够完整|\b(?:Partially correct|Needs improvement)\b/i;
  const success = /答对了|回答正确|完全正确|回答准确|说得对|没错|太棒了|\b(?:That['’]s right|Great job)\b|\bCorrect[!！]/i;
  const rightAnswer = /正确答案|\b(?:Right|Correct) answer\b/i;
  const answerHeading = /(?:正确答案示例|参考答案示例|示例答案|正确答案(?:是|为)?|参考答案(?:是|为)?|\b(?:Right|Correct|Model|Sample) answer(?:\s+is)?\b)\s*[:：]?\s*/i;
  const userAnswerHeading = /^(?:您的回答|你的回答|我的回答|\bYour answer\b)\s*[:：]?\s*(.*)$/i;
  const explanationHeading = /(?:答案解析|解析|解释|\b(?:Explanation|Rationale)\b)(?:[^\S\n]*[:：]\s*|[^\S\n]*\n)/i;
  const gradingNotice = /(?:系统|AI)\s*会在测验结束时对此类问题进行评分.*$/i;
  const marks = /[✓✔✅✗✕✖❌]/;
  const optionFeedbackMarker = new RegExp(
    [incorrect, success, answerHeading, explanationHeading, marks].map((pattern) => pattern.source).join("|"), "i"
  );
  const optionFeedbackLine = new RegExp(`^(?:${optionFeedbackMarker.source})`, "i");
  const feedbackLine = new RegExp(
    `^(?:${optionFeedbackMarker.source}|${writtenIncorrect.source}|正确(?=$|[！!。:：\\s]))`, "i"
  );
  const wrongStatus = new RegExp(`^(?:${incorrect.source})`, "i");
  const writtenWrongStatus = new RegExp(`^(?:${writtenIncorrect.source})`, "i");
  const rightStatus = new RegExp(`^(?:${success.source})`, "i");
  const navButton = /^(?:next|previous|prev|back|hint|show hint|hide hint|submit|finish|done|retry|restart|explain|skip|close|summary|下一题|下一个|上一题|上一个|提示|显示提示|隐藏提示|提交|完成|重做|重新开始|解释|摘要|跳过|关闭|查看结果|优质内容|劣质内容)[。!！]?$/i;

  function queryAllDeep(selector, root = document) {
    const results = [...root.querySelectorAll(selector)];
    for (const node of root.querySelectorAll("*")) {
      if (node.shadowRoot) results.push(...queryAllDeep(selector, node.shadowRoot));
    }
    return results;
  }

  function textWithLines(el, excluded = [], separateOptionFeedback = false, keepButtons = false) {
    const clone = el.cloneNode(true);
    if (excluded.length) {
      const originals = el.querySelectorAll("*");
      const copies = clone.querySelectorAll("*");
      originals.forEach((node, index) => {
        if (excluded.includes(node)) copies[index].remove();
      });
    }
    clone.querySelectorAll(".katex").forEach((node) => {
      const tex = node.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
      if (tex) node.replaceWith(tex);
    });
    clone.querySelectorAll(".mfrac .vlist").forEach((vlist) => {
      [...vlist.children].reverse().forEach((child) => vlist.appendChild(child));
    });
    clone.querySelectorAll(noise).forEach((node) => node.remove());
    clone.querySelectorAll('[aria-hidden="true"]').forEach((node) => {
      if (/^(?:more_vert|more_horiz|close|cancel|check|check_circle|done|edit|expand_more|expand_less|chevron_right|chevron_left|thumb_up|thumb_down|share|open_in_new|fullscreen|flag|lightbulb|help|info)$/i.test(normalizeText(node.textContent))) {
        node.remove();
      }
    });
    clone.querySelectorAll(blankInputs).forEach((node) => node.replaceWith(" ____ "));
    clone.querySelectorAll(keepButtons ? textEntries : `${textEntries}, button, [role="button"]`).forEach((node) => node.remove());
    if (separateOptionFeedback) {
      clone.querySelectorAll("span, small, em, strong, b, label").forEach((node) => {
        if (optionFeedbackLine.test(normalizeText(node.textContent))) {
          node.prepend("\n");
          node.append("\n");
        }
      });
    }
    clone.querySelectorAll("div, p, section, article, aside, li, h1, h2, h3, h4, br").forEach((node) => {
      node.prepend("\n");
      node.append("\n");
    });
    return clone.textContent.split(/\n/).map(normalizeText).filter(Boolean).join("\n");
  }

  function cleanDomText(el, excluded) {
    return normalizeText(textWithLines(el, excluded));
  }

  function detectProgressBadge(root, excluded = []) {
    const matches = new Map();
    const candidates = queryAllDeep("span, div, p", root);
    for (const el of [...candidates].reverse()) {
      if (el.children.length > 5 || excluded.some((node) => node.contains(el)) ||
          [...matches.keys()].some((node) => el.contains(node))) continue;
      const match = normalizeText(el.textContent).match(progressPattern);
      if (!match) continue;
      const [, current, total] = match.map(Number);
      if (current >= 1 && current <= total) matches.set(el, { questionNumber: current, quizTotal: total });
    }
    const el = [...candidates].find((node) => matches.has(node));
    return el ? { el, ...matches.get(el) } : null;
  }

  function feedbackFrom(text, written = false) {
    const explicitExplanation = text.match(explanationHeading);
    const beforeExplanation = text.slice(0, explicitExplanation?.index ?? text.length);
    const match = beforeExplanation.match(answerHeading);
    const remainder = match ? beforeExplanation.slice(match.index + match[0].length).trim() : "";
    const [answer = "", ...detail] = remainder.split(/。\s*|\.\s+|[；;]\s*|\n/);
    // Only the leading feedback line can announce the grade. The answer and
    // explanation can legitimately contain words such as "错误" or "Incorrect".
    const [firstLine = "", secondLine = ""] = beforeExplanation.slice(0, match?.index ?? beforeExplanation.length).split("\n", 2);
    const statusLine = marks.test(firstLine) && !firstLine.replace(/^[✓✔✅✗✕✖❌\s]+/, "") && feedbackLine.test(secondLine)
      ? `${firstLine} ${secondLine}` : firstLine.trim();
    const status = statusLine.replace(/^[✓✔✅✗✕✖❌\s]+/, "");
    const verdict = status.match(wrongStatus) || (written && status.match(writtenWrongStatus)) || status.match(rightStatus);
    const explanation = explicitExplanation ? text.slice(explicitExplanation.index + explicitExplanation[0].length)
      : match ? detail.join(" ") : verdict ? text.slice(text.indexOf(status) + verdict[0].length) : "";
    return {
      correctAnswer: normalizeText(answer).replace(/[。；;.]+$/, ""),
      explanation: normalizeText(explanation.replace(/^[✓✔✅✗✕✖❌!！:：\s]+/, "")),
      wrong: /^[✗✕✖❌]/.test(statusLine) || wrongStatus.test(status) || (written && writtenWrongStatus.test(status)),
      right: rightStatus.test(status) || (written && /^正确(?:[！!。:：\s]|$)/.test(status)),
      answerMarked: /^[✓✔✅]/.test(statusLine) || (match && !status && rightAnswer.test(match[0]))
    };
  }

  function elementSignals(el, optionText = "") {
    const meta = ["class", "data-state"].map((name) => el.getAttribute(name)).join(" ");
    const label = normalizeText(el.getAttribute("aria-label"));
    const statusLabel = stripOptionPrefix(label) === optionText ? "" : label;
    const iconText = [...el.querySelectorAll(icons)].map((node) => normalizeText(node.textContent)).join(" ");
    const style = getComputedStyle(el);
    let red = false;
    let green = false;
    for (const color of [style.borderColor, style.backgroundColor, style.color]) {
      const rgb = color?.match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?\s*\)/);
      red ||= color === "red";
      green ||= color === "green";
      if (!rgb || Number(rgb[4] ?? 1) < 0.08) continue;
      const [, r, g, b] = rgb.map(Number);
      red ||= r >= 135 && r - g >= 45 && r - b >= 40;
      green ||= g >= 90 && g - r >= 30 && g - b >= 20;
    }
    return {
      wrong: red || wrongStatus.test(statusLabel) || incorrect.test(meta) || /\b(?:wrong|incorrect|error|invalid|red|negative)\b/i.test(meta) ||
        /\b(?:close|cancel|highlight_off)\b/i.test(iconText),
      right: green || rightStatus.test(statusLabel) || rightAnswer.test(statusLabel) ||
        /\b(?:correct|success|green|right)\b/i.test(meta) ||
        /\b(?:check|check_circle|done|task_alt)\b/i.test(iconText)
    };
  }

  function hasWrongFeedbackBox(card, groups = []) {
    const boxes = card.querySelectorAll(
      '[role="alert"], [role="status"], [class*="feedback" i], [class*="verdict" i], ' +
      '[class*="incorrect" i], [class*="wrong" i], [class*="error" i], [data-state="incorrect"]'
    );
    const candidates = [...boxes, ...[...card.querySelectorAll(icons)].map((icon) => icon.parentElement)];
    return candidates.some((el) => el && !el.closest(optionControls) &&
      !groups.some((group) => group.contains(el) || el.contains(group)) && elementSignals(el).wrong);
  }

  function basicOption(el, index) {
    const raw = textWithLines(el, [], true);
    const hasOptionBody = (text) => Boolean(stripOptionPrefix(text).replace(/^[A-F][.、)）:]$/i, ""));
    let offset = 0;
    let end = raw.length;
    for (const [lineIndex, line] of raw.split("\n").entries()) {
      if (lineIndex > 0 && optionFeedbackLine.test(line) && hasOptionBody(raw.slice(0, offset))) {
        end = offset;
        break;
      }
      const mark = line.match(/\s+(?=[✓✔✅✗✕✖❌])/);
      if (mark && hasOptionBody(raw.slice(0, offset + mark.index))) {
        end = offset + mark.index + mark[0].length;
        break;
      }
      offset += line.length + 1;
    }
    const body = normalizeText(raw.slice(0, end));
    const bodyLines = raw.slice(0, end).split("\n");
    let lead = "";
    for (let i = 0; i < bodyLines.length; i += 1) {
      const chunk = normalizeText(bodyLines.slice(0, i + 1).join(" "));
      if (hasOptionBody(chunk)) { lead = stripOptionPrefix(chunk); break; }
    }
    const label = body.match(optionPrefix)?.[1].toUpperCase() ?? String.fromCharCode(65 + index);
    const text = stripOptionPrefix(body);
    const feedback = feedbackFrom(raw.slice(end));
    const signals = elementSignals(el, text);
    const wrong = feedback.wrong || signals.wrong;
    const right = !wrong && (feedback.right || feedback.answerMarked || signals.right);
    const cleanLines = bodyLines.map(normalizeText).filter(Boolean);
    return { el, label, text, lead: lead || text, bodyLines: cleanLines, feedback, wrong, right, marked: optionPrefix.test(body) || wrong || right };
  }

  function getOptionGroup(root) {
    const groups = new Set(queryAllDeep(ariaGroups, root));
    for (const el of queryAllDeep(`${optionControls}, div`, root)) {
      if (el.parentElement) groups.add(el.parentElement);
    }
    let best = null;
    for (const group of groups) {
      if (group.closest("#nlm-quiz-bridge-bar") || group.querySelector(entrySelector)) continue;
      const aria = group.matches(ariaGroups);
      const children = [...group.children];
      const controls = aria ? [...group.querySelectorAll(optionControls)] : children.filter((el) => el.matches(optionControls));
      const options = (controls.length >= 2 ? controls : children.length <= 6 ? children : [])
        .map(basicOption).filter(({ text }) => text && !navButton.test(text));
      if (options.length < 2 || options.length > 6) continue;
      const marked = options.filter((option) => option.marked).length;
      const buttonGroup = controls.length >= 2 && options.length === controls.length;
      const isMetaDiv = (text) => gradingNotice.test(text) || userAnswerHeading.test(text) ||
        /^(?:问题\s*\d+|第\s*\d+\s*题|Question\s+\d+)\s*[:：.、]/i.test(text) ||
        optionFeedbackLine.test(text) && !/^(?:正确|错误|不正确)$/.test(text);
      const feedbackCards = children.length >= 2 && children.length <= 6 &&
        options.length === children.length && children.every((el) => el.localName === "div") &&
        options.some(({ wrong, right }) => wrong || right) &&
        !options.some(({ text }) => isMetaDiv(text));
      if (!aria && marked < 2 && !buttonGroup && !feedbackCards) continue;
      const score = Number(aria) * 10 + marked * 2 + Number(controls.length >= 2);
      if (!best || score > best.score || (score === best.score && best.group.contains(group))) {
        best = { group, options, score };
      }
    }
    return best;
  }

  function hasMeaningfulStem(text) {
    const plain = text.replace(/_{2,}/g, "").trim();
    return /[\p{L}\p{N}]/u.test(plain) &&
      !(text.includes("____") && /^[a-zµμΩ°%]{1,4}[.。]?$/i.test(plain));
  }

  // Keep the enclosing card local to its own stem and progress. A sibling feedback box
  // can sit one wrapper outside the element containing the options or input.
  function locateCard(anchor, excluded) {
    let stem = "";
    let fallback;
    const blank = anchor.matches(blankInputs);
    for (let card = anchor.parentElement ?? anchor; card; card = card.parentElement) {
      const progress = detectProgressBadge(card, excluded);
      const cut = progress ? [...excluded, progress.el] : excluded;
      const heading = [...card.querySelectorAll('h1, h2, h3, h4, [role="heading"]')]
        .find((el) => !cut.some((node) => node.contains(el)) && !feedbackLine.test(cleanDomText(el)));
      const raw = textWithLines(card, cut);
      const lines = raw.split("\n");
      const feedbackIndex = lines.findIndex((line) => feedbackLine.test(line) || userAnswerHeading.test(line));
      const stemLines = lines.slice(0, feedbackIndex < 0 ? lines.length : feedbackIndex)
        .map((line) => line.replace(gradingNotice, "")).filter((line) => !navButton.test(line));
      const localStem = heading && !blank ? cleanDomText(heading) : normalizeText(stemLines.join(" "));
      if (hasMeaningfulStem(localStem) && (!stem || (blank && localStem.length > stem.length) || (heading && !blank))) {
        stem = localStem;
      }
      const feedback = feedbackIndex < 0 ? "" : lines.slice(feedbackIndex).join("\n");
      const result = { card, question: stem, progress, feedback };
      if (stem || progress) fallback = result;
      if ((stem && progress) || card === document.body) break;
    }
    return fallback;
  }

  let lastClickInfo = null;

  const multiBadge = /^(?:正确|不正确|Correct|Incorrect)\s+(?=\S)/i;

  function scanChoice(root, bankQuestions = []) {
    const found = getOptionGroup(root);
    if (!found) return null;
    const { group, options } = found;
    const card = locateCard(group, [group]);
    if (!card) return null;
    const bankMatch = bankQuestions.length
      ? findQuestion({ question: card.question, questionNumber: card.progress?.questionNumber ?? null }, bankQuestions) : null;
    const rawCandidates = options.map((option) => {
      const { el } = option;
      const iconNames = [...el.querySelectorAll(icons)].map((n) => normalizeText(n.textContent)).join(" ");
      const deepControls = queryAllDeep('input[type="checkbox" i], input[type="radio" i], [role="checkbox"], [role="radio"]', el);
      const selected = ["aria-checked", "aria-pressed", "aria-selected"].some((name) => el.getAttribute(name) === "true") ||
        (el.hasAttribute("data-selected") && el.getAttribute("data-selected") !== "false") ||
        el.getAttribute("data-state") === "selected" || /\b(?:selected|chosen|checked)\b/i.test(el.getAttribute("class") || "") ||
        Boolean(el.checked || deepControls.some((c) => c.checked || c.getAttribute("aria-checked") === "true")) ||
        /\b(?:check_box|radio_button_checked)\b/i.test(iconNames);
      return { ...option, selected, hasBoxIcon: /\bcheck_box(?:_outline_blank)?\b/i.test(iconNames) };
    });
    const bankCorrectCount = bankMatch?.options?.filter((o) => o.isCorrect === true).length ?? 0;
    const cardText = cleanDomText(card.card, [group]);
    const isMulti = Boolean(
      group.matches('[aria-multiselectable="true"]') ||
      group.querySelector('input[type="checkbox" i], [role="checkbox"]') ||
      /请选择所有适用选项|Select all that apply/i.test(cardText) ||
      rawCandidates.some((o) => o.hasBoxIcon) || bankCorrectCount >= 2 ||
      rawCandidates.filter((o) => o.selected).length > 1 ||
      rawCandidates.filter((o) => /^(?:正确|不正确)\s+(?=\S)/.test(o.text)).length >= 2
    );
    const badgeOnly = /^(?:正确|不正确|Correct|Incorrect)$/i;
    const userTagLine = /^(?:[·•・]\s*)?(?:您的回答|你的回答|我的回答|Your answer)$/i;
    const userTagTail = /\s*(?:[·•・]\s*|\s+)(?:您的回答|你的回答|我的回答|Your answer)\s*$/i;
    const candidates = isMulti ? rawCandidates.map((o) => {
      let pickedByTag = false;
      const lines = (o.bodyLines || [])
        .filter((line, i, arr) => !(i === 0 && arr.length > 1 && badgeOnly.test(line)))
        .map((line) => {
          if (userTagLine.test(line)) { pickedByTag = true; return ""; }
          if (userTagTail.test(line)) { pickedByTag = true; return normalizeText(line.replace(userTagTail, "")); }
          return line;
        })
        .filter((line) => line && !(pickedByTag && /^[·•・]$/.test(line)));
      const lead = (lines[0] ? stripOptionPrefix(lines[0]) : o.lead || o.text).replace(multiBadge, "");
      const text = stripOptionPrefix(lines.join(" ") || o.text).replace(multiBadge, "");
      return { ...o, selected: o.selected || pickedByTag, text: text || o.text, lead: lead || text || o.lead };
    }) : rawCandidates;
    const answer = (option) => option ? `${option.label}. ${option.text}` : "";
    const selected = candidates.filter((option) => option.selected);
    const mappedOptions = candidates.map(({ label, text, lead, right, wrong }) => ({
      label, text, lead, isCorrect: right ? true : wrong ? false : null
    }));
    if (isMulti) {
      const cardFb = feedbackFrom(card.feedback, true);
      const multiScore = cardText.match(/(\d+)\s*个正确\s*[，,]\s*共\s*(\d+)\s*个|(\d+)\s*(?:of|\/)\s*(\d+)\s*correct/i);
      const scoreGot = multiScore ? Number(multiScore[1] ?? multiScore[3]) : null;
      const scoreTotal = multiScore ? Number(multiScore[2] ?? multiScore[4]) : null;
      const pickedWrong = selected.some((o) => o.wrong);
      const wrong = cardFb.wrong || hasWrongFeedbackBox(card.card, [group]) || pickedWrong ||
        (scoreGot !== null && scoreTotal > 0 && scoreGot < scoreTotal);
      const right = !wrong && (cardFb.right || (scoreGot !== null && scoreTotal > 0 && scoreGot >= scoreTotal));
      const multiAnswer = (o) => `${o.label}. ${o.lead || o.text}`;
      const correctList = candidates.filter((o) => o.right && !o.wrong);
      const correctAnswer = (correctList.length && correctList.length >= bankCorrectCount
        ? correctList.map(multiAnswer).join("；") : "") || cardFb.correctAnswer;
      return {
        question: card.question, questionType: "choice", multi: true,
        questionNumber: card.progress?.questionNumber ?? null, quizTotal: card.progress?.quizTotal ?? null,
        options: mappedOptions,
        userChoice: selected.map(multiAnswer).join("；"),
        correctAnswer,
        isCorrect: wrong ? false : right ? true : null,
        inferChoice: false,
        explanation: cardFb.explanation || "",
        cardFeedback: normalizeText(multiScore?.[0] || card.feedback).slice(0, 80)
      };
    }
    const feedback = feedbackFrom(card.feedback);
    const wrongOption = candidates.find((option) => option.wrong);
    const clicked = lastClickInfo && Date.now() - lastClickInfo.timestamp < 30_000 &&
      lastClickInfo.questionNumber === card.progress?.questionNumber
      ? candidates.find(({ el }) => el.contains(lastClickInfo.target)) : null;
    const winningOption = candidates.find(({ feedback, wrong }) => !wrong && feedback.right);
    const markedRight = candidates.find((option) => option.right);
    const user = wrongOption || winningOption || (selected.length === 1 ? selected[0] : null) || clicked;
    const wrong = Boolean(wrongOption) || feedback.wrong || hasWrongFeedbackBox(card.card, [group]);
    const right = Boolean(winningOption) || feedback.right || (selected.length === 1 && selected[0].right);
    const isCorrect = wrong ? false : right ? true : null;
    const chosen = user || (isCorrect === true ? markedRight : null);
    const correct = isCorrect === true ? chosen || markedRight : markedRight;
    return {
      question: card.question, questionType: "choice",
      questionNumber: card.progress?.questionNumber ?? null, quizTotal: card.progress?.quizTotal ?? null,
      options: mappedOptions,
      userChoice: answer(chosen),
      correctAnswer: answer(correct) || feedback.correctAnswer,
      isCorrect,
      inferChoice: isCorrect === null && Boolean(clicked && chosen === clicked),
      explanation: feedback.explanation || (wrongOption || winningOption || markedRight)?.feedback.explanation || ""
    };
  }

  function scanWritten(root) {
    const inputs = queryAllDeep(entrySelector, root).filter((el) => !el.closest("#nlm-quiz-bridge-bar"));
    const input = inputs[0];
    if (!input) return null;
    const short = input.matches(textEntries);
    const card = locateCard(input, []);
    if (!card) return null;
    const entries = short ? [input] : inputs.filter((el) => card.card.contains(el) && el.matches(blankInputs));
    const userChoice = entries.map((el) => normalizeText(el.matches('[contenteditable="true"]')
      ? el.textContent : el.value || el.getAttribute("value"))).filter(Boolean).join("；");
    const feedback = feedbackFrom(card.feedback, true);
    return {
      question: card.question, questionType: short ? "short_answer" : "fill_in_blank",
      questionNumber: card.progress?.questionNumber ?? null, quizTotal: card.progress?.quizTotal ?? null,
      userChoice, correctAnswer: feedback.correctAnswer, explanation: feedback.explanation,
      isCorrect: feedback.wrong || hasWrongFeedbackBox(card.card) ? false : feedback.right ? true : null
    };
  }

  // After submitting a short-answer question, NotebookLM replaces <textarea> with a
  // read-only "您的回答" / "Your answer" card followed by the verdict and sample answer.
  function scanGradedWritten(root) {
    const progress = detectProgressBadge(root);
    if (!progress) return null;
    for (let card = progress.el.parentElement; card; card = card.parentElement) {
      const lines = textWithLines(card, [progress.el]).split("\n").filter((line) => !navButton.test(line));
      const answerIdx = lines.findIndex((line) => userAnswerHeading.test(line));
      const feedbackIdx = lines.findIndex((line) => feedbackLine.test(line));
      if (answerIdx < 0 && feedbackIdx < 0) {
        if (card === document.body) break;
        continue;
      }
      const splitIdx = answerIdx >= 0 && (feedbackIdx < 0 || answerIdx < feedbackIdx) ? answerIdx : feedbackIdx;
      const stem = normalizeText(lines.slice(0, splitIdx).map((line) => line.replace(gradingNotice, "")).join(" "));
      let userChoice = "";
      if (answerIdx >= 0) {
        const inline = lines[answerIdx].match(userAnswerHeading)?.[1] || "";
        const endIdx = feedbackIdx > answerIdx ? feedbackIdx : lines.length;
        userChoice = normalizeText([inline, ...lines.slice(answerIdx + 1, endIdx)]
          .map((line) => line.replace(gradingNotice, "")).filter(Boolean).join(" "));
      }
      const feedbackText = feedbackIdx >= 0 ? lines.slice(feedbackIdx).join("\n") : "";
      const feedback = feedbackFrom(feedbackText, true);
      if (!stem || (feedback.wrong === false && feedback.right === false && !userChoice && !feedback.correctAnswer)) {
        if (card === document.body) break;
        continue;
      }
      return {
        question: stem, questionType: "short_answer",
        questionNumber: progress.questionNumber, quizTotal: progress.quizTotal,
        userChoice, correctAnswer: feedback.correctAnswer, explanation: feedback.explanation,
        isCorrect: feedback.wrong || hasWrongFeedbackBox(card) ? false : feedback.right ? true : null
      };
    }
    return null;
  }

  let lastHeartbeatSentAt = -Infinity;
  function sendHeartbeat(force = false) {
    const timestamp = Date.now();
    if (!force && timestamp - lastHeartbeatSentAt < 5_000) return;
    lastHeartbeatSentAt = timestamp;
    void sendMessage("FRAME_HEARTBEAT", { frameUrl: location.href, timestamp });
  }

  const embeddedData = new WeakMap();
  function scanEmbeddedData() {
    for (const el of queryAllDeep("[data-app-data], script:not([src])")) {
      const raw = el.getAttribute("data-app-data") ?? el.textContent;
      if (embeddedData.get(el) === raw) continue;
      embeddedData.set(el, raw);
      for (const questions of parser.extractQuizBanksFromAny(raw)) {
        relayBank({ questions, source: "app-data", quizSignature: parser.computeQuizSignature(questions) })
          .then(({ ok }) => {
            if (!ok && embeddedData.get(el) === raw) embeddedData.delete(el);
          });
      }
    }
  }

  function relayQuestions(payload) {
    pendingRelay = pendingRelay.then(() => sendMessage("FRAME_QUIZ_UPDATE", { ...payload, frameUrl: location.href }));
    return pendingRelay;
  }

  function relayBank(payload) {
    const { questions } = payload;
    const quizTotal = payload.quizTotal ?? (Math.max(...questions.map((q) => q.quizTotal ?? 0)) || null);
    if (isCompleteBank(questions, quizTotal)) {
      const quizSignature = payload.quizSignature || parser.computeQuizSignature(questions, quizTotal ?? undefined);
      frameBank = { quizSignature, quizTotal: quizTotal ?? questions.length, questions };
      return relayQuestions({ ...payload, ...frameBank });
    }
    return relayQuestions(payload);
  }

  function isFrameBankReplay(previous, current) {
    return previous.quizSignature === current.quizSignature && previous.questions.length === current.questions.length &&
      current.questions.every((question) => {
        const earlier = findQuestion(question, previous.questions);
        const options = question.options ?? [];
        const oldOptions = earlier?.options ?? [];
        return earlier?.questionType === question.questionType && sameStem(earlier?.question, question.question) &&
          options.length === oldOptions.length &&
          options.every(({ text }, index) => choiceOptionKey(text) === choiceOptionKey(oldOptions[index].text));
      });
  }

  function scanSummaryPage(root) {
    const body = root.body ?? root;
    const raw = textWithLines(body, [], false, true);
    const scoreMatch = raw.match(/(?:您的得分|你的得分|\bYour score\b)[\s:：]*(\d{1,3})\s*\/\s*(\d{1,3})/i);
    if (!scoreMatch) return null;
    const quizTotal = Number(scoreMatch[2]);
    const results = [];
    let section = null;
    const lines = raw.split("\n");
    for (const line of lines) {
      if (/^(?:答错|错误|\bIncorrect\b|\bWrong\b)\s*(?:[（(]\s*\d+\s*[)）])?$/i.test(line)) { section = false; continue; }
      if (/^(?:答对|正确|\bCorrect\b)\s*(?:[（(]\s*\d+\s*[)）])?$/i.test(line)) { section = true; continue; }
      if (/^(?:跳过|未作答|\bSkipped\b|\bUnanswered\b)\s*(?:[（(]\s*\d+\s*[)）])?$/i.test(line)) { section = null; continue; }
      if (section === null) continue;
      const itemMatch = line.match(/^(\d{1,3})[.、)）:]\s*(.{4,})$/);
      if (!itemMatch) continue;
      const questionNumber = Number(itemMatch[1]);
      if (questionNumber < 1 || questionNumber > quizTotal) continue;
      const stem = normalizeText(itemMatch[2]);
      results.push({
        question: stem, questionType: "summary",
        questionNumber, quizTotal, userChoice: "", correctAnswer: "", explanation: "",
        isCorrect: section
      });
    }
    return results.length > 0 ? results : [];
  }

  function scanQuizDom(force = false) {
    sendHeartbeat(force);
    scanEmbeddedData();
    const summary = scanSummaryPage(document);
    if (summary !== null) {
      const valid = [];
      const rejectedSummary = [];
      for (const q of summary) {
        const bm = frameBank ? findQuestion(q, frameBank.questions) : null;
        if (!frameBank || cardMatchesQuestion(q, bm)) valid.push(q);
        else rejectedSummary.push({ num: q.questionNumber, dom: canonicalStemKey(q.question).slice(0, 60), bank: canonicalStemKey(bm?.question || "").slice(0, 60) });
      }
      if (force) {
        console.info("[NLM-Quiz-Bridge] summary scan: " + JSON.stringify({
          url: location.href, count: summary.length, valid: valid.length,
          wrong: valid.filter((q) => q.isCorrect === false).length,
          right: valid.filter((q) => q.isCorrect === true).length,
          rejected: rejectedSummary
        }));
      }
      if (valid.length) void relayQuestions({ questions: valid, source: "dom", quizSignature: frameBank?.quizSignature });
      return;
    }
    const question = scanWritten(document) ?? scanChoice(document, frameBank?.questions) ?? scanGradedWritten(document);
    const matched = question && frameBank ? findQuestion(question, frameBank.questions) : null;
    if (question && matched && !question.userChoice && matched.questionType === "fill_in_blank" &&
        /(?:_{2,}|\[blank\]|\{\{blank\}\})/i.test(matched.question)) {
      const [pre, post] = matched.question.split(/(?:_{2,}|\[blank\]|\{\{blank\}\})/gi);
      const pKey = canonicalStemKey(pre);
      const sKey = canonicalStemKey(post || "");
      const dKey = canonicalStemKey(question.question);
      if (pKey && dKey.startsWith(pKey) && (!sKey || dKey.endsWith(sKey))) {
        const filled = sKey ? dKey.slice(pKey.length, dKey.length - sKey.length) : dKey.slice(pKey.length);
        if (filled) question.userChoice = filled;
      }
      question.questionType = "fill_in_blank";
    }
    const rejected = Boolean(question && frameBank &&
      ((question.quizTotal != null && question.quizTotal !== frameBank.quizTotal) ||
        !cardMatchesQuestion(question, matched)));
    if (force) {
      console.info("[NLM-Quiz-Bridge] subframe scan: " + JSON.stringify({
        url: location.href, hasProgress: Boolean(detectProgressBadge(document)), hasFrameBank: Boolean(frameBank),
        frameBankTotal: frameBank?.quizTotal ?? null, rejected,
        found: question && {
          type: question.questionType, multi: question.multi || undefined, num: question.questionNumber,
          total: question.quizTotal, isCorrect: question.isCorrect, userChoice: question.userChoice?.slice(0, 50),
          cardFb: question.multi ? question.cardFeedback : undefined,
          domStemKey: canonicalStemKey(question.question).slice(0, 80),
          domOpts: rejected ? question.options?.map((o) => `${o.label}:${(o.lead || o.text).slice(0, 24)}`) : undefined
        },
        bank: matched && {
          type: matched.questionType, num: matched.questionNumber,
          bankStemKey: canonicalStemKey(matched.question).slice(0, 80),
          bankOpts: rejected ? matched.options?.map((o) => `${o.label}:${o.text.slice(0, 24)}`) : undefined
        }
      }));
    }
    if (!question || rejected) return;
    void relayQuestions({ questions: [question], source: "dom", quizSignature: frameBank?.quizSignature });
  }

  function listenToQuizDom() {
    let timer;
    function scheduleScan() {
      if (timer != null) return;
      timer = setTimeout(() => {
        timer = null;
        scanQuizDom();
      }, 250);
    }
    document.addEventListener("click", (event) => {
      const root = event.composedPath?.()[0] ?? event.target;
      if (root?.closest?.("#nlm-quiz-bridge-bar")) return;
      const group = getOptionGroup(document)?.group;
      if (group?.contains(root)) {
        lastClickInfo = { target: root, questionNumber: locateCard(group, [group])?.progress?.questionNumber, timestamp: Date.now() };
      }
      scheduleScan();
    }, true);
    for (const type of ["input", "change", "keydown"]) {
      document.addEventListener(type, (event) => {
        if ((type !== "keydown" || event.key === "Enter") && !event.target?.closest?.("#nlm-quiz-bridge-bar")) scheduleScan();
      }, true);
    }
    new MutationObserver(scheduleScan).observe(document.documentElement, {
      subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ["aria-checked", "aria-pressed", "aria-selected", "class", "style",
        "data-app-data", "data-selected", "data-state", "value"]
    });
    scanQuizDom(true);
  }

  function isSubframeActive() {
    return state.lastSubframeHeartbeatAt !== null && Date.now() - state.lastSubframeHeartbeatAt < 60_000;
  }

  function showToast(text) {
    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.id = "nlm-quiz-bridge-toast";
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = text;
    toastEl.classList.add("show");
    clearTimeout(toastEl.hideTimer);
    toastEl.hideTimer = setTimeout(() => toastEl.classList.remove("show"), 2600);
  }

  const BRAND_ICON_SVG = `<svg viewBox="0 0 32 32" fill="none" aria-hidden="true"><rect width="32" height="32" rx="8" fill="var(--sl-accent)"/><path d="M22.1 9.6A8.8 8.8 0 1 0 24.3 19" stroke="var(--sl-accent-fg)" stroke-width="2.4" stroke-linecap="round"/><circle cx="24.6" cy="14" r="1.2" fill="var(--sl-accent-fg)"/><path d="M16 9.8c.7 3.4 2.8 5.5 6.2 6.2-3.4.7-5.5 2.8-6.2 6.2-.7-3.4-2.8-5.5-6.2-6.2 3.4-.7 5.5-2.8 6.2-6.2Z" fill="var(--sl-accent-fg)"/></svg>`;

  function renderFloatingBar() {
    if (!document.body) return;
    if (!barEl) {
      barEl = document.createElement("div");
      barEl.id = "nlm-quiz-bridge-bar";
      document.body.appendChild(barEl);
    }

    const { total, wrong } = getStats();
    const hasQuiz = total > 0 || Boolean(state.crawl) || isSubframeActive();
    const collapsed = state.collapsedMode === "collapsed" || (state.collapsedMode === "auto" && !hasQuiz);
    const crawlPct = state.crawl ? (state.crawl.total ? Math.min(100, Math.round((state.crawl.current / state.crawl.total) * 100)) : 20) : 100;
    const pillMeta = state.crawl ? `<span class="nlm-qb-pill-meta">${state.crawl.current}/${state.crawl.total || "?"}</span>`
      : total > 0 ? `<span class="nlm-qb-pill-meta">${total} 题</span>` : `<span class="nlm-qb-dot"></span>`;
    barEl.className = collapsed ? "collapsed" : "";
    barEl.innerHTML = `
      <button type="button" class="nlm-qb-toggle" title="展开 StudyLoop">
        <span class="nlm-qb-icon">${BRAND_ICON_SVG}</span><span>StudyLoop</span>${pillMeta}
      </button>
      <div class="nlm-qb-panel">
        <div class="nlm-qb-progress" ${hasQuiz ? "" : "hidden"}>
          <div class="nlm-qb-progress-fill ${state.crawl ? "crawling" : ""}" style="width:${hasQuiz ? crawlPct : 0}%"></div>
        </div>
        <div class="nlm-qb-header">
          <span class="nlm-qb-icon">${BRAND_ICON_SVG}</span>
          <span class="nlm-qb-title">StudyLoop</span>
          <span class="nlm-qb-badge ${state.crawl ? "crawling" : ""}">${total} 题 · ${wrong} 错</span>
          <button type="button" class="nlm-qb-min" title="收起">−</button>
        </div>
        <div class="nlm-qb-actions">
          <label class="nlm-qb-check ${state.onlyWrong ? "checked" : ""}">
            <input type="checkbox" id="nlm-qb-only-wrong" ${state.onlyWrong ? "checked" : ""} />
            <span>${state.onlyWrong ? "✓ 仅错题" : "全部题目"}</span>
          </label>
          <button type="button" class="nlm-qb-btn secondary" id="nlm-qb-scan">扫描</button>
          <button type="button" class="nlm-qb-btn ${state.crawl ? "danger" : "secondary"}" id="nlm-qb-crawl">${state.crawl ? `停止 (${state.crawl.current}/${state.crawl.total || "?"})` : "遍历全部"}</button>
          <button type="button" class="nlm-qb-btn primary" id="nlm-qb-send" ${total === 0 ? "disabled" : ""}>发给 Gemini</button>
        </div>
      </div>`;

    barEl.querySelector(".nlm-qb-toggle").onclick = () => {
      state.collapsedMode = "expanded";
      renderFloatingBar();
    };
    barEl.querySelector(".nlm-qb-min").onclick = () => {
      state.collapsedMode = "collapsed";
      renderFloatingBar();
    };
    barEl.querySelector("#nlm-qb-only-wrong").onchange = (event) => {
      state.onlyWrong = event.target.checked;
      renderFloatingBar();
      void sendMessage("SAVE_SETTINGS", { onlyWrong: state.onlyWrong });
    };
    barEl.querySelector("#nlm-qb-scan").onclick = async () => {
      const response = await sendMessage("REQUEST_FULL_TAB_SCAN");
      if (!response.ok) {
        showToast(response.error);
      } else if (!response.subframeActive) {
        const prefix = response.total > 0 ? `已捕获 ${response.total} 题（${response.wrong} 错），但` : "";
        showToast(`${prefix}未检测到活跃测验子帧。请先打开测验，或检查 *.usercontent.goog 站点权限。`);
      } else {
        showToast(`扫描完成：共 ${response.total} 题（其中 ${response.wrong} 错）`);
      }
    };
    barEl.querySelector("#nlm-qb-crawl").onclick = async () => {
      if (state.crawl) {
        await sendMessage("CANCEL_CRAWL_ALL");
        return;
      }
      state.crawl = { current: 0, total: state.quizTotal || 0 };
      renderFloatingBar();
      const response = await sendMessage("REQUEST_CRAWL_ALL");
      if (!response.ok) {
        state.crawl = null;
        renderFloatingBar();
        showToast(response.error || "未检测到活跃测验页面，请先打开测验或检查 *.usercontent.goog 权限");
      }
    };
    barEl.querySelector("#nlm-qb-send").onclick = async () => {
      const saved = await saveSession();
      const response = saved.ok ? await sendMessage("SEND_TO_GEMINI", {
        notebookId: state.notebookId, onlyWrong: state.onlyWrong
      }) : saved;
      showToast(response.ok ? "正在跳转 Gemini 并注入测验附件..." : response.error);
    };
  }

  const crawler = !IS_TOP_FRAME ? globalThis.__NLM_QUIZ_CRAWLER__?.createCrawler({
    queryAllDeep, detectProgressBadge,
    isSummaryPage: () => /(?:您的得分|你的得分|\bYour score\b)[\s:：]*\d{1,3}\s*\/\s*\d{1,3}/i.test(textWithLines(document.body, [], false, true)),
    scanCurrent: async () => { scanQuizDom(true); await pendingRelay; },
    reportProgress: (payload) => sendMessage("FRAME_CRAWL_PROGRESS", payload)
  }) : null;

  function onRuntimeMessage(msg) {
    if (msg.type === "START_CRAWL_ALL" && !IS_TOP_FRAME) {
      if (crawler?.start()) return Promise.resolve({ ok: true });
      return;
    }
    if (msg.type === "STOP_CRAWL_ALL" && !IS_TOP_FRAME) {
      crawler?.stop();
      return;
    }
    if (msg.type === "FORCE_SCAN_DOM") {
      if (!IS_TOP_FRAME) {
        scanQuizDom(true);
        // Only the top frame claims the broadcast's response.
        return;
      }
      resetForNotebook();
      const initialCount = receivedCount;
      return new Promise((resolve) => setTimeout(resolve, 450)).then(async () => {
        await pendingSave;
        const { total, wrong } = getStats();
        return { ok: true, count: receivedCount - initialCount, total, wrong, subframeActive: isSubframeActive() };
      });
    }
    if (!IS_TOP_FRAME) return;
    if (msg.type === "TOP_FRAME_HEARTBEAT") {
      resetForNotebook();
      const wasActive = isSubframeActive();
      state.lastSubframeHeartbeatAt = Date.now();
      if (!wasActive && state.collapsedMode === "auto") renderFloatingBar();
      return Promise.resolve({ ok: true });
    }
    if (msg.type === "TOP_MERGE_FRAME_QUESTIONS" && msg.payload) {
      aggregate(msg.payload);
      return Promise.resolve({ ok: true });
    }
    if (msg.type === "TOP_CRAWL_PROGRESS" && msg.payload) {
      state.crawl = msg.payload.done ? null : { current: msg.payload.current || 0, total: msg.payload.total || 0 };
      renderFloatingBar();
      if (msg.payload.done) {
        const { total, wrong, answered } = getStats();
        showToast(msg.payload.error || (msg.payload.cancelled ? `已停止遍历（已同步 ${answered}/${total} 题）` : `遍历完成：共 ${total} 题 · 已同步 ${answered} 题 · ${wrong} 错`));
      }
      return Promise.resolve({ ok: true });
    }
  }

  function onCapture(event) {
    if (event.source !== window || event.data?.source !== "NLM_QUIZ_BRIDGE_MAIN" ||
        event.data.type !== "QUIZ_BANK_CAPTURED") return;
    const payload = { ...event.data.payload, source: "network" };
    if (!payload.questions?.length) return;
    if (IS_TOP_FRAME) aggregate(payload);
    else {
      const previous = frameBank;
      void relayBank(payload);
      // The replay can arrive after the initial DOM report. Reapply the current
      // card after the bank, so replacing a provisional bank keeps its live grade.
      if (frameBank && frameBank !== previous && (!previous || isFrameBankReplay(previous, frameBank))) scanQuizDom();
    }
  }

  api.runtime.onMessage.addListener(onRuntimeMessage);
  window.addEventListener("message", onCapture);
  try {
    window.postMessage({ source: "NLM_QUIZ_BRIDGE_ISOLATED", type: "NLM_BRIDGE_READY" }, "*");
  } catch (error) {
    warn("NLM_BRIDGE_READY", error);
  }

  if (IS_TOP_FRAME) {
    renderFloatingBar();
    new MutationObserver(resetForNotebook).observe(document.documentElement, { childList: true, subtree: true });
    void sendMessage("GET_ALL_SESSIONS").then((response) => {
      if (response.ok && response.settings) {
        state.onlyWrong = Boolean(response.settings.onlyWrong);
        renderFloatingBar();
      }
    });
  } else {
    listenToQuizDom();
  }
})();

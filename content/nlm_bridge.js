/**
 * nlm_bridge.js (Firefox ISOLATED world, document_idle, all_frames: true)
 * - 顶层页面 (notebooklm.google.com / notebook.google.com)：维护会话状态、渲染右下角悬浮条、接收子帧上报与网络拦截数据
 * - 子帧 (*.usercontent.goog / srcdoc 测验 iframe)：
 *   1. 提取 data-app-data / <script> 整套题库（选择题 + 填空题 + 简答题，带序号 1..N）
 *   2. 实时监听选择题与填空题 DOM、作答输入与反馈条（「不太对」「答对了」「正确答案是：...」等）
 *   3. 通过 background 实时同步给顶层页面
 */
(() => {
  if (window.__NLM_QUIZ_BRIDGE_INSTALLED__) return;
  window.__NLM_QUIZ_BRIDGE_INSTALLED__ = true;

  const api = typeof browser !== "undefined" ? browser : chrome;
  const MAIN_SOURCE = "NLM_QUIZ_BRIDGE_MAIN";
  const IS_TOP_FRAME = (() => {
    try {
      return window === window.top;
    } catch {
      return false;
    }
  })();

  const state = {
    notebookId: IS_TOP_FRAME ? getNotebookIdFromUrl() : "subframe",
    notebookTitle: IS_TOP_FRAME ? getNotebookTitle() : "",
    questions: [],
    onlyWrong: false,
    collapsed: false
  };

  let lastClickInfo = {
    text: "",
    label: "",
    timestamp: 0
  };

  function getNotebookIdFromUrl() {
    const match = location.pathname.match(/\/notebook\/([^/?#]+)/);
    return match ? match[1] : `page_${location.pathname.replace(/\W+/g, "_")}`;
  }

  function getNotebookTitle() {
    const headingCandidates = [
      document.querySelector('input[aria-label*="title" i], input[aria-label*="标题"]'),
      document.querySelector("header h1"),
      document.querySelector('[role="heading"][aria-level="1"]'),
      document.querySelector("h1")
    ];
    for (const el of headingCandidates) {
      const val = (el?.value || el?.textContent || "").trim();
      if (val && val.length < 100 && !/notebooklm|gemini notebook/i.test(val)) {
        return val;
      }
    }
    const cleanedTitle = (document.title || "")
      .replace(/\s*[-–|·]\s*(NotebookLM|Gemini Notebook).*$/i, "")
      .trim();
    return cleanedTitle || "未命名笔记本";
  }

  function normalizeText(str) {
    return (str || "").replace(/\s+/g, " ").trim();
  }

  function stripOptionPrefix(str) {
    return normalizeText(str).replace(/^[A-F][.、)）:\s]+/i, "").trim();
  }

  function makeQuestionKey(questionText) {
    return normalizeText(questionText).slice(0, 120).toLowerCase();
  }

  /**
   * 去除空格、标点与 LaTeX 符号，用于将 KaTeX 渲染后的 DOM 题干与原始 LaTeX 题干做模糊匹配
   */
  function makeFuzzyKey(str) {
    return normalizeText(str)
      .replace(/\\(?:text|mathrm|mathbf|left|right|frac|cdot|times|Omega|mu|Delta)/g, "")
      .replace(/[\s$_{\\}()（）[\]【】.,，。;；:：?!？！'"“”‘’_~—–\-]+/g, "")
      .toLowerCase();
  }

  function inferIsCorrectFromAnswers(userChoice, correctAnswer, options) {
    if (!userChoice) return null;
    const normUser = stripOptionPrefix(userChoice).toLowerCase();
    if (!normUser) return null;

    if (correctAnswer) {
      const normCorrect = stripOptionPrefix(correctAnswer).toLowerCase();
      if (normCorrect) {
        if (normUser === normCorrect || normUser.includes(normCorrect) || normCorrect.includes(normUser)) {
          return true;
        }
        return false;
      }
    }

    if (Array.isArray(options) && options.length > 0) {
      const matched = options.find((o) => {
        const t = stripOptionPrefix(o.text).toLowerCase();
        return t && (t === normUser || normUser.includes(t) || t.includes(normUser));
      });
      if (matched && typeof matched.isCorrect === "boolean") {
        return matched.isCorrect;
      }
    }
    return null;
  }

  function findExistingQuestion(incoming) {
    // 1. 优先按题号匹配（例如 4/26 对应的第 4 题，完全不受 KaTeX 渲染差异影响）
    if (typeof incoming.questionNumber === "number" && incoming.questionNumber > 0) {
      const byNum = state.questions.find((q) => q.questionNumber === incoming.questionNumber);
      if (byNum) return byNum;
    }

    // 2. 精确文本键匹配
    const key = makeQuestionKey(incoming.question);
    const byExact = state.questions.find((q) => makeQuestionKey(q.question) === key);
    if (byExact) return byExact;

    // 3. 模糊匹配（兼容 LaTeX vs KaTeX 或填空题空位文本差异）
    const fuzzyIn = makeFuzzyKey(incoming.question);
    if (fuzzyIn.length >= 10) {
      const headIn = fuzzyIn.slice(0, 18);
      return state.questions.find((q) => {
        const fuzzyEx = makeFuzzyKey(q.question);
        if (fuzzyEx.length < 10) return false;
        return (
          fuzzyEx === fuzzyIn ||
          fuzzyEx.includes(headIn) ||
          fuzzyIn.includes(fuzzyEx.slice(0, 18))
        );
      });
    }
    return null;
  }

  function upsertQuestion(incoming) {
    const qText = normalizeText(incoming.question);
    if (!qText && !(typeof incoming.questionNumber === "number" && incoming.questionNumber > 0)) return false;

    const existing = findExistingQuestion({ ...incoming, question: qText });

    if (existing) {
      if (typeof incoming.questionNumber === "number" && !existing.questionNumber) {
        existing.questionNumber = incoming.questionNumber;
      }
      if (incoming.questionType && !existing.questionType) {
        existing.questionType = incoming.questionType;
      }
      if (incoming.options?.length) {
        if (!existing.options || existing.options.length < incoming.options.length) {
          existing.options = incoming.options;
        } else {
          existing.options = existing.options.map((oldOpt, idx) => {
            const newOpt = incoming.options[idx];
            if (!newOpt) return oldOpt;
            return {
              ...oldOpt,
              isCorrect: typeof oldOpt.isCorrect === "boolean" ? oldOpt.isCorrect : newOpt.isCorrect,
              rationale: oldOpt.rationale || newOpt.rationale || ""
            };
          });
        }
      }
      if (incoming.userChoice) existing.userChoice = incoming.userChoice;
      if (incoming.correctAnswer && !existing.correctAnswer) existing.correctAnswer = incoming.correctAnswer;
      if (typeof incoming.isCorrect === "boolean") {
        existing.isCorrect = incoming.isCorrect;
      } else if (existing.isCorrect === null && existing.userChoice) {
        const inferred = inferIsCorrectFromAnswers(existing.userChoice, existing.correctAnswer, existing.options);
        if (typeof inferred === "boolean") existing.isCorrect = inferred;
      }
      if (incoming.explanation && incoming.explanation.length > (existing.explanation || "").length) {
        existing.explanation = incoming.explanation;
      }
      if (incoming.hint && !existing.hint) existing.hint = incoming.hint;
      existing.updatedAt = Date.now();
      return true;
    }

    if (!qText || qText.length < 4) return false;

    let finalIsCorrect = typeof incoming.isCorrect === "boolean" ? incoming.isCorrect : null;
    if (finalIsCorrect === null && incoming.userChoice) {
      finalIsCorrect = inferIsCorrectFromAnswers(incoming.userChoice, incoming.correctAnswer, incoming.options);
    }

    state.questions.push({
      id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      questionNumber: typeof incoming.questionNumber === "number" ? incoming.questionNumber : null,
      questionType: incoming.questionType || (incoming.options?.length ? "choice" : "fill_or_short"),
      question: qText,
      options: incoming.options || [],
      userChoice: incoming.userChoice || "",
      correctAnswer: incoming.correctAnswer || "",
      isCorrect: finalIsCorrect,
      explanation: incoming.explanation || "",
      hint: incoming.hint || "",
      source: incoming.source || "dom",
      updatedAt: Date.now()
    });

    // 若有题号，保持按题号有序排列
    state.questions.sort((a, b) => {
      if (a.questionNumber && b.questionNumber) return a.questionNumber - b.questionNumber;
      if (a.questionNumber) return -1;
      if (b.questionNumber) return 1;
      return 0;
    });
    return true;
  }

  function queryAllDeep(selector, root = document) {
    const results = [];
    const visit = (node) => {
      if (!node || !node.querySelectorAll) return;
      results.push(...node.querySelectorAll(selector));
      const elements = node.querySelectorAll("*");
      for (const el of elements) {
        if (el.shadowRoot) visit(el.shadowRoot);
      }
    };
    visit(root);
    return results;
  }

  function firstNonEmptyString(...vals) {
    for (const v of vals) {
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return "";
  }

  function extractTextFromParts(parts) {
    if (!Array.isArray(parts)) return "";
    return parts
      .map((p) => {
        if (typeof p === "string") return p;
        if (p && typeof p === "object") {
          if (typeof p.text === "string") return p.text;
          if (typeof p.content === "string") return p.content;
          if (p.blank || p.isBlank || p.type === "blank" || p.answer || p.correctAnswer || p.acceptedAnswers) {
            return " ____ ";
          }
        }
        return "";
      })
      .join("")
      .replace(/\s+/g, " ")
      .trim();
  }

  function extractGenericAnswer(node) {
    const direct = firstNonEmptyString(
      node.correctAnswer,
      node.correct_answer,
      node.answer,
      node.expectedAnswer,
      node.expected_answer,
      node.solution,
      node.modelAnswer,
      node.model_answer,
      node.sampleAnswer,
      node.sample_answer
    );
    if (direct) return direct;

    const listCandidates =
      node.acceptedAnswers ||
      node.accepted_answers ||
      node.correctAnswers ||
      node.correct_answers ||
      node.answers ||
      node.blanks;

    if (Array.isArray(listCandidates) && listCandidates.length > 0) {
      const strs = listCandidates
        .map((item) => {
          if (typeof item === "string" || typeof item === "number") return String(item).trim();
          if (item && typeof item === "object") {
            return (
              firstNonEmptyString(
                item.text,
                item.answer,
                item.correctAnswer,
                item.value,
                Array.isArray(item.acceptedAnswers) ? item.acceptedAnswers.join(" / ") : "",
                Array.isArray(item.answers) ? item.answers.join(" / ") : ""
              ) || ""
            );
          }
          return "";
        })
        .filter(Boolean);
      if (strs.length > 0) return strs.join("；");
    }

    for (const [k, v] of Object.entries(node)) {
      if (v && typeof v === "object" && !Array.isArray(v) && /blank|answer|fill|short|open|free/i.test(k)) {
        const nested = extractGenericAnswer(v);
        if (nested) return nested;
      }
    }
    return "";
  }

  function parseQuestionObject(node, allowLoose = false, questionNumber = null) {
    if (!node || typeof node !== "object" || Array.isArray(node)) return null;

    let qText = firstNonEmptyString(
      node.question,
      node.questionText,
      node.question_text,
      node.prompt,
      node.stem,
      node.text,
      node.title
    );

    if (!qText && Array.isArray(node.questionParts || node.parts || node.segments)) {
      qText = extractTextFromParts(node.questionParts || node.parts || node.segments);
    }

    let innerNode = node;
    if (!qText && allowLoose) {
      for (const val of Object.values(node)) {
        if (val && typeof val === "object" && !Array.isArray(val)) {
          const nestedQ = firstNonEmptyString(val.question, val.questionText, val.prompt, val.stem, val.text);
          if (nestedQ) {
            qText = nestedQ;
            innerNode = val;
            break;
          }
        }
      }
    }

    if (!qText || qText.length < 4) return null;

    const rawOptions =
      innerNode.answerOptions ||
      innerNode.answer_options ||
      innerNode.options ||
      innerNode.choices ||
      (Array.isArray(innerNode.answers) && innerNode.answers.length >= 2 && typeof innerNode.answers[0] === "object"
        ? innerNode.answers
        : null);

    if (Array.isArray(rawOptions) && rawOptions.length >= 2) {
      const correctIdx =
        typeof innerNode.correctAnswerIndex === "number"
          ? innerNode.correctAnswerIndex
          : typeof innerNode.correctIndex === "number"
            ? innerNode.correctIndex
            : -1;

      const normalizedOptions = rawOptions
        .map((opt, idx) => {
          if (typeof opt === "string") {
            return {
              label: String.fromCharCode(65 + idx),
              text: opt.trim(),
              isCorrect: correctIdx === idx ? true : null,
              rationale: ""
            };
          }
          if (opt && typeof opt === "object") {
            const text = opt.text || opt.label || opt.option || opt.value || opt.content || "";
            const isCorrect =
              typeof opt.isCorrect === "boolean"
                ? opt.isCorrect
                : typeof opt.is_correct === "boolean"
                  ? opt.is_correct
                  : typeof opt.correct === "boolean"
                    ? opt.correct
                    : correctIdx === idx
                      ? true
                      : null;
            const rationale = opt.rationale || opt.explanation || opt.feedback || "";
            return {
              label: String.fromCharCode(65 + idx),
              text: String(text).trim(),
              isCorrect,
              rationale: String(rationale).trim()
            };
          }
          return null;
        })
        .filter((o) => o && o.text);

      if (normalizedOptions.length >= 2) {
        const correctOpt = normalizedOptions.find((o) => o.isCorrect === true);
        return {
          questionNumber,
          questionType: "choice",
          question: qText,
          options: normalizedOptions,
          correctAnswer: correctOpt ? `${correctOpt.label}. ${correctOpt.text}` : extractGenericAnswer(innerNode),
          hint: firstNonEmptyString(innerNode.hint, node.hint),
          explanation: firstNonEmptyString(
            innerNode.explanation,
            innerNode.rationale,
            node.explanation,
            node.rationale,
            correctOpt?.rationale
          ),
          source: "app-data"
        };
      }
    }

    const genericAnswer = extractGenericAnswer(innerNode) || extractGenericAnswer(node);
    const explanation = firstNonEmptyString(
      innerNode.explanation,
      innerNode.rationale,
      innerNode.feedback,
      node.explanation,
      node.rationale,
      node.feedback
    );
    const hint = firstNonEmptyString(innerNode.hint, node.hint);

    const hasQuizSignals =
      allowLoose ||
      Boolean(genericAnswer) ||
      Boolean(explanation) ||
      Boolean(hint) ||
      Boolean(innerNode.blanks || node.blanks || innerNode.acceptedAnswers || node.acceptedAnswers);

    if (hasQuizSignals) {
      return {
        questionNumber,
        questionType: innerNode.type || node.type || "fill_or_short",
        question: qText,
        options: [],
        correctAnswer: genericAnswer,
        hint,
        explanation,
        source: "app-data"
      };
    }

    return null;
  }

  function extractQuestionsFromJsonNode(node, results = [], depth = 0) {
    if (depth > 14 || node == null) return results;
    if (typeof node === "string") {
      const trimmed = node.trim();
      if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
        try {
          extractQuestionsFromJsonNode(JSON.parse(trimmed), results, depth + 1);
        } catch {
          // 忽略
        }
      }
      return results;
    }
    if (Array.isArray(node)) {
      const looksLikeQuestionArray =
        node.length >= 2 &&
        node.every((it) => it && typeof it === "object" && !Array.isArray(it)) &&
        node.some((it) => parseQuestionObject(it, false) !== null);

      if (looksLikeQuestionArray) {
        let parsedAny = false;
        node.forEach((item, idx) => {
          const q = parseQuestionObject(item, true, idx + 1);
          if (q) {
            q.quizTotal = node.length;
            results.push(q);
            parsedAny = true;
          }
        });
        if (parsedAny) return results;
      }

      for (const item of node) extractQuestionsFromJsonNode(item, results, depth + 1);
      return results;
    }
    if (typeof node === "object") {
      const single = parseQuestionObject(node, false);
      if (single) {
        results.push(single);
        return results;
      }
      for (const val of Object.values(node)) {
        extractQuestionsFromJsonNode(val, results, depth + 1);
      }
    }
    return results;
  }

  /**
   * 策略 1：扫描 DOM 中的 data-app-data 属性与内联 <script>
   */
  function scanEmbeddedQuizData() {
    const found = [];

    const appDataEls = queryAllDeep("[data-app-data]");
    for (const el of appDataEls) {
      const raw = el.getAttribute("data-app-data");
      if (!raw || raw.length < 40) continue;
      try {
        extractQuestionsFromJsonNode(JSON.parse(raw), found, 0);
      } catch {
        // 忽略
      }
    }

    const scripts = document.querySelectorAll("script:not([src])");
    for (const s of scripts) {
      const text = s.textContent || "";
      if (text.length < 60 || text.length > 3_000_000) continue;
      if (!/answerOptions|answer_options|isCorrect|is_correct|acceptedAnswers/i.test(text)) continue;

      const trimmed = text.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        try {
          extractQuestionsFromJsonNode(JSON.parse(trimmed), found, 0);
          continue;
        } catch {
          // 继续
        }
      }

      const markerIdx = text.search(/"(?:quiz|questions|answerOptions|answer_options)"/);
      if (markerIdx !== -1) {
        let start = -1;
        for (let i = markerIdx; i >= Math.max(0, markerIdx - 500); i -= 1) {
          if (text[i] === "{" || text[i] === "[") {
            start = i;
            break;
          }
        }
        if (start !== -1) {
          const openCh = text[start];
          const closeCh = openCh === "{" ? "}" : "]";
          let depth = 0;
          let inStr = false;
          let escaped = false;
          let end = -1;
          for (let j = start; j < Math.min(text.length, start + 600_000); j += 1) {
            const ch = text[j];
            if (escaped) {
              escaped = false;
              continue;
            }
            if (ch === "\\" && inStr) {
              escaped = true;
              continue;
            }
            if (ch === '"') {
              inStr = !inStr;
              continue;
            }
            if (!inStr) {
              if (ch === openCh) depth += 1;
              else if (ch === closeCh) {
                depth -= 1;
                if (depth === 0) {
                  end = j + 1;
                  break;
                }
              }
            }
          }
          if (end > start) {
            try {
              extractQuestionsFromJsonNode(JSON.parse(text.slice(start, end)), found, 0);
            } catch {
              // 忽略
            }
          }
        }
      }
    }

    return found;
  }

  /**
   * 清理 KaTeX MathML 重复文本及图标字形，获取干净的人类可读文本
   */
  function cleanDomText(el) {
    if (!el) return "";
    const clone = el.cloneNode(true);
    clone
      .querySelectorAll("mat-icon, .material-icons, .material-symbols-outlined, svg, .katex-mathml, annotation")
      .forEach((n) => n.remove());
    // 把输入框的值也保留到题干中（针对填空题）
    clone.querySelectorAll("input, textarea").forEach((inp) => {
      const span = document.createElement("span");
      span.textContent = " ____ ";
      inp.replaceWith(span);
    });
    return normalizeText(clone.textContent);
  }

  function detectProgressBadge(root = document) {
    const els = queryAllDeep("span, div, p", root);
    for (const el of els) {
      if (el.children.length > 0) continue;
      const txt = normalizeText(el.textContent);
      const m = txt.match(/^(\d{1,3})\s*\/\s*(\d{1,3})$/);
      if (m) {
        const current = Number(m[1]);
        const total = Number(m[2]);
        if (current >= 1 && total >= 2 && current <= total) {
          return { questionNumber: current, quizTotal: total, el };
        }
      }
    }
    return null;
  }

  function detectFeedbackVerdict(card) {
    const fullText = cleanDomText(card);
    let isCorrect = null;
    let explanation = "";
    let correctAnswer = "";

    // 提取「正确答案是：...」
    const ansMatch = fullText.match(/(?:正确答案(?:是|为)?|Correct answer(?:\s*is)?)[：:\s]*([^。\n;；]{1,120})/i);
    if (ansMatch) {
      correctAnswer = normalizeText(ansMatch[1]);
    }

    // 精准匹配 NotebookLM 中英文反馈文案
    const feedbackMatch = fullText.match(
      /(?:不太对|回答错误|答错了|不正确|不对|Not quite|Incorrect|Wrong answer|Try again|答对了|回答正确|完全正确|说得对|没错|太棒了|That's right|Right answer|Correct!)[!！:：\s]*([^\n]{0,500})/i
    );

    if (feedbackMatch) {
      const matchedStr = normalizeText(feedbackMatch[0]);
      // 截断底部按钮文案（解释 / 摘要 / 上一个 / 下一个）
      explanation = matchedStr.replace(/\s*(?:解释|摘要|上一个|下一个|Explain|Hint|Previous|Next)\b[\s\S]*$/i, "").trim();

      if (/(?:不太对|回答错误|答错了|不正确|不对|not quite|incorrect|wrong|try again)/i.test(matchedStr)) {
        isCorrect = false;
      } else if (/(?:答对了|回答正确|完全正确|说得对|没错|太棒了|that's right|right answer|correct!)/i.test(matchedStr)) {
        isCorrect = true;
      }
    }

    return { isCorrect, explanation, correctAnswer };
  }

  function detectColorVerdict(el) {
    try {
      const style = window.getComputedStyle(el);
      const colors = [style.borderColor, style.backgroundColor, style.color].filter(Boolean);
      for (const c of colors) {
        const m = c.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/);
        if (!m) continue;
        const r = Number(m[1]);
        const g = Number(m[2]);
        const b = Number(m[3]);
        const a = m[4] !== undefined ? Number(m[4]) : 1;
        if (a < 0.08) continue;
        if (g >= 110 && g - r >= 35 && g - b >= 20) return "correct";
        if (r >= 150 && r - g >= 50 && r - b >= 40) return "wrong";
      }
    } catch {
      // 忽略
    }
    return null;
  }

  function detectOptionState(optEl, rawOptText) {
    const ariaChecked = optEl.getAttribute("aria-checked") === "true";
    const ariaPressed = optEl.getAttribute("aria-pressed") === "true";
    const ariaSelected = optEl.getAttribute("aria-selected") === "true";
    const ariaLabel = (optEl.getAttribute("aria-label") || "").toLowerCase();
    const classStr = String(optEl.className || "").toLowerCase();
    const dataStr = Array.from(optEl.attributes || [])
      .filter((a) => a.name.startsWith("data-"))
      .map((a) => `${a.name}=${a.value}`)
      .join(" ")
      .toLowerCase();

    const iconText = Array.from(optEl.querySelectorAll("mat-icon, .material-icons, .material-symbols-outlined, svg, span"))
      .map((el) => normalizeText(el.textContent).toLowerCase())
      .filter((t) => t.length <= 20)
      .join(" ");

    const combinedMeta = `${ariaLabel} ${classStr} ${dataStr}`;

    let looksRight =
      (combinedMeta.includes("correct") && !combinedMeta.includes("incorrect")) ||
      (combinedMeta.includes("right") && !combinedMeta.includes("copyright")) ||
      combinedMeta.includes("success") ||
      (combinedMeta.includes("正确") && !combinedMeta.includes("不正确")) ||
      /\b(check|check_circle|done|task_alt)\b/.test(iconText) ||
      /[✓✔✅]/.test(rawOptText);

    let looksWrong =
      combinedMeta.includes("incorrect") ||
      combinedMeta.includes("wrong") ||
      combinedMeta.includes("error") ||
      combinedMeta.includes("invalid") ||
      combinedMeta.includes("错误") ||
      combinedMeta.includes("不正确") ||
      combinedMeta.includes("不太对") ||
      /\b(close|cancel|highlight_off|dangerous)\b/.test(iconText) ||
      /[✗✕✖❌]/.test(rawOptText);

    if (!looksRight && !looksWrong) {
      const colorVerdict = detectColorVerdict(optEl);
      if (colorVerdict === "correct") looksRight = true;
      if (colorVerdict === "wrong") looksWrong = true;
    }

    const cleanOpt = stripOptionPrefix(rawOptText).toLowerCase();
    const recentlyClicked =
      Date.now() - lastClickInfo.timestamp < 30_000 &&
      lastClickInfo.text &&
      cleanOpt &&
      (cleanOpt === lastClickInfo.text || cleanOpt.includes(lastClickInfo.text) || lastClickInfo.text.includes(cleanOpt));

    const looksSelected =
      ariaChecked ||
      ariaPressed ||
      ariaSelected ||
      optEl.hasAttribute("data-selected") ||
      combinedMeta.includes("selected") ||
      combinedMeta.includes("chosen") ||
      combinedMeta.includes("active") ||
      looksWrong ||
      recentlyClicked;

    return { looksSelected, looksRight, looksWrong };
  }

  function isNavButtonText(txt) {
    return /^(next|previous|prev|back|hint|show hint|hide hint|submit|finish|done|retry|restart|explain|skip|close|summary|下一题|下一个|上一题|上一个|提示|显示提示|隐藏提示|提交|完成|重做|重新开始|解释|摘要|跳过|关闭|查看结果|优质内容|劣质内容)$/i.test(
      normalizeText(txt)
    );
  }

  function extractQuestionFromOptionGroup(group, optionEls, progress) {
    let card = group.parentElement;
    for (let i = 0; i < 4 && card; i += 1) {
      const textLen = normalizeText(card.textContent).length;
      if (textLen > normalizeText(group.textContent).length + 12) break;
      card = card.parentElement;
    }
    card = card || group.parentElement || document.body;

    let questionText = "";
    const textCandidates = Array.from(
      card.querySelectorAll("h1, h2, h3, h4, p, [role='heading'], [class*='question' i], [class*='prompt' i], div")
    ).filter((el) => {
      if (group.contains(el) || el.contains(group)) return false;
      if (el.closest("button")) return false;
      return el.children.length === 0 || /^(H[1-4]|P)$/.test(el.tagName);
    });

    for (const el of textCandidates) {
      const txt = cleanDomText(el);
      if (
        txt.length >= 8 &&
        txt.length <= 600 &&
        !/^\d+\s*\/\s*\d+$/.test(txt) &&
        !isNavButtonText(txt)
      ) {
        questionText = txt;
        break;
      }
    }
    if (!questionText && !progress?.questionNumber) return null;

    const options = [];
    let userChoice = "";
    let correctAnswer = "";
    let isCorrect = null;

    optionEls.forEach((optEl, idx) => {
      const rawOptText = cleanDomText(optEl);
      if (!rawOptText) return;
      const prefixMatch = rawOptText.match(/^([A-F])[.、)）:\s]+([\s\S]+)$/i);
      const label = prefixMatch ? prefixMatch[1].toUpperCase() : String.fromCharCode(65 + idx);
      const optBody = prefixMatch ? normalizeText(prefixMatch[2]) : rawOptText;

      const { looksSelected, looksRight, looksWrong } = detectOptionState(optEl, rawOptText);

      options.push({
        label,
        text: optBody,
        isCorrect: looksRight ? true : looksWrong ? false : null
      });

      if (looksSelected) {
        userChoice = `${label}. ${optBody}`;
        if (looksRight) isCorrect = true;
        if (looksWrong) isCorrect = false;
      }
      if (looksRight) {
        correctAnswer = `${label}. ${optBody}`;
      }
    });

    const feedback = detectFeedbackVerdict(card);
    if (isCorrect === null && feedback.isCorrect !== null) isCorrect = feedback.isCorrect;
    if (!correctAnswer && feedback.correctAnswer) correctAnswer = feedback.correctAnswer;

    return {
      questionNumber: progress?.questionNumber || null,
      questionType: "choice",
      question: questionText,
      options,
      userChoice,
      correctAnswer,
      isCorrect,
      explanation: feedback.explanation,
      source: "dom"
    };
  }

  /**
   * 策略 4：填空题 / 简答题 DOM 卡片扫描（包含 <input> / <textarea> 以及「不太对 / 答对了」反馈盒）
   */
  function scanFillInBlankCard(progress) {
    const inputs = queryAllDeep('input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]), textarea').filter(
      (el) => !el.closest("#nlm-quiz-bridge-bar")
    );
    if (inputs.length === 0) return null;

    const mainInput = inputs[0];
    const userValues = inputs
      .map((inp) => normalizeText(inp.value || inp.getAttribute("value") || ""))
      .filter(Boolean);
    const userChoice = userValues.join("；");

    // 向上找到包含题干与反馈盒的卡片容器
    let card = mainInput.parentElement;
    for (let i = 0; i < 6 && card && card.parentElement && card.parentElement !== document.body; i += 1) {
      const txt = normalizeText(card.textContent);
      if (/(?:不太对|答对了|正确答案|Not quite|That's right|上一|下一|Previous|Next)/i.test(txt)) {
        break;
      }
      card = card.parentElement;
    }
    card = card || document.body;

    // 提取题干：找包含 mainInput 的段落/容器文本
    let questionContainer = mainInput.parentElement;
    while (
      questionContainer &&
      questionContainer !== card &&
      cleanDomText(questionContainer).length < 12
    ) {
      questionContainer = questionContainer.parentElement;
    }
    const questionText = cleanDomText(questionContainer || card)
      .replace(/系统会在测验结束时对此类问题进行评分[\s\S]*$/i, "")
      .trim();

    const feedback = detectFeedbackVerdict(card);

    if (!questionText && !progress?.questionNumber) return null;

    return {
      questionNumber: progress?.questionNumber || null,
      questionType: "fill_in_blank",
      question: questionText,
      options: [],
      userChoice,
      correctAnswer: feedback.correctAnswer,
      isCorrect: feedback.isCorrect,
      explanation: feedback.explanation,
      source: "dom"
    };
  }

  function scanVisibleQuizCards() {
    const results = [];
    const visitedGroups = new Set();
    const progress = detectProgressBadge(document);

    // 策略 2：标准 ARIA radiogroup / listbox
    const ariaGroups = queryAllDeep('[role="radiogroup"], [role="listbox"]');
    for (const group of ariaGroups) {
      visitedGroups.add(group);
      const optionEls = Array.from(group.querySelectorAll('[role="radio"], [role="option"], button')).filter(
        (el) => !isNavButtonText(cleanDomText(el))
      );
      if (optionEls.length < 2 || optionEls.length > 6) continue;
      const q = extractQuestionFromOptionGroup(group, optionEls, progress);
      if (q) results.push(q);
    }

    // 策略 3：按钮式选项列表
    const candidateButtons = queryAllDeep('button, [role="button"]').filter((el) => {
      if (el.closest("#nlm-quiz-bridge-bar")) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width < 80 || rect.height < 24) return false;
      const txt = cleanDomText(el);
      if (!txt || txt.length < 2 || txt.length > 400 || isNavButtonText(txt)) return false;
      return true;
    });

    const parentMap = new Map();
    for (const btn of candidateButtons) {
      const parent = btn.parentElement;
      if (!parent || visitedGroups.has(parent)) continue;
      if (!parentMap.has(parent)) parentMap.set(parent, []);
      parentMap.get(parent).push(btn);
    }

    for (const [parent, btns] of parentMap.entries()) {
      if (btns.length < 2 || btns.length > 6) continue;
      const hasLetterPrefix = btns.filter((b) => /^[A-F][.、)）:\s]/i.test(cleanDomText(b))).length >= 2;
      const avgLen = btns.reduce((acc, b) => acc + cleanDomText(b).length, 0) / btns.length;
      if (!hasLetterPrefix && (IS_TOP_FRAME || avgLen < 6)) continue;

      const q = extractQuestionFromOptionGroup(parent, btns, progress);
      if (q) results.push(q);
    }

    // 策略 4：填空题 / 简答题卡片（无选项按钮，但有输入框或明确对错反馈）
    if (results.length === 0) {
      const fillCard = scanFillInBlankCard(progress);
      if (fillCard) {
        results.push(fillCard);
      } else if (!IS_TOP_FRAME && progress?.questionNumber) {
        // 兜底：若能读到题号（如 4/26）且页面上有明确反馈（不太对/答对了），直接把判定结果关联到该题号
        const feedback = detectFeedbackVerdict(document.body);
        if (feedback.isCorrect !== null || feedback.explanation) {
          results.push({
            questionNumber: progress.questionNumber,
            question: "",
            userChoice: "",
            correctAnswer: feedback.correctAnswer,
            isCorrect: feedback.isCorrect,
            explanation: feedback.explanation,
            source: "dom"
          });
        }
      }
    }

    return results;
  }

  function relaySubframeQuestions(questions) {
    if (IS_TOP_FRAME || !questions || questions.length === 0) return;
    api.runtime
      .sendMessage({
        type: "FRAME_QUIZ_UPDATE",
        payload: {
          frameUrl: location.href,
          questions
        }
      })
      .catch(() => {});
  }

  function scanQuizDom() {
    if (IS_TOP_FRAME) {
      state.notebookId = getNotebookIdFromUrl();
      state.notebookTitle = getNotebookTitle();
    }

    const embedded = scanEmbeddedQuizData();
    const visible = scanVisibleQuizCards();
    const combined = [...embedded, ...visible];

    if (!IS_TOP_FRAME) {
      if (combined.length > 0) {
        relaySubframeQuestions(combined);
      }
      return combined.length;
    }

    let capturedCount = 0;
    for (const item of combined) {
      if (upsertQuestion(item)) capturedCount += 1;
    }

    if (capturedCount > 0) {
      syncSessionToBackground();
      renderFloatingBar();
    }
    return capturedCount;
  }

  function syncSessionToBackground() {
    if (!IS_TOP_FRAME) return;
    const answered = state.questions.filter((q) => q.userChoice || q.isCorrect !== null);
    const wrong = state.questions.filter((q) => q.isCorrect === false);
    const right = state.questions.filter((q) => q.isCorrect === true);

    api.runtime
      .sendMessage({
        type: "SAVE_QUIZ_SESSION",
        payload: {
          notebookId: state.notebookId,
          notebookTitle: state.notebookTitle,
          notebookUrl: location.href,
          updatedAt: Date.now(),
          stats: {
            total: state.questions.length,
            answered: answered.length,
            correct: right.length,
            wrong: wrong.length
          },
          questions: state.questions
        }
      })
      .catch(() => {});
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.data?.source !== MAIN_SOURCE) return;
    if (event.data.type === "QUIZ_BANK_CAPTURED") {
      const incomingQuestions = (event.data.payload?.questions || []).map((q) => ({
        ...q,
        source: "network"
      }));
      if (incomingQuestions.length === 0) return;

      if (!IS_TOP_FRAME) {
        relaySubframeQuestions(incomingQuestions);
        return;
      }

      state.notebookId = getNotebookIdFromUrl();
      state.notebookTitle = getNotebookTitle();
      let added = 0;
      for (const q of incomingQuestions) {
        if (upsertQuestion(q)) added += 1;
      }
      if (added > 0) {
        syncSessionToBackground();
        renderFloatingBar();
        showToast(`已捕获 ${state.questions.length} 道测验题`);
      }
    }
  });

  let scanTimer = null;
  function scheduleScan(delay = 350) {
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      scanQuizDom();
    }, delay);
  }

  document.addEventListener(
    "click",
    (e) => {
      const btn = e.target?.closest?.('button, [role="button"], [role="radio"], [role="option"]');
      if (btn && !btn.closest("#nlm-quiz-bridge-bar")) {
        const txt = cleanDomText(btn);
        if (txt && !isNavButtonText(txt)) {
          lastClickInfo = {
            text: stripOptionPrefix(txt).toLowerCase(),
            label: (txt.match(/^([A-F])[.、)）:\s]/i)?.[1] || "").toUpperCase(),
            timestamp: Date.now()
          };
        }
      }
      scheduleScan(250);
      setTimeout(() => scanQuizDom(), 750);
    },
    true
  );

  // 监听填空题输入与回车提交
  document.addEventListener("change", () => scheduleScan(200), true);
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Enter") {
        scheduleScan(250);
        setTimeout(() => scanQuizDom(), 800);
      }
    },
    true
  );

  const observer = new MutationObserver(() => {
    if (IS_TOP_FRAME) {
      const newId = getNotebookIdFromUrl();
      if (newId !== state.notebookId) {
        state.notebookId = newId;
        state.notebookTitle = getNotebookTitle();
        state.questions = [];
        renderFloatingBar();
      }
    }
    scheduleScan(350);
  });

  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["aria-checked", "aria-pressed", "aria-selected", "class", "data-app-data"]
  });

  api.runtime.onMessage.addListener((msg) => {
    if (msg.type === "FORCE_SCAN_DOM") {
      const count = scanQuizDom();
      if (!IS_TOP_FRAME) return;
      return new Promise((resolve) => {
        setTimeout(() => {
          resolve({ ok: true, count, total: state.questions.length });
        }, 450);
      });
    }

    if (msg.type === "TOP_MERGE_FRAME_QUESTIONS" && IS_TOP_FRAME) {
      state.notebookId = getNotebookIdFromUrl();
      state.notebookTitle = getNotebookTitle();
      const incoming = msg.payload?.questions || [];
      const prevTotal = state.questions.length;
      const prevWrong = state.questions.filter((q) => q.isCorrect === false).length;
      let changed = 0;
      for (const q of incoming) {
        if (upsertQuestion(q)) changed += 1;
      }
      if (changed > 0) {
        syncSessionToBackground();
        renderFloatingBar();
        const newTotal = state.questions.length;
        const newWrong = state.questions.filter((q) => q.isCorrect === false).length;
        if (newTotal > prevTotal && prevTotal === 0) {
          showToast(`已从测验页面捕获全部 ${newTotal} 道题目`);
        } else if (newWrong > prevWrong) {
          showToast(`已记录错题（当前共 ${newTotal} 题 · ${newWrong} 错）`);
        }
      }
      return Promise.resolve({ ok: true, total: state.questions.length });
    }
  });

  if (!IS_TOP_FRAME) {
    scheduleScan(300);
    setTimeout(() => scanQuizDom(), 1200);
    return;
  }

  let barEl = null;
  let toastEl = null;

  function showToast(text) {
    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.id = "nlm-quiz-bridge-toast";
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = text;
    toastEl.classList.add("show");
    clearTimeout(toastEl.__timer);
    toastEl.__timer = setTimeout(() => toastEl.classList.remove("show"), 2600);
  }

  function renderFloatingBar() {
    if (!document.body) return;
    if (!barEl) {
      barEl = document.createElement("div");
      barEl.id = "nlm-quiz-bridge-bar";
      document.body.appendChild(barEl);
    }

    const total = state.questions.length;
    const wrong = state.questions.filter((q) => q.isCorrect === false).length;

    if (state.collapsed) {
      barEl.className = "collapsed";
      barEl.innerHTML = `<button class="nlm-qb-toggle" title="展开 Gemini 复盘桥接">Quiz→Gemini (${total})</button>`;
      barEl.querySelector(".nlm-qb-toggle").onclick = () => {
        state.collapsed = false;
        renderFloatingBar();
      };
      return;
    }

    barEl.className = "";
    barEl.innerHTML = `
      <div class="nlm-qb-header">
        <span class="nlm-qb-title">Quiz → Gemini</span>
        <span class="nlm-qb-badge">${total} 题 · ${wrong} 错</span>
        <button class="nlm-qb-min" title="收起">−</button>
      </div>
      <div class="nlm-qb-actions">
        <label class="nlm-qb-check">
          <input type="checkbox" id="nlm-qb-only-wrong" ${state.onlyWrong ? "checked" : ""} />
          <span>仅发错题</span>
        </label>
        <button class="nlm-qb-btn secondary" id="nlm-qb-scan">扫描当前页</button>
        <button class="nlm-qb-btn primary" id="nlm-qb-send" ${total === 0 ? "disabled" : ""}>发给 Gemini 复盘</button>
      </div>
    `;

    barEl.querySelector(".nlm-qb-min").onclick = () => {
      state.collapsed = true;
      renderFloatingBar();
    };

    barEl.querySelector("#nlm-qb-only-wrong").onchange = (e) => {
      state.onlyWrong = e.target.checked;
      api.runtime
        .sendMessage({
          type: "SAVE_SETTINGS",
          payload: { onlyWrong: state.onlyWrong }
        })
        .catch(() => {});
    };

    barEl.querySelector("#nlm-qb-scan").onclick = async () => {
      scanQuizDom();
      try {
        await api.runtime.sendMessage({ type: "REQUEST_FULL_TAB_SCAN" });
      } catch {
        // 忽略
      }
      setTimeout(() => {
        const totalNow = state.questions.length;
        const wrongNow = state.questions.filter((q) => q.isCorrect === false).length;
        if (totalNow > 0) {
          showToast(`扫描完成：共 ${totalNow} 题（其中 ${wrongNow} 错）`);
        } else {
          console.info("[NLM-Quiz-Bridge] 扫描未命中，当前页面 iframes:", document.querySelectorAll("iframe").length);
          showToast("未检测到测验数据，请先在 Studio 打开测验");
        }
      }, 500);
    };

    barEl.querySelector("#nlm-qb-send").onclick = async () => {
      syncSessionToBackground();
      try {
        const res = await api.runtime.sendMessage({
          type: "SEND_TO_GEMINI",
          payload: {
            notebookId: state.notebookId,
            onlyWrong: state.onlyWrong
          }
        });
        if (res?.ok) {
          showToast("正在跳转 Gemini 并注入测验附件...");
        } else {
          showToast(res?.error || "发送失败，请重试");
        }
      } catch (err) {
        showToast(err?.message || "发送失败，请重试");
      }
    };
  }

  api.runtime
    .sendMessage({ type: "GET_ALL_SESSIONS" })
    .then((res) => {
      if (res?.ok && res.settings) {
        state.onlyWrong = Boolean(res.settings.onlyWrong);
      }
      renderFloatingBar();
    })
    .catch(() => {
      renderFloatingBar();
    });

  renderFloatingBar();
})();

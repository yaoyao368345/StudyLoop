/**
 * nlm_interceptor.js (MAIN world, document_start, all_frames: true)
 * 非侵入式监听 NotebookLM 主页面及 Studio Quiz iframe (*.usercontent.goog) 的：
 * 1. fetch / XHR 响应（兼容相对路径 /_/.../batchexecute）
 * 2. window postMessage（捕获宿主页面传给 shim.html iframe 的完整题库载荷）
 * 3. HTML/字符串中内嵌的 data-app-data 或 JSON 题库
 * 支持选择题、填空题、简答题等所有题型，并保留题目序号 (questionNumber)。
 */
(() => {
  if (window.__NLM_QUIZ_BRIDGE_INTERCEPTOR_INSTALLED__) return;
  window.__NLM_QUIZ_BRIDGE_INTERCEPTOR_INSTALLED__ = true;

  const MESSAGE_SOURCE = "NLM_QUIZ_BRIDGE_MAIN";

  function stripXssiPrefix(text) {
    if (typeof text !== "string") return "";
    return text.replace(/^\)\]\}'\s*\n?/, "");
  }

  function decodeHtmlEntities(str) {
    if (typeof str !== "string" || !str.includes("&")) return str;
    return str
      .replace(/&quot;/g, '"')
      .replace(/&#34;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  }

  function looksLikeQuizPayload(text) {
    if (!text || text.length < 40 || text.length > 8_000_000) return false;
    const lowered = text.toLowerCase();
    const keywords = [
      "question",
      "answeroptions",
      "answer_options",
      "iscorrect",
      "is_correct",
      "rationale",
      "explanation",
      "quiz",
      "hint",
      "correctanswer",
      "acceptedanswers",
      "blanks"
    ];
    let hitCount = 0;
    for (const kw of keywords) {
      if (lowered.includes(kw)) hitCount += 1;
    }
    return hitCount >= 2;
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

    // 递归查找嵌套在子对象里的 answer / acceptedAnswers（如 fillInTheBlank: { answer: "1.3" }）
    for (const [k, v] of Object.entries(node)) {
      if (v && typeof v === "object" && !Array.isArray(v) && /blank|answer|fill|short|open|free/i.test(k)) {
        const nested = extractGenericAnswer(v);
        if (nested) return nested;
      }
    }
    return "";
  }

  /**
   * 尝试将单个对象解析为测验题（支持选择题 + 填空题 + 简答题）
   * allowLoose=true 表示它位于已知的测验题数组中，放宽对 answerOptions 的要求
   */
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

    // 某些题型把题干包在子对象里，例如 { fillInTheBlank: { question: "...", ... } }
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

    // 情况 1：选择题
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
          )
        };
      }
    }

    // 情况 2：非选择题（填空题 / 简答题 / 判断题等）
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
        explanation
      };
    }

    return null;
  }

  function extractEmbeddedJsonFromText(text, results) {
    if (typeof text !== "string" || !looksLikeQuizPayload(text)) return;

    const attrRegex = /data-app-data=(["'])([\s\S]*?)\1/gi;
    let match;
    while ((match = attrRegex.exec(text)) !== null) {
      const decoded = decodeHtmlEntities(match[2]);
      try {
        const parsed = JSON.parse(decoded);
        extractQuestionsFromAny(parsed, results, 0);
      } catch {
        // 忽略
      }
    }

    const markers = ['"quiz"', '"questions"', '"answerOptions"', '"answer_options"'];
    for (const marker of markers) {
      let idx = text.indexOf(marker);
      let attempts = 0;
      while (idx !== -1 && attempts < 10) {
        attempts += 1;
        let start = -1;
        for (let i = idx; i >= Math.max(0, idx - 600); i -= 1) {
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
          const limit = Math.min(text.length, start + 600_000);
          for (let j = start; j < limit; j += 1) {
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
              const parsed = JSON.parse(text.slice(start, end));
              extractQuestionsFromAny(parsed, results, 0);
            } catch {
              // 忽略
            }
            idx = text.indexOf(marker, end);
            continue;
          }
        }
        idx = text.indexOf(marker, idx + marker.length);
      }
    }
  }

  function extractQuestionsFromAny(node, results = [], depth = 0) {
    if (depth > 16 || node == null) return results;

    if (typeof node === "string") {
      const trimmed = node.trim();
      if (
        (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]"))
      ) {
        try {
          const parsed = JSON.parse(trimmed);
          extractQuestionsFromAny(parsed, results, depth + 1);
          return results;
        } catch {
          // 继续尝试嵌入提取
        }
      }
      if (trimmed.length >= 80 && looksLikeQuizPayload(trimmed)) {
        extractEmbeddedJsonFromText(trimmed, results);
      }
      return results;
    }

    if (Array.isArray(node)) {
      // 检查这是否是一个完整的测验题数组（只要数组里至少有 1 道标准题，则把同数组内的所有题型都按序号解析出来）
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
          } else {
            console.info("[NLM-Quiz-Bridge] 未识别题型字段:", Object.keys(item || {}));
          }
        });
        if (parsedAny) return results;
      }

      for (const item of node) {
        extractQuestionsFromAny(item, results, depth + 1);
      }
      return results;
    }

    if (typeof node === "object") {
      const single = parseQuestionObject(node, false);
      if (single) {
        results.push(single);
        return results;
      }

      for (const val of Object.values(node)) {
        extractQuestionsFromAny(val, results, depth + 1);
      }
    }

    return results;
  }

  function emitQuestions(url, candidates) {
    if (!candidates || candidates.length === 0) return;
    const seen = new Set();
    const deduped = [];
    for (const q of candidates) {
      const k = (q.question || "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 120);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      deduped.push(q);
    }
    if (deduped.length === 0) return;

    window.postMessage(
      {
        source: MESSAGE_SOURCE,
        type: "QUIZ_BANK_CAPTURED",
        payload: {
          url,
          capturedAt: Date.now(),
          questions: deduped
        }
      },
      "*"
    );
  }

  function processResponseText(url, rawText) {
    try {
      if (!looksLikeQuizPayload(rawText)) return;
      const cleaned = stripXssiPrefix(rawText);

      const candidates = [];
      const lines = cleaned.split("\n").filter((l) => {
        const t = l.trim();
        return t.startsWith("[") || t.startsWith("{");
      });
      if (lines.length > 0) {
        for (const line of lines) {
          try {
            const parsed = JSON.parse(line);
            extractQuestionsFromAny(parsed, candidates);
          } catch {
            // 忽略单行解析失败
          }
        }
      }
      if (candidates.length === 0) {
        try {
          const parsed = JSON.parse(cleaned);
          extractQuestionsFromAny(parsed, candidates);
        } catch {
          extractEmbeddedJsonFromText(cleaned, candidates);
        }
      }

      emitQuestions(url, candidates);
    } catch {
      // 静默兜底
    }
  }

  function isCandidateUrl(url) {
    if (!url || typeof url !== "string") return true;
    const lower = url.toLowerCase();
    return (
      lower.includes("notebook") ||
      lower.includes("batchexecute") ||
      lower.includes("usercontent.goog") ||
      lower.includes("quiz") ||
      lower.startsWith("/") ||
      lower.startsWith("./")
    );
  }

  // 1. Hook window.fetch
  const originalFetch = window.fetch;
  if (typeof originalFetch === "function") {
    window.fetch = async function (...args) {
      const response = await originalFetch.apply(this, args);
      try {
        const reqUrl = typeof args[0] === "string" ? args[0] : args[0]?.url || "";
        const contentType = response.headers?.get("content-type") || "";
        if (
          isCandidateUrl(reqUrl) &&
          (contentType === "" ||
            contentType.includes("json") ||
            contentType.includes("text") ||
            contentType.includes("javascript") ||
            contentType.includes("html"))
        ) {
          response
            .clone()
            .text()
            .then((text) => processResponseText(reqUrl, text))
            .catch(() => {});
        }
      } catch {
        // 忽略
      }
      return response;
    };
  }

  // 2. Hook XMLHttpRequest
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__nlmBridgeUrl = typeof url === "string" ? url : "";
    return origOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener("load", function () {
      try {
        if (this.responseType === "" || this.responseType === "text") {
          const url = this.__nlmBridgeUrl || "";
          if (isCandidateUrl(url)) {
            processResponseText(url, this.responseText);
          }
        }
      } catch {
        // 忽略
      }
    });
    return origSend.apply(this, args);
  };

  // 3. 监听跨帧 postMessage
  window.addEventListener(
    "message",
    (event) => {
      try {
        if (!event.data || event.data?.source === MESSAGE_SOURCE) return;
        const candidates = [];
        extractQuestionsFromAny(event.data, candidates, 0);
        if (candidates.length > 0) {
          emitQuestions(`postMessage:${event.origin || "unknown"}`, candidates);
        }
      } catch {
        // 忽略
      }
    },
    true
  );
})();

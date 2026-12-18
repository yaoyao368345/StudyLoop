/* Shared by the MAIN and ISOLATED content scripts. */
(() => {
  if (globalThis.__NLM_QUIZ_PARSER__) return;

  const MAX_TEXT_LENGTH = 8_000_000;
  const MAX_DEPTH = 16;
  const quizKeys = new Set(["quiz", "questions", "quizQuestions", "quiz_questions"]);
  const stemKeys = ["question", "questionText", "question_text", "prompt", "stem"];
  const quizStemKeys = stemKeys.filter((key) => key !== "prompt");
  const partKeys = ["questionParts", "question_parts", "parts", "segments"];
  const optionKeys = ["answerOptions", "answer_options", "options", "choices"];
  const choiceIndexKeys = ["correctAnswerIndex", "correct_answer_index", "correctIndex", "correct_index"];
  const correctKeys = ["correctAnswer", "correct_answer"];
  const acceptedKeys = ["acceptedAnswers", "accepted_answers"];
  const modelKeys = ["expectedAnswer", "expected_answer", "modelAnswer", "model_answer", "sampleAnswer", "sample_answer"];
  const answerKeys = [...correctKeys, ...acceptedKeys, ...modelKeys, "solution", "blanks"];
  const choiceAnswerKeys = [...correctKeys, "correctAnswers", "correct_answers", "answer", ...modelKeys, "solution"];
  const answerValueKeys = [...answerKeys, "answer", "answers", "value", "text", "content"];
  const choiceAnswerValueKeys = [...choiceAnswerKeys, "value", "text", "content"];
  const explanationKeys = ["explanation", "rationale"];
  const numberKeys = ["questionNumber", "question_number"];
  const totalKeys = ["quizTotal", "quiz_total", "totalQuestions", "total_questions"];
  const typeKeys = ["type", "questionType", "question_type"];
  const quizIdKeys = ["quizId", "quiz_id"];
  const questionTypes = new Map([
    ...["shortanswer", "shortanswerquestion", "openended", "openendedquestion", "freeresponse", "freeresponsequestion"]
      .map((name) => [name, "short_answer"]),
    ...["fillintheblank", "fillinblank", "fillintheblanks", "fillinblanks", "fillintheblankquestion", "cloze"]
      .map((name) => [name, "fill_in_blank"]),
    ...["multiplechoice", "multiplechoicequestion", "choice", "choicequestion", "mcq", "singlechoice", "multichoice"]
      .map((name) => [name, "choice"])
  ]);

  function isPlainObject(value) {
    if (value === null || typeof value !== "object") return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === null ||
      (Object.getPrototypeOf(prototype) === null && Object.hasOwn(prototype, "constructor") &&
        typeof prototype.constructor === "function" &&
        Function.prototype.toString.call(prototype.constructor) === Function.prototype.toString.call(Object));
  }

  function normalizeText(value) {
    return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  }

  function makeFuzzyKey(value) {
    return normalizeText(value)
      .replace(/\\(?:text|mathrm|mathbf|left|right|frac|cdot|times|Omega|mu|Delta)\b/g, "")
      .replace(/[\s$_{\\}()（）[\]【】.,，。;；:：?!？！'"“”‘’~—–-]+/g, "")
      .toLowerCase();
  }

  function scalarText(value) {
    return Number.isFinite(value) ? String(value) : normalizeText(value);
  }

  function readText(node, keys, toText = normalizeText) {
    for (const key of keys) {
      const value = toText(node[key]);
      if (value) return value;
    }
    return "";
  }

  function isBlankPart(part) {
    if (typeof part === "string") return /_{2,}|\[blank\]|\{\{blank\}\}/i.test(part);
    return isPlainObject(part) && (Boolean(part.blank || part.isBlank || part.is_blank) ||
      part.type === "blank" || answerKeys.some((key) => Object.hasOwn(part, key)) || Object.hasOwn(part, "answer"));
  }

  function getParts(node) {
    return partKeys.map((key) => node[key]).find((parts) => Array.isArray(parts) && parts.length) ?? [];
  }

  function readStem(node, allowLoose) {
    const stem = readText(node, stemKeys);
    if (stem) return stem;

    const parts = getParts(node);
    if (!parts.some(isBlankPart) && !(allowLoose && (node.questionParts === parts || node.question_parts === parts))) {
      return "";
    }
    return normalizeText(parts.map((part) => {
      if (typeof part === "string") return part;
      if (isBlankPart(part)) return " ____ ";
      return isPlainObject(part) ? readText(part, ["text", "content"]) : "";
    }).join(""));
  }

  function hasExplainedQuestion(node) {
    const questionParts = node.questionParts ?? node.question_parts;
    return Boolean(readText(node, explanationKeys) &&
      (readText(node, quizStemKeys) || readStem({ questionParts }, true)));
  }

  function readAnswer(value, depth = 0, keys = answerValueKeys) {
    if (depth > 5) return "";
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    if (typeof value === "string") return normalizeText(value);
    if (Array.isArray(value)) {
      return value.map((item) => readAnswer(item, depth + 1, keys)).filter(Boolean).join(" / ");
    }
    if (isPlainObject(value)) {
      for (const key of keys) {
        const answer = readAnswer(value[key], depth + 1, keys);
        if (answer) return answer;
      }
    }
    return "";
  }

  function getAnswer(node) {
    for (const key of [...answerKeys, "answer", "correctAnswers", "correct_answers", "answers"]) {
      const answer = readAnswer(node[key]);
      if (answer) return answer;
    }
    return readPartAnswers(node);
  }

  function readChoiceAnswer(node) {
    for (const key of choiceAnswerKeys) {
      const answer = readAnswer(node[key], 0, choiceAnswerValueKeys);
      if (answer) return answer;
    }
    return "";
  }

  function readPartAnswers(node) {
    return getParts(node).filter((part) => isPlainObject(part) && isBlankPart(part))
      .map((part) => readAnswer(part.blank) ||
        [...answerKeys, "answer", "answers"].map((key) => readAnswer(part[key])).find(Boolean))
      .filter(Boolean).join(" / ");
  }

  function readOptions(node, correctIndex) {
    const groups = optionKeys.map((key) => [key, node[key]]);
    if (Array.isArray(node.answers) && node.answers.every(isPlainObject)) groups.push(["answers", node.answers]);
    for (const [key, group] of groups) {
      if (!Array.isArray(group) || group.length < 2) continue;
      const options = [];
      let hasCorrectFlag = false;
      for (const [index, item] of group.entries()) {
        const object = isPlainObject(item) ? item : {};
        const text = scalarText(item) || readText(object, ["text", "label", "option", "value", "content"], scalarText);
        if (!text) continue;

        const flag = [object.isCorrect, object.is_correct, object.correct].find((value) => typeof value === "boolean");
        hasCorrectFlag ||= flag !== undefined;
        options.push({
          label: String.fromCharCode(65 + index),
          text,
          isCorrect: flag ?? (index === correctIndex ? true : null),
          rationale: readText(object, ["rationale", "explanation", "feedback"])
        });
      }
      if (options.length >= 2) {
        const hasChoiceEvidence = key === "answerOptions" || key === "answer_options" || hasCorrectFlag;
        return { options, hasChoiceEvidence };
      }
    }
    return { options: [], hasChoiceEvidence: false };
  }

  function readQuestionType(name) {
    return questionTypes.get(name.toLowerCase().replace(/[^a-z]/g, "")) ?? "";
  }

  function positiveInteger(value) {
    return Number.isSafeInteger(value) && value > 0;
  }

  function hasCompleteQuestionNumbers(questions, quizTotal) {
    if (!quizTotal || questions.length !== quizTotal) return false;
    const numbers = questions.map((question) => question?.questionNumber);
    return new Set(numbers).size === quizTotal &&
      numbers.every((number) => positiveInteger(number) && number <= quizTotal);
  }

  function readPositiveInteger(node, keys) {
    return keys.map((key) => node[key]).find(positiveInteger) ?? null;
  }

  function hasValue(value) {
    if (typeof value === "string") return Boolean(normalizeText(value));
    if (Array.isArray(value)) return value.length > 0;
    if (isPlainObject(value)) return Object.keys(value).length > 0;
    return value != null;
  }

  function mergeQuestionFields(outer, inner) {
    const fields = {
      ...inner,
      ...Object.fromEntries(Object.entries(outer).filter(([, value]) => hasValue(value)))
    };
    fields.question = readText(outer, stemKeys) || readText(inner, stemKeys);
    fields.questionNumber = readPositiveInteger(outer, numberKeys) ?? readPositiveInteger(inner, numberKeys);
    fields.quizTotal = readPositiveInteger(outer, totalKeys) ?? readPositiveInteger(inner, totalKeys);
    fields.explanation = readText(outer, explanationKeys) || readText(inner, explanationKeys);
    return fields;
  }

  function parseQuestionObject(node, allowLoose = false, questionNumber = null) {
    if (!isPlainObject(node)) return null;

    const wrapper = Object.entries(node).find(([key, child]) => readQuestionType(key) && isPlainObject(child));
    const wrapperType = wrapper ? readQuestionType(wrapper[0]) : "";
    let body = wrapper?.[1];
    if (!body && allowLoose && !readStem(node, true)) {
      body = Object.values(node).find((child) => isPlainObject(child) && readStem(child, true));
    }
    const fields = body ? mergeQuestionFields(node, body) : node;
    const question = readStem(fields, allowLoose);
    if (!question) return null;

    const directStem = readText(fields, stemKeys);
    const declaredTypes = typeKeys.map((key) => readQuestionType(normalizeText(fields[key])));
    const declaredAnswerType = declaredTypes.find((type) => type && type !== "choice");
    const answerType = declaredAnswerType || (wrapperType === "choice" ? "" : wrapperType);
    const correctIndex = choiceIndexKeys.map((key) => fields[key])
      .find((index) => Number.isSafeInteger(index) && index >= 0);
    const { options, hasChoiceEvidence } = readOptions(fields, correctIndex);
    const choiceAnswer = readChoiceAnswer(fields);
    const hasChoiceSignal = hasChoiceEvidence || correctIndex !== undefined || choiceAnswer ||
      wrapperType === "choice" || declaredTypes.includes("choice") || normalizeText(fields.rationale);
    const isChoice = !answerType && options.length >= 2 && (allowLoose || (directStem && hasChoiceSignal));

    const hasBlankField = (Array.isArray(fields.blanks) && fields.blanks.length > 0) ||
      (isPlainObject(fields.blanks) && Object.keys(fields.blanks).length > 0) || Boolean(readAnswer(fields.blanks));
    const hasAnswerSignal = answerType || hasBlankField || answerKeys.some((key) => readAnswer(fields[key])) ||
      readPartAnswers(fields);
    if (!isChoice && !allowLoose && !hasAnswerSignal) return null;

    const hasBlank = hasBlankField || getParts(fields).some(isBlankPart) || isBlankPart(question) ||
      acceptedKeys.some((key) => readAnswer(fields[key]));
    const corrects = isChoice ? options.filter((option) => option.isCorrect === true) : [];
    return {
      questionNumber: positiveInteger(questionNumber) ? questionNumber : readPositiveInteger(fields, numberKeys),
      quizTotal: readPositiveInteger(fields, totalKeys),
      questionType: isChoice ? "choice" : answerType || (hasBlank ? "fill_in_blank" : "short_answer"),
      question,
      options: isChoice ? options : [],
      correctAnswer: corrects.length ? corrects.map((option) => option.label + ". " + option.text).join("；") :
        isChoice ? choiceAnswer : getAnswer(fields),
      hint: readText(fields, ["hint"]),
      explanation: readText(fields, explanationKeys) || corrects[0]?.rationale || readText(fields, ["feedback"])
    };
  }

  function parseJson(text) {
    try {
      return JSON.parse(text);
    } catch {
      // Batchexecute framing and embedded text can contain non-JSON fragments.
      return undefined;
    }
  }

  function decodeHtmlEntities(text) {
    const entities = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
    return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
      entity = entity.toLowerCase();
      if (Object.hasOwn(entities, entity)) return entities[entity];
      if (!entity.startsWith("#")) return match;
      const hex = entity[1].toLowerCase() === "x";
      const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    });
  }

  function* embeddedJson(text) {
    if (!/[\[{]|data-app-data/i.test(text)) return;
    const attribute = /\bdata-app-data\s*=\s*(["'])([\s\S]*?)\1/gi;
    const rest = text.replace(attribute, " ");
    for (const match of text.matchAll(attribute)) {
      yield parseJson(decodeHtmlEntities(match[2]));
    }

    // Scan balanced objects/arrays in RPC frames or script text without splitting quoted JSON.
    const stack = [];
    let inString = false;
    let escaped = false;
    for (let index = 0; index < rest.length; index += 1) {
      const char = rest[index];
      if (inString) {
        if (char === '"' && !escaped) inString = false;
        escaped = char === "\\" && !escaped;
      } else if (char === '"' && stack.length) {
        inString = true;
      } else if (char === "[" || char === "{") {
        stack.push(index);
      } else if (stack.length && (char === "]" || char === "}")) {
        const start = stack.pop();
        if ((rest[start] === "[" && char !== "]") || (rest[start] === "{" && char !== "}")) {
          stack.length = 0;
        } else if (stack.length === 0) {
          yield parseJson(rest.slice(start, index + 1));
        }
      }
    }
  }

  function extractEmbeddedJsonFromText(text, results = []) {
    if (typeof text === "string" && text.length <= MAX_TEXT_LENGTH) {
      for (const node of embeddedJson(text)) extractQuestionsFromAny(node, results);
    }
    return results;
  }

  function extractQuizBanksFromAny(data) {
    const active = new WeakSet();
    const banks = [];
    const scattered = new Map();

    function visitArray(value, depth, key, inheritedTotal, bankScope) {
      const namedQuiz = quizKeys.has(key);
      const allObjects = value.filter(isPlainObject).length === value.length;
      if (allObjects) {
        const groups = new Map();
        for (const item of value) {
          const quizId = readText(item, quizIdKeys, scalarText);
          if (!groups.has(quizId)) groups.set(quizId, []);
          groups.get(quizId).push(item);
        }
        const explicitIds = groups.size - Number(groups.has(""));
        if (explicitIds > 1) {
          for (const [quizId, group] of groups) {
            const scope = quizId || bankScope;
            // A total for the mixed array does not describe its individual quizzes.
            visit(group, depth, key, scope === bankScope ? inheritedTotal : null, scope);
          }
          return;
        }
        if (groups.size === 1 && explicitIds === 1) bankScope = groups.keys().next().value;
      }

      const strict = allObjects && (namedQuiz || value.length >= 2)
        ? value.map((item) => parseQuestionObject(item)) : [];
      const strictCount = strict.filter(Boolean).length;
      const isQuizArray = namedQuiz
        ? strictCount >= 1 || (allObjects && value.length > 0 && value.every(hasExplainedQuestion))
        : strictCount >= 2 && strictCount * 2 >= value.length;
      if (!isQuizArray) {
        for (const item of value) visit(item, depth + 1, undefined, inheritedTotal, bankScope);
        return;
      }

      const questions = strict.map((question, index) => question ?? parseQuestionObject(value[index], true));
      const declaredTotal = questions.reduce((total, question) => Math.max(total, question?.quizTotal ?? 0),
        inheritedTotal ?? 0);
      const outOfPosition = questions.some((question, index) =>
        question?.questionNumber != null && question.questionNumber !== index + 1);
      const isPartial = declaredTotal > value.length ||
        (outOfPosition && !hasCompleteQuestionNumbers(questions, value.length));
      const bank = [];
      for (const [index, question] of questions.entries()) {
        if (!question) continue;
        // A partial array has no reliable offset for positions missing from the source.
        if (isPartial) bank.push({ ...question, quizTotal: question.quizTotal ?? (declaredTotal || null) });
        else bank.push({ ...question, questionNumber: question.questionNumber ?? index + 1, quizTotal: value.length });
      }
      banks.push({ questions: bank, scope: typeof bankScope === "string" ? bankScope : null });
    }

    function visit(value, depth, key, inheritedTotal, bankScope, mapPosition = null) {
      if (depth > MAX_DEPTH || value == null) return;
      if (typeof value === "string") {
        if (value.length > MAX_TEXT_LENGTH) return;
        const text = value.trim().replace(/^\)\]\}'\s*/, "");
        if (text.startsWith("{") || text.startsWith("[") || text.startsWith('"')) {
          const parsed = parseJson(text);
          if (parsed !== undefined) {
            visit(parsed, depth + 1, key, inheritedTotal, bankScope, mapPosition);
            return;
          }
        }
        for (const parsed of embeddedJson(text)) visit(parsed, depth + 1, key, inheritedTotal, bankScope, mapPosition);
        return;
      }

      if (!Array.isArray(value) && !isPlainObject(value)) return;
      if (active.has(value)) return;
      active.add(value);

      if (Array.isArray(value)) {
        visitArray(value, depth, key, inheritedTotal, bankScope);
      } else {
        const total = readPositiveInteger(value, totalKeys) ?? inheritedTotal;
        const question = parseQuestionObject(value);
        const quizId = readText(value, quizIdKeys, scalarText);
        if (question) {
          const scope = quizId || bankScope;
          const quizTotal = question.quizTotal ?? total;
          if (!scattered.has(scope)) scattered.set(scope, new Map());
          const groups = scattered.get(scope);
          if (!groups.has(quizTotal)) {
            const bank = { questions: [], scope };
            groups.set(quizTotal, bank);
            banks.push(bank);
          }
          const questionNumber = question.questionNumber ?? mapPosition;
          groups.get(quizTotal).questions.push({ ...question, questionNumber, quizTotal });
        } else {
          const namedQuiz = quizKeys.has(key);
          const containerId = quizId || scalarText(value.id);
          const scope = containerId || (namedQuiz && typeof bankScope !== "string" ? Symbol() : bankScope);
          for (const [childKey, child] of Object.entries(value)) {
            const number = namedQuiz && /^[1-9][0-9]*$/.test(childKey) ? Number(childKey) : null;
            visit(child, depth + 1, childKey, total, scope, positiveInteger(number) ? number : null);
          }
        }
      }

      active.delete(value);
    }

    visit(data, 0, undefined, null, null);
    const seenBanks = new Map();
    const results = [];
    for (const bank of banks) {
      const questions = dedupeQuestions(bank.questions);
      if (!questions.length) continue;
      if (!seenBanks.has(bank.scope)) seenBanks.set(bank.scope, new Set());
      const seenInScope = seenBanks.get(bank.scope);
      // Compare full normalized questions, since the quiz signature samples only three stems.
      const key = JSON.stringify(questions);
      if (seenInScope.has(key)) continue;
      seenInScope.add(key);
      results.push(questions);
    }
    return results;
  }

  function extractQuestionsFromAny(data, results = []) {
    for (const bank of extractQuizBanksFromAny(data)) {
      for (const question of bank) results.push(question);
    }
    return results;
  }

  function looksLikeQuizPayload(value) {
    return extractQuestionsFromAny(value).length > 0;
  }

  function dedupeQuestions(questions) {
    const numbered = new Set();
    const seen = new Set();
    for (const question of questions) {
      if (positiveInteger(question.questionNumber)) numbered.add(normalizeText(question.question).toLowerCase());
    }
    return questions.filter((question) => {
      const stem = normalizeText(question.question).toLowerCase();
      if (!stem || (!positiveInteger(question.questionNumber) && numbered.has(stem))) return false;
      const key = JSON.stringify([question.quizTotal ?? null, question.questionNumber ?? null, stem]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function computeQuizSignature(questions, quizTotal) {
    if (!questions.length) return "";
    const total = quizTotal ?? questions.reduce((count, question) =>
      Math.max(count, question.quizTotal ?? 0, question.questionNumber ?? 0), questions.length);
    const stems = [questions[0], questions[Math.floor(questions.length / 2)], questions.at(-1)]
      .map(({ question }) => normalizeText(question).normalize("NFKC").toLowerCase());
    let hash = 2166136261;
    for (const char of JSON.stringify(stems)) hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
    return total + ":" + (hash >>> 0).toString(16).padStart(8, "0");
  }

  const latexSymbols = {
    sqrt: "√", times: "×", div: "÷", pm: "±", mp: "∓", leq: "≤", le: "≤", geq: "≥", ge: "≥",
    neq: "≠", ne: "≠", approx: "≈", infty: "∞", circ: "°", degree: "°", cdot: "·",
    Omega: "Ω", omega: "ω", mu: "μ", Delta: "Δ", delta: "δ", pi: "π", alpha: "α", beta: "β",
    gamma: "γ", theta: "θ", lambda: "λ", sigma: "σ", Sigma: "Σ", phi: "φ"
  };
  const latexFunctions = /^(?:sin|cos|tan|log|ln)$/;
  const latexFormatting = /^(?:d?frac|tfrac|text|mathrm|mathbf|mathit|mathsf|mathbb|textbf|textit|operatorname|left|right|displaystyle|textstyle|quad|qquad)$/;
  const latexSyntax = /[$]|\\[a-z]+/i;

  function normalizeMath(text) {
    return normalizeText(text).normalize("NFKC").replace(/[−–—]/g, "-")
      .replace(/\\([a-z]+)|\\([,;:! ])/gi, (match, command) => {
        if (!command || latexFormatting.test(command)) return "";
        if (latexFunctions.test(command)) return command;
        return Object.hasOwn(latexSymbols, command) ? latexSymbols[command] : match;
      });
  }

  function canonicalStemKey(text) {
    return normalizeMath(text)
      .replace(/^(?:(?:第\s*\d+\s*题|问题\s*\d+|Question\s+\d+\b)\s*[:.、)-]?\s*|\d+[.、)）:]\s*)/i, "")
      .replace(/[（(]\s*(?:简答题|单选题|多选题|填空题|选择题|判断题|问答题)\s*[)）]/g, "")
      .replace(/_{2,}|\[blank\]|\{\{blank\}\}/gi, "")
      .replace(/(?<!\d)\.|\.(?!\d)/g, "")
      .replace(/[^\p{L}\p{N}\p{M}+\-=.√×÷±∓≤≥≠≈∞°/·%<>]/gu, "")
      .toLowerCase();
  }

  function matchesBlankTemplate(template, candidate) {
    if (!/(?:_{2,}|\[blank\]|\{\{blank\}\})/i.test(template)) return false;
    const parts = template.split(/(?:_{2,}|\[blank\]|\{\{blank\}\})/gi).map(canonicalStemKey).filter(Boolean);
    if (!parts.length) return false;
    const target = canonicalStemKey(candidate);
    if (!target.startsWith(parts[0])) return false;
    let pos = parts[0].length;
    for (let i = 1; i < parts.length; i += 1) {
      const idx = target.indexOf(parts[i], pos);
      if (idx < 0) return false;
      pos = idx + parts[i].length;
    }
    return parts.length === 1 || target.endsWith(parts[parts.length - 1]);
  }

  function choiceOptionKey(text) {
    return normalizeMath(text).replace(/[\s${}_\u200b]/g, "").toLowerCase();
  }

  function sameStem(a, b) {
    const first = canonicalStemKey(a);
    const second = canonicalStemKey(b);
    if (!first || !second) return false;
    if (first === second) return true;
    if (matchesBlankTemplate(b, a) || matchesBlankTemplate(a, b)) return true;
    // Fractions and multiplication can differ in separators between LaTeX and DOM text.
    return latexSyntax.test(a) !== latexSyntax.test(b) &&
      first.replace(/[/·]/g, "") === second.replace(/[/·]/g, "");
  }

  function optionKeyMatches(dom, bank) {
    if (dom.key === bank.key || dom.lead === bank.key) return true;
    if (bank.rationale && dom.key.startsWith(bank.key)) {
      const hint = bank.rationale.slice(0, Math.min(8, bank.rationale.length));
      if (hint && dom.key.slice(bank.key.length).startsWith(hint)) return true;
    }
    return false;
  }

  function cardMatchesQuestion(card, question) {
    if (!question || (card.questionType !== "summary" &&
        (card.questionType === "choice") !== (question.questionType === "choice"))) return false;
    const stemOk = sameStem(card.question, question.question) ||
      (card.questionType === "summary" && /(?:…|\.\.\.)\s*$/.test(card.question) &&
        canonicalStemKey(card.question).length >= 10 &&
        canonicalStemKey(question.question).startsWith(canonicalStemKey(card.question)));
    if (!stemOk) return false;
    if ((card.options?.length ?? 0) < 2 || (question.options?.length ?? 0) < 2) return true;
    const bankOpts = question.options.map((opt) => ({
      key: choiceOptionKey(opt.text), rationale: choiceOptionKey(opt.rationale || "")
    })).filter((opt) => opt.key);
    const domOpts = card.options.map((opt) => ({
      key: choiceOptionKey(opt.text), lead: choiceOptionKey(opt.lead || opt.text)
    })).filter((opt) => opt.key);
    const used = new Set();
    let common = 0;
    for (const bank of bankOpts) {
      const idx = domOpts.findIndex((dom, i) => !used.has(i) && optionKeyMatches(dom, bank));
      if (idx >= 0) { used.add(idx); common += 1; }
    }
    return common >= 2 && common / Math.max(card.options.length, question.options.length) >= 0.6;
  }

  function findQuestion(incoming, questions) {
    if (incoming.questionNumber != null) {
      const match = questions.find((q) => q.questionNumber === incoming.questionNumber);
      if (match) return match;
    }
    // Identical stems can occur at distinct positions in the same bank.
    return questions.find((q) => (q.questionNumber == null || incoming.questionNumber == null) &&
      sameStem(incoming.question, q.question));
  }

  const optionPrefix = /^([A-F])(?:[.、)）:]\s*|\s+)(?=\S)/i;

  function stripOptionPrefix(text) {
    return normalizeText(text).replace(optionPrefix, "");
  }

  function choiceMatches(answer, options) {
    const raw = normalizeText(answer).normalize("NFKC");
    const prefix = raw.match(optionPrefix);
    const text = stripOptionPrefix(raw);
    const key = choiceOptionKey(text);
    if (prefix && key) {
      const labeled = options.find((option) =>
        option.label === prefix[1].toUpperCase() && choiceOptionKey(option.text) === key);
      if (labeled) return labeled;
    }
    const label = raw.match(/^[A-F][.、):]?$/i)?.[0][0].toUpperCase();
    if (label) return options.find((option) => option.label === label);
    const exact = options.filter((option) => normalizeText(option.text) === text);
    if (exact.length === 1) return exact[0];
    const normalized = key ? options.filter((option) => choiceOptionKey(option.text) === key) : [];
    return normalized.length === 1 ? normalized[0] : null;
  }

  function inferChoiceVerdict(userChoice, correctAnswer, options) {
    const selected = choiceMatches(userChoice, options);
    const correct = choiceMatches(correctAnswer, options);
    if (selected && correct) return selected.label === correct.label;
    return null;
  }

  function remapChoiceAnswer(answer, options) {
    if (!answer || !options?.length) return answer;
    const parts = answer.split("；").map((part) => {
      const text = stripOptionPrefix(part);
      const key = choiceOptionKey(text);
      const exact = key ? options.filter((opt) => choiceOptionKey(opt.text) === key) : [];
      return exact.length === 1 ? `${exact[0].label}. ${text}` : part;
    });
    if (parts.length > 1) parts.sort((a, b) => a.localeCompare(b));
    return parts.join("；");
  }

  globalThis.__NLM_QUIZ_PARSER__ = Object.freeze({
    looksLikeQuizPayload,
    extractQuizBanksFromAny,
    extractQuestionsFromAny,
    extractEmbeddedJsonFromText,
    parseQuestionObject,
    hasCompleteQuestionNumbers,
    computeQuizSignature,
    dedupeQuestions,
    normalizeText,
    makeFuzzyKey,
    latexSyntax,
    normalizeMath,
    canonicalStemKey,
    matchesBlankTemplate,
    choiceOptionKey,
    sameStem,
    cardMatchesQuestion,
    findQuestion,
    optionPrefix,
    stripOptionPrefix,
    inferChoiceVerdict,
    remapChoiceAnswer
  });
})();

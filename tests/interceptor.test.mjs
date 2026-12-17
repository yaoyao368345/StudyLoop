import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { test } from "node:test";
import { createVmEnv } from "./helpers/vm_env.mjs";

const RPC_URL = "/_/LabsTailwindUi/data/batchexecute";
const READY = { source: "NLM_QUIZ_BRIDGE_ISOLATED", type: "NLM_BRIDGE_READY" };

function install(t, options) {
  const env = createVmEnv(options);
  t.after(() => env.dispose());
  env.runScript("content/quiz_parser.js");
  env.runScript("content/nlm_interceptor.js");
  return env;
}

function captures(env) {
  return env.messages.filter(({ source, type }) =>
    source === "NLM_QUIZ_BRIDGE_MAIN" && type === "QUIZ_BANK_CAPTURED"
  ).map(({ payload }) => payload);
}

function rpc(...values) {
  const frames = values.map((value) => JSON.stringify([["wrb.fr", "rpc", JSON.stringify(value), null]]));
  return ")]}'\n\n" + frames.map((frame) => frame.length + "\n" + frame).join("\n");
}

function choice(question) {
  return {
    question,
    answerOptions: [
      { text: "甲", isCorrect: false },
      { text: "乙", isCorrect: true, rationale: "乙符合题意。" }
    ],
    hint: "比较条件。"
  };
}

function mixedQuiz() {
  return [
    ...Array.from({ length: 18 }, (_, index) => choice("选择题 " + (index + 1))),
    { question: "填空题 1：电压单位是 ____。", blanks: [{ acceptedAnswers: ["V", "伏特"] }] },
    { question_text: "填空题 2：电流单位是 ____。", accepted_answers: ["A", "安培"] },
    { questionParts: [{ text: "填空题 3：功率单位是" }, { type: "blank" }, "。"], blanks: ["瓦特"] },
    { segments: ["填空题 4：", { isBlank: true, acceptedAnswers: ["欧姆"] }], type: "fill_in_the_blank" },
    { stem: "填空题 5：频率单位是 ____。", correct_answer: "赫兹" },
    { questionText: "简答题 1：说明欧姆定律。", modelAnswer: "电压等于电流乘以电阻。" },
    { prompt: "简答题 2：说明功率。", expectedAnswer: "单位时间内转换的能量。" },
    { stem: "简答题 3：解释串联。", type: "short_answer", sampleAnswer: "元件依次接在同一支路。" }
  ];
}

function assertFullQuiz(payload) {
  assert.equal(payload.quizTotal, 26);
  assert.ok(Number.isFinite(payload.capturedAt));
  assert.match(payload.quizSignature, /^26:[0-9a-f]{8}$/);
  assert.deepEqual(payload.questions.map(({ questionNumber }) => questionNumber),
    Array.from({ length: 26 }, (_, index) => index + 1));
  assert.ok(payload.questions.every(({ quizTotal }) => quizTotal === 26));
  assert.deepEqual(payload.questions.map(({ questionType }) => questionType), [
    ...Array(18).fill("choice"), ...Array(5).fill("fill_in_blank"), ...Array(3).fill("short_answer")
  ]);
  assert.deepEqual(payload.questions[0].options[1],
    { label: "B", text: "乙", isCorrect: true, rationale: "乙符合题意。" });
  assert.equal(payload.questions[0].correctAnswer, "B. 乙");
  assert.equal(payload.questions[0].hint, "比较条件。");
  assert.equal(payload.questions[0].explanation, "乙符合题意。");
  assert.equal(payload.questions[18].correctAnswer, "V / 伏特");
  assert.equal(payload.questions[20].question, "填空题 3：功率单位是 ____ 。");
  assert.equal(payload.questions[21].correctAnswer, "欧姆");
  assert.equal(payload.questions[23].correctAnswer, "电压等于电流乘以电阻。");
  assert.equal(payload.questions[24].correctAnswer, "单位时间内转换的能量。");
}

test("AC-02 ignores NotebookLM homepage RPC data across fetch and XHR", async (t) => {
  const homepage = {
    notebooks: [{ title: "Project", text: "Notebook description", id: "book-1" }],
    sources: [{ title: "Guide", sourceType: "PDF", description: "Imported document" }],
    cards: [{ title: "Tip 1", text: "Read this", hint: "Try a quiz" }, { title: "Tip 2", text: "Review notes", hint: "Open Studio" }],
    metadata: { title: "Sources", description: "PDF and web pages", explanation: "Searchable metadata" },
    filters: [
      { prompt: "排序方式", options: ["名称", "日期"], hint: "选择排序方式" },
      { prompt: "Restrict to", choices: ["All", "Recent"], hint: "Select a filter", explanation: "Filters this list" }
    ],
    anotherCard: { prompt: "Tip", hint: "Open Studio", explanation: "Select a source first" }
  };
  const body = rpc(homepage);
  const env = install(t, { fetch: async () => new Response(body), xhr: () => ({ body }) });
  const parser = env.window.__NLM_QUIZ_PARSER__;
  assert.equal(parser.looksLikeQuizPayload(body), false);
  assert.equal(parser.extractQuestionsFromAny(body).length, 0);

  const response = await env.window.fetch(RPC_URL);
  assert.equal(await response.text(), body);
  const xhr = new env.window.XMLHttpRequest();
  xhr.open("POST", RPC_URL, false);
  xhr.send();
  assert.equal(xhr.responseText, body);
  await flush();
  assert.deepEqual(captures(env), []);
  assert.deepEqual(env.warnings, []);
});

test("AC-03 captures all 26 mixed questions from batchexecute via fetch and relative XHR", async (t) => {
  const bank = { quiz: { questions: mixedQuiz() } };
  const body = rpc({ metadata: "first RPC frame" }, bank);
  const env = install(t, { fetch: async () => new Response(body), xhr: () => ({ body }) });

  const response = await env.window.fetch(RPC_URL);
  assert.equal(await response.text(), body);
  await flush();
  const xhr = new env.window.XMLHttpRequest();
  xhr.open("POST", RPC_URL, false);
  xhr.send();
  const payloads = captures(env);
  assert.equal(payloads.length, 2);
  for (const payload of payloads) {
    assert.equal(payload.url, RPC_URL);
    assertFullQuiz(payload);
  }
  assert.equal(payloads[0].quizSignature, payloads[1].quizSignature);
  xhr.open("POST", RPC_URL, false);
  xhr.send();
  assert.equal(captures(env).length, 3);
  const parser = env.window.__NLM_QUIZ_PARSER__;
  const questions = parser.extractQuestionsFromAny(bank);
  assert.equal(parser.computeQuizSignature(questions), payloads[0].quizSignature);
  questions[13].question = "不同测验的中间题";
  assert.notEqual(parser.computeQuizSignature(questions), payloads[0].quizSignature);
  assert.deepEqual(env.warnings, []);
});

test("captures cross-frame postMessage data-app-data from an opaque-origin frame", async (t) => {
  const parent = {};
  const env = install(t, { url: "about:srcdoc", parent, subframe: true, globals: { origin: "null" } });
  const json = JSON.stringify({ quizQuestions: mixedQuiz() }).replaceAll("&", "&amp;").replaceAll('"', "&QUOT;");
  const html = '<div data-app-data = "' + json + '"></div>';
  assert.equal(env.window.__NLM_QUIZ_PARSER__.extractEmbeddedJsonFromText(html).length, 26);

  env.window.dispatchEvent(new env.window.MessageEvent("message", {
    origin: "null",
    source: parent,
    data: { html }
  }));
  await flush();
  assert.equal(captures(env).length, 1);
  assert.equal(captures(env)[0].url, "postMessage:null");
  assertFullQuiz(captures(env)[0]);
});

test("replays the cached bank only for same-frame READY, including with an opaque origin", async (t) => {
  const body = rpc({ questions: mixedQuiz() });
  const parent = {};
  const env = install(t, { url: "about:srcdoc", subframe: true, parent,
    globals: { origin: "null" }, fetch: async () => new Response(body) });
  const bridgeDeliveries = [];

  env.window.postMessage(READY, "*");
  await flush();
  assert.equal(captures(env).length, 0);
  await env.window.fetch(RPC_URL);
  await flush();
  assert.equal(captures(env).length, 1);
  const [initial] = captures(env);
  assertFullQuiz(initial);

  env.window.addEventListener("message", ({ data, origin }) => {
    if (data.type === "QUIZ_BANK_CAPTURED") bridgeDeliveries.push({ payload: data.payload, origin });
  });
  env.window.dispatchEvent(new env.window.MessageEvent("message", { source: parent, data: READY, origin: "null" }));
  await flush();
  assert.equal(captures(env).length, 1);
  assert.deepEqual(bridgeDeliveries, []);

  env.window.postMessage({ question: "Later individual question", correctAnswer: "42", questionNumber: 3, quizTotal: 26 }, "*");
  await flush();
  assert.equal(captures(env).length, 2);
  assert.equal(bridgeDeliveries.length, 1);

  env.window.postMessage(READY, "*");
  await flush();
  assert.equal(captures(env).length, 3);
  assert.deepEqual(bridgeDeliveries[1], { payload: initial, origin: "null" });
  assert.deepEqual(captures(env)[2], initial);

  env.window.postMessage({ questions: [choice("New bank first question"), choice("New bank second question")] }, "*");
  await flush();
  const replacement = captures(env)[3];
  assert.equal(replacement.quizTotal, 2);
  assert.notEqual(replacement.quizSignature, initial.quizSignature);
  env.window.postMessage(READY, "*");
  await flush();
  assert.equal(captures(env).length, 5);
  assert.deepEqual(bridgeDeliveries[3], { payload: replacement, origin: "null" });
  assert.deepEqual(env.warnings, []);
});

test("only relaxes array parsing with the required strict evidence", (t) => {
  const { window } = install(t);
  const parser = window.__NLM_QUIZ_PARSER__;
  const loose = { wrapper: { questionText: "Question inside a wrapper", explanation: "Explanation" } };
  const card = { title: "A card", text: "Not a question", hint: "Hint" };
  const strong = choice("Strong choice");
  const short = { question: "Strong short answer", type: "free_response", options: ["A", "B"] };
  const options = { prompt: "Options without a correctness signal", options: ["A", "B"] };
  const extract = (value) => structuredClone(parser.extractQuestionsFromAny(value));

  assert.equal(parser.parseQuestionObject(options), null);
  assert.equal(parser.parseQuestionObject({ question: "Explicit answer options", answer_options: ["A", "B"] })
    ?.questionType, "choice");
  assert.equal(parser.parseQuestionObject({ question: "Only hint", hint: "Hint" }), null);
  assert.equal(parser.parseQuestionObject({ questionParts: ["No blank marker"], acceptedAnswers: ["A"] }), null);
  assert.equal(parser.parseQuestionObject(card, true), null);
  assert.deepEqual(extract([strong, loose, card]).map(({ questionNumber }) => questionNumber), [null]);
  assert.deepEqual(extract({ questions: [short, loose, card] }).map(({ questionNumber }) => questionNumber), [1, 2]);
  assert.deepEqual(extract({ questions: [strong, card, loose] }).map(({ questionNumber, quizTotal }) =>
    [questionNumber, quizTotal]), [[1, 3], [3, 3]]);
  assert.deepEqual(extract([short, options]).map(({ questionNumber, questionType }) =>
    [questionNumber, questionType]), [[null, "short_answer"]]);
  assert.deepEqual(extract([strong, short, loose, options]).map(({ questionNumber }) => questionNumber), [1, 2, 3, 4]);
  assert.deepEqual(extract([strong, short, loose, options, card]).map(({ questionNumber }) => questionNumber), [null, null]);
  assert.deepEqual(extract({ questions: [strong, { questionParts: ["Loose parts"] }, "not an object"] })
    .map(({ questionNumber }) => questionNumber), [null]);
});

test("a named short-answer bank uses its strict answer to establish all three positions", async (t) => {
  const env = install(t);
  const questions = [
    { question: "解释功率", modelAnswer: "单位时间内转换的能量。" },
    { question: "解释串联", explanation: "元件在同一支路依次连接。" },
    { question: "解释并联", rationale: "元件连接在同一对节点之间。" }
  ];

  env.window.postMessage({ quiz: { questions } }, "*");
  await flush();

  assert.equal(captures(env).length, 1);
  const [payload] = captures(env);
  assert.equal(payload.quizTotal, 3);
  assert.deepEqual(payload.questions.map(({ questionNumber, quizTotal, questionType }) =>
    [questionNumber, quizTotal, questionType]), [[1, 3, "short_answer"], [2, 3, "short_answer"], [3, 3, "short_answer"]]);
  assert.equal(payload.questions[0].correctAnswer, questions[0].modelAnswer);
  assert.equal(payload.questions[1].explanation, questions[1].explanation);
  assert.equal(payload.questions[2].explanation, questions[2].rationale);
});

test("named arrays accept explained short-answer questions without a model answer", async (t) => {
  const env = install(t);
  const parser = env.window.__NLM_QUIZ_PARSER__;
  const questions = [
    { question: "解释功率", explanation: "单位时间所做的功。" },
    { questionText: "解释串联", rationale: "元件依次接在同一支路。" },
    { question_text: "解释并联", explanation: "各支路连接在同一对节点。" },
    { stem: "解释电压", rationale: "两点之间的电势差。" },
    { questionParts: [{ text: "解释电流" }], explanation: "电荷的定向移动。" }
  ];
  assert.equal(parser.extractQuestionsFromAny({ records: questions }).length, 0);
  assert.equal(parser.extractQuestionsFromAny({ questions: [
    ...questions, { title: "首页提示", text: "排序方式", explanation: "按日期排序" }
  ] }).length, 0);
  assert.equal(parser.extractQuestionsFromAny({ questions: [
    ...questions, { prompt: "排序方式", explanation: "按日期排序" }
  ] }).length, 0);
  for (const key of ["quiz", "questions", "quizQuestions", "quiz_questions"]) {
    const [bank] = parser.extractQuizBanksFromAny({ [key]: questions });
    assert.deepEqual(Array.from(bank ?? [], ({ questionNumber, quizTotal, questionType }) =>
      [questionNumber, quizTotal, questionType]), questions.map((_, index) => [index + 1, 5, "short_answer"]));
  }

  env.window.postMessage({ questions }, "*");
  env.window.postMessage(READY, "*");
  await flush();
  const payloads = captures(env);
  assert.equal(payloads.length, 2);
  assert.deepEqual(payloads[0].questions.map(({ explanation }) => explanation),
    questions.map(({ explanation, rationale }) => explanation ?? rationale));
  assert.deepEqual(payloads[1], payloads[0]);
});

test("partial arrays keep explicit positions and singleton captures cannot displace a complete bank", async (t) => {
  const env = install(t);
  const bank = mixedQuiz();
  env.window.postMessage({ questions: bank }, "*");
  await flush();
  const [initial] = captures(env);
  assertFullQuiz(initial);

  const third = { question: "第三题", options: ["A", "B"], correctIndex: 1, questionNumber: 3, quizTotal: 26 };
  const fourth = { ...choice("第四题"), question_number: 4, quiz_total: 26 };
  env.window.postMessage({ questions: [third] }, "*");
  env.window.postMessage({ questions: [third, fourth] }, "*");
  env.window.postMessage({ questions: [choice("Standalone single question")] }, "*");
  await flush();

  const [, singleton, slice, standalone] = captures(env);
  assert.equal(singleton.quizTotal, 26);
  assert.deepEqual(singleton.questions.map(({ questionNumber, quizTotal }) =>
    [questionNumber, quizTotal]), [[3, 26]]);
  assert.equal(slice.quizTotal, 26);
  assert.deepEqual(slice.questions.map(({ questionNumber, quizTotal }) =>
    [questionNumber, quizTotal]), [[3, 26], [4, 26]]);
  assert.deepEqual(standalone.questions.map(({ questionNumber, quizTotal }) =>
    [questionNumber, quizTotal]), [[1, 1]]);

  env.window.postMessage(READY, "*");
  await flush();
  assert.equal(captures(env).length, 5);
  assert.deepEqual(captures(env).at(-1), initial);
});

test("inherits container totals through objects and JSON strings, preserving slice positions", async (t) => {
  const env = install(t);
  const parser = env.window.__NLM_QUIZ_PARSER__;
  const third = { ...choice("Slice question 3"), questionNumber: 3 };
  const fourth = { ...choice("Slice question 4"), question_number: 4 };
  const slice = [third, fourth];
  const withTotal = { quizTotal: 26, envelope: JSON.stringify({ questions: JSON.stringify(slice) }) };
  const withoutTotal = { questions: slice };
  const positions = (data) => Array.from(parser.extractQuestionsFromAny(data), ({ questionNumber, quizTotal }) =>
    [questionNumber, quizTotal]);

  assert.deepEqual(positions(withTotal), [[3, 26], [4, 26]]);
  assert.deepEqual(positions(withoutTotal), [[3, null], [4, null]]);
  assert.deepEqual(positions({ questions: [{ ...third, questionNumber: 2 }, { ...fourth, question_number: 1 }] }),
    [[2, 2], [1, 2]]);
  assert.deepEqual(positions({ quiz_total: 26, quiz: { totalQuestions: 7, questions: slice } }), [[3, 7], [4, 7]]);
  assert.deepEqual(positions({ total_questions: 26, record: JSON.stringify(third) }), [[3, 26]]);

  env.window.postMessage(withTotal, "*");
  env.window.postMessage(withoutTotal, "*");
  env.window.postMessage(READY, "*");
  await flush();
  assert.deepEqual(captures(env).map(({ quizTotal, questions }) =>
    [quizTotal, questions.map(({ questionNumber }) => questionNumber)]), [[26, [3, 4]], [4, [3, 4]]]);
  assert.match(captures(env)[1].quizSignature, /^4:/);
});

test("publishes each distinct RPC bank separately and replays the latest complete bank", async (t) => {
  const common = choice("Shared first question");
  const two = { questions: [common, choice("Two-question bank")] };
  const three = { questions: [common, choice("Three-question bank"), choice("Third question")] };
  const body = rpc(two, two, three);
  const env = install(t, { xhr: () => ({ body }) });
  const parser = env.window.__NLM_QUIZ_PARSER__;
  assert.deepEqual(Array.from(parser.extractQuizBanksFromAny(body), (bank) => bank.length), [2, 3]);
  assert.equal(parser.extractQuestionsFromAny(body).length, 5);

  const xhr = new env.window.XMLHttpRequest();
  xhr.open("POST", RPC_URL, false);
  xhr.send();
  const payloads = captures(env);
  assert.deepEqual(payloads.map(({ quizTotal, questions }) =>
    [quizTotal, questions.map(({ questionNumber }) => questionNumber)]), [[2, [1, 2]], [3, [1, 2, 3]]]);
  assert.notEqual(payloads[0].quizSignature, payloads[1].quizSignature);

  env.window.postMessage({ source: READY.source, type: "FRAME_UPDATE", payload: two }, "*");
  env.window.postMessage(READY, "*");
  await flush();
  assert.equal(captures(env).length, 3);
  assert.deepEqual(captures(env)[2], payloads[1]);
});

test("groups scattered questions by declared total without mixing them with an array bank", (t) => {
  const { window } = install(t);
  const parser = window.__NLM_QUIZ_PARSER__;
  const data = {
    bank: { questions: [choice("First bank question"), choice("Second bank question")] },
    first: { quizTotal: 8, item: choice("First scattered question") },
    second: { quizTotal: 9, item: choice("Another quiz") },
    third: { total_questions: 8, item: choice("Second scattered question") },
    unknown: choice("Unknown total")
  };
  const banks = structuredClone(parser.extractQuizBanksFromAny(data));
  assert.deepEqual(banks.map((bank) => bank.map(({ quizTotal }) => quizTotal)), [[2, 2], [8, 8], [9], [null]]);
});

test("isolates same-size object maps and scattered questions by quiz scope", async (t) => {
  const env = install(t);
  const parser = env.window.__NLM_QUIZ_PARSER__;
  const map = (name) => ({ 1: choice(name + " first"), 2: choice(name + " second") });
  const first = { quizId: "first", quizTotal: 2, records: [
    { ...choice("First first"), id: "q1", questionNumber: 1 },
    { ...choice("First second"), id: "q2", questionNumber: 2 }
  ].map((question) => JSON.stringify(question)) };
  const second = { quiz_id: "second", quizTotal: 2, questions: map("Second") };
  const third = { id: 0, quizTotal: 2, data: JSON.stringify({ questions: map("Third") }) };
  const fourth = { quizTotal: 2, quiz: { questions: map("Fourth") } };
  const fifth = { quizTotal: 2, quiz: { questions: map("Fifth") } };
  const body = rpc(first, second, third, fourth, fifth);
  const banks = structuredClone(parser.extractQuizBanksFromAny(body));
  assert.deepEqual(banks.map((bank) => bank.map(({ questionNumber, quizTotal, question }) =>
    [questionNumber, quizTotal, question])), ["First", "Second", "Third", "Fourth", "Fifth"].map((name) =>
    [[1, 2, name + " first"], [2, 2, name + " second"]]));
  const distinctIds = rpc(first, { ...first, quizId: "other" }, first);
  assert.deepEqual(Array.from(parser.extractQuizBanksFromAny(distinctIds), (bank) => bank.length), [2, 2]);

  env.window.postMessage(body, "*");
  await flush();
  const payloads = captures(env);
  assert.deepEqual(payloads.map(({ quizTotal, questions }) => [quizTotal, questions[0].question]),
    ["First", "Second", "Third", "Fourth", "Fifth"].map((name) => [2, name + " first"]));
  env.window.postMessage(READY, "*");
  await flush();
  assert.equal(captures(env).length, 6);
  assert.deepEqual(captures(env).at(-1), payloads.at(-1));
});

test("splits interleaved questions in one array by explicit quiz ID before numbering", async (t) => {
  const env = install(t);
  const records = [
    { ...choice("A first"), quizId: "A", questionNumber: 1 },
    { ...choice("B first"), quiz_id: "B" },
    { ...choice("A second"), quiz_id: "A", questionNumber: 2 },
    { ...choice("B second"), quizId: "B" }
  ];
  env.window.postMessage(rpc({ quizTotal: records.length, records }), "*");
  await flush();
  const payloads = captures(env);
  assert.deepEqual(payloads.map(({ quizTotal, questions }) =>
    [quizTotal, questions.map(({ question, questionNumber }) => [question, questionNumber])]),
  [[2, [["A first", 1], ["A second", 2]]], [2, [["B first", 1], ["B second", 2]]]]);
  assert.ok(payloads.every(({ questions }) => questions.every(({ quizTotal }) => quizTotal === 2)));
  env.window.postMessage(READY, "*");
  await flush();
  assert.equal(captures(env).length, 3);
  assert.deepEqual(captures(env).at(-1), payloads[1]);
});

test("replays numbered complete banks out of order and keeps the cache through duplicate positions", async (t) => {
  const env = install(t);
  const parser = env.window.__NLM_QUIZ_PARSER__;
  const questions = [
    { ...choice("Second question"), questionNumber: 2 },
    { ...choice("First question"), questionNumber: 1 }
  ];
  env.window.postMessage({ quizTotal: 2, questions: [...questions, questions[0]] }, "*");
  await flush();
  const [initial] = captures(env);
  assert.equal(initial.quizTotal, 2);
  assert.deepEqual(initial.questions.map(({ questionNumber, quizTotal }) => [questionNumber, quizTotal]), [[2, 2], [1, 2]]);
  assert.deepEqual(Array.from(parser.extractQuestionsFromAny({ questions }), ({ questionNumber, quizTotal }) =>
    [questionNumber, quizTotal]), [[2, 2], [1, 2]]);

  env.window.postMessage({ quizTotal: 2, questions: [
    { ...choice("One"), questionNumber: 1 }, { ...choice("Duplicate position"), questionNumber: 1 }
  ] }, "*");
  await flush();
  env.window.postMessage(READY, "*");
  await flush();
  assert.equal(captures(env).length, 3);
  assert.deepEqual(captures(env).at(-1), initial);
});

test("parses known question wrappers and merges nonempty outer metadata with inner answers", (t) => {
  const { window } = install(t);
  const parser = window.__NLM_QUIZ_PARSER__;
  const cases = [
    [{ shortAnswer: { question: "Inner short question", modelAnswer: "Inner answer" } },
      ["Inner short question", "short_answer", "Inner answer", null, null, "", ""]],
    [{ question: "Outer fill question ____", fillInTheBlank: { question: "Inner fill question", acceptedAnswers: ["V"] } },
      ["Outer fill question ____", "fill_in_blank", "V", null, null, "", ""]],
    [{
      questionText: "Outer short question", question_number: 6, totalQuestions: 12, hint: "Outer hint",
      explanation: "Outer explanation",
      shortAnswer: {
        question: "Inner alternative", questionNumber: 1, quizTotal: 2, modelAnswer: "Model answer",
        explanation: "Inner explanation", hint: "Inner hint", answerOptions: ["A", "B"]
      }
    }, ["Outer short question", "short_answer", "Model answer", 6, 12, "Outer hint", "Outer explanation"]],
    [{ question: " ", hint: "", OPEN_ENDED_QUESTION: { stem: "Inner stem", expectedAnswer: "Inner expected answer",
      hint: "Inner hint", explanation: "Inner explanation" } },
    ["Inner stem", "short_answer", "Inner expected answer", null, null, "Inner hint", "Inner explanation"]],
    [{ multipleChoice: { question: "Inner choice question", choices: ["A", "B"], correctIndex: 1 } },
      ["Inner choice question", "choice", "B. B", null, null, "", ""]]
  ];
  for (const [item, expected] of cases) {
    for (const allowLoose of [false, true]) {
      const { question, questionType, correctAnswer, questionNumber, quizTotal, hint, explanation } =
        parser.parseQuestionObject(item, allowLoose);
      assert.deepEqual([question, questionType, correctAnswer, questionNumber, quizTotal, hint, explanation], expected);
    }
  }
  assert.equal(parser.parseQuestionObject({ metadata: { question: "Generic prompt", hint: "Generic hint" } }), null);
});

test("choice answers use answer fields without treating option arrays as the answer", (t) => {
  const { window } = install(t);
  const parser = window.__NLM_QUIZ_PARSER__;
  const explicitAnswer = { question: "题二", choices: ["a", "b"], answer: "b" };
  const unmarked = { question: "Options only", answers: [{ text: "A" }, { text: "B" }] };
  for (const allowLoose of [false, true]) {
    const question = parser.parseQuestionObject(explicitAnswer, allowLoose);
    assert.equal(question.questionType, "choice");
    assert.equal(question.correctAnswer, "b");
    const short = parser.parseQuestionObject({ ...explicitAnswer, type: "short_answer" }, allowLoose);
    assert.equal(short.questionType, "short_answer");
    assert.equal(short.options.length, 0);
  }
  assert.equal(parser.parseQuestionObject(unmarked), null);
  for (const question of [
    parser.parseQuestionObject(unmarked, true),
    parser.parseQuestionObject({ ...unmarked, rationale: "Quiz rationale" })
  ]) {
    assert.equal(question.questionType, "choice");
    assert.equal(question.options.length, 2);
    assert.equal(question.correctAnswer, "");
  }
});

test("explicit choice types establish strict choice evidence for plain options", (t) => {
  const { window } = install(t);
  const parser = window.__NLM_QUIZ_PARSER__;
  const choices = ["北京", "上海"];
  for (const type of ["multiple_choice", "multiple-choice", "mcq", "choice", "single_choice", "multi_choice"]) {
    const question = parser.parseQuestionObject({ question: "请选择城市", type, choices });
    assert.equal(question?.questionType, "choice", type);
    assert.deepEqual(Array.from(question.options, ({ text }) => text), choices);
    assert.equal(question.correctAnswer, "");
  }
  assert.equal(parser.parseQuestionObject({ multipleChoice: { question: "请选择城市", choices } })?.questionType,
    "choice");
  assert.equal(parser.parseQuestionObject({ question: "请选择城市", choices }), null);
});

test("finite numeric options retain their labels, text and correct answer", (t) => {
  const { window } = install(t);
  const parser = window.__NLM_QUIZ_PARSER__;
  const objectOptions = parser.parseQuestionObject({
    question: "二是多少",
    answerOptions: [{ value: 1, isCorrect: false }, { value: 2, isCorrect: true }]
  });
  assert.deepEqual(Array.from(objectOptions?.options ?? [], ({ text, isCorrect }) => [text, isCorrect]),
    [["1", false], ["2", true]]);
  assert.equal(objectOptions.correctAnswer, "B. 2");
  const numericOptions = parser.parseQuestionObject({
    question: "请选择零", answerOptions: [NaN, -1, 0, Infinity], correctIndex: 2
  });
  assert.deepEqual(Array.from(numericOptions?.options ?? [], ({ label, text }) => [label, text]), [["B", "-1"], ["C", "0"]]);
  assert.equal(numericOptions.correctAnswer, "C. 0");
});

test("parser is idempotent and keeps identical stems at distinct bank positions", (t) => {
  const env = install(t);
  const parser = env.window.__NLM_QUIZ_PARSER__;
  env.runScript("content/quiz_parser.js");
  assert.equal(env.window.__NLM_QUIZ_PARSER__, parser);
  const repeated = choice("Repeated question");
  const questions = parser.extractQuestionsFromAny({ questions: [repeated, repeated] });
  assert.deepEqual(Array.from(parser.dedupeQuestions([...questions, ...questions]), ({ questionNumber }) =>
    questionNumber), [1, 2]);
});

test("fetch inspection errors warn without changing the host response", async (t) => {
  const response = new Response("original response");
  const failure = new Error("failed to read copied response");
  response.clone = () => ({ text: async () => { throw failure; } });
  const env = install(t, { fetch: async () => response });
  assert.equal(await env.window.fetch(RPC_URL), response);
  assert.equal(await response.text(), "original response");
  await flush();
  assert.deepEqual(env.warnings, [["[NLM-Quiz-Bridge]", "Unable to inspect fetch response", failure]]);
});

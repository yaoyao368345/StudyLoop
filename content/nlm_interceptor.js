/* MAIN world, document_start. The parser is loaded first by the manifest. */
(() => {
  if (window.__NLM_QUIZ_BRIDGE_INTERCEPTOR_INSTALLED__) return;
  const parser = globalThis.__NLM_QUIZ_PARSER__;
  if (!parser) {
    console.warn("[NLM-Quiz-Bridge]", "Quiz parser unavailable");
    return;
  }
  window.__NLM_QUIZ_BRIDGE_INTERCEPTOR_INSTALLED__ = true;

  const MAIN_SOURCE = "NLM_QUIZ_BRIDGE_MAIN";
  const ISOLATED_SOURCE = "NLM_QUIZ_BRIDGE_ISOLATED";
  let latestCapturedPayload = null;

  function warn(operation, error) {
    console.warn("[NLM-Quiz-Bridge]", operation, error);
  }

  function postCapture(payload) {
    try {
      window.postMessage({ source: MAIN_SOURCE, type: "QUIZ_BANK_CAPTURED", payload }, "*");
    } catch (error) {
      warn("Unable to post captured quiz", error);
    }
  }

  function capture(url, data) {
    for (const questions of parser.extractQuizBanksFromAny(data)) {
      const quizTotal = questions.reduce((total, question) =>
        Math.max(total, question.quizTotal ?? 0, question.questionNumber ?? 0), questions.length);
      const quizSignature = parser.computeQuizSignature(questions, quizTotal);
      const payload = { url, capturedAt: Date.now(), quizSignature, quizTotal, questions };
      const complete = parser.hasCompleteQuestionNumbers(questions, quizTotal) ||
        (quizTotal === 1 && questions[0].quizTotal === 1 && questions[0].questionNumber === null);
      const replacesMultiQuestionBank = quizTotal === 1 && latestCapturedPayload?.questions.length > 1;
      if (complete && !replacesMultiQuestionBank) latestCapturedPayload = payload;
      postCapture(payload);
    }
  }

  function isCandidateUrl(url) {
    return !url || /notebook|batchexecute|usercontent\.goog|quiz|^(?:\/|\.\/)/i.test(url);
  }

  function installFetchHook() {
    const originalFetch = window.fetch;
    if (typeof originalFetch !== "function") return;

    window.fetch = async function (...args) {
      const response = await originalFetch.apply(this, args);
      try {
        const request = args[0];
        const url = typeof request === "string" ? request : request?.url ?? request?.href ?? "";
        const contentType = response.headers?.get("content-type") || "";
        if (isCandidateUrl(url) && (!contentType || /json|text|javascript|html/i.test(contentType))) {
          response.clone().text()
            .then((data) => capture(url, data))
            .catch((error) => warn("Unable to inspect fetch response", error));
        }
      } catch (error) {
        warn("Unable to read fetch response", error);
      }
      return response;
    };
  }

  function installXhrHook() {
    if (typeof window.XMLHttpRequest !== "function") return;
    const prototype = window.XMLHttpRequest.prototype;
    const originalOpen = prototype.open;
    const originalSend = prototype.send;
    const urls = new WeakMap();

    prototype.open = function (...args) {
      const url = args[1];
      // Store the relative URL too, including /_/.../batchexecute.
      urls.set(this, typeof url === "string" ? url : "");
      return originalOpen.apply(this, args);
    };

    function onLoad() {
      try {
        const url = urls.get(this) || this.responseURL;
        if (!isCandidateUrl(url)) return;
        if (this.responseType === "json") capture(url, this.response);
        else if (this.responseType === "" || this.responseType === "text") {
          capture(url, this.responseText);
        }
      } catch (error) {
        warn("Unable to inspect XHR response", error);
      }
    }

    prototype.send = function (...args) {
      try {
        // EventTarget keeps one registration for this listener on reused requests.
        this.addEventListener("load", onLoad);
      } catch (error) {
        warn("Unable to observe XHR response", error);
      }
      return originalSend.apply(this, args);
    };
  }

  for (const install of [installFetchHook, installXhrHook]) {
    try {
      install();
    } catch (error) {
      warn("Unable to install network interception", error);
    }
  }

  try {
    window.addEventListener("message", (event) => {
      try {
        const data = event.data;
        if (!data || data.source === MAIN_SOURCE) return;
        if (data.source === ISOLATED_SOURCE) {
          if (data.type === "NLM_BRIDGE_READY" && event.source === window && latestCapturedPayload) {
            postCapture(latestCapturedPayload);
          }
          return;
        }
        // Sandboxed frames can have an opaque origin ("null").
        capture("postMessage:" + (event.origin || "unknown"), data);
      } catch (error) {
        warn("Unable to inspect window message", error);
      }
    }, true);
  } catch (error) {
    warn("Unable to observe window messages", error);
  }
})();

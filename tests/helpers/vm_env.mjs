import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, Script, runInContext } from "node:vm";
import {
  Document, Element, Event, EventTarget, getComputedStyle, InputEvent, KeyboardEvent,
  MessageEvent, MouseEvent, MutationObserver, Node, TextNode
} from "./mini_dom.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const copy = (value) => structuredClone(value);

function createStorage(initial = {}) {
  let data = copy(initial);
  return {
    async get(keys = null) {
      if (keys === null) return copy(data);
      const names = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      const defaults = typeof keys === "object" && !Array.isArray(keys) ? keys : {};
      return copy({
        ...defaults,
        ...Object.fromEntries(names.filter((key) => Object.hasOwn(data, key)).map((key) => [key, data[key]]))
      });
    },
    async set(items) { data = { ...data, ...copy(items) }; },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key];
    },
    async clear() { data = {}; }
  };
}

function createMessageEvent() {
  const listeners = new Set();
  return {
    addListener(listener) { listeners.add(listener); },
    removeListener(listener) { listeners.delete(listener); },
    hasListener(listener) { return listeners.has(listener); },
    async dispatch(message, sender = {}) {
      let response;
      let claimed = false;
      for (const listener of [...listeners]) {
        let sent = false;
        let sendResponse;
        const callback = new Promise((resolveResponse) => {
          sendResponse = (value) => { sent = true; resolveResponse(value); };
        });
        const result = listener(copy(message), copy(sender), sendResponse);
        if (!claimed && (sent || result === true || typeof result?.then === "function")) {
          response = sent || result === true ? callback : result;
          claimed = true;
        } else if (typeof result?.then === "function") {
          await result;
        }
      }
      return copy(await response);
    }
  };
}

export function createBrowserMock({
  local, sync, session, runtime = {}, storage = {}, tabs = {}, windows = {}
} = {}) {
  const calls = { runtimeMessages: [], tabQueries: [], tabMessages: [], tabCreates: [],
    tabUpdates: [], tabReloads: [], windowUpdates: [] };
  const unavailable = (method) => {
    throw new Error("No mock response configured for " + method);
  };

  const browser = {
    runtime: {
      onMessage: runtime.onMessage ?? createMessageEvent(),
      async sendMessage(message, ...args) {
        calls.runtimeMessages.push(copy(message));
        return runtime.sendMessage ? runtime.sendMessage(message, ...args) : unavailable("runtime.sendMessage");
      }
    },
    storage: {
      local: storage.local ?? createStorage(local),
      sync: storage.sync ?? createStorage(sync),
      session: storage.session ?? createStorage(session)
    },
    tabs: {
      async query(queryInfo) {
        calls.tabQueries.push(copy(queryInfo));
        return tabs.query ? tabs.query(queryInfo) : unavailable("tabs.query");
      },
      async sendMessage(tabId, message, options) {
        calls.tabMessages.push(copy({ tabId, message, options }));
        return tabs.sendMessage ? tabs.sendMessage(tabId, message, options) : unavailable("tabs.sendMessage");
      },
      async create(properties) {
        calls.tabCreates.push(copy(properties));
        return tabs.create ? tabs.create(properties) : unavailable("tabs.create");
      },
      async update(tabId, properties) {
        calls.tabUpdates.push(copy({ tabId, properties }));
        return tabs.update ? tabs.update(tabId, properties) : unavailable("tabs.update");
      },
      async reload(tabId, properties) {
        calls.tabReloads.push(copy({ tabId, properties }));
        return tabs.reload ? tabs.reload(tabId, properties) : unavailable("tabs.reload");
      }
    },
    windows: {
      async update(windowId, properties) {
        calls.windowUpdates.push(copy({ windowId, properties }));
        return windows.update ? windows.update(windowId, properties) : unavailable("windows.update");
      }
    }
  };
  return { browser, calls };
}

function createXHR(request, location) {
  return class XMLHttpRequest extends EventTarget {
    readyState = 0;
    responseType = "";
    responseText = "";
    response = null;
    responseURL = "";
    status = 0;
    headers = new Headers();
    requestHeaders = new Headers();

    open(method, url, async = true) {
      this.method = method;
      this.url = new URL(url, location.href).href;
      this.async = async;
      this.readyState = 1;
      this.dispatchEvent(new Event("readystatechange"));
    }

    setRequestHeader(name, value) { this.requestHeaders.append(name, value); }
    getResponseHeader(name) { return this.headers.get(name); }

    send(body = null) {
      if (this.readyState !== 1) throw new Error("Call XMLHttpRequest.open before send");
      if (!request) throw new Error("No mock response configured for XMLHttpRequest.send");
      const result = request({ url: this.url, method: this.method, body, headers: this.requestHeaders }, this);
      if (typeof result?.then === "function") {
        if (!this.async) throw new Error("Synchronous XMLHttpRequest requires a synchronous mock");
        result.then((response) => this.respond(response), () => this.fail());
      } else if (this.async) {
        queueMicrotask(() => this.respond(result));
      } else {
        this.respond(result);
      }
    }

    respond({ body = "", status = 200, headers = {}, url = this.url } = {}) {
      this.headers = new Headers(headers);
      this.status = status;
      this.responseURL = url;
      this.responseText = typeof body === "string" ? body : JSON.stringify(body);
      this.response = this.responseType === "json" ? JSON.parse(this.responseText) : this.responseText;
      this.readyState = 4;
      this.dispatchEvent(new Event("readystatechange"));
      this.dispatchEvent(new Event("load"));
      this.dispatchEvent(new Event("loadend"));
    }

    fail() {
      this.status = 0;
      this.readyState = 4;
      this.dispatchEvent(new Event("readystatechange"));
      this.dispatchEvent(new Event("error"));
      this.dispatchEvent(new Event("loadend"));
    }
  };
}

export function createVmEnv({
  html = "",
  document = new Document(html),
  url = "https://notebooklm.google.com/",
  location = new URL(url),
  top,
  subframe = false,
  parent,
  browser: customBrowser,
  browserOptions,
  fetch = async () => { throw new Error("No mock response configured for fetch"); },
  xhr,
  XMLHttpRequest = createXHR(xhr, location),
  globals = {}
} = {}) {
  const { browser, calls } = createBrowserMock(browserOptions);
  const warnings = [];
  const messages = [];
  const timeouts = new Set();
  const intervals = new Set();
  let window;
  class WindowEvents extends EventTarget {
    _eventTarget() { return window; }
  }
  const events = new WindowEvents();
  const context = createContext({
    document, location, fetch, XMLHttpRequest,
    browser: customBrowser === undefined ? browser : customBrowser,
    Node, Element, HTMLElement: Element, Document, Text: TextNode, EventTarget,
    Event, InputEvent, KeyboardEvent, MouseEvent, MessageEvent, MutationObserver, getComputedStyle,
    URL, URLSearchParams, Headers, Request, Response, Blob, File, FormData,
    TextEncoder, TextDecoder, structuredClone, queueMicrotask, atob, btoa,
    navigator: {},
    console: {
      log: (...args) => console.log(...args),
      info: (...args) => console.info(...args),
      error: (...args) => console.error(...args),
      warn: (...args) => warnings.push(args)
    },
    setTimeout(callback, delay, ...args) {
      const timer = setTimeout(() => {
        timeouts.delete(timer);
        callback(...args);
      }, delay);
      timeouts.add(timer);
      return timer;
    },
    clearTimeout(timer) { timeouts.delete(timer); clearTimeout(timer); },
    setInterval(callback, delay, ...args) {
      const timer = setInterval(callback, delay, ...args);
      intervals.add(timer);
      return timer;
    },
    clearInterval(timer) { intervals.delete(timer); clearInterval(timer); },
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
    postMessage(data, targetOrigin = "/") {
      if (typeof targetOrigin === "object") targetOrigin = targetOrigin.targetOrigin ?? "/";
      if (targetOrigin !== "*" && targetOrigin !== "/" &&
          new URL(targetOrigin).origin !== location.origin) return;
      const snapshot = copy(data);
      const origin = location.origin;
      messages.push(copy(snapshot));
      queueMicrotask(() => events.dispatchEvent(new MessageEvent("message", { data: snapshot, origin, source: window })));
    },
    ...globals
  });
  window = runInContext("globalThis", context);
  window.window = window;
  window.self = window;
  window.top = top ?? (subframe ? {} : window);
  window.parent = parent ?? window.top;
  document.defaultView = window;
  document._windowEvents = events;
  document.location = location;

  return {
    window, document, context, browser: window.browser, calls, warnings, messages,
    runScript(path) {
      const filename = resolve(root, path);
      const local = relative(root, filename);
      if (!local || local === ".." || local.startsWith(".." + sep) || isAbsolute(local)) {
        throw new Error("Script must be inside the repository: " + path);
      }
      return new Script(readFileSync(filename, "utf8"), { filename }).runInContext(context);
    },
    run(source) { return runInContext(source, context); },
    dispose() {
      for (const timer of timeouts) clearTimeout(timer);
      for (const timer of intervals) clearInterval(timer);
      timeouts.clear();
      intervals.clear();
    }
  };
}

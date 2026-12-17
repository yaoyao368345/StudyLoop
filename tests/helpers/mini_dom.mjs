export class Event {
  constructor(type, { bubbles = false, cancelable = false, composed = false } = {}) {
    this.type = String(type);
    this.bubbles = bubbles;
    this.cancelable = cancelable;
    this.composed = composed;
    this.defaultPrevented = false;
    this.target = null;
    this.currentTarget = null;
    this.eventPhase = 0;
    this.isTrusted = false;
  }

  preventDefault() {
    if (this.cancelable && !this._passive) this.defaultPrevented = true;
  }

  stopPropagation() {
    this._stopped = true;
  }

  stopImmediatePropagation() {
    this.stopPropagation();
    this._immediate = true;
  }
}

export class InputEvent extends Event {
  constructor(type, options = {}) {
    super(type, options);
    const { data = null, inputType = "", isComposing = false } = options;
    Object.assign(this, { data, inputType, isComposing });
  }
}

export class KeyboardEvent extends Event {
  constructor(type, options = {}) {
    super(type, options);
    const { key = "", code = "", repeat = false, isComposing = false,
      altKey = false, ctrlKey = false, metaKey = false, shiftKey = false } = options;
    Object.assign(this, { key, code, repeat, isComposing, altKey, ctrlKey, metaKey, shiftKey });
  }
}

export class MouseEvent extends Event {
  constructor(type, options = {}) {
    super(type, options);
    const { button = 0, buttons = 0, clientX = 0, clientY = 0,
      altKey = false, ctrlKey = false, metaKey = false, shiftKey = false } = options;
    Object.assign(this, { button, buttons, clientX, clientY, altKey, ctrlKey, metaKey, shiftKey });
  }
}

export class MessageEvent extends Event {
  constructor(type, options = {}) {
    super(type, options);
    const { data = null, origin = "", source = null, lastEventId = "", ports = [] } = options;
    Object.assign(this, { data, origin, source, lastEventId, ports });
  }
}

function captureOption(options) {
  return typeof options === "boolean" ? options : Boolean(options.capture);
}

export class EventTarget {
  #listeners = new Map();

  addEventListener(type, callback, options = {}) {
    if (callback == null) return;
    const capture = captureOption(options ?? {});
    const listeners = this.#listeners.get(type) ?? [];
    if (listeners.some((entry) => entry.callback === callback && entry.capture === capture)) return;
    listeners.push({ callback, capture, once: Boolean(options?.once), passive: Boolean(options?.passive) });
    this.#listeners.set(type, listeners);
  }

  removeEventListener(type, callback, options = {}) {
    const listeners = this.#listeners.get(type);
    const index = listeners?.findIndex((entry) =>
      entry.callback === callback && entry.capture === captureOption(options ?? {})
    );
    if (index >= 0) listeners.splice(index, 1);
  }

  _eventParent() {
    return null;
  }

  _eventTarget() {
    return this;
  }

  #invoke(event, capture, phase) {
    const target = this._eventTarget();
    event.currentTarget = target;
    event.eventPhase = phase;
    const listeners = this.#listeners.get(event.type) ?? [];
    for (const entry of [...listeners]) {
      if (event._immediate) break;
      if (entry.capture !== capture || !listeners.includes(entry)) continue;
      if (entry.once) this.removeEventListener(event.type, entry.callback, capture);
      event._passive = entry.passive;
      try {
        if (typeof entry.callback === "function") entry.callback.call(target, event);
        else entry.callback.handleEvent?.(event);
      } finally {
        event._passive = false;
      }
    }
    const handler = target["on" + event.type];
    if (!capture && !event._immediate && typeof handler === "function") {
      if (handler.call(target, event) === false) event.preventDefault();
    }
  }

  dispatchEvent(event) {
    if (!(event instanceof Event) || event._dispatching || !event.type) {
      throw new TypeError("Expected an initialized event that is not being dispatched");
    }
    event.target = this._eventTarget();
    event._dispatching = true;
    const path = [];
    for (let node = this._eventParent(); node; node = node._eventParent()) path.push(node);
    try {
      for (let i = path.length - 1; i >= 0 && !event._stopped; i--) path[i].#invoke(event, true, 1);
      if (!event._stopped) {
        this.#invoke(event, true, 2);
        this.#invoke(event, false, 2);
      }
      if (event.bubbles) {
        for (const node of path) {
          if (event._stopped) break;
          node.#invoke(event, false, 3);
        }
      }
      return !event.defaultPrevented;
    } finally {
      event.currentTarget = null;
      event.eventPhase = 0;
      event._dispatching = event._stopped = event._immediate = false;
    }
  }
}

export class MutationObserver {
  static #observers = new WeakMap();
  #targets = new Map();
  #records = [];
  #pending = false;

  constructor(callback) {
    this.callback = callback;
  }

  observe(target, options) {
    const normalized = {
      ...options,
      attributes: options.attributes ?? Boolean(options.attributeOldValue || options.attributeFilter),
      characterData: options.characterData ?? Boolean(options.characterDataOldValue)
    };
    if (!normalized.childList && !normalized.attributes && !normalized.characterData) {
      throw new TypeError("MutationObserver requires childList, attributes or characterData");
    }
    const observers = MutationObserver.#observers.get(target) ?? new Set();
    observers.add(this);
    MutationObserver.#observers.set(target, observers);
    this.#targets.set(target, normalized);
  }

  disconnect() {
    for (const target of this.#targets.keys()) MutationObserver.#observers.get(target).delete(this);
    this.#targets.clear();
    this.takeRecords();
  }

  takeRecords() {
    return this.#records.splice(0);
  }

  static record(target, type, details) {
    const matched = new Map();
    for (let node = target; node; node = node.parentNode) {
      for (const observer of this.#observers.get(node) ?? []) {
        const options = observer.#targets.get(node);
        if (!options[type] || (target !== node && !options.subtree)) continue;
        if (type === "attributes" && options.attributeFilter &&
            !options.attributeFilter.includes(details.attributeName)) continue;
        matched.set(observer, Boolean(matched.get(observer) || options[type + "OldValue"]));
      }
    }
    for (const [observer, includeOldValue] of matched) {
      observer.#records.push({
        type, target, addedNodes: [], removedNodes: [], attributeName: null,
        ...details, oldValue: includeOldValue ? details.oldValue : null
      });
      if (observer.#pending) continue;
      observer.#pending = true;
      queueMicrotask(() => {
        observer.#pending = false;
        const records = observer.takeRecords();
        if (records.length) observer.callback(records, observer);
      });
    }
  }
}

class Node extends EventTarget {
  static ELEMENT_NODE = 1;
  static TEXT_NODE = 3;
  static DOCUMENT_NODE = 9;

  constructor(nodeType, ownerDocument = null) {
    super();
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
  }

  _eventParent() {
    return this.parentNode;
  }

  get parentElement() { return this.parentNode instanceof Element ? this.parentNode : null; }
  get children() { return this.childNodes.filter((node) => node instanceof Element); }
  get firstElementChild() { return this.children[0] ?? null; }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes.at(-1) ?? null; }
  get isConnected() { return Boolean(this.ownerDocument?.contains(this) || this instanceof Document); }

  get textContent() { return this.childNodes.map((node) => node.textContent).join(""); }
  set textContent(value) {
    const text = String(value ?? "");
    this.replaceChildren(...(text ? [text] : []));
  }

  contains(node) {
    for (let current = node; current; current = current.parentNode) {
      if (current === this) return true;
    }
    return false;
  }

  _adopt(document) {
    this.ownerDocument = document;
    for (const child of this.childNodes) child._adopt(document);
  }

  _replace(index, count, ...items) {
    if (this instanceof TextNode) throw new TypeError("Text nodes cannot have children");
    const document = this instanceof Document ? this : this.ownerDocument;
    const nodes = items.map((item) => item instanceof Node ? item : new TextNode(String(item), document));
    if (nodes.some((node) => node instanceof Document || node.contains(this))) {
      throw new TypeError("Invalid child node");
    }
    const removedNodes = this.childNodes.splice(index, count);
    for (const node of removedNodes) node.parentNode = null;
    const addedNodes = [...new Set(nodes.reverse())].reverse();
    for (const node of addedNodes) {
      if (node.parentNode === this && this.childNodes.indexOf(node) < index) index--;
      node.remove();
      node.parentNode = this;
      node._adopt(document);
    }
    this.childNodes.splice(index, 0, ...addedNodes);
    if (removedNodes.length || addedNodes.length) {
      MutationObserver.record(this, "childList", { addedNodes, removedNodes });
    }
  }

  appendChild(node) { this.append(node); return node; }
  append(...nodes) { this._replace(this.childNodes.length, 0, ...nodes); }
  prepend(...nodes) { this._replace(0, 0, ...nodes); }
  replaceChildren(...nodes) { this._replace(0, this.childNodes.length, ...nodes); }

  insertBefore(node, reference) {
    const index = reference === null ? this.childNodes.length : this.childNodes.indexOf(reference);
    if (index < 0) throw new TypeError("Reference is not a child");
    this._replace(index, 0, node);
    return node;
  }

  removeChild(node) {
    if (node.parentNode !== this) throw new TypeError("Node is not a child");
    node.remove();
    return node;
  }

  remove() {
    const parent = this.parentNode;
    if (parent) parent._replace(parent.childNodes.indexOf(this), 1);
  }

  replaceWith(...nodes) {
    const parent = this.parentNode;
    if (parent) parent._replace(parent.childNodes.indexOf(this), 1, ...nodes);
  }

  querySelectorAll(selector) {
    const matches = compileSelector(selector);
    const found = [];
    function walk(parent) {
      for (const child of parent.children) {
        if (matches(child)) found.push(child);
        walk(child);
      }
    }
    walk(this);
    return found;
  }

  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}

export { Node };

export class TextNode extends Node {
  #text;

  constructor(text = "", ownerDocument = null) {
    super(Node.TEXT_NODE, ownerDocument);
    this.#text = String(text);
  }

  get nodeName() { return "#text"; }
  get textContent() { return this.#text; }
  set textContent(value) {
    const oldValue = this.#text;
    this.#text = String(value ?? "");
    MutationObserver.record(this, "characterData", { oldValue });
  }

  get data() { return this.textContent; }
  set data(value) { this.textContent = value; }
  get nodeValue() { return this.textContent; }
  set nodeValue(value) { this.textContent = value; }
  cloneNode() { return new TextNode(this.#text, this.ownerDocument); }
}

function compileSelector(selector) {
  let rest = String(selector).trim();
  const fail = () => { throw new SyntaxError("Unsupported selector: " + selector); };
  const consume = (pattern) => {
    const match = pattern.exec(rest);
    if (match) rest = rest.slice(match[0].length);
    return match;
  };

  function compound() {
    const checks = [];
    const tag = consume(/^(\*|[\w-]+)/)?.[0];
    if (tag && tag !== "*") checks.push((element) => element.localName === tag.toLowerCase());
    while (rest) {
      const name = consume(/^([#.])([\w-]+)/);
      if (name) {
        checks.push(name[1] === "#" ? (element) => element.id === name[2]
          : (element) => element.classList.contains(name[2]));
        continue;
      }
      const attribute = consume(/^\[\s*([\w:-]+)\s*(?:(\*=|=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+))\s*([is])?\s*)?\]/i);
      if (attribute) {
        const [, key, operator, quoted, singleQuoted, unquoted, flag] = attribute;
        const value = quoted ?? singleQuoted ?? unquoted;
        checks.push((element) => {
          const actual = element.getAttribute(key);
          if (actual === null) return false;
          if (!operator) return true;
          const insensitive = flag?.toLowerCase() === "i";
          const left = insensitive ? actual.toLowerCase() : actual;
          const right = insensitive ? value.toLowerCase() : value;
          return operator === "=" ? left === right : right !== "" && left.includes(right);
        });
        continue;
      }
      if (consume(/^:checked(?![\w-])/)) {
        checks.push((element) => element.localName === "input" && element.checked);
        continue;
      }
      if (!consume(/^:not\(\s*/)) break;
      const negated = list();
      if (!consume(/^\)/)) fail();
      checks.push((element) => !negated(element));
    }
    if (!tag && !checks.length) fail();
    return (element) => checks.every((check) => check(element));
  }

  function chain() {
    const parts = [compound()];
    const combinators = [];
    while (rest) {
      const space = consume(/^\s+/);
      if (!rest || /^[,)]/.test(rest)) break;
      const direct = consume(/^>\s*/);
      if (!direct && !space) fail();
      combinators.push(Boolean(direct));
      parts.push(compound());
    }

    function match(element, index) {
      if (!element || !parts[index](element)) return false;
      if (index === 0) return true;
      if (combinators[index - 1]) return match(element.parentElement, index - 1);
      for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        if (match(parent, index - 1)) return true;
      }
      return false;
    }
    return (element) => match(element, parts.length - 1);
  }

  function list() {
    const alternatives = [chain()];
    while (consume(/^,\s*/)) alternatives.push(chain());
    return (element) => alternatives.some((match) => match(element));
  }

  const matches = list();
  if (rest) fail();
  return matches;
}

const cssName = (name) => name.startsWith("--") ? name :
  name.replace(/[A-Z]/g, (letter) => "-" + letter.toLowerCase());

function styleProperties(element) {
  return new Map((element.getAttribute("style") ?? "").split(";").flatMap((rule) => {
    const colon = rule.indexOf(":");
    return colon < 0 ? [] : [[rule.slice(0, colon).trim(), rule.slice(colon + 1).trim()]];
  }));
}

function inlineStyle(element) {
  const getPropertyValue = (name) => styleProperties(element).get(name) ?? "";
  const setProperty = (name, value) => {
    const properties = styleProperties(element);
    if (value === "") properties.delete(name);
    else properties.set(name, String(value));
    element.setAttribute("style", [...properties].map(([key, entry]) => key + ": " + entry).join("; "));
  };
  return new Proxy({ getPropertyValue, setProperty }, {
    get(target, key) {
      if (key in target || typeof key !== "string") return target[key];
      if (key === "cssText") return element.getAttribute("style") ?? "";
      return getPropertyValue(cssName(key));
    },
    set(_target, key, value) {
      if (key === "cssText") element.setAttribute("style", value);
      else setProperty(cssName(key), value);
      return true;
    }
  });
}

export function getComputedStyle(element) {
  const defaults = { display: element.hidden ? "none" : "block", visibility: "visible", opacity: "1" };
  return new Proxy({}, {
    get(_target, key) {
      const read = (name) => element.style.getPropertyValue(cssName(name)) || defaults[name] || "";
      if (key === "getPropertyValue") return read;
      return typeof key === "string" ? read(key) : undefined;
    }
  });
}

export class Element extends Node {
  #attributes = new Map();
  #value;
  #checked;
  #rect = { x: 0, y: 0, width: 100, height: 20 };

  constructor(tagName, ownerDocument = null) {
    super(Node.ELEMENT_NODE, ownerDocument);
    this.localName = String(tagName).toLowerCase();
    this.tagName = this.localName.toUpperCase();
    this.style = inlineStyle(this);
    const tokens = () => this.className.split(/\s+/).filter(Boolean);
    this.classList = {
      contains: (name) => tokens().includes(name),
      add: (...names) => { this.className = [...new Set([...tokens(), ...names])].join(" "); },
      remove: (...names) => { this.className = tokens().filter((name) => !names.includes(name)).join(" "); },
      toggle: (name, force = !tokens().includes(name)) => {
        if (force) this.classList.add(name);
        else this.classList.remove(name);
        return Boolean(force);
      }
    };
  }

  get nodeName() { return this.tagName; }
  get attributes() { return Array.from(this.#attributes, ([name, value]) => ({ name, value })); }
  getAttribute(name) { return this.#attributes.get(String(name).toLowerCase()) ?? null; }
  hasAttribute(name) { return this.getAttribute(name) !== null; }

  setAttribute(name, value) {
    const key = String(name).toLowerCase();
    const oldValue = this.getAttribute(key);
    this.#attributes.set(key, String(value));
    MutationObserver.record(this, "attributes", { attributeName: key, oldValue });
  }

  removeAttribute(name) {
    const key = String(name).toLowerCase();
    const oldValue = this.getAttribute(key);
    if (this.#attributes.delete(key)) {
      MutationObserver.record(this, "attributes", { attributeName: key, oldValue });
    }
  }

  get id() { return this.getAttribute("id") ?? ""; }
  set id(value) { this.setAttribute("id", value); }
  get className() { return this.getAttribute("class") ?? ""; }
  set className(value) { this.setAttribute("class", value); }
  get title() { return this.getAttribute("title") ?? ""; }
  set title(value) { this.setAttribute("title", value); }
  get value() {
    return this.#value ?? (this.localName === "textarea" ? this.textContent : this.getAttribute("value") ?? "");
  }
  set value(value) { this.#value = String(value ?? ""); }
  get checked() { return this.#checked ?? this.hasAttribute("checked"); }
  set checked(value) { this.#checked = Boolean(value); }
  get disabled() { return this.hasAttribute("disabled"); }
  set disabled(value) { this._reflectBoolean("disabled", value); }
  get hidden() { return this.hasAttribute("hidden"); }
  set hidden(value) { this._reflectBoolean("hidden", value); }
  get isContentEditable() {
    const value = this.getAttribute("contenteditable")?.toLowerCase();
    if (value === "false") return false;
    if (["", "true", "plaintext-only"].includes(value)) return true;
    return this.parentElement?.isContentEditable ?? false;
  }

  _reflectBoolean(name, enabled) {
    if (enabled) this.setAttribute(name, "");
    else this.removeAttribute(name);
  }

  get innerText() { return this.textContent; }
  set innerText(value) { this.textContent = value; }
  get innerHTML() { return this.childNodes.map(serialize).join(""); }
  set innerHTML(html) { this.replaceChildren(...parseHTML(String(html ?? ""), this.ownerDocument)); }
  get outerHTML() { return serialize(this); }

  matches(selector) { return compileSelector(selector)(this); }
  closest(selector) {
    const match = compileSelector(selector);
    for (let node = this; node; node = node.parentElement) {
      if (match(node)) return node;
    }
    return null;
  }

  cloneNode(deep = false) {
    const copy = new Element(this.localName, this.ownerDocument);
    copy.#attributes = new Map(this.#attributes);
    copy.#checked = this.#checked;
    copy.#value = this.#value;
    if (deep) copy.append(...this.childNodes.map((node) => node.cloneNode(true)));
    return copy;
  }

  click() {
    if (this.disabled) return;
    const type = this.getAttribute("type")?.toLowerCase();
    const checkbox = this.localName === "input" && type === "checkbox";
    const radio = this.localName === "input" && type === "radio";
    const checked = this.checked;
    const name = this.getAttribute("name");
    const group = radio && name
      ? (this.closest("form") ?? this.ownerDocument)?.querySelectorAll('input[type="radio" i]') ?? []
      : [];
    const previous = group.find((element) =>
      element !== this && element.getAttribute("name") === name &&
      element.closest("form") === this.closest("form") && element.checked
    );
    if (checkbox) this.checked = !checked;
    if (radio) {
      if (previous) previous.checked = false;
      this.checked = true;
    }
    const accepted = this.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    if (!accepted) {
      if (checkbox || radio) this.checked = checked;
      if (previous) previous.checked = true;
    } else if (this.checked !== checked) {
      this.dispatchEvent(new Event("input", { bubbles: true }));
      this.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }

  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }

  setBoundingClientRect({ x = 0, y = 0, width = 0, height = 0 }) {
    this.#rect = { x, y, width, height };
  }

  getBoundingClientRect() {
    let { x, y, width, height } = this.#rect;
    for (let node = this; node; node = node.parentElement) {
      if (getComputedStyle(node).display === "none") {
        x = y = width = height = 0;
        break;
      }
    }
    return { x, y, width, height, left: x, top: y, right: x + width, bottom: y + height };
  }
}

const voidTags = new Set("area base br col embed hr img input link meta param source track wbr".split(" "));
const rawTags = new Set(["script", "style", "textarea", "title"]);
const entities = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };

function decode(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name) => {
    if (!name.startsWith("#")) return Object.hasOwn(entities, name) ? entities[name] : match;
    const hex = name[1].toLowerCase() === "x";
    const code = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
      ? String.fromCodePoint(code) : "\ufffd";
  });
}

function escape(text) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function serialize(node) {
  if (node instanceof TextNode) return escape(node.data);
  const attrs = node.attributes.map(({ name, value }) =>
    " " + name + '="' + escape(value).replaceAll('"', "&quot;") + '"'
  ).join("");
  const open = "<" + node.localName + attrs + ">";
  return voidTags.has(node.localName) ? open : open + node.innerHTML + "</" + node.localName + ">";
}

function parseHTML(html, document) {
  const root = new Node(11, document);
  const stack = [root];
  const token = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([a-z][\w:-]*)\s*>|<([a-z][\w:-]*)((?:[^"'<>]|"[^"]*"|'[^']*')*)>|[^<]+|</giy;
  let match;
  while ((match = token.exec(html))) {
    const [, close, open, rawAttributes] = match;
    const parent = stack.at(-1);
    if (close) {
      const index = stack.findLastIndex((node) => node.localName === close.toLowerCase());
      if (index > 0) stack.length = index;
    } else if (open) {
      const element = new Element(open, document);
      const attributes = /([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+)))?/g;
      for (const [, name, quoted, singleQuoted, unquoted] of rawAttributes.matchAll(attributes)) {
        if (!element.hasAttribute(name)) {
          element.setAttribute(name, decode(quoted ?? singleQuoted ?? unquoted ?? ""));
        }
      }
      parent.append(element);
      if (rawTags.has(element.localName)) {
        const endTag = new RegExp("</" + element.localName + "\\s*>", "gi");
        endTag.lastIndex = token.lastIndex;
        const end = endTag.exec(html);
        const text = html.slice(token.lastIndex, end?.index ?? html.length);
        const raw = ["script", "style"].includes(element.localName);
        if (text) element.append(raw ? text : decode(text));
        token.lastIndex = end ? endTag.lastIndex : html.length;
      } else if (!voidTags.has(element.localName) && !rawAttributes.endsWith("/")) {
        stack.push(element);
      }
    } else if (!/^<!/i.test(match[0])) {
      parent.append(decode(match[0]));
    }
  }
  return [...root.childNodes];
}

export class Document extends Node {
  constructor(html = "") {
    super(Node.DOCUMENT_NODE);
    this.readyState = "complete";
    const nodes = parseHTML(html, this);
    this.documentElement = nodes.find((node) => node.localName === "html") ?? this.createElement("html");
    const parts = this.documentElement.childNodes.length ? [...this.documentElement.childNodes] : nodes;
    this.head = parts.find((node) => node.localName === "head") ?? this.createElement("head");
    this.body = parts.find((node) => node.localName === "body") ?? this.createElement("body");
    this.documentElement.replaceChildren(this.head, this.body);
    if (!parts.includes(this.body)) {
      this.body.append(...parts.filter((node) =>
        node !== this.head && node !== this.documentElement && node !== this.body
      ));
    }
    this.append(this.documentElement);
    this.activeElement = this.body;
    this.defaultView = null;
  }

  _eventParent() { return this._windowEvents ?? this.defaultView; }
  get nodeName() { return "#document"; }
  get title() { return this.head.querySelector("title")?.textContent ?? ""; }
  set title(value) {
    const title = this.head.querySelector("title") ?? this.head.appendChild(this.createElement("title"));
    title.textContent = value;
  }

  createElement(tagName) { return new Element(tagName, this); }
  createTextNode(value) { return new TextNode(value, this); }
  getElementById(id) { return this.querySelectorAll("[id]").find((element) => element.id === id) ?? null; }
  cloneNode(deep = false) { return new Document(deep ? this.documentElement.outerHTML : ""); }
}

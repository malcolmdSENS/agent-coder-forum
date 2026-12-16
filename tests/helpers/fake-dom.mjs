// Just enough of a browser to run the owner UI's modules in Node: elements that keep their children, attributes,
// classes and listeners; text nodes; localStorage, history, location, EventSource and fetch. It checks that the
// views run (no ReferenceError, no TypeError) and draw what they should, not how they look.

class FakeNode {
  constructor() {
    this.parent = null;
  }

  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }

  replaceWith(node) {
    const parent = this.parent;
    if (!parent) return;
    node.remove();
    parent.children[parent.children.indexOf(this)] = node;
    node.parent = parent;
    this.parent = null;
  }
}

class FakeText extends FakeNode {
  constructor(text) {
    super();
    this.textContent = text;
  }
}

// The ids of the elements made since installFakeDom, for document.getElementById.
let ids = null;

class FakeElement extends FakeNode {
  constructor(tag) {
    super();
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.attributes = {};
    this.listeners = {};
    this.dataset = {};
    this.style = {};
    this.className = '';
    this.hidden = false;
    this.disabled = false;
    this.selected = false;
    this.value = '';
    this.placeholder = '';
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.clientHeight = 0;
    this.selectionStart = 0;
    const el = this;
    this.classList = {
      add: (...names) => names.forEach((n) => el.classList.contains(n) || (el.className = `${el.className} ${n}`.trim())),
      remove: (...names) => (el.className = el.className.split(/\s+/).filter((c) => !names.includes(c)).join(' ')),
      toggle: (n, on = !el.classList.contains(n)) => (on ? el.classList.add(n) : el.classList.remove(n), on),
      contains: (n) => el.className.split(/\s+/).includes(n),
    };
  }

  get textContent() {
    return this.children.map((c) => c.textContent).join('');
  }

  set textContent(text) {
    this.replaceChildren(new FakeText(String(text)));
  }

  append(...nodes) {
    for (const n of nodes) {
      const node = n instanceof FakeNode ? n : new FakeText(String(n));
      node.remove();
      node.parent = this;
      this.children.push(node);
    }
  }

  replaceChildren(...nodes) {
    for (const c of this.children) c.parent = null;
    this.children = [];
    this.append(...nodes);
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === 'id') ids?.set(String(value), this); // so document.getElementById finds it
  }

  getAttribute(name) {
    return this.attributes[name] ?? null;
  }

  addEventListener(type, fn) {
    (this.listeners[type] ??= []).push(fn);
  }

  removeEventListener(type, fn) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
  }

  dispatch(type, event = {}) {
    const e = { target: this, preventDefault() {}, ...event };
    return Promise.all((this.listeners[type] ?? []).map((fn) => fn(e)));
  }

  click() {
    return this.dispatch('click');
  }

  requestSubmit() {
    return this.dispatch('submit');
  }

  /** Every element under this one (depth first) matching a class name. */
  findAll(cls) {
    const out = [];
    for (const c of this.children) {
      if (!(c instanceof FakeElement)) continue;
      if (c.classList.contains(cls)) out.push(c);
      out.push(...c.findAll(cls));
    }
    return out;
  }

  querySelector(selector) {
    return selector.startsWith('.') ? this.findAll(selector.slice(1))[0] ?? null : null;
  }

  querySelectorAll(selector) {
    return selector.startsWith('.') ? this.findAll(selector.slice(1)) : [];
  }

  scrollTo() {}
  scrollIntoView() {}
  focus() {}
  setRangeText() {}
  showModal() {}
  close() {}
}

/**
 * Installs the fake browser globals. `routes` maps "METHOD /path?query" to a JSON body, or to a function of the
 * request body returning one. Returns the pieces a test inspects, and `restore()`.
 */
export function installFakeDom(routes) {
  const saved = {};
  const set = (name, value) => {
    saved[name] = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  };
  const byId = new Map();
  ids = byId;
  const storage = new Map();
  const calls = [];
  const sources = [];

  set('Node', FakeNode);
  set('document', {
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeText(text),
    getElementById: (id) => byId.get(id) ?? byId.set(id, new FakeElement('div')).get(id),
    querySelectorAll: () => [],
  });
  set('localStorage', {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  });
  const location = { hash: '', origin: 'http://forum.test' };
  set('location', location);
  set('history', { replaceState: (_s, _t, url) => (location.hash = url) });
  set('confirm', () => true);
  set('prompt', () => null);
  set('EventSource', class {
    constructor(url) {
      this.url = url;
      this.listeners = {};
      sources.push(this);
    }

    addEventListener(type, fn) {
      (this.listeners[type] ??= []).push(fn);
    }

    emit(type, data) {
      for (const fn of this.listeners[type] ?? []) fn({ data: JSON.stringify(data) });
    }

    close() {
      this.closed = true;
    }
  });
  set('fetch', async (path, init = {}) => {
    const key = `${init.method ?? 'GET'} ${path}`;
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ key, body });
    if (!(key in routes)) return { ok: false, status: 404, json: async () => ({ error: 'not_found', message: `No fake for ${key}` }) };
    const value = typeof routes[key] === 'function' ? routes[key](body) : routes[key];
    return { ok: true, status: 200, json: async () => structuredClone(value) };
  });

  return {
    calls,
    sources,
    location,
    storage,
    toasts: () => document.getElementById('toasts'),
    restore() {
      for (const [name, desc] of Object.entries(saved)) {
        if (desc) Object.defineProperty(globalThis, name, desc);
        else delete globalThis[name];
      }
    },
  };
}

/** Settles pending promises and timers scheduled for "now". */
export const settle = () => new Promise((r) => setTimeout(r, 20));

const escapeText = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A fake node as an HTML string, for asserting what was drawn. Attributes in a fixed order; text escaped. */
export function html(node) {
  if (Array.isArray(node)) return node.map(html).join('');
  if (typeof node === 'string') return escapeText(node);
  if (!node.tagName) return escapeText(node.textContent);
  const tag = node.tagName.toLowerCase();
  const attrs = [];
  if (node.className) attrs.push(`class="${node.className}"`);
  for (const [k, v] of Object.entries(node.attributes).sort()) attrs.push(v === '' ? k : `${k}="${escapeText(v)}"`);
  for (const k of ['checked', 'disabled']) if (node[k] === true) attrs.push(k);
  return `<${[tag, ...attrs].join(' ')}>${node.children.map(html).join('')}</${tag}>`;
}

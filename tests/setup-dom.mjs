// DOM + localStorage polyfill for Node - must be imported FIRST
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const fs = { readFileSync };
const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

// ------------------------------------------------------------------ DOM shim
class El {
  constructor(tag = "div") {
    this.tagName = tag;
    this.children = [];
    this.style = {};
    this.dataset = {};
    this.classList = { _s: new Set(),
      toggle(c, on) { if (on === undefined) on = !this._s.has(c); on ? this._s.add(c) : this._s.delete(c); return on; },
      add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, contains(c) { return this._s.has(c); } };
    this._text = "";
    this._innerHTML = "";
    this._src = "";
    this.id = "";
    this._className = "";
    // layout / scroll geometry (mimic a browser viewport)
    this.scrollLeft = 0;
    this.scrollTop = 0;
    this.clientWidth = 1920;
    this.clientHeight = 1080;
    this.offsetLeft = 0;
    this.offsetTop = 0;
    this.offsetWidth = 200;
    this.offsetHeight = 200;
  }
  get className() { return this._className; }
  set className(v) {
    this._className = String(v);
    // keep classList in sync so contains()/toggle() see assigned classes
    if (this.classList?._s) {
      this.classList._s.clear();
      for (const c of this._className.split(/\s+/)) if (c) this.classList._s.add(c);
    }
  }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v); }
  get innerHTML() { return this._innerHTML; }
  set innerHTML(v) { this._innerHTML = String(v); if (v === "") this.children = []; }
  set src(v) { this._src = v; }
  get src() { return this._src; }
  appendChild(c) { this.children.push(c); return c; }
  append(...cs) { for (const c of cs) this.children.push(c); }
  insertAdjacentHTML(_p, h) { this._innerHTML += h; }
  addEventListener() {}
  removeEventListener() {}
  scrollTo() {}
  scrollBy() {}
  set onclick(fn) { this._onclick = fn; }
  get onclick() { return this._onclick; }
  querySelector(sel) {
    const want = sel.replace(/^\./, "");
    for (const c of this.children) {
      if (c.classList?.contains(want) || c.tagName === want) return c;
      const d = c.querySelector?.(sel); if (d) return d;
    }
    return null;
  }
  // supports ".class" and ".a, .b" selectors, recursive over children
  querySelectorAll(sel) {
    const wants = String(sel).split(",").map(s => s.trim().replace(/^\./, "")).filter(Boolean);
    const out = [];
    const walk = (el) => {
      for (const c of el.children || []) {
        if (c.classList && wants.some(w => c.classList.contains(w))) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  remove() {}
  play() { this._played = true; return Promise.resolve(); }
  pause() {}
}
const registry = new Map();
const byId = id => { if (!registry.has(id)) { const e = new El(); e.id = id; registry.set(id, e); } return registry.get(id); };

globalThis.document = {
  readyState: "complete",
  title: "",
  body: new El("body"),
  documentElement: new El("html"),
  createElement: tag => new El(tag),
  getElementById: byId,
  querySelector: sel => sel.startsWith("#") ? byId(sel.slice(1)) : new El(),
  querySelectorAll: (sel) => {
    sel = String(sel).trim();
    // "#id .class" -> look inside a specific registered element
    const scoped = sel.match(/^#([\w-]+)\s+(.+)$/);
    if (scoped) {
      const container = byId(scoped[1]);
      return container.querySelectorAll ? container.querySelectorAll(scoped[2]) : [];
    }
    // "#id" -> the element itself (registry instance)
    if (sel.startsWith("#")) {
      const el = byId(sel.slice(1));
      return el && el.className !== undefined ? [el] : [el];
    }
    if (sel.startsWith(".")) return document.body.querySelectorAll(sel);
    return [];
  },
  addEventListener() {},
};

globalThis.window = {
  addEventListener() {},
  requestAnimationFrame: fn => setTimeout(fn, 0),
  location: { search: "" },
};

globalThis.requestAnimationFrame = fn => setTimeout(fn, 0);
globalThis.performance = { now: () => Date.now() };

// localStorage polyfill for Node
const lsStore = new Map();
globalThis.localStorage = {
  getItem: (k) => lsStore.get(k) ?? null,
  setItem: (k, v) => lsStore.set(k, String(v)),
  removeItem: (k) => lsStore.delete(k),
  clear: () => lsStore.clear(),
};

globalThis.fetch = async path => {
  const rel = String(path).replace(/^\//, "");
  const file = "/Extra/re0-story/" + rel;
  console.log("[fetch]", path, "->", file);
  try {
    const body = fs.readFileSync(file);
    const ct = file.endsWith(".json") ? "application/json"
      : file.endsWith(".png") ? "image/png"
      : file.endsWith(".ogg") ? "audio/ogg" : "text/plain";
    return { ok: true, status: 200, json: async () => JSON.parse(body.toString("utf8")) };
  } catch (e) {
    console.log("[fetch] ERROR:", e.message);
    return { ok: false, status: 404, json: async () => ({}) };
  }
};

const errors = [];
process.on("uncaughtException", e => errors.push(e));
process.on("unhandledRejection", e => errors.push(e));

// ------------------------------------------------------------------ Load data
const beats = JSON.parse(fs.readFileSync(ROOT + "/data/beats.json", "utf8"));
const chapters = JSON.parse(fs.readFileSync(ROOT + "/data/chapters.json", "utf8"));
const assets = JSON.parse(fs.readFileSync(ROOT + "/data/assets.json", "utf8"));
const i18n = JSON.parse(fs.readFileSync(ROOT + "/data/i18n/en.json", "utf8"));
let sectionsData = {};
try { sectionsData = JSON.parse(readFileSync(ROOT + "/data/i18n/sections.json", "utf8")); } catch {}

globalThis.data = { beats, chapters, assets };
globalThis.i18n = i18n;
globalThis.i18nSections = sectionsData;

export { ROOT, errors };
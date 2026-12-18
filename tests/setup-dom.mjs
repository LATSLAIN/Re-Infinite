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
    this.className = "";
  }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v); }
  get innerHTML() { return this._innerHTML; }
  set innerHTML(v) { this._innerHTML = String(v); if (v === "") this.children = []; }
  set src(v) { this._src = v; }
  get src() { return this._src; }
  appendChild(c) { this.children.push(c); return c; }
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
  querySelectorAll() { return []; }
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
  querySelectorAll: () => [],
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
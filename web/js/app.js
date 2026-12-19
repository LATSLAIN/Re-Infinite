// App wiring: data loading, views (library/sections/player), DOM adapter for
// the engine, keyboard, backlog, save/load.
import { StoryPlayer, SPEED_LEVELS, SPEAK_HILIGHT, isMonologue, parseRichText } from "./player.js";
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);
const SAVE_SLOTS = [1, 2, 3];
let currentSlot = localStorage.getItem("re0-story/slot") || "1";
const store = {
  async json(path) {
    const r = await fetch(path);
    if (!r.ok) throw new Error(`${path}: ${r.status}`);
    return r.json();
  },
  key(slot = currentSlot) { return `re0-story/save/${slot}`; },
  save(data, slot = currentSlot) {
    localStorage.setItem(this.key(slot), JSON.stringify(data));
  },
  load(slot = currentSlot) {
    try {
      const own = JSON.parse(localStorage.getItem(this.key(slot)) || "null");
      if (own) return own;
      // migration: legacy single-slot save
      if (String(slot) === "1") return JSON.parse(localStorage.getItem("re0-story/save") || "null");
      return null;
    } catch { return null; }
  },
  remove(slot = currentSlot) {
    localStorage.removeItem(this.key(slot));
    if (String(slot) === "1") localStorage.removeItem("re0-story/save");
  },
};
let data = null;
let player = null;
let session = null;   // {kind:'section'|'extra', group?, id}
let lastChapterId = null;   // chapter whose section list is currently shown
let currentLang = localStorage.getItem("re0-story/lang") || "zh";  // "zh" | "en" | "jp"

// ---------------------------------------------------------------- settings & progress
const SETTINGS_KEY = "re0-story/settings";
const PROGRESS_KEY = "re0-story/progress";
const SETTINGS_DEFAULTS = {
  bgm: 0.7, voice: 1, sfx: 0.8, textSize: "medium", autoAdvance: true,
  storiesSort: "default", musicShuffle: false, musicRepeat: "off",
};
const TEXT_SIZES = { small: "16px", medium: "19px", large: "23px" };

function loadStored(key, fallback) {
  try {
    const v = JSON.parse(localStorage.getItem(key) || "null");
    return v && typeof v === "object" ? { ...fallback, ...v } : { ...fallback };
  } catch { return { ...fallback }; }
}
function persistStored(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

let settings = loadStored(SETTINGS_KEY, SETTINGS_DEFAULTS);
let progress = loadStored(PROGRESS_KEY, { read: {}, auto: null });
if (!progress.read) progress.read = {};
function persistSettings() { persistStored(SETTINGS_KEY, settings); }
function persistProgress() { persistStored(PROGRESS_KEY, progress); }

// Push current settings into the DOM / audio elements.
function applySettings() {
  const bgm = $("#bgm-audio"); if (bgm) bgm.volume = settings.bgm;
  const voice = $("#voice-audio"); if (voice) voice.volume = settings.voice;
  const snd = $("#sound-audio"); if (snd) snd.volume = settings.sfx;
  const root = document.documentElement;
  if (root?.style && typeof root.style.setProperty === "function") {
    root.style.setProperty("--dialogue-size", TEXT_SIZES[settings.textSize] || TEXT_SIZES.medium);
  }
  for (const [id, val] of [["#vol-bgm", settings.bgm], ["#vol-voice", settings.voice], ["#vol-sfx", settings.sfx]]) {
    const el = $(id);
    if (el) el.value = String(Math.round(val * 100));
  }
  const ts = $("#text-size-select");
  if (ts) ts.value = settings.textSize;
  const aa = $("#setting-auto-advance");
  if (aa) aa.checked = settings.autoAdvance !== false;
  const ss = $("#stories-sort");
  if (ss) ss.value = settings.storiesSort || "default";
  updateMusicControls();
}

// ---------------------------------------------------------------- progress / autosave
function sectionChainOf(s) {
  if (!s) return null;
  if (s.kind === "section") return data?.chapters?.sections?.[String(s.id)]?.chains?.story?.order || null;
  const e = (data?.chapters?.extra_stories?.[s.group] ?? []).find(x => x.id === s.id);
  return e?.beats || null;
}

function autoSave(b, idx) {
  if (!session) return;
  progress.auto = { session, idx: idx ?? 0, beatId: b?.id ?? null, at: Date.now() };
  persistProgress();
  updateContinueUI();
}

function updateContinueUI() {
  const bar = $("#continue-bar");
  const btn = $("#btn-continue");
  if (!bar || !btn) return;
  const a = progress.auto;
  let label = "";
  if (a?.session) {
    const s = a.session;
    if (s.kind === "section") {
      const sec = data?.chapters?.sections?.[String(s.id)];
      label = getTranslatedSection(sec?.name) || sec?.name || "";
    } else {
      const e = (data?.chapters?.extra_stories?.[s.group] ?? []).find(x => x.id === s.id);
      label = getTranslatedSection(e?.name) ?? e?.name ?? "";
    }
  }
  if (label) {
    btn.textContent = `${ui("continue")}: ${label}`;
    bar.classList.remove("hidden");
  } else {
    bar.classList.add("hidden");
  }
}

function resumeAuto() {
  const a = progress.auto;
  if (!a?.session) return;
  const chain = sectionChainOf(a.session);
  if (!chain?.length) { toast(ui("noSave")); return; }
  session = a.session;
  // Prefer the saved beat id (robust across branch splices); fall back to idx.
  const startBeat = (a.beatId != null && chain.includes(a.beatId))
    ? a.beatId : chain[Math.min(a.idx ?? 0, chain.length - 1)];
  playChain(chain, startBeat);
}
// ---------------------------------------------------------------- i18n packs
// One pack per language (tools/extract_i18n.py):
//   { lines: {beatId: text}, names: {key: name}, chapters: {...}, sections: {...} }
// zh is the source of truth and always loaded; jp/en load on demand.
const PACK_URL = { zh: "data/i18n/zh.json", jp: "data/i18n/jp.json", en: "data/i18n/en.json" };
// Missing entries fall back down this chain, so a JP beat added after the JP
// build (or an untranslated EN line) still renders — just not in that language.
const LANG_FALLBACK = ["zh", "en", "jp"];
const packs = {};               // lang -> pack object

async function loadPack(lang) {
  if (!PACK_URL[lang] || packs[lang]) return packs[lang] || null;
  try {
    packs[lang] = await store.json(PACK_URL[lang]);
  } catch (e) {
    console.warn(`[i18n] pack "${lang}" unavailable: ${e.message}`);
    packs[lang] = { lines: {}, names: {}, chapters: {}, sections: {} };
  }
  return packs[lang];
}

// Put the active language's text into beats.content. Structure (arrays vs
// numeric wait beats) is preserved; only the line text comes from packs.
function hydrateBeats(lang) {
  const pack = packs[lang];
  if (!pack || !data?.beats) return;
  const chain = LANG_FALLBACK.map(l => (l === lang ? pack : packs[l])).filter(Boolean);
  for (const b of Object.values(data.beats)) {
    if (!Array.isArray(b.content)) continue;                 // numeric wait beat
    const lines = b.__zhContent ?? b.content;                // pre-hydration copy
    b.__zhContent ??= lines;
    let text = null;
    for (const p of chain) {
      const t = p.lines?.[b.id];
      if (t) { text = t; break; }
    }
    b.content = text != null ? [text] : [b.__zhContent?.[0] ?? ""];
  }
}

// Resolve any i18n value through the fallback chain.
function resolveI18n(field, key) {
  if (key == null || key === "") return key;
  const lang = currentLang;
  for (const l of [lang, ...LANG_FALLBACK]) {
    const p = packs[l];
    if (!p) continue;
    const v = p[field]?.[key];
    if (v) return v;
  }
  return key;                                                // itself as last resort
}

function getTranslatedLine(beatId, _lineIdx, originalText) {
  const pack = packs[currentLang] || packs.zh;
  const id = String(beatId);
  const chain = [pack, ...LANG_FALLBACK.map(l => packs[l])].filter(Boolean);
  for (const p of chain) {
    const t = p.lines?.[id];
    if (t) return t;
  }
  return originalText;
}
// Translate a speaker display name ("" / 0 / null = narration)
// ---------------------------------------------------------------- data boot
async function boot() {
  try {
    console.log("[boot] loading data...");
    const [beats, chapters, assets, version, cgs, missing] = await Promise.all([
      store.json("data/beats.json"),
      store.json("data/chapters.json"),
      store.json("data/assets.json"),
      store.json("data/version.json").catch(() => null),
      store.json("data/cgs.json").catch(() => null),
      fetch("assets/missing.json").then(r => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    if (version?.version) {
      const tag = $("#version-tag");
      if (tag) tag.textContent = `v${version.version}`;
    }
    console.log("[boot] data loaded:", { beats: Object.keys(beats).length, chapters: Object.keys(chapters.chapters || {}).length });
    data = { beats, chapters, assets, cgs, missing };
    console.log("[boot] loading language packs...");
    await loadPack("zh");                                  // source of truth
    if (currentLang !== "zh") await loadPack(currentLang);
    hydrateBeats(currentLang);
    console.log("[boot] packs ready:", Object.keys(packs).join(","));
    console.log("[boot] calling renderLibrary...");
    renderLibrary();
    console.log("[boot] renderLibrary done");
    // Visual confirmation
    document.title = "Re:Zero INFINITY — Loaded";
    updateLangUI();
    // deep link: ?section=<id> auto-starts that section (reload restores it)
    const params = new URLSearchParams(typeof location !== "undefined" ? location.search : "");
    const linkSection = params.get("section");
    if (linkSection && data.chapters.sections[linkSection]) {
      session = { kind: "section", id: Number(linkSection) };
      playChain(data.chapters.sections[linkSection].chains.story.order,
                data.chapters.sections[linkSection].chains.story.order[0]);
      // ?fast=N: debug aid — advance N beats instantly (screenshot testing)
      // ?selftest=1: advance to a beat with text AND a portrait, then assert
      if (params.get("selftest") === "1") {
        player.speedIdx = 3;
        // advance until we reach a beat with dialogue lines and a portrait
        for (let i = 0; i < 90; i++) {
          const b = player.beat;
          if (b && Array.isArray(b.content) && b.content.length && Array.isArray(b.lihui) && b.lihui.some(Boolean))
            break;
          if (player.state === "typing") player.finishLine();
          else if (player.state === "wait") { player.stopWait(); player.advance(); }
          else if (player.state === "choices") player.pickChoice(0);
          else player.advance();
          if (player.state === "done") break;
        }
        if (player.state === "typing") player.finishLine();
        const checks = [];
        const check = (name, ok, detail = "") => checks.push(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
        const report = (title) => {
          if (location.search.includes("shot=1")) return;   // pretty screenshots
          const rep = document.createElement("div");
          rep.style.cssText = "position:fixed;inset:20px;z-index:999;background:#000ddf;color:#fff;padding:20px;overflow:auto;font:13px monospace;";
          rep.innerHTML = `<h3>SELFTEST — ${title}</h3>` +
            `<div>beat ${player.beat?.id} · state ${player.state} · uiHidden ${uiHidden}</div>` +
            checks.map(c => `<div>${c}</div>`).join("");
          document.body.appendChild(rep);
        };
        check("boot + renderLibrary", $("#chapters-grid").children.length > 0);
        check("player running", !!player && !!player.beat);
        check("dialogue has text", ($("#dialogue").textContent || "").length > 0,
          JSON.stringify(($("#dialogue").textContent || "").slice(0, 40)));
        check("textbox visible", !$("#textbox").classList.contains("hidden") && !$("#textbox").classList.contains("force-hidden"));
        check("nameplate translated", !!( $("#nameplate").textContent || "").trim() && !/[\u4e00-\u9fff]/.test($("#nameplate").textContent || ""),
          JSON.stringify($("#nameplate").textContent));
        check("sprite assigned", [...document.querySelectorAll("#portraits .slot")].some(s => {
          const img = s.querySelector(".portrait-img");
          return img && img.src && img.style.display === "block";
        }));
        check("no JS errors", !window.__hadError);
        report("immediate");
        // deferred: image loads (async) — then hold the screenshot until done
        setTimeout(() => {
          check("sprite image loaded", [...document.querySelectorAll("#portraits .slot")].some(s => s.querySelector(".portrait-img")?.naturalWidth > 0));
          check("background image loaded", $("#bg-img").naturalWidth > 0);
          report("final (images loaded)");
          window.__bootDone = true;
        }, 1500);
      }
      const fast = Number(params.get("fast") ?? 0);
      if (fast > 0 && player) {
        player.speedIdx = 3;
        for (let i = 0; i < fast; i++) {
          if (player.state === "typing") player.finishLine();
          else player.advance();
        }
      }
    }
    const linkView = params.get("view");
    if (linkView === "stories") openStories();
    else if (linkView === "gallery") openGallery();
    const save = store.load();
    if (save?.session && !linkSection) toast(ui("saveFound", save.session.id));
    window.__bootDone = true;
    probeLocalAssets();
    startStatsTicker();
    if (typeof location === "undefined" || !location.search.includes("shot=1")) {
      maybeShowWhatsNew(version);
    }
    try {
      if (typeof navigator !== "undefined" && "serviceWorker" in navigator
          && typeof location !== "undefined" && /^https?:$/.test(location.protocol)) {
        navigator.serviceWorker.register("sw.js").catch(() => {});
      }
    } catch {}
  } catch (err) {
    console.error("[boot] ERROR:", err);
    document.body.innerHTML = `<pre style="color:#f88;padding:20px">Boot error:\n${err.message}\n\n${err.stack}</pre>`;
  }
}
// ---------------------------------------------------------------- library
// Card artwork for a chapter: chapter_icon -> the chapter's first story-beat
// background -> a neutral placeholder, so no card is ever blank.
function chapterProgress(chapter) {
  const storySections = (chapter.section_ids || []).filter(sid =>
    (data.chapters.sections?.[String(sid)]?.chains?.story?.beat_count ?? 0) > 0);
  const read = storySections.filter(sid => progress.read?.[String(sid)]).length;
  return { read, total: storySections.length };
}

function chapterArtUrl(chapter) {
  if (chapter.chapter_icon) return "assets/chapter_icon/" + chapter.chapter_icon + ".png";
  const sceneAssets = data.assets?.scene || {};
  for (const sid of chapter.section_ids || []) {
    const order = data.chapters.sections?.[String(sid)]?.chains?.story?.order;
    if (!order?.length) continue;
    const scene = data.beats?.[String(order[0])]?.scene;
    if (scene && sceneAssets[scene]) return "assets/scene/" + scene + ".png";
  }
  return "assets/chapter_icon/story_none.png";
}

function renderLibrary() {
  const grid = $("#chapters-grid");
  grid.innerHTML = "";

  // All story sections from all books, flattened
  const allSections = [];
  for (const [bookId, chapterIds] of Object.entries(data.chapters.books ?? {})) {
    for (const cid of chapterIds) {
      const ch = data.chapters.chapters[String(cid)];
      if (!ch) continue;
      // Check if this chapter has any sections with story content
      const sectionIds = ch.section_ids || [];
      let hasStory = false;
      for (const sid of ch.section_ids || []) {
        const sec = data.chapters.sections[sid];
        if (sec?.chains?.story?.beat_count > 0) {
          hasStory = true;
          break;
        }
      }
      if (!hasStory) continue;
      allSections.push({ cid, chapter: ch });
    }
  }

  // Sort by chapter order (cid)
  allSections.sort((a, b) => Number(a.cid) - Number(b.cid));

  // Render main story chapters (up to White Whale)
  for (const { cid, chapter } of allSections.filter(s => Number(s.cid) <= 51000012)) {
    const iconUrl = chapterArtUrl(chapter);

    // Chapter title (translated) + subtitle (chapter.name is absent on book-3
    // chapters — omit the element entirely rather than printing "undefined")
    const titleEn = getTranslatedChapter(chapter.chapter_text) || ("Chapter " + cid);
    const subtitle = chapter.name ? getTranslatedSection(chapter.name) : "";

    const btn = document.createElement("button");
    btn.className = "chapter-card";
    btn.dataset.title = titleEn;
    btn.dataset.cid = String(cid);
    btn.innerHTML = '<div class="card-art"><img class="card-art-img" ' +
        'src="' + (iconUrl || "") + '" alt="" loading="lazy" ' +
        'onerror="this.onerror=null;this.src=\'assets/chapter_icon/story_none.png\'"></div>' +
      '<div class="chapter-info">' +
        '<h3 class="chapter-title">' + esc(titleEn) + '</h3>' +
        (subtitle ? '<p class="chapter-subtitle">' + esc(subtitle) + '</p>' : '') +
        (() => { const cp = chapterProgress(chapter);
                 return cp.read > 0 ? `<p class="chapter-progress">${cp.read}/${cp.total} ✓</p>` : ""; })() +
      '</div>';

    btn.onclick = () => onChapterCardClick(btn, cid);
    grid.appendChild(btn);
  }

  // Events chapters go in their own section BELOW the main carousel — appending
// them into #chapters-grid made them flex items in the carousel row, which
// overlapped the main cards and broke hover/click on them.
  const eventsWrap = $("#events-section");
  eventsWrap.innerHTML = "";
  const eventsSections = allSections.filter(s => Number(s.cid) > 51000012);
  if (eventsSections.length > 0) {
    const eventsHeader = document.createElement("div");
    eventsHeader.className = "events-header";
    eventsHeader.textContent = ui("events");

    const eventsGrid = document.createElement("div");
    eventsGrid.className = "events-grid";
    eventsGrid.id = "events-grid";

    for (const { cid, chapter } of eventsSections) {
      const iconUrl = chapterArtUrl(chapter);
      const titleEn = getTranslatedChapter(chapter.chapter_text) || ("Chapter " + cid);
      const subtitle = chapter.name ? getTranslatedSection(chapter.name) : "";

      const evtBtn = document.createElement("button");
      evtBtn.className = "chapter-card";
      evtBtn.dataset.title = titleEn;
      evtBtn.dataset.cid = String(cid);
      evtBtn.innerHTML = '<div class="card-art"><img class="card-art-img" ' +
        'src="' + (iconUrl || "") + '" alt="" loading="lazy" ' +
        'onerror="this.onerror=null;this.src=\'assets/chapter_icon/story_none.png\'"></div>' +
        '<div class="chapter-info">' +
          '<h3 class="chapter-title">' + esc(titleEn) + '</h3>' +
          (subtitle ? '<p class="chapter-subtitle">' + esc(subtitle) + '</p>' : '') +
          (() => { const cp = chapterProgress(chapter);
                   return cp.read > 0 ? `<p class="chapter-progress">${cp.read}/${cp.total} ✓</p>` : ""; })() +
        '</div>';

      evtBtn.onclick = () => renderSections(cid);
      eventsGrid.appendChild(evtBtn);
    }
    // arc-style title above the events strip (same gold + diamonds as the
    // main story); #events-arc-title is kept in sync by updateActiveCard
    const eventsArc = document.createElement("header");
    eventsArc.className = "arc-header events-arc";
    eventsArc.innerHTML = '<span class="arc-deco left">◆</span>' +
      '<h2 id="events-arc-title">…</h2>' +
      '<span class="arc-deco right">◆</span>';

    eventsWrap.appendChild(eventsHeader);
    eventsWrap.appendChild(eventsArc);
    eventsWrap.appendChild(eventsGrid);
  }

  show("view-library");
  initChapterCarousel();
  updateContinueUI();
  updateSlotUI();
}

// ---------------------------------------------------------------- chapter carousel
// Coverflow-style: the card nearest the horizontal center of the viewport is
// "active" (scaled up, gilt frame, arc header shows its title). Clicking a
// non-active card centers it; clicking the active card opens its sections.
let carouselNavBound = false;
let carouselFocus = null;   // 'main' | 'events' — which carousel keys act on

function onChapterCardClick(btn, cid) {
  if (btn.classList.contains("active")) {
    renderSections(cid);
  } else {
    centerCard(btn);
  }
}

function centerCard(card) {
  const grid = card?.closest?.(".chapters-grid, .events-grid") || $("#chapters-grid");
  if (!grid || !card) return;
  // scroll-padding-free centering: the grid's side padding already biases the
  // snap area, so a plain center calculation lands the card dead-center.
  const offset = card.offsetLeft - (grid.clientWidth - card.offsetWidth) / 2;
  grid.scrollTo({ left: offset, behavior: "smooth" });
}

// Marks the card nearest the horizontal center of `grid` as active and returns
// it. Works for the main carousel and the events strip alike.
function updateActiveCard(grid) {
  grid = grid || $("#chapters-grid");
  if (!grid) return null;
  const cards = [...grid.querySelectorAll(".chapter-card")];
  if (!cards.length) return null;
  const center = grid.scrollLeft + grid.clientWidth / 2;
  let best = null;
  let bestDist = Infinity;
  for (const c of cards) {
    const cCenter = c.offsetLeft + c.offsetWidth / 2;
    const dist = Math.abs(cCenter - center);
    if (dist < bestDist) { bestDist = dist; best = c; }
  }
  if (!best) return null;
  for (const c of cards) c.classList.toggle("active", c === best);
  grid._activeCard = best;
  // Keep the arc header in sync when the active card changes.
  const arcSel = grid.id === "events-grid" ? "#events-arc-title" : "#arc-title";
  const arc = $(arcSel);
  if (arc) arc.textContent = best.dataset.title || "";
  return best;
}

function carouselStep(grid, dir) {
  grid = grid || $("#chapters-grid");
  if (!grid) return;
  const card = grid.querySelector(".chapter-card");
  const gap = parseFloat(getComputedStyle(grid).columnGap || getComputedStyle(grid).gap || "18");
  const step = card ? card.offsetWidth + gap : grid.clientWidth * 0.6;
  grid.scrollBy({ left: dir * step, behavior: "smooth" });
}

// Which carousel the keyboard acts on: the explicitly focused one, else the
// one occupying the most viewport area.
function focusedCarousel() {
  if (carouselFocus) {
    const el = carouselFocus === "events" ? $("#events-grid") : $("#chapters-grid");
    if (el) return el;
  }
  const grids = [$("#chapters-grid"), $("#events-grid")].filter(Boolean);
  if (!grids.length) return null;
  const vh = window.innerHeight || document.documentElement.clientHeight;
  let best = null, bestVis = 0;
  for (const g of grids) {
    const r = g.getBoundingClientRect();
    const vis = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
    if (vis > bestVis) { bestVis = vis; best = g; }
  }
  return best || grids[0];
}

const focusKeyOf = (el) => (el?.id === "events-grid" ? "events" : "main");
const focusGrid = (key) => (key === "events" ? $("#events-grid") : $("#chapters-grid"));

function openActiveCard(grid) {
  const card = grid?._activeCard || grid?.querySelector(".chapter-card.active");
  if (card) card.click();
}

function bindGridScroll(grid) {
  if (!grid) return;
  if (grid._scrollBound) return;
  grid._scrollBound = true;
  let ticking = false;
  grid.addEventListener("scroll", () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      updateActiveCard(grid);
      ticking = false;
    });
  }, { passive: true });
}

// Hovering a card previews its title in the arc header; leaving restores the
// active card's title. Works for both the main carousel and the events strip.
function previewArcTitle(grid, card) {
  const sel = grid.id === "events-grid" ? "#events-arc-title" : "#arc-title";
  const arc = $(sel);
  if (!arc) return;
  const active = grid._activeCard || grid.querySelector(".chapter-card.active");
  arc.textContent = card ? (card.dataset.title || "") : (active?.dataset.title || "");
}

function bindCardHover(grid) {
  if (!grid) return;
  for (const card of grid.querySelectorAll(".chapter-card")) {
    if (card._hoverBound) continue;
    card._hoverBound = true;
    card.addEventListener("mouseenter", () => previewArcTitle(grid, card));
    card.addEventListener("mouseleave", () => previewArcTitle(grid, null));
  }
}

function initChapterCarousel() {
  const grid = $("#chapters-grid");
  if (!grid) return;
  const eventsGrid = $("#events-grid");

  bindGridScroll(grid);
  bindGridScroll(eventsGrid);
  bindCardHover(grid);
  bindCardHover(eventsGrid);

  // Bind nav buttons via the onclick property — immune to listener stacking
  // when renderLibrary runs more than once, and simpler to verify.
  const prev = $("#carousel-prev");
  const next = $("#carousel-next");
  if (prev) prev.onclick = () => carouselStep(focusedCarousel(), -1);
  if (next) next.onclick = () => carouselStep(focusedCarousel(), 1);
  console.log("[carousel] nav bound:", !!prev, !!next);

  // Keyboard: arrows page whichever carousel is on screen, Enter opens the
  // centered card of that carousel.
  if (!carouselNavBound) {
    globalThis.addEventListener?.("keydown", (e) => {
      if ($("#view-library")?.classList.contains("hidden")) return;
      const g = focusedCarousel();
      if (!g) return;
      if (e.key === "ArrowLeft") { carouselStep(g, -1); e.preventDefault(); }
      else if (e.key === "ArrowRight") { carouselStep(g, 1); e.preventDefault(); }
      else if (e.key === "Enter") { openActiveCard(g); e.preventDefault(); }
      else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        // Up/down switches which carousel the keys act on. The page never
        // scrolls itself (.view is the scroll container), so bring the TARGET
        // into view rather than scrolling the window.
        const want = e.key === "ArrowDown" ? "events" : "main";
        const target = focusGrid(want);
        if (target) {
          const prev = carouselFocus;
          carouselFocus = want;
          if (prev !== want) {
            target.scrollIntoView?.({ behavior: "smooth", block: "center" });
            setTimeout(() => updateActiveCard(target), 400);
          }
        }
        e.preventDefault();
      }
    });
    carouselNavBound = true;
  }

  // The grid's side padding (50% - cardWidth/2) keeps the first card centered
  // at scrollLeft 0, and lets the last card center as well.
  requestAnimationFrame(() => {
    grid.scrollLeft = 0;
    updateActiveCard(grid);
    if (eventsGrid) updateActiveCard(eventsGrid);
  });
} function renderSections(cid) {
  lastChapterId = cid;
  const ch = data.chapters.chapters[String(cid)];
  $("#sections-title").textContent = getTranslatedChapter(ch.chapter_text) || getTranslatedSection(ch.chapter_text) || `Chapter ${cid}`;
  const list = $("#section-list");
  list.innerHTML = "";
  let shown = 0;
  for (const sid of ch.section_ids) {
    const sec = data.chapters.sections[sid];
    if (!sec) continue;
    const chain = sec.chains?.story ?? { beat_count: 0 };
    // story-only viewer: skip battle-only sections entirely
    if (!chain.beat_count) continue;
    const after = sec.chains?.story_after ?? { beat_count: 0 };
    const read = !!progress.read?.[String(sid)];
    const btn = document.createElement("button");
    btn.className = "section-row" + (read ? " read" : "");
    btn.innerHTML = `<span>${read ? "✓ " : ""}${esc(getTranslatedSection(sec.name) ?? sec.name ?? sid)}</span>`;
    btn.onclick = () => startSection(sid);
    list.appendChild(btn);
    shown++;
  }
  if (!shown) {
    list.innerHTML = `<li style="color:var(--dim)">${esc(ui("noStory"))}</li>`;
  }
  show("view-sections");
}
// ---------------------------------------------------------------- player
const beatOf = (id) => data.beats[String(id)];
function sectionTitle(sid) {
  const sec = data.chapters.sections?.[String(sid)];
  if (!sec) return "";
  return getTranslatedSection(sec.name) ?? sec.name ?? String(sid);
}
function startSection(sid) {
  const sec = data.chapters.sections[sid];
  const chain = sec.chains.story;
  if (!chain?.order?.length) { toast(ui("battleOnly")); return; }
  session = { kind: "section", id: sid };
  playChain(chain.order, chain.order[0]);
}
function startExtra(group, entryId) {
  const e = (data.chapters.extra_stories[group] ?? []).find(x => x.id === entryId);
  if (!e) return;
  session = { kind: "extra", group, id: entryId };
  playChain(e.beats, e.beats[0]);
}
// Next story section in the same chapter (skips battle / story-less sections).
function nextSectionId(sid) {
  const sec = data.chapters.sections?.[String(sid)];
  if (!sec) return null;
  const ch = data.chapters.chapters?.[String(sec.chapter_id)];
  if (!ch) return null;
  const ids = ch.section_ids || [];
  const i = ids.findIndex(x => String(x) === String(sid));
  if (i < 0) return null;
  for (let j = i + 1; j < ids.length; j++) {
    const cand = data.chapters.sections?.[String(ids[j])];
    if ((cand?.chains?.story?.beat_count ?? 0) > 0 && cand.chains.story.order?.length) return ids[j];
  }
  return null;
}

// First story section of the next main-story chapter (book 1, up to 51000012).
function nextChapterFirstSection(chapterId) {
  const cur = data.chapters.chapters?.[String(chapterId)];
  if (!cur || cur.chapter_book !== 1) return null;
  const later = Object.values(data.chapters.chapters || {})
    .filter(ch => ch.chapter_book === 1 && Number(ch.id) > Number(chapterId)
      && Number(ch.id) <= 51000012)
    .sort((a, b) => Number(a.id) - Number(b.id));
  for (const ch of later) {
    for (const sid of ch.section_ids || []) {
      const sec = data.chapters.sections?.[String(sid)];
      if ((sec?.chains?.story?.beat_count ?? 0) > 0 && sec.chains.story.order?.length) return sid;
    }
  }
  return null;
}

// Next entry in the same extra-stories group (intimacy / detec_interactive).
function nextExtraId(group, id) {
  const list = data.chapters.extra_stories?.[group] || [];
  const i = list.findIndex(x => String(x.id) === String(id));
  if (i < 0) return null;
  for (let j = i + 1; j < list.length; j++) {
    if ((list[j].beats || []).length) return list[j].id;
  }
  return null;
}

function playChain(chain, fromBeat) {
  show("view-player");
  const at = Math.max(0, chain.indexOf(fromBeat));
  player?.destroy();
  player = new StoryPlayer(beatOf, [...chain], viewAdapter());
  player.start(at);
  updateAutoSkipButtons();
}
// Asset URL helpers
// --- Bring-your-own assets (web demo): user-picked local files keyed by
// their path under assets/ (e.g. "scene/story_x.png"). When present the
// object URL wins over the network path — this is how the GitHub Pages
// build plays media the site cannot host.
const byoFiles = new Map();   // rel path -> File/Blob
const byoUrls = new Map();    // rel path -> object URL
function registerByo(entries) {
  for (const [rel, file] of entries) byoFiles.set(rel, file);
}
function byoUrl(rel) {
  const f = byoFiles.get(rel);
  if (!f) return null;
  let u = byoUrls.get(rel);
  if (!u) {
    try { u = URL.createObjectURL(f); } catch { return null; }
    byoUrls.set(rel, u);
  }
  return u;
}

function assetUrl(kind, name) {
  if (!name) return "";
  let rel = "";
  if (kind === "portrait") rel = `portrait/${name}#0.png`;
  else if (kind === "scene") rel = `scene/${name}.png`;
  else if (kind === "voice" || kind === "bgm" || kind === "sound") rel = `${kind}/${name}.ogg`;
  else if (kind === "chapter_icon") rel = `chapter_icon/${name}.png`;
  else if (kind === "section_icon") rel = `section_icon/${name}.png`;
  else return "";
  const local = byoUrl(rel);
  if (local) return local;
  // relative, so the viewer works at / (local) and /viewer/ (GitHub Pages)
  return "assets/" + rel.split("/").map(encodeURIComponent).join("/");
}
// Hidden/broken background images (missing scene files) hide themselves so the
// stage's own gradient shows instead of a broken-image icon.
function wireBgImg(img) {
  if (!img || img._bgWired) return;
  img._bgWired = true;
  img.addEventListener("error", () => { img.style.visibility = "hidden"; });
  img.addEventListener("load", () => { img.style.visibility = ""; });
}

// DOM adapter for the engine
// --- Voice-synced auto: wait for the current voice line instead of a fixed
// delay, so auto mode never cuts a line off. Set when the voice element fires
// 'ended'; consumed by autoDelay() when the text finishes typing.
let voiceEndedThisBeat = true;
const onVoiceEnded = () => {
  voiceEndedThisBeat = true;
  // Text already idle with a pending auto timer -> advance right away.
  if (player?.auto && player.state === "idle" && player._timer) {
    clearTimeout(player._timer);
    player._timer = null;
    player.advance();
  }
};

/** Auto-advance delay for a finished line (voice-synced when a line plays). */
function autoDelay(beat) {
  const base = beat.isAuto ? 800 : 1500;
  if (!beat.voice) return base;
  const a = $("#voice-audio");
  if (!a) return base;
  if (!a.paused && !a.ended && Number.isFinite(a.duration) && a.duration > 0) {
    const remain = a.duration - a.currentTime;
    if (remain > 0) return Math.min(remain * 1000 + 250, 30000);
  }
  // Voice already finished while the text typed out -> move on promptly;
  // voice never started (autoplay policy / missing file) -> fixed delay.
  return voiceEndedThisBeat ? Math.min(base, 400) : base;
}

function viewAdapter() {
  let currentBg = null;
  let bgFadeTimer = null;
  let prevLihui = [null, null, null];
  return {
    _currentBeatId: null,
    _currentBeatLines: null,
    autoDelay,
    onBeat(b) {
      // chain progress bar (position within the running chain)
      const cf = $("#chain-progress-fill");
      if (cf && player) {
        cf.style.width = `${Math.min(100, Math.round(((player.idx + 1) / Math.max(1, player.chain.length)) * 100))}%`;
      }
      // auto-clear a stuck HIDE toggle: each new beat re-shows the UI
      if (uiHidden) toggleHide();
      // --- Background with crossfade ---
      if (b.scene) {
        const nextUrl = assetUrl("scene", b.scene);
        const bgImg = $("#bg-img");
        const bgImgNext = $("#bg-img-next");
        wireBgImg(bgImg);
        wireBgImg(bgImgNext);
        // story_darkness* scenes are a black screen (missing files in the export):
        // render a pure black backdrop so the stage doesn't keep the old image.
        const bgWrap = $("#bg");
        if (bgWrap) bgWrap.classList.toggle("dark-scene", /^story_darkness/i.test(String(b.scene)));
        
        if (bgImg.src && bgImg.src !== nextUrl) {
          // Crossfade: show next behind current, fade in
          bgImgNext.src = nextUrl;
          bgImgNext.style.display = "block";
          bgImgNext.style.opacity = "0";
          
          clearTimeout(bgFadeTimer);
          bgFadeTimer = setTimeout(() => {
            bgImgNext.style.transition = "opacity 0.6s ease";
            bgImgNext.style.opacity = "1";
            bgFadeTimer = setTimeout(() => {
              bgImg.src = bgImgNext.src;
              bgImg.style.display = "block";
              bgImgNext.style.display = "none";
              bgImgNext.style.opacity = "0";
              bgImgNext.style.transition = "";
              currentBg = b.scene;
            }, 600);
          }, 50);
        } else if (!bgImg.src) {
          // First load
          bgImg.src = nextUrl;
          bgImg.style.display = "block";
          currentBg = b.scene;
        }
      }
      // --- Portraits with enter/exit transitions ---
      const hilight = b.speek ? (SPEAK_HILIGHT[b.speek] ?? []) : [];
      $$("#portraits .slot").forEach((slot, i) => {
        const name = b.lihui[i] ?? null;
        const img = slot.querySelector(".portrait-img");
        const prevName = prevLihui?.[i] ?? null;
        
        slot.classList.toggle("on", !!name);
        slot.classList.toggle("dim", !!name && !hilight.includes(i + 1));
        slot.classList.toggle("speaking", !!name && hilight.includes(i + 1));
        
        if (name) {
          // natural size scaled by stage width vs the 1280px design reference,
          // so each character keeps their drawn-in relative height
          img.style.display = "block";
          img.style.width = "";
          img.style.height = "";
          img.src = assetUrl("portrait", name);
          img.onload = () => {
            const scale = ($("#stage").clientWidth || 1280) / 1280;
            img.style.width = (img.naturalWidth * scale) + "px";
          };
          
          // Portrait enter/exit transitions based on lihui_effect.
          // Enter kinds animate a portrait that is present; exit kinds only
          // apply when the slot is being cleared (client semantics).
          const effect = b.lihui_effect?.[i];
          // only animate when the portrait in this slot actually changes —
          // re-running transitions on a persisting sprite makes it "jump"
          if (name && name !== prevName && effect && Array.isArray(effect) && effect[0] !== undefined) {
            const [kind, time = 0.5, delay = 0] = effect;
            const ENTER_KINDS = new Set([0, 1, 2, 5, 6, 9, 11, 12, 13, 15, 16, 17]);
            if (!ENTER_KINDS.has(kind)) {
              // exit kind (3/4/7/8/10/14) on a filled slot: no-op, the portrait stays
            } else {
              const ms = (time * 1000) || 500;
              const delayMs = (delay * 1000) || 0;
              img.style.transition = `transform ${ms}ms ease, opacity ${ms}ms ease`;
              slot.style.transition = `transform ${ms}ms ease, opacity ${ms}ms ease`;
              setTimeout(() => {
                switch (kind) {
                  case 0: // crossfade
                    img.style.opacity = "0";
                    requestAnimationFrame(() => { img.style.opacity = "1"; });
                    break;
                  case 1: slot.style.transform = "translateX(-30%)"; requestAnimationFrame(() => { slot.style.transform = "none"; }); break;
                  case 2: slot.style.transform = "translateX(30%)"; requestAnimationFrame(() => { slot.style.transform = "none"; }); break;
                  case 5: slot.style.transform = "translateY(-20%)"; requestAnimationFrame(() => { slot.style.transform = "none"; }); break;
                  case 6: slot.style.transform = "translateY(20%)"; requestAnimationFrame(() => { slot.style.transform = "none"; }); break;
                  case 9: img.style.opacity = "0"; requestAnimationFrame(() => { img.style.opacity = "1"; }); break;
                  case 15: slot.style.transform = "scale(1.4)"; break;
                  case 17: img.style.transform = "scale(1.4)"; break;
                  default: break; // 11-13 slot moves, 16 restore: no-op staging
                }
              }, delayMs);
            }
          }
        } else {
          img.src = "";
          img.style.display = "none";
          img.style.opacity = "";
          img.style.transform = "";
          slot.style.transform = "";
        }
      });
      // Store current lihui for next beat's transitions
      prevLihui = (b.lihui && Array.isArray(b.lihui)) ? [...b.lihui] : [null, null, null];
      // --- Scene Effects (scene_effect -> ui_effect kinds) ---
      const effectsContainer = $("#effects");
      effectsContainer.innerHTML = "";
      const showFxDebug = new URLSearchParams(typeof location !== "undefined" ? location.search : "").get("fx") === "1";
      if (b.effects && b.effects.length) {
        const bgEl = $("#bg-img");
        b.effects.forEach(eid => {
          if (!eid) return;
          const meta = data.assets?.effect?.[String(eid)];
          const raw = meta?.effect_name;
          const dur = Math.max(300, meta?.transition_ms || 1000);
          const kind = typeof raw === "number" ? raw
            : (typeof raw === "string" && raw.trim() !== "" && !isNaN(Number(raw)) ? Number(raw) : null);
          // numeric kinds = builtin bg transitions/shakes (uistory.lua 736-938)
          const cls = { 1: "fx-slide-l", 2: "fx-slide-r", 7: "fx-glitch", 8: "fx-pan-x",
                        9: "fx-pan-y", 10: "fx-zoom", 11: "fx-zoom", 12: "fx-shake" }[kind];
          if (cls && bgEl) {
            bgEl.classList.remove("fx-slide-l", "fx-slide-r", "fx-glitch", "fx-pan-x", "fx-pan-y", "fx-zoom", "fx-shake");
            void bgEl.offsetWidth;  // restart animation
            bgEl.classList.add(cls);
            if (kind !== 8 && kind !== 9) setTimeout(() => bgEl.classList.remove(cls), dur + 200);
          }
          // named particle effects: white/black toggle flashes (assets pending)
          if (kind === null && typeof raw === "string") {
            const lname = raw.toLowerCase();
            const flash = lname.includes("white") ? "white" : (lname.includes("black") || lname.includes("eye")) ? "black" : null;
            if (flash) {
              const f = document.createElement("div");
              f.className = `fx-flash ${flash}`;
              effectsContainer.appendChild(f);
              setTimeout(() => f.remove(), 600);
            }
          }
          if (showFxDebug) {
            const badge = document.createElement("span");
            badge.className = "asset-tag";
            badge.textContent = `${eid}:${raw ?? "?"}`;
            effectsContainer.appendChild(badge);
          }
        });
      }
      // --- Text box ---
      const box = $("#textbox");
      box.classList.toggle("hidden", b.isWait || b.dialog === 0);
      box.classList.toggle("staging", !b.isWait && b.dialog === 0);
      $("#wait-indicator").classList.toggle("hidden", !b.isWait);
      $("#choices").classList.add("hidden");
      // --- Nameplate (speaker, translated; narration shows the aside label) ---
      const nplate = $("#nameplate");
      const speaker = getTranslatedName(b.name);
      if (speaker) {
        nplate.textContent = speaker;
        nplate.classList.remove("narration");
      } else {
        nplate.textContent = ui("narration");
        nplate.classList.add("narration");
      }
      // Translate lines up-front so the typewriter animates the target
      // language directly (no Chinese flash before English pops in)
      if (b.lines && b.lines.length && currentLang !== "zh") {
        b.lines = b.lines.map((l, i) => getTranslatedLine(b.id, i, l));
      }
      // --- Voice ---
      const voiceAudio = $("#voice-audio");
      if (b.voice) {
        voiceEndedThisBeat = false;
        voiceAudio.addEventListener("ended", onVoiceEnded);
        voiceAudio.src = assetUrl("voice", b.voice);
        voiceAudio.volume = settings.voice;
        voiceAudio.play().catch(() => {}); // ignore autoplay policy
        tag("#tag-voice", b.voice);
      } else {
        voiceAudio.pause();
        voiceAudio.src = "";
        tag("#tag-voice", null);
      }
      // --- BGM with crossfade ---
      const bgmAudio = $("#bgm-audio");
      if (b.music) {
        if (bgmAudio.src !== assetUrl("bgm", b.music)) {
          const nextBgm = assetUrl("bgm", b.music);
          if (bgmAudio.src) {
            // Crossfade BGM (target volume from settings)
            const fadeOut = setInterval(() => {
              bgmAudio.volume = Math.max(0, bgmAudio.volume - 0.1);
              if (bgmAudio.volume <= 0) {
                clearInterval(fadeOut);
                bgmAudio.src = nextBgm;
                bgmAudio.volume = 0;
                bgmAudio.play().catch(() => {});
                const fadeIn = setInterval(() => {
                  bgmAudio.volume = Math.min(settings.bgm, bgmAudio.volume + 0.05);
                  if (bgmAudio.volume >= settings.bgm) clearInterval(fadeIn);
                }, 100);
              }
            }, 100);
          } else {
            bgmAudio.src = nextBgm;
            bgmAudio.volume = settings.bgm;
            bgmAudio.play().catch(() => {});
          }
        }
        tag("#tag-bgm", b.music);
      } else if (b.musicShown) {
        // BGM persists, just show tag
        tag("#tag-bgm", b.musicShown);
      } else {
        tag("#tag-bgm", null);
      }
      // --- Sound effects ---
      if (b.sound && Array.isArray(b.sound)) {
        b.sound.forEach(snd => {
          if (!snd || snd === "*" || snd === "#") return;
          const clean = snd.replace(/^[@#]/, "");
          if (clean) {
            const se = $("#sound-audio");
            se.src = assetUrl("sound", clean);
            se.volume = settings.sfx;
            se.play().catch(() => {});
          }
        });
      }
      $("#beat-label").textContent = b.label;
      this._currentBeatId = b.id;
      this._currentBeatLines = b.lines;
      autoSave(b, player?.idx);
    },
    onLineStart() { $("#dialogue").textContent = ""; },
    onTextProgress(part) { $("#dialogue").textContent = part; },
    onLineDone(text, last) {
      pendingLines += 1;
      const sr = $("#sr-announce");
      if (sr) sr.textContent = text;   // screen readers hear each finished line
      if (!last) return;
      const box = $("#dialogue");
      box.innerHTML = "";
      const beatId = this._currentBeatId;
      const lines = this._currentBeatLines || [];
      box.appendChild(renderRichTranslated(beatId, lines.length - 1, text));
    },
    onTextStart() { $("#next-mark").style.visibility = "hidden"; },
    onTextDone() { $("#next-mark").style.visibility = "visible"; },
    onNoContent(id) {
      const box = $("#textbox");
      box.classList.remove("hidden");
      $("#next-mark").style.visibility = "visible";
      const msg = getTranslatedLine(id, 0, ui("noLine", id));
      $("#dialogue").innerHTML = `<span class="mono">${esc(msg)}</span>`;
    },
    onWait(seconds) {
      const ind = $("#wait-indicator");
      ind.classList.remove("hidden");
      ind.textContent = seconds.toFixed(1);
      const t0 = performance.now();
      clearInterval(this._waitDisp);
      this._waitDisp = setInterval(() => {
        const left = Math.max(0, seconds - (performance.now() - t0) / 1000);
        ind.textContent = left > 0 ? left.toFixed(1) : "";
        if (left <= 0) clearInterval(this._waitDisp);
      }, 100);
    },
    onWaitStop() {
      clearInterval(this._waitDisp);
      $("#wait-indicator").classList.add("hidden");
    },
    onChoices(options, pick, beatId) {
      const el = $("#choices");
      el.innerHTML = "";
      const lead = document.createElement("div");
      lead.className = "lead";
      lead.textContent = ui("choiceLead");
      el.appendChild(lead);
      const choicePack = packs[currentLang] || packs.zh;
      const beatChoices = (beatId != null && choicePack?.choices?.[String(beatId)]) || null;
      const zhChoices = (beatId != null && packs.zh?.choices?.[String(beatId)]) || null;
      options.forEach((opt, i) => {
        const label = (beatChoices?.[i] && beatChoices[i] !== zhChoices?.[i])
          ? beatChoices[i] : opt;
        const b = document.createElement("button");
        b.textContent = label;
        b.onclick = () => { el.classList.add("hidden"); pick(i); };
        el.appendChild(b);
      });
      el.classList.remove("hidden");
    },
    onChainEnd() {
      const finished = session;
      if (finished?.id != null) {
        progress.read[String(finished.id)] = true;   // sections + extra episodes
      }
      progress.auto = null;
      persistProgress();
      updateContinueUI();
      const autoNext = settings.autoAdvance !== false;
      if (autoNext && finished?.kind === "section") {
        // 1) next story section in the same chapter (skips battle-only stages)
        const nsid = nextSectionId(finished.id);
        if (nsid != null) {
          toast(ui("nextSegment", sectionTitle(nsid)));
          startSection(nsid);
          return;
        }
        // 2) next main-story chapter's first story section
        const sec = data.chapters.sections?.[String(finished.id)];
        const nchap = nextChapterFirstSection(sec?.chapter_id);
        if (nchap != null) {
          toast(ui("nextSegment", sectionTitle(nchap)));
          startSection(nchap);
          return;
        }
      } else if (autoNext && finished?.kind === "extra") {
        const nid = nextExtraId(finished.group, finished.id);
        if (nid != null) {
          startExtra(finished.group, nid);
          return;
        }
      }
      toast(ui("chainEnd"));
    },
  };
}
function tag(sel, value) {
  const el = $(sel);
  if (value) { 
    el.classList.remove("hidden"); 
    const i = el.querySelector("i");
    if (i) i.textContent = value;
  } else el.classList.add("hidden");
}
function renderRich(text) {
  const span = document.createElement("span");
  if (isMonologue(text)) span.className = "mono";
  for (const seg of parseRichText(text)) {
    const s = document.createElement(seg.italic ? "i" : "span");
    if (seg.bold) s.style.fontWeight = "700";
    if (seg.color) s.style.color = seg.color;
    s.textContent = seg.t;
    span.appendChild(s);
  }
  return span;
}
// Translate a speaker display name ("" / 0 / null = narration)
function getTranslatedName(name) {
  if (name === null || name === undefined || name === 0 || name === "") return null;
  return resolveI18n("names", name);
}
// Translate a section/chapter display name
function getTranslatedSection(name) {
  if (!name) return name;
  return resolveI18n("sections", name) ?? name;
}

// Chapter/arc titles (chapter_text) resolve through the packs too.
// Returns "" when there is no usable title so callers can omit the element.
function getTranslatedChapter(text) {
  if (text == null) return "";
  return resolveI18n("chapters", text) ?? String(text);
}
// Modified renderRich with translation support
function renderRichTranslated(beatId, lineIdx, text) {
  const translated = getTranslatedLine(beatId, lineIdx, text);
  const span = document.createElement("span");
  if (isMonologue(text)) span.className = "mono";
  for (const seg of parseRichText(translated)) {
    const s = document.createElement(seg.italic ? "i" : "span");
    if (seg.bold) s.style.fontWeight = "700";
    if (seg.color) s.style.color = seg.color;
    s.textContent = seg.t;
    span.appendChild(s);
  }
  return span;
}
// ---------------------------------------------------------------- side stories
function sideStoryGroups() {
  const ex = data?.chapters?.extra_stories || {};
  const groups = [];
  const intimacy = ex.intimacy || [];
  const byRole = new Map();
  for (const e of intimacy) {
    const role = e.role_name || "";
    if (!byRole.has(role)) { byRole.set(role, []); groups.push({ group: "intimacy", role, entries: byRole.get(role) }); }
    byRole.get(role).push(e);
  }
  for (const [gname, list] of Object.entries(ex)) {
    if (gname === "intimacy") continue;
    if (Array.isArray(list) && list.length) groups.push({ group: gname, role: null, entries: list });
  }
  return groups;
}
function storyGroupTitle(g) {
  if (g.role) return getTranslatedName(g.role) || g.role;
  return g.group === "detec_interactive" ? ui("cases") : g.group;
}
function episodeTitle(g, e, i) {
  if (e.title) return getTranslatedSection(e.title) || e.title;
  if (e.name) return getTranslatedSection(e.name) || e.name;
  return g.group === "detec_interactive" ? ui("caseN", i + 1) : ui("episodeN", i + 1);
}
// --- favorites + view modes (default / unread-first / A-Z / favorites) ----
function isFav(e) { return !!progress.favorites?.[String(e.id)]; }
function toggleFav(e) {
  progress.favorites = progress.favorites || {};
  const k = String(e.id);
  if (progress.favorites[k]) delete progress.favorites[k];
  else progress.favorites[k] = true;
  persistProgress();
}
function storyArt(e) {
  if (e.icon) {
    return `<img class="story-icon" src="${assetUrl("section_icon", e.icon)}" alt="" loading="lazy" onerror="this.remove()">`;
  }
  // icon-less episodes (gift stories / detective cases): first-beat scene
  const bid = e.beats?.[0];
  const scene = bid != null ? data.beats?.[String(bid)]?.scene : null;
  if (scene && data.assets?.scene?.[scene]) {
    return `<img class="story-icon scene" src="${assetUrl("scene", scene)}" alt="" loading="lazy" onerror="this.remove()">`;
  }
  return "";
}
function synopsisFor(e) {
  const bid = e.beats?.[0];
  if (currentLang === "zh") {
    if (e.story_id_des) return e.story_id_des;
    const b = bid != null ? data.beats?.[String(bid)] : null;
    const line = Array.isArray(b?.content)
      ? b.content.find(x => typeof x === "string" && x.trim()) : null;
    return line || "";
  }
  // teaser: the episode's first line in the ACTIVE language only — pack
  // lines never fall back, so an untranslated line shows no synopsis
  // instead of leaking Chinese/other text into en/jp views
  const t = packs[currentLang]?.lines?.[bid];
  return typeof t === "string" && t.trim() ? t : "";
}
function renderStories() {
  const wrap = $("#stories-list");
  if (!wrap) return;
  wrap.innerHTML = "";
  const mode = settings.storiesSort || "default";
  for (const g of sideStoryGroups()) {
    let items = g.entries.map((e, i) => ({ e, i }));
    if (mode === "unread") {
      items = items.filter(x => !progress.read?.[String(x.e.id)])
        .concat(items.filter(x => progress.read?.[String(x.e.id)]));
    } else if (mode === "az") {
      items.sort((a, b) => episodeTitle(g, a.e, a.i)
        .localeCompare(episodeTitle(g, b.e, b.i)));
    } else if (mode === "fav") {
      items = items.filter(x => isFav(x.e));
      if (!items.length) continue;             // hide empty favorite groups
    }
    const sec = document.createElement("section");
    sec.className = "story-group";
    const head = document.createElement("h2");
    head.className = "story-group-title";
    const read = g.entries.filter(e => progress.read?.[String(e.id)]).length;
    head.textContent = `${storyGroupTitle(g)} · ${read}/${g.entries.length}`;
    sec.appendChild(head);
    const grid = document.createElement("div");
    grid.className = "story-grid";
    for (const { e, i } of items) {
      const b = document.createElement("button");
      const isRead = !!progress.read?.[String(e.id)];
      b.className = "story-card" + (isRead ? " read" : "");
      b.dataset.id = String(e.id);
      const syn = synopsisFor(e);
      b.innerHTML = storyArt(e) +
        `<span class="story-name">${isRead ? "✓ " : ""}${esc(episodeTitle(g, e, i))}</span>` +
        `<small class="story-meta">${esc(ui("beatsN", e.beat_count ?? e.beats?.length ?? 0))}</small>` +
        (syn ? `<span class="story-syn">${esc(syn)}</span>` : "") +
        `<span class="story-tools">` +
        (syn ? `<span class="story-tool info" role="button" tabindex="0" title="${esc(ui("synToggle"))}">ℹ</span>` : "") +
        `<span class="story-tool fav${isFav(e) ? " on" : ""}" role="button" tabindex="0" title="${esc(ui("favToggle"))}">★</span>` +
        `</span>`;
      b.onclick = () => startExtra(g.group, e.id);
      const infoBtn = b.querySelector(".story-tool.info");
      if (infoBtn) infoBtn.onclick = (ev) => {
        ev.stopPropagation();
        b.classList.toggle("show-syn");
      };
      const favBtn = b.querySelector(".story-tool.fav");
      if (favBtn) favBtn.onclick = (ev) => {
        ev.stopPropagation();
        toggleFav(e);
        if (mode === "fav") renderStories();
        else favBtn.classList.toggle("on", isFav(e));
      };
      grid.appendChild(b);
    }
    sec.appendChild(grid);
    wrap.appendChild(sec);
  }
  if (!wrap.children.length) {
    const p = document.createElement("p");
    p.className = "hint";
    p.textContent = ui("noFavorites");
    wrap.appendChild(p);
  }
}
function openStories() { renderStories(); show("view-stories"); }

// ---------------------------------------------------------------- gallery / music
function cgNames() {
  return Object.keys(data?.assets?.scene || {}).filter(n => n.startsWith("icon_cg_")).sort();
}
let lightboxIdx = 0;
function cgMeta(name) { return data?.cgs?.[name] || null; }
function cgTitle(name) {
  const m = cgMeta(name);
  if (m?.title) return resolveI18n("cgs", m.title) || m.title;
  const num = /^icon_cg_(\d+)$/.exec(name);
  return num ? `CG #${num[1]}` : name;
}
function cgPosLabel(pos) {
  return pos ? (resolveI18n("cg_pos", pos) || pos) : "";
}
let cgFilter = "all";
function cgFilterChips() {
  const set = new Set();
  for (const m of Object.values(data?.cgs || {})) {
    if (!m.pos) continue;
    set.add(/^\d/.test(m.pos) ? m.pos.split("-")[0] : m.pos);
  }
  return [...set].sort((a, b) => {
    const na = /^\d+$/.test(a), nb = /^\d+$/.test(b);
    if (na && nb) return Number(a) - Number(b);
    if (na !== nb) return na ? -1 : 1;
    return a.localeCompare(b);
  });
}
function cgMatchesFilter(name) {
  if (cgFilter === "all") return true;
  const pos = cgMeta(name)?.pos || "";
  return /^\d+$/.test(cgFilter) ? pos.startsWith(cgFilter + "-") : pos === cgFilter;
}
function renderCgChips() {
  const bar = $("#cg-filter");
  if (!bar) return;
  bar.innerHTML = "";
  const mk = (value, label) => {
    const c = document.createElement("button");
    c.className = "cg-chip" + (cgFilter === value ? " on" : "");
    c.textContent = label;
    c.onclick = () => { cgFilter = value; renderCgGallery(); };
    bar.appendChild(c);
  };
  mk("all", ui("filterAll"));
  for (const chip of cgFilterChips()) {
    mk(chip, /^\d+$/.test(chip) ? chip : cgPosLabel(chip));
  }
}
function renderCgGallery() {
  const grid = $("#cg-grid");
  if (!grid) return;
  renderCgChips();
  grid.innerHTML = "";
  for (const name of cgNames()) {
    if (!cgMatchesFilter(name)) continue;
    const meta = cgMeta(name);
    const pos = meta?.pos ? `<small class="cg-pos">${esc(cgPosLabel(meta.pos))}</small>` : "";
    const b = document.createElement("button");
    b.className = "cg-card";
    b.dataset.name = name;
    b.innerHTML = `<div class="cg-thumb" style="background-image:url(${assetUrl("scene", name)})"></div>` +
      `<span class="cg-label">${esc(cgTitle(name))}${pos}</span>`;
    b.onclick = () => openLightbox(name);
    grid.appendChild(b);
  }
}
function cgCaptionHtml(name) {
  const meta = cgMeta(name);
  if (!meta) return esc(cgLabelFallback(name));
  const title = esc(resolveI18n("cgs", meta.title) || meta.title || cgLabelFallback(name));
  const pos = meta.pos ? `<small class="cg-caption-pos">${esc(cgPosLabel(meta.pos))}</small> ` : "";
  const desc = meta.desc ? `<div class="cg-caption-desc">${esc(resolveI18n("cg_descs", meta.desc) || meta.desc)}</div>` : "";
  return `${pos}<b>${title}</b>${desc}`;
}
function cgLabelFallback(name) {
  const m = /^icon_cg_(\d+)$/.exec(name);
  return m ? `CG #${m[1]}` : name;
}
function openLightbox(name) {
  const names = cgNames();
  if (!names.length) return;
  lightboxIdx = Math.max(0, names.indexOf(name));
  $("#lightbox-img").src = assetUrl("scene", names[lightboxIdx]);
  $("#lightbox-caption").innerHTML = cgCaptionHtml(names[lightboxIdx]);
  $("#lightbox").classList.remove("hidden");
}
function stepLightbox(dir) {
  const names = cgNames();
  if (!names.length) return;
  lightboxIdx = (lightboxIdx + dir + names.length) % names.length;
  openLightbox(names[lightboxIdx]);
}
function closeLightbox() { $("#lightbox")?.classList.add("hidden"); }

let currentTrack = null;
function musicListNames() {
  return Object.keys(data?.assets?.bgm || {}).sort();
}
function renderMusicList(filter = "") {
  const list = $("#music-list");
  if (!list) return;
  const q = String(filter || "").trim().toLowerCase();
  const names = musicListNames().filter(n => !q || n.toLowerCase().includes(q));
  list.innerHTML = "";
  for (const name of names) {
    const row = document.createElement("button");
    row.className = "music-row" + (name === currentTrack ? " playing" : "");
    row.dataset.name = name;
    row.innerHTML = `<span class="music-icon">▶</span><span>${esc(name)}</span>`;
    row.onclick = () => toggleMusic(name);
    list.appendChild(row);
  }
}
function updateMusicControls() {
  const sh = $("#music-shuffle");
  if (sh) sh.classList.toggle("on", !!settings.musicShuffle);
  const st = settings.musicRepeat || "off";
  const rs = $("#music-repeat-state");
  if (rs) rs.textContent = ui({ off: "repeatOff", all: "repeatAll", one: "repeatOne" }[st] || "repeatOff");
  const rb = $("#music-repeat");
  if (rb) rb.classList.toggle("on", st !== "off");
}
function playNextTrack() {
  const names = musicListNames();
  if (!names.length || !currentTrack) return;
  if (settings.musicShuffle) {
    toggleMusic(names[Math.floor(Math.random() * names.length)]);
    return;
  }
  const i = names.indexOf(currentTrack);
  const next = names[i + 1];
  if (next) toggleMusic(next);
  else if (settings.musicRepeat === "all") toggleMusic(names[0]);
  else stopMusic();
}
function updateMusicHighlight() {
  for (const r of document.querySelectorAll(".music-row"))
    r.classList.toggle("playing", r.dataset.name === currentTrack);
}
function toggleMusic(name) {
  const audio = $("#music-audio");
  if (!audio) return;
  if (currentTrack === name) {
    if (audio.paused) audio.play().catch(() => {});
    else audio.pause();
    return;
  }
  currentTrack = name;
  audio.src = assetUrl("bgm", name);
  audio.volume = settings.bgm;
  audio.play().catch(() => {});
  updateMusicHighlight();
}
function stopMusic() {
  const audio = $("#music-audio");
  if (audio) {
    try { audio.pause(); audio.src = ""; } catch {}
  }
  currentTrack = null;
  updateMusicHighlight();
}
function switchGalleryTab(tab) {
  $("#gallery-cg")?.classList.toggle("hidden", tab !== "cg");
  $("#gallery-music")?.classList.toggle("hidden", tab !== "music");
  $("#tab-cg")?.classList.toggle("on", tab === "cg");
  $("#tab-music")?.classList.toggle("on", tab === "music");
  if (tab === "music") renderMusicList();
  else renderCgGallery();
}
function openGallery() {
  show("view-gallery");
  switchGalleryTab("cg");
  renderCgGallery();
  renderMusicList();
}

// ---------------------------------------------------------------- controls
function show(viewId) {
  $$(".view").forEach(v => v.classList.add("hidden"));
  $("#" + viewId).classList.remove("hidden");
  if (viewId !== "view-gallery") stopMusic();
}
function updateAutoSkipButtons() {
  $("#btn-auto").classList.toggle("on", !!player?.auto);
  $("#btn-skip").classList.toggle("on", !!player?.skip);
  $("#speed-select").value = String(player?.speedMultiplier ?? 1);
}
function renderBacklog(filter = "") {
  const list = $("#backlog-list");
  if (!list) return;
  list.innerHTML = "";
  const q = filter.trim().toLowerCase();
  const entries = (player?.backlog ?? []).filter(e => {
    if (!q) return true;
    if ((getTranslatedName(e.name) ?? "").toLowerCase().includes(q)) return true;
    return e.lines.some((l, li) => getTranslatedLine(e.id, li, l).toLowerCase().includes(q));
  });
  for (const e of entries) {
    const div = document.createElement("div");
    div.className = "entry clickable";
    div.title = ui("jumpBack");
    div.onclick = () => jumpToBeat(e.id);
    const name = document.createElement("b");
    name.textContent = getTranslatedName(e.name) ?? ui("narration");
    div.appendChild(name);
    if (data?.beats?.[String(e.id)]?.voice) {
      const vb = document.createElement("span");
      vb.className = "entry-voice";
      vb.textContent = "♪";
      vb.title = ui("replayLine");
      vb.onclick = (ev) => { ev.stopPropagation(); playVoiceOf(e.id); };
      div.appendChild(vb);
    }
    for (let li = 0; li < e.lines.length; li++) {
      const lineDiv = document.createElement("div");
      lineDiv.textContent = getTranslatedLine(e.id, li, e.lines[li]);
      div.appendChild(lineDiv);
    }
    list.appendChild(div);
  }
  if (!entries.length) {
    const none = document.createElement("div");
    none.className = "entry";
    none.textContent = ui("noResults");
    list.appendChild(none);
  }
}
function openBacklog() {
  const s = $("#backlog-search");
  if (s) s.value = "";
  renderBacklog("");
  $("#backlog").classList.remove("hidden");
}

// --- Global search: find any line across chapters + side stories ---------
let locIndex = null;   // beatId -> {kind:"section",sid} | {kind:"extra",group,id}
function ensureLocIndex() {
  if (locIndex) return locIndex;
  locIndex = new Map();
  for (const [sid, sec] of Object.entries(data?.chapters?.sections || {})) {
    for (const key of ["story", "story_after"]) {
      for (const bid of sec.chains?.[key]?.order || []) {
        if (!locIndex.has(bid)) locIndex.set(bid, { kind: "section", sid: Number(sid) });
      }
    }
  }
  for (const [group, entries] of Object.entries(data?.chapters?.extra_stories || {})) {
    for (const e of entries) {
      for (const bid of e.beats || []) {
        if (!locIndex.has(bid)) locIndex.set(bid, { kind: "extra", group, id: e.id });
      }
    }
  }
  return locIndex;
}

/** Search every beat's lines in the active language, then any pack
  (content is hydrated; packs let you find a line by its EN text while
  reading in ZH). */
function globalSearch(q, limit = 50) {
  const query = String(q || "").trim().toLowerCase();
  if (query.length < 2 || !data?.beats) return [];
  const idx = ensureLocIndex();
  const out = [];
  for (const [key, beat] of Object.entries(data.beats)) {
    if (out.length >= limit) break;
    if (!Array.isArray(beat.content)) continue;          // numeric wait beat
    let text = beat.content.find(
      l => typeof l === "string" && l.toLowerCase().includes(query));
    if (!text) {
      for (const l of LANG_FALLBACK) {                  // cross-language pass
        const t = packs[l]?.lines?.[key];
        if (typeof t === "string" && t.toLowerCase().includes(query)) {
          text = t;
          break;
        }
      }
    }
    if (!text) continue;
    const bid = Number(key);
    const loc = idx.get(bid);
    if (!loc) continue;
    out.push({ beatId: bid, lineIdx: -1, text, loc });
  }
  return out;
}

function locationLabel(loc) {
  if (loc.kind === "section") {
    const sec = data.chapters.sections?.[loc.sid];
    const ch = sec ? data.chapters.chapters?.[sec.chapter_id] : null;
    const chap = ch ? getTranslatedChapter(ch.chapter_text) : "";
    const sect = sec?.name ? getTranslatedSection(sec.name) : "";
    return [chap, sect].filter(Boolean).join(" · ") || `#${loc.sid}`;
  }
  const g = sideStoryGroups().find(x => x.group === loc.group);
  const i = g ? g.entries.findIndex(e => e.id === loc.id) : -1;
  if (!g || i < 0) return `#${loc.id}`;
  return `${storyGroupTitle(g)} · ${episodeTitle(g, g.entries[i], i)}`;
}

/** Start the chain that owns the beat, right at that beat. */
function jumpToLocation(loc, beatId) {
  if (!loc) return false;
  if (loc.kind === "section") {
    const sec = data.chapters.sections?.[loc.sid];
    const orders = [sec?.chains?.story?.order, sec?.chains?.story_after?.order]
      .filter(o => Array.isArray(o) && o.includes(beatId));
    if (!orders.length) return false;
    session = { kind: "section", id: loc.sid };
    playChain(orders[0], beatId);
    return true;
  }
  const e = (data.chapters.extra_stories?.[loc.group] ?? []).find(x => x.id === loc.id);
  if (!e || !Array.isArray(e.beats) || !e.beats.includes(beatId)) return false;
  session = { kind: "extra", group: loc.group, id: loc.id };
  playChain(e.beats, beatId);
  return true;
}

function renderSearchResults(results) {
  const box = $("#search-results");
  if (!box) return;
  box.innerHTML = "";
  if (!results.length) {
    const p = document.createElement("p");
    p.className = "hint";
    p.textContent = ui("searchEmpty");
    box.appendChild(p);
    return;
  }
  for (const r of results) {
    const b = document.createElement("button");
    b.className = "search-result";
    const line = document.createElement("span");
    line.className = "result-line";
    line.textContent = r.text;
    const where = document.createElement("small");
    where.className = "result-loc";
    where.textContent = locationLabel(r.loc);
    b.appendChild(line);
    b.appendChild(where);
    b.onclick = () => { closeSearch(); jumpToLocation(r.loc, r.beatId); };
    box.appendChild(b);
  }
}

function openSearch() {
  const input = $("#global-search-input");
  if (input) {
    input.value = "";
    input.placeholder = ui("searchPh");
  }
  renderSearchResults([]);
  $("#search")?.classList.remove("hidden");
  try { input?.focus?.(); } catch {}
}
function closeSearch() { $("#search")?.classList.add("hidden"); }

// --- Bring-your-own assets: the Pages build has no /assets (gitignored),
// so it offers a folder picker for the media the launcher extracted.
async function probeLocalAssets() {
  try {
    const r = await fetch("assets/chapter_icon/story_none.png");
    if (r && r.ok) return;
  } catch {}
  $("#byo")?.classList.remove("hidden");
}
function jumpToBeat(id) {
  if (!player) return;
  const at = player.chain.indexOf(id);
  if (at < 0) return;
  player.stopWait();
  player.idx = at;
  player.renderBeat();
  $("#backlog")?.classList.add("hidden");
}
function replayVoice() {
  if (player?.beat?.id != null) playVoiceOf(player.beat.id);
}
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add("hidden"), 2600);
}
async function setLanguage(lang) {
  if (lang !== "zh" && !PACK_URL[lang]) return;
  currentLang = lang;
  localStorage.setItem("re0-story/lang", lang);
  await loadPack(lang);
  hydrateBeats(lang);
  updateLangUI();
  // Every on-screen label is pack-driven, so re-render what is showing.
  renderLibrary();
  if (lastChapterId != null) renderSections(lastChapterId);
  if (!$("#view-stories")?.classList.contains("hidden")) renderStories();
  if (!$("#view-player").classList.contains("hidden") && player) {
    const b = player.beat;
    if (b?.lines?.length) {
      const box = $("#dialogue");
      box.innerHTML = "";
      box.appendChild(renderRichTranslated(b.id, b.lines.length - 1, b.lines[b.lines.length - 1]));
    }
  }
}
function updateLangUI() {
  const labels = { zh: "中文", en: "English", jp: "日本語" };
  const langCurrent = $("#lang-current");
  if (langCurrent) langCurrent.textContent = labels[currentLang] || currentLang;
  // both the topbar selector and the in-menu one follow the active language
  for (const id of ["#lang-select", "#lang-select-menu"]) {
    const el = $(id);
    if (el) el.value = currentLang;
  }
  applyUiLang();
}

// ---------------------------------------------------------------- UI chrome i18n
// Interface strings (not story content) in all three languages. Elements with
// a data-i18n="key" attribute are filled by applyUiLang(); dynamic messages
// call ui("key", ...args).
const UI = {
  back:        { zh: "← 章節", en: "← Chapters", jp: "← チャプター" },
  narration:   { zh: "旁白", en: "Narration", jp: "ナレーション" },
  choiceLead:  { zh: "做出選擇", en: "Make a choice", jp: "選択してください" },
  noStory:     { zh: "此章節無劇情", en: "No story in this chapter", jp: "このチャプターにストーリーはありません" },
  battleOnly:  { zh: "此關卡為戰鬥關，無劇情", en: "Battle-only stage — no story", jp: "バトル専用ステージ（ストーリーなし）" },
  chainEnd:    { zh: "本章節結束 — Esc 開啟選單", en: "End of chapter — Esc opens the menu", jp: "チャプター終了 — Esc でメニュー" },
  saveFound:   { zh: "存檔已找到: {0} (選單 LOAD 讀取)", en: "Save found: {0} (LOAD in the menu)", jp: "セーブが見つかりました: {0}（メニューの LOAD で読込）" },
  noLine:      { zh: "(無台詞 · beat {0})", en: "(No dialogue · beat {0})", jp: "(台詞なし · beat {0})" },
  events:      { zh: "活動", en: "Events", jp: "イベント" },
  hide:        { zh: "隱藏", en: "HIDE", jp: "非表示" },
  show:        { zh: "顯示", en: "SHOW", jp: "表示" },
  auto:        { zh: "自動", en: "AUTO", jp: "オート" },
  skip:        { zh: "略過", en: "SKIP", jp: "スキップ" },
  log:         { zh: "記錄", en: "LOG", jp: "ログ" },
  save:        { zh: "存檔", en: "SAVE", jp: "セーブ" },
  load:        { zh: "讀取", en: "LOAD", jp: "ロード" },
  backlog:     { zh: "回顧記錄", en: "Backlog", jp: "バックログ" },
  menu:        { zh: "選單", en: "Menu", jp: "メニュー" },
  language:    { zh: "語言", en: "Language", jp: "言語" },
  speed:       { zh: "文字速度", en: "Typewriter speed", jp: "文字速度" },
  instant:     { zh: "瞬間", en: "instant", jp: "即時" },
  menuLoad:    { zh: "讀取存檔", en: "Load save", jp: "セーブを読み込む" },
  menuSave:    { zh: "立即存檔", en: "Save now", jp: "今すぐ保存" },
  menuLibrary: { zh: "返回章節一覽", en: "Back to library", jp: "ライブラリに戻る" },
  hint:        { zh: "空白/Enter 前進 · Backspace 後退 · A 自動 · S 略過 · L 記錄 · F 全螢幕 · Esc 選單",
                 en: "Space/Enter advance · Backspace back · A auto · S skip · L log · F fullscreen · Esc menu",
                 jp: "Space/Enter 進む · Backspace 戻る · A オート · S スキップ · L ログ · F 全画面 · Esc メニュー" },
  noSession:   { zh: "沒有進行中的章節", en: "No active session", jp: "進行中のセッションがありません" },
  saved:       { zh: "已儲存", en: "Saved", jp: "保存しました" },
  noSave:      { zh: "找不到存檔", en: "No save found", jp: "セーブが見つかりません" },
  emptyChain:  { zh: "存檔指向空白章節", en: "Save points to an empty chain", jp: "セーブの先が空です" },
  loaded:      { zh: "已讀取", en: "Loaded", jp: "読み込みました" },
  continue:    { zh: "繼續", en: "Continue", jp: "続きから" },
  gallery:     { zh: "畫廊", en: "Gallery", jp: "ギャラリー" },
  settings:    { zh: "設定", en: "Settings", jp: "設定" },
  cgs:         { zh: "CG 鑑賞", en: "CGs", jp: "CG" },
  music:       { zh: "音樂", en: "Music", jp: "音楽" },
  helpTitle:   { zh: "操作說明", en: "Controls", jp: "操作説明" },
  helpBody:    { zh: "Space / Enter／→：前進　Backspace／←：後退　V：重播語音\nA：自動　S：略過　L：記錄　H：隱藏介面　F：全螢幕\nEsc：選單　?：說明　點擊記錄可跳回該句\n手機：點擊前進；左右滑動前進／後退；上滑開啟記錄；下滑隱藏介面",
                 en: "Space / Enter / →: advance   Backspace / ←: back   V: replay voice\nA: auto   S: skip   L: log   H: hide UI   F: fullscreen\nEsc: menu   ?: help   Click a backlog line to jump back\nTouch: tap to advance; swipe left/right to advance/back; swipe up for backlog; swipe down to hide UI",
                 jp: "Space / Enter／→：進む　Backspace／←：戻る　V：ボイス再生\nA：オート　S：スキップ　L：ログ　H：UIを隠す　F：全画面\nEsc：メニュー　?：ヘルプ　ログ行をクリックで戻る\nタッチ：タップで進む／左右スワイプで進む・戻る／上スワイプでログ／下スワイプでUIを隠す" },
  volBgm:      { zh: "BGM 音量", en: "BGM volume", jp: "BGM 音量" },
  volVoice:    { zh: "語音音量", en: "Voice volume", jp: "ボイス音量" },
  volSfx:      { zh: "音效音量", en: "SFX volume", jp: "効果音音量" },
  textSize:    { zh: "文字大小", en: "Text size", jp: "文字サイズ" },
  sizeSmall:   { zh: "小", en: "Small", jp: "小" },
  sizeMedium:  { zh: "中", en: "Medium", jp: "中" },
  sizeLarge:   { zh: "大", en: "Large", jp: "大" },
  search:      { zh: "搜尋…", en: "Search…", jp: "検索…" },
  noResults:   { zh: "沒有符合的記錄", en: "No matching entries", jp: "該当なし" },
  nextSegment: { zh: "下一段：{0}", en: "Next: {0}", jp: "次へ：{0}" },
  sideStories: { zh: "支線故事", en: "Side Stories", jp: "サイドストーリー" },
  cases:       { zh: "偵探事件", en: "Detective Cases", jp: "探偵事件" },
  caseN:       { zh: "事件 {0}", en: "Case {0}", jp: "事件 {0}" },
  episodeN:    { zh: "第 {0} 話", en: "Episode {0}", jp: "第{0}話" },
  beatsN:      { zh: "{0} 段", en: "{0} beats", jp: "{0} ビート" },
  autoAdvance: { zh: "自動接續下一段", en: "Auto-advance to next segment", jp: "次のセグメントへ自動進行" },
  saveSlot:    { zh: "存檔欄位", en: "Save slot", jp: "セーブスロット" },
  exportSave:  { zh: "匯出存檔", en: "Export save", jp: "セーブを書き出す" },
  importSave:  { zh: "匯入存檔", en: "Import save", jp: "セーブを読み込む" },
  exportAll:   { zh: "匯出全部資料", en: "Export all data", jp: "全データを書き出す" },
  importAll:   { zh: "匯入全部資料", en: "Import all data", jp: "全データを読み込む" },
  search:      { zh: "搜尋", en: "Search", jp: "検索" },
  searchTitle: { zh: "全文搜尋", en: "Search all dialogue", jp: "全文検索" },
  searchPh:    { zh: "搜尋每一句台詞…", en: "Search every line…", jp: "すべての台詞を検索…" },
  searchEmpty: { zh: "輸入至少 2 個字開始搜尋", en: "Type at least 2 characters", jp: "2 文字以上入力してください" },
  byoTitle:    { zh: "載入你的遊戲素材", en: "Load your game assets", jp: "ゲーム素材を読み込む" },
  byoBody:     { zh: "這個線上版本不附帶遊戲媒體。請用啟動器解出你自己的遊戲檔案，然後在此選擇 assets 資料夾。",
                 en: "This online build ships no game media. Extract your copy of the game with the launcher, then pick its assets folder here.",
                 jp: "このオンライン版にはゲームメディアが含まれません。ランチャーで自分のゲームを展開し、assets フォルダを選択してください。" },
  byoPick:     { zh: "選擇 assets 資料夾…", en: "Choose assets folder…", jp: "assets フォルダを選択…" },
  byoLoaded:   { zh: "已載入素材", en: "files loaded", jp: "ファイルを読み込みました" },
  byoReady:    { zh: "素材已載入，可以開始閱讀", en: "Assets loaded — enjoy the story", jp: "素材を読み込みました" },
  synToggle:   { zh: "顯示簡介", en: "Show synopsis", jp: "あらすじを表示" },
  favToggle:   { zh: "收藏", en: "Favorite", jp: "お気に入り" },
  noFavorites: { zh: "還沒有收藏的章節", en: "No favorites yet", jp: "お気に入りはまだありません" },
  filterAll:   { zh: "全部", en: "All", jp: "すべて" },
  replayLine:  { zh: "重播這句語音", en: "Replay this line", jp: "このセリフを再生" },
  statsLine:   { zh: "{0} 行 · {1} 分鐘 · {2}% 完成", en: "{0} lines · {1} min · {2}% complete", jp: "{0} 行 · {1} 分 · {2}% 完了" },
  mediaLine:   { zh: "素材 {0}/{1}", en: "Media {0}/{1}", jp: "メディア {0}/{1}" },
  mediaUnavailable: { zh: "{0} 個在已知版本中不存在", en: "{0} unavailable in any known build", jp: "{0} 件は既知のどの版にもありません" },
  sortDefault: { zh: "預設順序", en: "Default order", jp: "標準順" },
  sortUnread:  { zh: "未讀優先", en: "Unread first", jp: "未読優先" },
  sortAZ:      { zh: "A–Z", en: "A–Z", jp: "A–Z" },
  sortFav:     { zh: "★ 收藏", en: "★ Favorites", jp: "★ お気に入り" },
  whatsNew:    { zh: "更新內容", en: "What's new", jp: "更新情報" },
  musicShuffle:{ zh: "隨機", en: "Shuffle", jp: "シャッフル" },
  repeatOff:   { zh: "關", en: "Off", jp: "オフ" },
  repeatAll:   { zh: "全部", en: "All", jp: "すべて" },
  repeatOne:   { zh: "單曲", en: "One", jp: "1曲" },
  deleteSave:  { zh: "刪除此欄位", en: "Delete slot", jp: "スロットを削除" },
  slotEmpty:   { zh: "(空)", en: "(empty)", jp: "（空）" },
  exported:    { zh: "已匯出存檔", en: "Save exported", jp: "セーブを書き出しました" },
  deleted:     { zh: "已刪除存檔", en: "Save deleted", jp: "セーブを削除しました" },
  badSave:     { zh: "無效的存檔檔案", en: "Invalid save file", jp: "無効なセーブファイル" },
  beatN:       { zh: "第 {0} 句", en: "beat {0}", jp: "{0} 番目" },
  jumpBack:    { zh: "跳回此句", en: "Jump back to this line", jp: "この行へ戻る" },
};

function ui(key, ...args) {
  const e = UI[key];
  let s = (e && (e[currentLang] ?? e.en)) ?? key;
  args.forEach((a, i) => { s = s.split(`{${i}}`).join(String(a)); });
  return s;
}

function applyUiLang() {
  const html = currentLang === "zh" ? "zh-Hant" : currentLang === "jp" ? "ja" : "en";
  if (document.documentElement) document.documentElement.lang = html;
  for (const el of document.querySelectorAll("[data-i18n]")) {
    const k = el.dataset?.i18n;
    if (k) el.textContent = ui(k);
  }
  const hideBtn = $("#btn-hide");
  if (hideBtn) hideBtn.textContent = ui(uiHidden ? "show" : "hide");
  const bs = $("#backlog-search");
  if (bs) bs.placeholder = ui("search");
}
function esc(s) { const A = String.fromCharCode(38); return String(s).replace(/&/g, A + "amp;").replace(/</g, A + "lt;").replace(/>/g, A + "gt;").replace(/"/g, A + "quot;"); }
function slotSummary() {
  const save = store.load(currentSlot);
  if (!save?.session) return ui("slotEmpty");
  const s = save.session;
  if (!data) return String(s.id ?? "");
  let label = String(s.id ?? "");
  if (s.kind === "section") {
    const sec = data.chapters.sections?.[String(s.id)];
    if (sec) label = getTranslatedSection(sec.name) || sec.name || label;
  } else {
    const e = (data.chapters.extra_stories?.[s.group] ?? []).find(x => x.id === s.id);
    if (e) label = e.name ? (getTranslatedSection(e.name) || e.name) : label;
  }
  const when = save.at ? new Date(save.at).toLocaleString() : "";
  return `${label} · ${ui("beatN", (save.idx ?? 0) + 1)} · ${when}`;
}
function updateSlotUI() {
  const sel = $("#save-slot");
  if (sel) sel.value = String(currentSlot);
  const info = $("#save-slot-info");
  if (info) info.textContent = slotSummary();
}
function saveGame() {
  if (!player || !session) return toast(ui("noSession"));
  store.save({ session, idx: player.idx, beatId: player.beat?.id ?? null, at: Date.now() });
  updateSlotUI();
  toast(ui("saved"));
}
function loadGame() {
  const save = store.load();
  if (!save?.session) return toast(ui("noSave"));
  const s = save.session;
  let chain = null;
  if (s.kind === "section") {
    chain = data.chapters.sections[s.id]?.chains?.story?.order;
  } else {
    const e = (data.chapters.extra_stories[s.group] ?? []).find(x => x.id === s.id);
    chain = e?.beats;
  }
  if (!chain?.length) return toast(ui("emptyChain"));
  session = s;
  const startBeat = (save.beatId != null && chain.includes(save.beatId))
    ? save.beatId : chain[Math.min(save.idx ?? 0, chain.length - 1)];
  playChain(chain, startBeat);
  $("#menu").classList.add("hidden");
  updateSlotUI();
  toast(ui("loaded"));
}
function exportSave() {
  const save = store.load();
  if (!save?.session) return toast(ui("noSave"));
  try {
    const blob = new Blob([JSON.stringify(save, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `re-infinite-save-slot${currentSlot}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(a.href); } catch {} }, 2000);
    toast(ui("exported"));
  } catch { toast(ui("noSave")); }
}
function deleteSlot() {
  store.remove();
  updateSlotUI();
  toast(ui("deleted"));
}
async function importSaveFile(file) {
  if (!file) return;
  try {
    const save = JSON.parse(await file.text());
    if (!save?.session) return toast(ui("badSave"));
    store.save(save);
    updateSlotUI();
    toast(ui("loaded"));
  } catch { toast(ui("badSave")); }
}

// --- Full backup: settings + progress + every save slot in one file -----
function buildBackup() {
  const saves = {};
  for (const slot of SAVE_SLOTS) {
    const s = store.load(String(slot));
    if (s) saves[String(slot)] = s;
  }
  return {
    app: "re-infinite-backup",
    version: 1,
    exportedAt: new Date().toISOString(),
    settings: { ...settings },
    progress: { ...progress, read: { ...(progress.read || {}) } },
    saves,
  };
}

/** Apply a backup object. Returns false when it isn't one of ours. */
function applyBackup(b) {
  if (!b || b.app !== "re-infinite-backup") return false;
  if (b.settings && typeof b.settings === "object") {
    settings = { ...SETTINGS_DEFAULTS, ...b.settings };
    persistSettings();
    applySettings();
  }
  if (b.progress && typeof b.progress === "object") {
    progress = { read: {}, auto: null, ...b.progress };
    if (!progress.read) progress.read = {};
    persistProgress();
  }
  for (const [slot, save] of Object.entries(b.saves || {})) {
    if (save?.session && SAVE_SLOTS.includes(Number(slot))) {
      store.save(save, String(slot));
    }
  }
  updateSlotUI();
  renderLibrary();
  return true;
}

function exportBackup() {
  try {
    const blob = new Blob([JSON.stringify(buildBackup(), null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "re-infinite-backup.json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(a.href); } catch {} }, 2000);
    toast(ui("exported"));
  } catch { toast(ui("badSave")); }
}

async function importBackupFile(file) {
  if (!file) return;
  try {
    const b = JSON.parse(await file.text());
    if (!applyBackup(b)) return toast(ui("badSave"));
    toast(ui("loaded"));
  } catch { toast(ui("badSave")); }
}

// --- reading stats + media completeness (Settings panel) -------------------
let pendingLines = 0;
function startStatsTicker() {
  if (startStatsTicker._t) return;
  startStatsTicker._t = setInterval(() => {
    if (!player || document.hidden) return;
    const st = (progress.stats = progress.stats || { sec: 0, lines: 0 });
    st.sec += 10;
    if (pendingLines) { st.lines += pendingLines; pendingLines = 0; }
    persistProgress();
    updateStatsLine();
  }, 10000);
}
function overallCompletion() {
  const secs = Object.entries(data?.chapters?.sections || {})
    .filter(([, s]) => (s.chains?.story?.beat_count ?? 0) > 0);
  if (!secs.length) return 0;
  const read = secs.filter(([sid]) => progress.read?.[String(sid)]).length;
  return Math.round((read / secs.length) * 100);
}
function updateStatsLine() {
  const el = $("#stats-line");
  if (!el) return;
  const st = progress.stats || {};
  el.textContent = ui("statsLine", st.lines || 0,
    Math.round((st.sec || 0) / 60), overallCompletion());
}
function updateMediaLine() {
  const el = $("#media-line");
  if (!el) return;
  const total = Object.values(data?.assets || {})
    .reduce((n, k) => n + (k && typeof k === "object" ? Object.keys(k).length : 0), 0);
  if (!total) { el.textContent = ""; return; }
  const missingMap = data?.missing;
  if (missingMap && typeof missingMap === "object") {
    const miss = Object.values(missingMap)
      .reduce((n, v) => n + (Array.isArray(v) ? v.length : 0), 0);
    el.textContent = ui("mediaLine", total - miss, total)
      + (miss ? ` · ${ui("mediaUnavailable", miss)}` : "");
  } else {
    el.textContent = ui("mediaLine", byoFiles.size, total);
  }
}

// --- what's new: version.json notes, shown once per version ---------------
function maybeShowWhatsNew(version) {
  if (!version?.version || !Array.isArray(version.notes) || !version.notes.length) return;
  let seen = null;
  try { seen = localStorage.getItem("re0-story/seen-version"); } catch {}
  if (seen === version.version) return;
  try { localStorage.setItem("re0-story/seen-version", version.version); } catch {}
  const list = $("#whatsnew-notes");
  if (!list) return;
  list.innerHTML = "";
  const head = document.createElement("div");
  head.className = "whatsnew-ver";
  head.textContent = `v${version.version}${version.date ? " · " + version.date : ""}`;
  list.appendChild(head);
  for (const note of version.notes) {
    const li = document.createElement("li");
    li.textContent = note;
    list.appendChild(li);
  }
  $("#whatsnew")?.classList.remove("hidden");
}

// --- voice helper: play any beat's voice line (backlog ♪, replay) ---------
function playVoiceOf(beatId) {
  const b = data?.beats?.[String(beatId)];
  if (!b?.voice) return false;
  const a = $("#voice-audio");
  if (!a) return false;
  a.src = assetUrl("voice", b.voice);
  a.volume = settings.voice;
  a.play().catch(() => {});
  return true;
}
// ---------------------------------------------------------------- wiring
$("#btn-auto").onclick = () => { if (player) { player.auto = !player.auto; updateAutoSkipButtons(); } };
$("#btn-skip").onclick = () => { if (player) { player.skip = !player.skip; updateAutoSkipButtons(); } };
$("#btn-log").onclick = openBacklog;
// HIDE toggle: hides textbox + media tags (background/portraits stay visible);
// next tap re-shows. Matches client onHide()/onNext(isHide) behavior.
let uiHidden = false;
function toggleHide() {
  uiHidden = !uiHidden;
  $("#textbox").classList.toggle("force-hidden", uiHidden);
  $("#media-tags").style.opacity = uiHidden ? "0" : "";
  $("#btn-hide").classList.toggle("on", uiHidden);
  $("#btn-hide").textContent = ui(uiHidden ? "show" : "hide");
}
$("#btn-hide").onclick = toggleHide;
// click/tap the stage: re-show UI when hidden, otherwise advance
$("#stage").addEventListener("click", (e) => {
  const tgt = e?.target;
  if (tgt?.closest?.("button")) return;
  if (uiHidden && !$("#choices").classList.contains("hidden")) return;
  if (uiHidden) { toggleHide(); return false; }
  if (player && player.state !== "done" && $("#choices").classList.contains("hidden")) player.advance();
});

// touch gestures: tap = advance, swipe ←/→ = advance/back,
// swipe up = backlog, swipe down = hide/show UI
let touchStart = null;
$("#stage").addEventListener("touchstart", (e) => {
  if (!e.touches || e.touches.length !== 1) { touchStart = null; return; }
  const t = e.touches[0];
  touchStart = { x: t.clientX, y: t.clientY, at: Date.now() };
}, { passive: true });
$("#stage").addEventListener("touchend", (e) => {
  const s = touchStart; touchStart = null;
  if (!s) return;
  const t = e.changedTouches?.[0];
  if (!t) return;
  const dx = t.clientX - s.x, dy = t.clientY - s.y;
  const adx = Math.abs(dx), ady = Math.abs(dy);
  const choicesOpen = !$("#choices").classList.contains("hidden");
  if (adx < 30 && ady < 30) {                 // tap
    const tgt = e.target;
    if (tgt?.closest?.("button")) return;
    if (uiHidden) { toggleHide(); return; }
    if (player && player.state !== "done" && !choicesOpen) player.advance();
  } else if (choicesOpen) {
    return;                                   // don't swipe past choices
  } else if (adx > 50 && adx > ady) {         // horizontal swipe
    if (dx < 0) { if (player && player.state !== "done") player.advance(); }
    else player?.back();
  } else if (ady > 50) {                      // vertical swipe
    if (dy < 0) openBacklog(); else toggleHide();
  }
}, { passive: true });
$("#btn-save").onclick = saveGame;
$("#btn-load").onclick = loadGame;
$("#menu-save").onclick = saveGame;
$("#menu-load").onclick = loadGame;
$("#menu-library").onclick = () => { show("view-library"); renderLibrary(); };
$("#btn-back").onclick = () => {
  if (lastChapterId != null) renderSections(lastChapterId);
  else show("view-sections");
};
$("[data-back]").onclick = () => { show("view-library"); renderLibrary(); };
$("[data-close-backlog]").onclick = () => $("#backlog").classList.add("hidden");
$("#btn-search").onclick = openSearch;
$("[data-close-search]").onclick = closeSearch;
const globalSearchInput = $("#global-search-input");
if (globalSearchInput) {
  globalSearchInput.oninput = (e) => renderSearchResults(globalSearch(e.target?.value));
  globalSearchInput.onkeydown = (e) => {
    if (e.key === "Enter") $("#search-results")?.children?.[0]?.click?.();
  };
}
// bring-your-own assets (web demo / Pages build)
$("#byo-pick").onclick = () => $("#byo-input").click();
$("[data-close-byo]").onclick = () => $("#byo").classList.add("hidden");
const byoInput = $("#byo-input");
if (byoInput) byoInput.onchange = (e) => {
  const files = e.target?.files || [];
  let n = 0;
  for (const f of files) {
    const path = f.webkitRelativePath || f.name || "";
    const m = path.match(/(?:^|\/)(scene|portrait|voice|bgm|sound|chapter_icon|section_icon)\/(.+)$/);
    if (!m) continue;
    byoFiles.set(`${m[1]}/${m[2]}`, f);
    n += 1;
  }
  const status = $("#byo-status");
  if (status) status.textContent = `${ui("byoLoaded")}: ${n}`;
  if (n > 0) {
    $("#byo")?.classList.add("hidden");
    renderLibrary();
    toast(ui("byoReady"));
  }
};
// side-stories view mode (default / unread-first / A-Z / favorites)
const storiesSort = $("#stories-sort");
if (storiesSort) storiesSort.onchange = (e) => {
  settings.storiesSort = e.target.value || "default";
  persistSettings();
  renderStories();
};
// jukebox: search, shuffle, repeat + auto-advance on track end
const musicSearch = $("#music-search");
if (musicSearch) musicSearch.oninput = (e) => renderMusicList(e.target?.value || "");
$("#music-shuffle").onclick = () => {
  settings.musicShuffle = !settings.musicShuffle;
  persistSettings();
  updateMusicControls();
};
$("#music-repeat").onclick = () => {
  const order = ["off", "all", "one"];
  settings.musicRepeat = order[(order.indexOf(settings.musicRepeat || "off") + 1) % 3];
  persistSettings();
  updateMusicControls();
};
const musicAudio = $("#music-audio");
if (musicAudio && !musicAudio._endedWired) {
  musicAudio._endedWired = true;
  musicAudio.addEventListener("ended", playNextTrack);
}
$("[data-close-whatsnew]").onclick = () => $("#whatsnew").classList.add("hidden");
$("[data-close-menu]").onclick = () => $("#menu").classList.add("hidden");
$("#speed-select").onchange = (e) => {
  if (!player) return;
  const v = Number(e.target.value);
  player.speedIdx = Math.max(0, SPEED_LEVELS.indexOf(v));
};
// Language selectors (topbar + in-menu) share one handler.
for (const id of ["#lang-select", "#lang-select-menu"]) {
  const el = $(id);
  if (el) el.onchange = (e) => setLanguage(e.target.value);
}

// ---- settings (volumes + text size)
function openSettings() {
  applySettings();
  updateStatsLine();
  updateMediaLine();
  $("#settings").classList.remove("hidden");
}
$("#btn-settings").onclick = openSettings;
$("#menu-settings").onclick = () => { $("#menu").classList.add("hidden"); openSettings(); };
$("[data-close-settings]").onclick = () => $("#settings").classList.add("hidden");
for (const [id, key] of [["#vol-bgm", "bgm"], ["#vol-voice", "voice"], ["#vol-sfx", "sfx"]]) {
  const el = $(id);
  if (el) el.oninput = (e) => {
    settings[key] = Number(e.target.value) / 100;
    persistSettings();
    applySettings();
  };
}
const textSizeSel = $("#text-size-select");
if (textSizeSel) textSizeSel.onchange = (e) => {
  settings.textSize = e.target.value;
  persistSettings();
  applySettings();
};
applySettings();

// ---- side stories / saves extras
$("#btn-stories").onclick = openStories;
$("#stories-back").onclick = () => { show("view-library"); renderLibrary(); };
const slotSel = $("#save-slot");
if (slotSel) slotSel.onchange = (e) => {
  currentSlot = e.target.value;
  try { localStorage.setItem("re0-story/slot", currentSlot); } catch {}
  updateSlotUI();
};
$("#menu-export").onclick = exportSave;
$("#menu-delete").onclick = deleteSlot;
$("#menu-import").onclick = () => $("#import-file").click();
const importFile = $("#import-file");
if (importFile) importFile.onchange = (e) => importSaveFile(e.target?.files?.[0]);
$("#menu-export-backup").onclick = exportBackup;
$("#menu-import-backup").onclick = () => $("#backup-file").click();
const backupFile = $("#backup-file");
if (backupFile) backupFile.onchange = (e) => {
  importBackupFile(e.target?.files?.[0]);
  e.target.value = "";
};
const autoAdvCb = $("#setting-auto-advance");
if (autoAdvCb) autoAdvCb.onchange = (e) => {
  settings.autoAdvance = !!e.target.checked;
  persistSettings();
};
updateSlotUI();

// ---- gallery / music / lightbox / help / continue / backlog search
$("#btn-gallery").onclick = openGallery;
$("#gallery-back").onclick = () => { show("view-library"); renderLibrary(); };
$("#tab-cg").onclick = () => switchGalleryTab("cg");
$("#tab-music").onclick = () => switchGalleryTab("music");
$("#lightbox-close").onclick = closeLightbox;
$("#lightbox-prev").onclick = () => stepLightbox(-1);
$("#lightbox-next").onclick = () => stepLightbox(1);
$("#lightbox").onclick = (e) => { if (e.target === $("#lightbox")) closeLightbox(); };
$("#btn-help").onclick = () => $("#help").classList.remove("hidden");
$("[data-close-help]").onclick = () => $("#help").classList.add("hidden");
$("#btn-continue").onclick = resumeAuto;
const bkSearch = $("#backlog-search");
if (bkSearch) bkSearch.oninput = () => renderBacklog(bkSearch.value);
// ---------------------------------------------------------------- keyboard
window.addEventListener("keydown", (e) => {
  if ($("#view-player").classList.contains("hidden")) return;
  const overlayOpen = ["#backlog", "#menu", "#help", "#settings", "#lightbox"]
    .some(s => !$(s).classList.contains("hidden"));
  if (e.key === "Escape") {
    $("#backlog").classList.add("hidden");
    for (const id of ["#help", "#settings", "#lightbox"]) $(id).classList.add("hidden");
    if (overlayOpen) $("#menu").classList.add("hidden");
    else { updateSlotUI(); $("#menu").classList.remove("hidden"); }
    e.preventDefault();
    return;
  }
  if (overlayOpen) return;
  switch (e.key) {
    case " ": case "Enter": player?.advance(); e.preventDefault(); break;
    case "ArrowRight": player?.advance(); e.preventDefault(); break;
    case "ArrowLeft": player?.back(); e.preventDefault(); break;
    case "Backspace": player?.back(); e.preventDefault(); break;
    case "v": case "V": replayVoice(); break;
    case "a": case "A": $("#btn-auto").click(); break;
    case "s": case "S": $("#btn-skip").click(); break;
    case "l": case "L": openBacklog(); break;
    case "h": case "H": toggleHide(); break;
    case "f": case "F":
      if (document.fullscreenElement) document.exitFullscreen();
      else document.documentElement.requestFullscreen?.();
      break;
  }
});
// global shortcuts (library / gallery): ? toggles help, Escape closes overlays
window.addEventListener("keydown", (e) => {
  const tn = e.target?.tagName;
  if (tn === "INPUT" || tn === "TEXTAREA" || tn === "SELECT") return;
  if (e.key === "/") { e.preventDefault(); openSearch(); return; }
  if (e.key === "?") { $("#help")?.classList.toggle("hidden"); e.preventDefault(); return; }
  if (e.key === "Escape") {
    for (const id of ["lightbox", "help", "settings"]) {
      const el = $("#" + id);
      if (el && !el.classList.contains("hidden")) { el.classList.add("hidden"); e.preventDefault(); return; }
    }
  }
});
boot().catch(err => {
  document.body.innerHTML =
    `<pre style="color:#f88;padding:20px">failed to load data:\n${esc(err.message)}\n\nRun: python3 tools/extract_story.py</pre>`;
});
// Debug/test hook: expose internals (harmless in production)
window.__re0story = {
  get player() { return player; },
  get uiHidden() { return uiHidden; },
  get lang() { return currentLang; },
  get packs() { return packs; },
  get settings() { return settings; },
  get progress() { return progress; },
  startSection, startExtra, setLanguage, playChain,
  getTranslatedLine, getTranslatedName, getTranslatedChapter, getTranslatedSection,
  applySettings, openGallery, renderBacklog, openBacklog,
  nextSectionId, nextExtraId, nextChapterFirstSection,
  openStories, renderStories, updateSlotUI, saveGame, loadGame, deleteSlot,
  openSearch, globalSearch, jumpToLocation, locationLabel,
  assetUrl, registerByo,
  cgTitle, toggleFav, isFav, overallCompletion,
  updateStatsLine, updateMediaLine, playVoiceOf, playNextTrack,
  updateMusicControls, renderMusicList,
  jumpToBeat, replayVoice, autoDelay,
  buildBackup, applyBackup, exportBackup, importBackupFile,
  get slot() { return currentSlot; },
};
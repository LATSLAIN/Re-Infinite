// App wiring: data loading, views (library/sections/player), DOM adapter for
// the engine, keyboard, backlog, save/load.
import { StoryPlayer, SPEED_LEVELS, SPEAK_HILIGHT, isMonologue, parseRichText } from "./player.js";
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);
const store = {
  async json(path) {
    const r = await fetch(path);
    if (!r.ok) throw new Error(`${path}: ${r.status}`);
    return r.json();
  },
  save(data) { localStorage.setItem("re0-story/save", JSON.stringify(data)); },
  load() {
    try { return JSON.parse(localStorage.getItem("re0-story/save")); } catch { return null; }
  },
};
let data = null;
let player = null;
let session = null;   // {kind:'section'|'extra', group?, id}
let lastChapterId = null;   // chapter whose section list is currently shown
let currentLang = localStorage.getItem("re0-story/lang") || "zh";  // "zh" | "en" | "jp"
// ---------------------------------------------------------------- i18n packs
// One pack per language (tools/extract_i18n.py):
//   { lines: {beatId: text}, names: {key: name}, chapters: {...}, sections: {...} }
// zh is the source of truth and always loaded; jp/en load on demand.
const PACK_URL = { zh: "/data/i18n/zh.json", jp: "/data/i18n/jp.json", en: "/data/i18n/en.json" };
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
    const [beats, chapters, assets] = await Promise.all([
      store.json("/data/beats.json"),
      store.json("/data/chapters.json"),
      store.json("/data/assets.json"),
    ]);
    console.log("[boot] data loaded:", { beats: Object.keys(beats).length, chapters: Object.keys(chapters.chapters || {}).length });
    data = { beats, chapters, assets };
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
          const rep = document.createElement("div");
          rep.style.cssText = "position:fixed;inset:20px;z-index:999;background:#000ddf;color:#fff;padding:20px;overflow:auto;font:13px monospace;";
          rep.innerHTML = `<h3>SELFTEST — ${title}</h3>` +
            `<div>beat ${player.beat?.id} · state ${player.state} · uiHidden ${uiHidden}</div>` +
            checks.map(c => `<div>${c}</div>`).join("");
          document.body.appendChild(rep);
        };
        check("boot + renderLibrary", $("#books").children.length > 0);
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
    const save = store.load();
    if (save?.session && !linkSection) toast(ui("saveFound", save.session.id));
    window.__bootDone = true;
  } catch (err) {
    console.error("[boot] ERROR:", err);
    document.body.innerHTML = `<pre style="color:#f88;padding:20px">Boot error:\n${err.message}\n\n${err.stack}</pre>`;
  }
}
// ---------------------------------------------------------------- library
// Card artwork for a chapter: chapter_icon -> the chapter's first story-beat
// background -> a neutral placeholder, so no card is ever blank.
function chapterArtUrl(chapter) {
  if (chapter.chapter_icon) return "/assets/chapter_icon/" + chapter.chapter_icon + ".png";
  const sceneAssets = data.assets?.scene || {};
  for (const sid of chapter.section_ids || []) {
    const order = data.chapters.sections?.[String(sid)]?.chains?.story?.order;
    if (!order?.length) continue;
    const scene = data.beats?.[String(order[0])]?.scene;
    if (scene && sceneAssets[scene]) return "/assets/scene/" + scene + ".png";
  }
  return "/assets/chapter_icon/story_none.png";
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
    btn.innerHTML = '<div class="card-art" style="background-image: url(' + (iconUrl || "") + ');"></div>' +
      '<div class="chapter-info">' +
        '<h3 class="chapter-title">' + esc(titleEn) + '</h3>' +
        (subtitle ? '<p class="chapter-subtitle">' + esc(subtitle) + '</p>' : '') +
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
      evtBtn.innerHTML = '<div class="card-art" style="background-image: url(' + (iconUrl || "") + ');"></div>' +
        '<div class="chapter-info">' +
          '<h3 class="chapter-title">' + esc(titleEn) + '</h3>' +
          (subtitle ? '<p class="chapter-subtitle">' + esc(subtitle) + '</p>' : '') +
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
    const btn = document.createElement("button");
    btn.className = "section-row";
    btn.innerHTML = `<span>${esc(getTranslatedSection(sec.name) ?? sec.name ?? sid)}</span>`;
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
function playChain(chain, fromBeat) {
  show("view-player");
  const at = Math.max(0, chain.indexOf(fromBeat));
  player?.destroy();
  player = new StoryPlayer(beatOf, [...chain], viewAdapter());
  player.start(at);
  updateAutoSkipButtons();
}
// Asset URL helpers
function assetUrl(kind, name) {
  if (!name) return "";
  const base = "/assets";
  if (kind === "portrait") return `${base}/portrait/${encodeURIComponent(name)}%230.png`;
  if (kind === "scene") return `${base}/scene/${encodeURIComponent(name)}.png`;
  if (kind === "voice") return `${base}/voice/${encodeURIComponent(name)}.ogg`;
  if (kind === "bgm") return `${base}/bgm/${encodeURIComponent(name)}.ogg`;
  if (kind === "sound") return `${base}/sound/${encodeURIComponent(name)}.ogg`;
  if (kind === "chapter_icon") return `${base}/chapter_icon/${encodeURIComponent(name)}.png`;
  return "";
}
// DOM adapter for the engine
function viewAdapter() {
  let currentBg = null;
  let bgFadeTimer = null;
  let prevLihui = [null, null, null];
  return {
    _currentBeatId: null,
    _currentBeatLines: null,
    onBeat(b) {
      // auto-clear a stuck HIDE toggle: each new beat re-shows the UI
      if (uiHidden) toggleHide();
      // --- Background with crossfade ---
      if (b.scene) {
        const nextUrl = assetUrl("scene", b.scene);
        const bgImg = $("#bg-img");
        const bgImgNext = $("#bg-img-next");
        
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
        voiceAudio.src = assetUrl("voice", b.voice);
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
            // Crossfade BGM
            bgmAudio.volume = 1;
            const fadeOut = setInterval(() => {
              bgmAudio.volume = Math.max(0, bgmAudio.volume - 0.1);
              if (bgmAudio.volume <= 0) {
                clearInterval(fadeOut);
                bgmAudio.src = nextBgm;
                bgmAudio.volume = 0;
                bgmAudio.play().catch(() => {});
                const fadeIn = setInterval(() => {
                  bgmAudio.volume = Math.min(1, bgmAudio.volume + 0.05);
                  if (bgmAudio.volume >= 1) clearInterval(fadeIn);
                }, 100);
              }
            }, 100);
          } else {
            bgmAudio.src = nextBgm;
            bgmAudio.volume = 1;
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
            se.volume = 0.8;
            se.play().catch(() => {});
          }
        });
      }
      $("#beat-label").textContent = b.label;
      this._currentBeatId = b.id;
      this._currentBeatLines = b.lines;
    },
    onLineStart() { $("#dialogue").textContent = ""; },
    onTextProgress(part) { $("#dialogue").textContent = part; },
    onLineDone(text, last) {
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
    onChainEnd() { toast(ui("chainEnd")); },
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
// ---------------------------------------------------------------- controls
function show(viewId) {
  $$(".view").forEach(v => v.classList.add("hidden"));
  $("#" + viewId).classList.remove("hidden");
}
function updateAutoSkipButtons() {
  $("#btn-auto").classList.toggle("on", !!player?.auto);
  $("#btn-skip").classList.toggle("on", !!player?.skip);
  $("#speed-select").value = String(player?.speedMultiplier ?? 1);
}
function openBacklog() {
  const list = $("#backlog-list");
  list.innerHTML = "";
  const entries = player?.backlog ?? [];
  for (const e of entries) {
    const div = document.createElement("div");
    div.className = "entry";
    const name = document.createElement("b");
    name.textContent = getTranslatedName(e.name) ?? ui("narration");
    div.appendChild(name);
    for (let li = 0; li < e.lines.length; li++) {
      const lineDiv = document.createElement("div");
      lineDiv.textContent = getTranslatedLine(e.id, li, e.lines[li]);
      div.appendChild(lineDiv);
    }
    list.appendChild(div);
  }
  $("#backlog").classList.remove("hidden");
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
}
function esc(s) { const A = String.fromCharCode(38); return String(s).replace(/&/g, A + "amp;").replace(/</g, A + "lt;").replace(/>/g, A + "gt;").replace(/"/g, A + "quot;"); }
function saveGame() {
  if (!player || !session) return toast(ui("noSession"));
  store.save({ session, idx: player.idx, at: Date.now() });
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
  playChain(chain, chain[Math.min(save.idx ?? 0, chain.length - 1)]);
  $("#menu").classList.add("hidden");
  toast(ui("loaded"));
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
// tapping the stage while hidden re-shows the UI
$("#stage").addEventListener("click", () => {
  if (uiHidden && !$("#choices").classList.contains("hidden")) return;
  if (uiHidden) { toggleHide(); return false; }
});
$("#btn-save").onclick = saveGame;
$("#btn-load").onclick = loadGame;
$("#menu-save").onclick = saveGame;
$("#menu-load").onclick = loadGame;
$("#menu-library").onclick = () => show("view-library");
$("#btn-back").onclick = () => show("view-sections");
$("[data-back]").onclick = () => show("view-library");
$("[data-close-backlog]").onclick = () => $("#backlog").classList.add("hidden");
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
// ---------------------------------------------------------------- keyboard
window.addEventListener("keydown", (e) => {
  if ($("#view-player").classList.contains("hidden")) return;
  const overlayOpen = ["#backlog", "#menu"].some(s => !$(s).classList.contains("hidden"));
  if (e.key === "Escape") {
    $("#backlog").classList.add("hidden");
    if (overlayOpen) $("#menu").classList.add("hidden");
    else $("#menu").classList.remove("hidden");
    e.preventDefault();
    return;
  }
  if (overlayOpen) return;
  switch (e.key) {
    case " ": case "Enter": player?.advance(); e.preventDefault(); break;
    case "Backspace": player?.back(); e.preventDefault(); break;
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
  startSection, startExtra, setLanguage, playChain,
  getTranslatedLine, getTranslatedName, getTranslatedChapter, getTranslatedSection,
};
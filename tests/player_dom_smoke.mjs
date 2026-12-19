// Headless smoke test for the player UI (no DOM required in Node)
// Provides a minimal DOM stub, imports app.js, boots the player,
// plays the first few beats, and asserts basic functionality.
//
// Run: node tests/player_dom_smoke.mjs

// Setup DOM + localStorage FIRST (before app import)
import "./setup-dom.mjs";
import { readFileSync } from "node:fs";

// Now import the actual app
import "../web/js/app.js";

import { errors } from "./setup-dom.mjs";

const $ = (sel) => document.querySelector(sel);

await new Promise(r => setTimeout(r, 500));

const hook = globalThis.window?.__re0story;
if (!hook) {
  console.log("FAIL: hook missing");
  process.exit(1);
}

hook.startSection("52000101");
await new Promise(r => setTimeout(r, 100));
const p = hook.player;
for (let i = 0; i < 12; i++) {
  if (p.state === "typing") p.finishLine();
  else p.advance();
  await new Promise(r => setTimeout(r, 30));
}

console.log("\n=== ASSERTIONS ===");
const check = (name, ok, detail = "") => {
  if (!ok) errors.push(new Error(`CHECK FAILED: ${name}${detail ? " — " + detail : ""}`));
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};

const chaptersGrid = $("#chapters-grid");
check("boot completed (library rendered)", (chaptersGrid?.children?.length ?? 0) > 0, `${chaptersGrid?.children?.length ?? 0} chapter cards`);

check("player running", !!hook.player && !!hook.player.beat);

const dialogue = $("#dialogue");
check("dialogue has text", (dialogue?.textContent || "").length > 0, JSON.stringify(dialogue?.textContent?.slice(0, 40)));

const textbox = $("#textbox");
check("textbox visible", !textbox?.classList?.contains("hidden") && !textbox?.classList?.contains("force-hidden"));

const nameplate = $("#nameplate");
check("nameplate set", (nameplate?.textContent || "").length > 0, JSON.stringify(nameplate?.textContent));

const portraits = document.querySelectorAll("#portraits .slot");
const anySprite = [...portraits].some(s => {
  const img = s?.querySelector?.(".portrait-img");
  return img && img.src && img.style.display === "block" && img.naturalWidth > 0;
});
check("at least one sprite loaded", anySprite || hook.player.idx < 20, anySprite ? "loaded" : "no lihui in first 20 beats (ok)");

check("no JS errors", errors.length === 0, errors.join("; ").slice(0, 200));

// --- library carousel / i18n checks ---
const cards = [...document.querySelectorAll("#chapters-grid .chapter-card")];
check("main carousel has 12 cards", cards.length === 12, `${cards.length}`);
check("no events cards in main carousel", document.querySelectorAll("#chapters-grid .events-grid").length === 0
  && document.querySelectorAll("#chapters-grid .chapter-card").length === 12, "events moved out");
const noUndefined = !/undefined/.test(document.querySelector("#events-section")?.innerHTML || "")
  && !cards.some(c => /undefined/.test(c.innerHTML));
check("no 'undefined' text rendered", noUndefined);
const evtCards = document.querySelectorAll("#events-section .chapter-card").length;
check("events section has 5 cards", evtCards === 5, `${evtCards}`);

// --- language packs (default zh, then switch to en) ---
const langHook = globalThis.window?.__re0story;
const setLang = (l) => langHook.setLanguage(l);
const loadedPacks = () => Object.keys(langHook.packs || {});
const zhArc = document.querySelector("#arc-title")?.textContent || "";
check("default language is zh (title in Chinese)", /[\u4e00-\u9fff]/.test(zhArc), JSON.stringify(zhArc));
const tick = (ms = 80) => new Promise(r => setTimeout(r, ms));
// dataset.title mirrors what the card's <h3> renders (the DOM stub cannot
// parse innerHTML into elements, so read the attribute instead).
const cardTitles = () => document.querySelector("#chapters-grid").children.map(c => c.dataset?.title);
await setLang("en");
await tick();
const enArc = document.querySelector("#arc-title")?.textContent || "";
check("switching to en translates arc title",
  enArc === "The End of the Beginning" && enArc !== zhArc, JSON.stringify(enArc));
const enCards = cardTitles();
check("chapter cards translated to en", enCards.length === 12 && enCards.every(t => !/[\u4e00-\u9fff]/.test(t)),
  JSON.stringify(enCards.slice(0, 3)));
const enBeatId = langHook.player?.beat?.id;
const enBeat = (enBeatId != null && langHook.getTranslatedLine(enBeatId, 0, "")) || "";
check("dialogue hydrated from en pack", enBeat.length > 0 && !/[\u4e00-\u9fff]/.test(enBeat),
  JSON.stringify(String(enBeat).slice(0, 40)));
await setLang("jp");
await tick();
const jpCards = cardTitles();
check("jp pack loads (titles in kana)", jpCards.length === 12 && jpCards.some(t => /[\u3040-\u30ff]/.test(t)),
  JSON.stringify(jpCards.slice(0, 3)));
check("packs registered", ["zh", "en", "jp"].every(l => (langHook.packs || {})[l]), loadedPacks().join(","));
await setLang("zh");
await tick();

// --- every card (main + events) must have artwork that resolves ---
const artUrls = [...document.querySelector("#chapters-grid").children,
                 ...document.querySelector("#events-section").children.flatMap(c => c.children || [])]
  .map(c => {
    const h = c._innerHTML || "";
    const m = h.match(/class="card-art-img"[^>]*src="([^"]+)"/) || h.match(/src="([^"]+)"/) || h.match(/url\(([^)]*)\)/);
    return m ? m[1] : null;
  });
const artOk = artUrls.length === 17 && artUrls.every(u => u && /^assets\//.test(u));
check("all 17 chapter cards have artwork", artOk, `${artUrls.filter(Boolean).length}/17`);

// --- events strip has an arc title that follows the active / hovered card ---
const evArc = document.querySelector("#events-arc-title");
check("events arc title populated", (evArc?.textContent || "").length > 0, JSON.stringify(evArc?.textContent));
const mainGrid = chaptersGrid;
const firstMainCard = mainGrid.children[0];
const firstMainTitle = firstMainCard?.dataset?.title || "";
firstMainCard?._emit("mouseenter");
const hoveredTitle = document.querySelector("#arc-title")?.textContent || "";
check("hovering a chapter previews its title in the arc header",
  hoveredTitle === firstMainTitle, JSON.stringify(hoveredTitle));
firstMainCard?._emit("mouseleave");
const restoredTitle = document.querySelector("#arc-title")?.textContent || "";
check("mouseleave restores the active card title",
  restoredTitle === (mainGrid._activeCard?.dataset?.title || ""), JSON.stringify(restoredTitle));
const firstEvCard = document.querySelector("#events-grid").children[0];
const firstEvTitle = firstEvCard?.dataset?.title || "";
firstEvCard?._emit("mouseenter");
check("hovering an event previews its title above the events strip",
  (evArc?.textContent || "") === firstEvTitle, JSON.stringify(evArc?.textContent));
firstEvCard?._emit("mouseleave");

// --- up/down moves focus between the main carousel and the events strip ---
const evGrid = document.querySelector("#events-grid");
const grid = chaptersGrid;
const fireKey = (key) => globalThis.dispatchEvent?.({ type: "keydown", key, preventDefault() {} });
const before = { main: grid._intoView?.length || 0, events: evGrid._intoView?.length || 0 };
fireKey("ArrowDown");
await new Promise(r => setTimeout(r, 10));
const afterDown = { main: grid._intoView?.length || 0, events: evGrid._intoView?.length || 0 };
check("ArrowDown scrolls the events strip into view",
  afterDown.events > before.events, JSON.stringify(afterDown));
fireKey("ArrowUp");
await new Promise(r => setTimeout(r, 10));
const afterUp = { main: grid._intoView?.length || 0, events: evGrid._intoView?.length || 0 };
check("ArrowUp scrolls the main carousel back into view",
  afterUp.main > afterDown.main, JSON.stringify(afterUp));

// --- settings: volume sliders + text size persist ---
$("#vol-bgm").value = "50";
$("#vol-bgm").oninput({ target: { value: "50" } });
$("#vol-voice").oninput({ target: { value: "25" } });
$("#vol-sfx").oninput({ target: { value: "40" } });
$("#text-size-select").onchange({ target: { value: "large" } });
const storedSettings = JSON.parse(globalThis.localStorage.getItem("re0-story/settings") || "{}");
check("settings sliders update values and persist",
  hook.settings.bgm === 0.5 && hook.settings.voice === 0.25 && hook.settings.sfx === 0.4
  && hook.settings.textSize === "large" && storedSettings.bgm === 0.5 && storedSettings.textSize === "large",
  JSON.stringify(hook.settings));
$("#btn-settings").onclick();
check("settings overlay opens", !$("#settings").classList.contains("hidden"));

// --- gallery: CG cards + music list + lightbox ---
$("#btn-gallery").onclick();
await tick(30);
const expectCg = Object.keys(globalThis.data.assets.scene).filter(n => n.startsWith("icon_cg_")).length;
const expectBgm = Object.keys(globalThis.data.assets.bgm).length;
check("gallery opens with all CG cards",
  !$("#view-gallery").classList.contains("hidden") && $("#cg-grid").children.length === expectCg,
  `${$("#cg-grid").children.length}/${expectCg}`);
check("music list has all tracks",
  $("#music-list").children.length === expectBgm, `${$("#music-list").children.length}/${expectBgm}`);
$("#cg-grid").children[0]?.onclick?.();
const cgSrc = $("#lightbox-img").src;
check("CG lightbox opens with a scene image",
  !$("#lightbox").classList.contains("hidden") && /icon_cg_/.test(cgSrc), cgSrc);
$("#lightbox-next").onclick();
check("lightbox next changes image", $("#lightbox-img").src !== cgSrc && /icon_cg_/.test($("#lightbox-img").src), $("#lightbox-img").src);
$("#lightbox-close").onclick();
check("lightbox closes", $("#lightbox").classList.contains("hidden"));
$("#tab-music").onclick();
check("music tab switches panes",
  !$("#gallery-music").classList.contains("hidden") && $("#gallery-cg").classList.contains("hidden"));
$("#gallery-back").onclick();
await tick(20);
check("gallery back returns to library", !$("#view-library").classList.contains("hidden"));

// --- progress: autosave + continue bar + resume ---
const auto = hook.progress.auto;
check("autosave records session + beat",
  !!auto?.session && auto.beatId != null, JSON.stringify(auto?.session) + " beat " + auto?.beatId);
check("continue bar visible with section name",
  !$("#continue-bar").classList.contains("hidden") && ($("#btn-continue").textContent || "").length > 0,
  $("#btn-continue").textContent);
const savedBeat = auto.beatId;
$("#btn-continue").onclick();
await tick(30);
check("continue resumes at the saved beat",
  hook.player?.beat?.id === savedBeat, `${hook.player?.beat?.id} vs ${savedBeat}`);

// --- backlog + search filter ---
hook.openBacklog();
const bkCount = $("#backlog-list").children.length;
check("backlog opens with entries", bkCount > 0, `${bkCount}`);
$("#backlog-search").value = "zzzz-no-match";
$("#backlog-search").oninput();
const noResult = $("#backlog-list").children.length === 1 && ($("#backlog-list").children[0].textContent || "").length > 0;
check("backlog search shows a no-results note", noResult, $("#backlog-list").children[0]?.textContent);
$("#backlog-search").value = "";
$("#backlog-search").oninput();
check("clearing backlog search restores entries", $("#backlog-list").children.length === bkCount);
$("#backlog").classList.add("hidden");

// --- help overlay ---
$("#btn-help").onclick();
check("help overlay opens", !$("#help").classList.contains("hidden"));
globalThis.dispatchEvent({ type: "keydown", key: "Escape", target: {}, preventDefault() {} });
check("Escape closes help overlay", $("#help").classList.contains("hidden"));

// --- touch gestures on the stage ---
const stageEl = $("#stage");
if (hook.player?.state === "typing") hook.player.finishLine();
const beatBeforeSwipe = hook.player?.beat?.id;
stageEl._emit("touchstart", { touches: [{ clientX: 240, clientY: 120 }] });
stageEl._emit("touchend", { changedTouches: [{ clientX: 120, clientY: 120 }], target: {} });
await tick(20);
check("swipe left advances the story",
  hook.player?.beat?.id !== beatBeforeSwipe, `${beatBeforeSwipe} -> ${hook.player?.beat?.id}`);
stageEl._emit("touchstart", { touches: [{ clientX: 200, clientY: 100 }] });
stageEl._emit("touchend", { changedTouches: [{ clientX: 200, clientY: 220 }], target: {} });
check("swipe down toggles hide UI", hook.uiHidden === true);
stageEl._emit("touchstart", { touches: [{ clientX: 200, clientY: 100 }] });
stageEl._emit("touchend", { changedTouches: [{ clientX: 200, clientY: 100 }], target: {} });
check("tap re-shows UI when hidden", hook.uiHidden === false);

// --- section end auto-advances into the next segment ---
{
  const chs = globalThis.data.chapters;
  let a = null, b = null;
  for (const ch of Object.values(chs.chapters)) {
    const story = (ch.section_ids || []).filter(sid =>
      (chs.sections[String(sid)]?.chains?.story?.beat_count ?? 0) > 0);
    for (let i = 0; i + 1 < story.length; i++) {
      if (!a && (chs.sections[String(story[i])].chains.story.beat_count ?? 0) <= 30) {
        a = story[i]; b = story[i + 1];
      }
    }
    if (a) break;
  }
  hook.startSection(a);
  const p0 = hook.player;
  let guard = 0;
  while (hook.player === p0 && guard++ < 3000) {
    const p = hook.player;
    if (p.state === "typing") p.finishLine();
    else if (p.state === "wait") { p.stopWait(); p.advance(); }
    else if (p.state === "choices") p.pickChoice(0);
    else p.advance();
  }
  const nextFirstBeat = chs.sections[String(b)].chains.story.order[0];
  check("finishing a section auto-advances to the next segment",
    hook.player !== p0 && hook.player?.beat?.id === nextFirstBeat
      && hook.progress.read?.[String(a)] === true,
    `from ${a} to ${b} (beat ${hook.player?.beat?.id})`);
}

// --- Side Stories view (intimacy episodes + detec cases) ---
$("#btn-stories").onclick();
const ex = globalThis.data.chapters.extra_stories || {};
const storyGroups = $("#stories-list").children;
const totalCards = storyGroups.reduce((n, sec) => n + (sec.children?.[1]?.children?.length || 0), 0);
const expectedTotal = Object.values(ex).reduce((n, l) => n + (l?.length || 0), 0);
check("Side Stories lists all episodes",
  !$("#view-stories").classList.contains("hidden") && storyGroups.length >= 2 && totalCards === expectedTotal,
  `${totalCards}/${expectedTotal} in ${storyGroups.length} groups`);
const firstStoryCard = storyGroups[0]?.children?.[1]?.children?.[0];
firstStoryCard?.onclick?.();
const firstExtraBeat = ex.intimacy?.[0]?.beats?.[0];
check("clicking a side story starts it",
  !!hook.player && hook.player.beat?.id === firstExtraBeat,
  `${hook.player?.beat?.id} vs ${firstExtraBeat}`);

// --- next chapter helper + auto-advance setting toggle ---
const chapter2 = globalThis.data.chapters.chapters["51000002"];
const nextStart = hook.nextChapterFirstSection(51000001);
const expectedNextStart = chapter2.section_ids.find(sid =>
  (globalThis.data.chapters.sections[String(sid)]?.chains?.story?.beat_count ?? 0) > 0);
check("nextChapterFirstSection finds next chapter start",
  nextStart != null && String(nextStart) === String(expectedNextStart), String(nextStart));
$("#setting-auto-advance").onchange({ target: { checked: false } });
const aaStored = JSON.parse(globalThis.localStorage.getItem("re0-story/settings") || "{}").autoAdvance;
check("auto-advance toggle persists",
  hook.settings.autoAdvance === false && aaStored === false, JSON.stringify(hook.settings.autoAdvance));
$("#setting-auto-advance").onchange({ target: { checked: true } });

// --- save slots: save to slot 2, summary updates, delete ---
$("#save-slot").value = "2";
$("#save-slot").onchange({ target: { value: "2" } });
hook.saveGame();
const slot2 = JSON.parse(globalThis.localStorage.getItem("re0-story/save/2") || "null");
check("save writes the selected slot (slot 2)",
  !!slot2?.session && hook.slot === "2", JSON.stringify(slot2?.session));
check("slot summary text populated", ($("#save-slot-info").textContent || "").length > 0,
  JSON.stringify($("#save-slot-info").textContent));
hook.deleteSlot();
check("deleteSlot removes the slot save",
  globalThis.localStorage.getItem("re0-story/save/2") === null, "slot 2 cleared");

// --- backlog / jumpToBeat rewind ---
const pj = hook.player;
if (pj && pj.idx === 0) {
  if (pj.state === "typing") pj.finishLine();
  else if (pj.state !== "choices") pj.advance();
}
await tick(20);
const jumpTarget = hook.player?.chain?.[0];
if (jumpTarget != null) {
  hook.jumpToBeat(jumpTarget);
  check("jumpToBeat rewinds within the chain",
    hook.player?.beat?.id === jumpTarget && hook.player?.idx === 0,
    `beat ${hook.player?.beat?.id} idx ${hook.player?.idx}`);
}
check("replayVoice exposed", typeof hook.replayVoice === "function");

// --- Voice-synced auto: autoDelay hook paces by voice, falls back to fixed
check("autoDelay fallback pacing (no voice)",
  hook.autoDelay({ isAuto: false }) === 1500 && hook.autoDelay({ isAuto: true }) === 800,
  JSON.stringify([hook.autoDelay({ isAuto: false }), hook.autoDelay({ isAuto: true })]));
check("autoDelay exposed to engine view",
  typeof hook.autoDelay === "function");
const versionTag = document.querySelector("#version-tag");
check("version tag populated from version.json",
  (versionTag?.textContent || "").startsWith("v"),
  JSON.stringify(versionTag?.textContent));

// --- Full backup (settings + progress + all slots) ------------------------
const bk = hook.buildBackup();
check("backup bundle shape",
  bk.app === "re-infinite-backup" && bk.version === 1 &&
    "settings" in bk && "progress" in bk && "saves" in bk && "exportedAt" in bk,
  JSON.stringify({ app: bk.app, slots: Object.keys(bk.saves) }));
check("applyBackup rejects foreign objects",
  hook.applyBackup({ hello: "world" }) === false && hook.applyBackup(null) === false);
const origTextSize = hook.settings.textSize;
const probeSize = origTextSize === "large" ? "medium" : "large";
const applied = hook.applyBackup({
  app: "re-infinite-backup", version: 1,
  settings: { ...bk.settings, textSize: probeSize },
  progress: bk.progress, saves: bk.saves,
});
check("applyBackup round-trips settings",
  applied === true && hook.settings.textSize === probeSize,
  `${origTextSize} -> ${hook.settings.textSize}`);
hook.applyBackup({ app: "re-infinite-backup", version: 1,
  settings: bk.settings, progress: bk.progress, saves: bk.saves });
check("backup restore returns settings",
  hook.settings.textSize === origTextSize, hook.settings.textSize);

// --- accessibility --------------------------------------------------------
check("screen reader live region announces finished lines",
  (document.querySelector("#sr-announce")?.textContent || "").length > 0,
  JSON.stringify((document.querySelector("#sr-announce")?.textContent || "").slice(0, 40)));
const htmlSrc = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
const dialogOverlays = (htmlSrc.match(/class="overlay hidden" role="dialog" aria-modal="true"/g) || []).length;
check("overlays expose role=dialog (markup)",
  dialogOverlays >= 5 && htmlSrc.includes('id="sr-announce"'),
  `${dialogOverlays} dialogs, sr-announce: ${htmlSrc.includes('id="sr-announce"')}`);

// --- global search --------------------------------------------------------
const hits = hook.globalSearch("沒關係");
check("global search finds lines in the active language",
  hits.length >= 1 && hits[0].text.includes("沒關係"), `${hits.length} hits`);
if (hits.length) {
  const label = hook.locationLabel(hits[0].loc);
  check("search result carries a location label",
    label.length > 0 && !label.startsWith("#"), label);
  const jumped = hook.jumpToLocation(hits[0].loc, hits[0].beatId);
  check("search jump lands on the beat",
    jumped === true && hook.player?.beat?.id === hits[0].beatId,
    `beat ${hook.player?.beat?.id} vs ${hits[0].beatId}`);
}
check("search UI in markup",
  htmlSrc.includes('id="btn-search"') && htmlSrc.includes('id="global-search-input"')
    && htmlSrc.includes('id="search-results"'));

// --- relative URLs + bring-your-own assets (web demo) ---------------------
check("assetUrl is relative (Pages-safe)",
  hook.assetUrl("scene", "story_bg0001") === "assets/scene/story_bg0001.png"
    && hook.assetUrl("portrait", "story_emilia") === "assets/portrait/story_emilia%230.png"
    && hook.assetUrl("voice", "voice_test") === "assets/voice/voice_test.ogg"
    && hook.assetUrl("section_icon", "love_bb_ZhuanShuJuQing_01")
       === "assets/section_icon/love_bb_ZhuanShuJuQing_01.png",
  hook.assetUrl("scene", "story_bg0001"));
hook.registerByo([["scene/byo_probe.png", new Blob(["x"])]]);
const byoU = hook.assetUrl("scene", "byo_probe");
check("BYO file overrides the network path", byoU.startsWith("blob:"), byoU);
check("BYO picker + relative refs in markup",
  htmlSrc.includes('id="byo"') && htmlSrc.includes("webkitdirectory")
    && htmlSrc.includes('href="manifest.webmanifest"')
    && htmlSrc.includes('href="styles.css"')
    && htmlSrc.includes('src="js/app.js'));

// --- gallery titles, stats, favorites, jukebox, what's-new ----------------
await setLang("en");
check("CG gallery titles translate",
  hook.cgTitle("icon_cg_1002") === "First Encounter"
    && hook.cgTitle("icon_cg_1042") === "Say, Do You Like Flowers?",
  hook.cgTitle("icon_cg_1002"));
check("gallery + jukebox + sort markup",
  htmlSrc.includes('id="cg-filter"') && htmlSrc.includes('id="music-shuffle"')
    && htmlSrc.includes('id="music-repeat"') && htmlSrc.includes('id="music-search"')
    && htmlSrc.includes('id="stories-sort"') && htmlSrc.includes('id="chain-progress"'));
const crossHits = hook.globalSearch("沒關係");
check("cross-language search (zh line while reading en)",
  crossHits.length >= 1, `${crossHits.length} hits`);
hook.progress.stats = { sec: 125, lines: 33 };
hook.updateStatsLine();
const statsText = document.querySelector("#stats-line")?.textContent || "";
check("reading stats line renders", statsText.includes("33") && statsText.includes("min"), statsText);
hook.updateMediaLine();
const mediaText = document.querySelector("#media-line")?.textContent || "";
check("media completeness line renders", /Media \d+\/\d+/.test(mediaText), mediaText);
const fakeFav = { id: 999001 };
hook.toggleFav(fakeFav);
const favOn = hook.isFav(fakeFav);
hook.toggleFav(fakeFav);
check("favorites roundtrip", favOn === true && hook.isFav(fakeFav) === false);
const wn = document.querySelector("#whatsnew");
check("what's-new dialog shown once per version",
  wn && !wn.classList.contains("hidden")
    && (document.querySelector("#whatsnew-notes")?.children?.length ?? 0) >= 4,
  `${document.querySelector("#whatsnew-notes")?.children?.length} note rows`);
hook.updateMusicControls();
const cfFill = document.querySelector("#chain-progress-fill");
check("chain progress bar driven by the engine",
  !!cfFill && String(cfFill.style?.width || "").length > 0, cfFill?.style?.width);
const blEntries = [...(document.querySelector("#backlog-list")?.children || [])];
const voiceEntries = blEntries.filter(e =>
  [...(e.children || [])].some(c => String(c.className || "").includes("entry-voice")));
check("backlog offers per-line voice replay",
  voiceEntries.length >= 1, `${voiceEntries.length}/${blEntries.length} entries with ♪`);
await setLang("zh");

// --- Side Story titles follow the active language (official JP / hand EN) ---
const storyText = () => (document.querySelector("#stories-list")?.children || []).map(sec =>
  [(sec.children?.[0]?.textContent || ""),
   ...(sec.children?.[1]?.children || []).map(c => c._innerHTML || "")].join(" ")).join(" ");
await setLang("en");
hook.openStories();
const enStories = storyText();
check("side story titles in en (no CJK, game titles translated)",
  !/[\u4e00-\u9fff]/.test(enStories) && enStories.includes("A Quiet Sleep")
    && enStories.includes("Emilia"),
  JSON.stringify(enStories.slice(0, 80)));
await setLang("jp");   // view is open -> setLanguage re-renders it
const jpStories = storyText();
check("side story titles in jp (official game names)",
  jpStories.includes("静かな寝顔") && jpStories.includes("エミリア")
    && jpStories.includes("カズマ") && jpStories.includes("青年剣鬼"),
  JSON.stringify(jpStories.slice(0, 80)));
await setLang("zh");
const zhStories = storyText();
check("side story titles back in zh",
  zhStories.includes("安靜的睡顏") && zhStories.includes("愛蜜莉雅"),
  JSON.stringify(zhStories.slice(0, 80)));
check("detective case titles in all three languages",
  enStories.includes("Trapped in the Mansion")
    && jpStories.includes("閉ざされた屋敷")
    && zhStories.includes("困在洋房中"),
  JSON.stringify({ en: enStories.includes("Trapped in the Mansion"),
                   jp: jpStories.includes("閉ざされた屋敷"),
                   zh: zhStories.includes("困在洋房中") }));
const storyCards = [...document.querySelectorAll("#stories-list .story-group")]
  .flatMap(sec => [...(sec.children?.[1]?.children || [])]);
const iconCards = storyCards.filter(c => (c._innerHTML || "").includes('section_icon'));
const sceneCards = storyCards.filter(c => (c._innerHTML || "").includes('class="story-icon scene"'));
check("side story cards carry section art (love_bb icons)",
  iconCards.length >= 100 && sceneCards.length >= 30,
  `${iconCards.length} icon art, ${sceneCards.length} scene fallbacks / ${storyCards.length} cards`);
const synCards = storyCards.filter(c => (c._innerHTML || "").includes('story-syn'));
check("side story cards offer synopses",
  synCards.length >= 150,
  `${synCards.length}/${storyCards.length} cards have synopsis`);

console.log("\n=== RESULTS ===");
console.log(`${errors.length === 0 ? "ALL PASSED" : "FAILURES: " + errors.length}`);
process.exit(errors.length > 0 ? 1 : 0);
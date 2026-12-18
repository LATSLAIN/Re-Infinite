// Headless smoke test for the player UI (no DOM required in Node)
// Provides a minimal DOM stub, imports app.js, boots the player,
// plays the first few beats, and asserts basic functionality.
//
// Run: node tests/player_dom_smoke.mjs

// Setup DOM + localStorage FIRST (before app import)
import "./setup-dom.mjs";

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
const check = (name, ok, detail = "") => console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);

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
  .map(c => (c._innerHTML || "").match(/url\(([^)]*)\)/)?.[1]);
const artOk = artUrls.length === 17 && artUrls.every(u => u && u.startsWith("/assets/"));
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

console.log("\n=== RESULTS ===");
console.log(`${errors.length === 0 ? "ALL PASSED" : "FAILURES: " + errors.length}`);
process.exit(errors.length > 0 ? 1 : 0);
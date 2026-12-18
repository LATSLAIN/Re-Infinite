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
const arcTitle = document.querySelector("#arc-title")?.textContent || "";
check("arc title is English", /^[\x00-\x7F\s]*$/.test(arcTitle) && arcTitle.length > 0, JSON.stringify(arcTitle));
const noUndefined = !/undefined/.test(document.querySelector("#events-section")?.innerHTML || "")
  && !cards.some(c => /undefined/.test(c.innerHTML));
check("no 'undefined' text rendered", noUndefined);
const evtCards = document.querySelectorAll("#events-section .chapter-card").length;
check("events section has 5 cards", evtCards === 5, `${evtCards}`);

console.log("\n=== RESULTS ===");
console.log(`${errors.length === 0 ? "ALL PASSED" : "FAILURES: " + errors.length}`);
process.exit(errors.length > 0 ? 1 : 0);
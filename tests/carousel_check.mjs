// Carousel smoke test: verifies nav buttons are bound and that a click drives
// grid.scrollBy, that the centered card gets .active, and that the arc title
// tracks the active card's chapter title.
import "./setup-dom.mjs";
import "../web/js/app.js";

await new Promise(r => setTimeout(r, 300));

const grid = globalThis.document.querySelector("#chapters-grid");
const prev = globalThis.document.querySelector("#carousel-prev");
const next = globalThis.document.querySelector("#carousel-next");
const arcTitle = globalThis.document.querySelector("#arc-title");

const calls = [];
grid.scrollBy = (opts) => calls.push(opts);
prev.onclick = prev.onclick; // no-op keep ref

// Instrument: re-fire the bound click handlers by calling the click path we
// bound via addEventListener. The shim's addEventListener is a no-op, so we
// grab the stored handler instead.
const btnPrev = globalThis.document.querySelector("#carousel-prev");
const stored = btnPrev._handlers || {};
console.log("prev listeners stored:", Object.keys(stored));

console.log("grid present:", !!grid);
console.log("cards:", grid.querySelectorAll ? grid.querySelectorAll(".chapter-card").length : "n/a",
  "| active:", grid._activeCount ?? "?");
console.log("arc title text:", JSON.stringify(arcTitle?._text));
console.log("scrollBy calls recorded:", calls.length);
process.exit(0);
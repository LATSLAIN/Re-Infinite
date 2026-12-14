// App wiring: data loading, views (library/sections/player), DOM adapter for
// the engine, keyboard, backlog, save/load.
import { StoryPlayer, SPEED_LEVELS, SPEAK_HILIGHT, isMonologue, parseRichText } from "/js/player.js";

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

// ---------------------------------------------------------------- data boot
async function boot() {
  const [beats, chapters, assets] = await Promise.all([
    store.json("/data/beats.json"),
    store.json("/data/chapters.json"),
    store.json("/data/assets.json"),
  ]);
  data = { beats, chapters, assets };
  renderLibrary();
  const save = store.load();
  if (save?.session) toast(`存檔已找到：${save.session.id}（選單 LOAD 讀取）`);
}

// ---------------------------------------------------------------- library
function renderLibrary() {
  const books = $("#books");
  books.innerHTML = "";
  for (const [bookId, chapterIds] of Object.entries(data.chapters.books ?? {})) {
    const book = document.createElement("div");
    book.className = "book";
    book.innerHTML = `<h2>BOOK ${bookId}</h2>`;
    const grid = document.createElement("div");
    grid.className = "chapter-grid";
    for (const cid of chapterIds) {
      const ch = data.chapters.chapters[cid];
      const btn = document.createElement("button");
      btn.className = "chapter-card";
      btn.innerHTML = `<b>${esc(ch.chapter_text ?? cid)}</b>
        <small>${ch.section_count} sections · ${ch.story_beats} beats</small>`;
      btn.onclick = () => renderSections(cid);
      grid.appendChild(btn);
    }
    book.appendChild(grid);
    books.appendChild(book);
  }
  for (const [group, entries] of Object.entries(data.chapters.extra_stories ?? {})) {
    const sec = document.createElement("div");
    sec.className = "book";
    sec.innerHTML = `<h2>${group.toUpperCase()}</h2>`;
    const grid = document.createElement("div");
    grid.className = "chapter-grid";
    const seen = new Set();
    for (const e of entries) {
      if (!e || seen.has(e.id)) continue;
      seen.add(e.id);
      const btn = document.createElement("button");
      btn.className = "chapter-card";
      btn.innerHTML = `<b>${esc(e.name ?? e.id)}</b><small>${e.beat_count} beats</small>`;
      btn.onclick = () => startExtra(group, e.id);
      grid.appendChild(btn);
    }
    sec.appendChild(grid);
    books.appendChild(sec);
  }
  show("view-library");
}

// ---------------------------------------------------------------- sections
function renderSections(cid) {
  const ch = data.chapters.chapters[cid];
  $("#sections-title").textContent = ch.chapter_text ?? `Chapter ${cid}`;
  const list = $("#section-list");
  list.innerHTML = "";
  for (const sid of ch.section_ids) {
    const sec = data.chapters.sections[sid];
    if (!sec) continue;
    const chain = sec.chains?.story ?? { beat_count: 0 };
    const after = sec.chains?.story_after ?? { beat_count: 0 };
    const btn = document.createElement("button");
    btn.className = "section-row" + (chain.beat_count ? "" : " no-story");
    btn.innerHTML = `<span>${esc(sec.name ?? sid)}</span><small>${
      chain.beat_count ? `${chain.beat_count} beats` : "battle"}${
      after.beat_count ? ` +${after.beat_count} after` : ""}</small>`;
    btn.onclick = () => startSection(sid);
    list.appendChild(btn);
  }
  show("view-sections");
}

// ---------------------------------------------------------------- player
const beatOf = (id) => data.beats[String(id)];

function startSection(sid) {
  const sec = data.chapters.sections[sid];
  const chain = sec.chains.story;
  if (!chain?.order?.length) { toast("此關卡為戰鬥關，無劇情"); return; }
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

// DOM adapter for the engine
function viewAdapter() {
  return {
    onBeat(b) {
      $("#bg-name").textContent = b.sceneShown ? `${b.sceneShown} (Phase 2)` : "scene persists";
      const bgEl = $("#bg");
      bgEl.style.opacity = b.scene ? 0.35 : 1;
      requestAnimationFrame(() => { bgEl.style.opacity = 1; });

      const hilight = b.speek ? (SPEAK_HILIGHT[b.speek] ?? []) : [];
      $$("#portraits .slot").forEach((slot, i) => {
        const name = b.lihui[i] ?? null;
        slot.classList.toggle("on", !!name);
        slot.classList.toggle("dim", !!name && !hilight.includes(i + 1));
        slot.classList.toggle("speaking", !!name && hilight.includes(i + 1));
        slot.querySelector(".asset-tag").textContent = name ? `${name} #0` : "";
      });

      $("#effects").innerHTML = b.effects.length
        ? `<span class="asset-tag">fx ${b.effects.join(" · ")}</span>` : "";

      const box = $("#textbox");
      box.classList.toggle("hidden", b.isWait || b.dialog === 0);
      box.classList.toggle("staging", !b.isWait && b.dialog === 0);
      $("#wait-indicator").classList.toggle("hidden", !b.isWait);
      $("#choices").classList.add("hidden");

      tag("#tag-voice", b.voice);
      tag("#tag-bgm", b.musicShown);
      $("#beat-label").textContent = b.label;
    },
    onLineStart() { $("#dialogue").textContent = ""; },
    onTextProgress(part) { $("#dialogue").textContent = part; },
    onLineDone(text, last) {
      if (!last) return;
      const box = $("#dialogue");
      box.innerHTML = "";
      box.appendChild(renderRich(text));
    },
    onTextStart() { $("#next-mark").style.visibility = "hidden"; },
    onTextDone() { $("#next-mark").style.visibility = "visible"; },
    onNoContent(id) {
      const box = $("#textbox");
      box.classList.remove("hidden");
      $("#next-mark").style.visibility = "visible";
      $("#dialogue").innerHTML = `<span class="mono">（無台詞 · beat ${id}）</span>`;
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
    onChoices(options, pick) {
      const el = $("#choices");
      el.innerHTML = "";
      const lead = document.createElement("div");
      lead.className = "lead";
      lead.textContent = "做出選擇";
      el.appendChild(lead);
      options.forEach((opt, i) => {
        const b = document.createElement("button");
        b.textContent = opt;
        b.onclick = () => { el.classList.add("hidden"); pick(i); };
        el.appendChild(b);
      });
      el.classList.remove("hidden");
    },
    onChainEnd() { toast("本章節結束 — Esc 開啟選單"); },
  };
}

function tag(sel, value) {
  const el = $(sel);
  if (value) { el.classList.remove("hidden"); el.querySelector("i").textContent = value; }
  else el.classList.add("hidden");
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
    name.textContent = e.name ?? "旁白";
    div.appendChild(name);
    div.appendChild(document.createTextNode(e.lines.join("")));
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

const ESC_MAP = { "&": "&amp;", "<": "<lt;", ">": ">gt;", '"': ""quot;" };
function esc(s) { return String(s).replace(/[&<>"]/g, c => ESC_MAP[c]); }

function saveGame() {
  if (!player || !session) return toast("no active session");
  store.save({ session, idx: player.idx, at: Date.now() });
  toast("saved");
}

function loadGame() {
  const save = store.load();
  if (!save?.session) return toast("no save found");
  const s = save.session;
  let chain = null;
  if (s.kind === "section") {
    chain = data.chapters.sections[s.id]?.chains?.story?.order;
  } else {
    const e = (data.chapters.extra_stories[s.group] ?? []).find(x => x.id === s.id);
    chain = e?.beats;
  }
  if (!chain?.length) return toast("save points to an empty chain");
  playChain(chain, chain[Math.min(save.idx ?? 0, chain.length - 1)]);
  $("#menu").classList.add("hidden");
  toast("loaded");
}

// ---------------------------------------------------------------- wiring
$("#btn-auto").onclick = () => { if (player) { player.auto = !player.auto; updateAutoSkipButtons(); } };
$("#btn-skip").onclick = () => { if (player) { player.skip = !player.skip; updateAutoSkipButtons(); } };
$("#btn-log").onclick = openBacklog;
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
// Playback engine — pure state machine, no DOM. The view is injected so this
// module is testable under plain node (tests/player_smoke.mjs).
//
// Semantics recovered from the client (see ../../NOTES.md):
//  - background/music persist between beats when the field is absent
//  - `content` as number = timed pause (portraits + textbox hidden)
//  - `dialog = 0` keeps the style but hides the textbox
//  - `speek` highlights portrait slots (1..3 -> slot; 4..7 -> pairs/all)
//  - choices: list `next`, one target per option; loops return to the choice
//  - `isAuto = 1` advances 0.8s after the line; global auto waits ~1s (2.5s w/ voice)
//  - speed < 1 => 1/speed characters per 60fps frame
//  - backlog: only beats with content[1] non-empty and dialog != 0

export const SPEED_LEVELS = [1, 2, 4, 999];
export const SPEAK_HILIGHT = {
  1: [1], 2: [2], 3: [3], 4: [1, 2], 5: [1, 3], 6: [2, 3], 7: [1, 2, 3],
};

/** Strip Unity rich-text tags to plain segments: [{t, bold, italic, color}] */
export function parseRichText(line) {
  const out = [];
  let i = 0;
  let bold = false, italic = false, color = null;
  while (i < line.length) {
    const lt = line.indexOf("<", i);
    if (lt === -1) { out.push({ t: line.slice(i), bold, italic, color }); break; }
    if (lt > i) out.push({ t: line.slice(i, lt), bold, italic, color });
    const gt = line.indexOf(">", lt);
    if (gt === -1) { out.push({ t: line.slice(lt), bold, italic, color }); break; }
    const tag = line.slice(lt + 1, gt);
    if (tag === "b") bold = true;
    else if (tag === "/b") bold = false;
    else if (tag === "i") italic = true;
    else if (tag === "/i") italic = false;
    else if (tag.startsWith("c")) color = tag.slice(1) || null;
    else if (tag === "/c") color = null;
    i = gt + 1;
  }
  return out.filter(s => s.t !== "");
}

export function isNarration(beat) {
  const n = beat.name;
  return n === undefined || n === null || n === 0 || n === "";
}

/** Monologue text is wrapped in （…） — styled dimmer per PROMPT.md. */
export function isMonologue(text) {
  return text.startsWith("（") && text.endsWith("）");
}

export class StoryPlayer {
  /**
   * @param {(id:number)=>object} beatOf  beat lookup
   * @param {object[]} chain          ordered beat ids of the running chain
   * @param {object} view             DOM adapter (setters + callbacks)
   */
  constructor(beatOf, chain, view) {
    this.beatOf = beatOf;
    this.chain = chain;
    this.view = view;
    this.idx = 0;
    this.auto = false;
    this.skip = false;
    this.speedIdx = 0;
    this.typing = null;      // active typewriter interval
    this.state = "idle";     // idle | typing | wait | choices | done
    this.backlog = [];
    // persisted scene state
    this.bg = null;
    this.music = null;
    this.lihui = [null, null, null];
  }

  get beat() { return this.beatOf(this.chain[this.idx]); }
  get speedMultiplier() { return SPEED_LEVELS[this.speedIdx]; }

  // ---- lifecycle ---------------------------------------------------------

  start(atIdx = 0) {
    this.idx = Math.max(0, Math.min(atIdx, this.chain.length - 1));
    this.renderBeat(true);
  }

  /** Advance (tap / auto). Returns true when the chain ended. */
  advance() {
    if (this.state === "choices") return false;      // engine waits for pickChoice
    if (this.state === "typing") { this.finishLine(); return false; }
    if (this.state === "wait") { this.stopWait(); }
    if (this.idx + 1 >= this.chain.length) {
      this.state = "done";
      this.view.onChainEnd?.();
      return true;
    }
    this.idx += 1;
    this.renderBeat();
    return false;
  }

  /** Back one logged line (Backspace). */
  back() {
    this.stopWait();
    this.idx = Math.max(0, this.idx - 1);
    this.renderBeat();
  }

  destroy() { this.stopWait(); }

  /** Cancel any engine-owned timer (waits / auto pauses). */
  stopWait() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    if (this._typing) { clearInterval(this._typing); this._typing = null; }
    this.view.onWaitStop?.();
  }

  // ---- beat rendering ----------------------------------------------------

  renderBeat(immediate = false) {
    const beat = this.beat;
    this.stopWait();
    this.state = "idle";

    // persisted scene fields
    const sceneChanged = beat.scene && beat.scene !== this.bg;
    if (beat.scene) this.bg = beat.scene;
    if (beat.music) this.music = beat.music;
    // lihui present -> stage exactly (nil = clear that slot); absent -> persist,
    // EXCEPT a background change re-stages the scene (clears slots). The client
    // persists forever, but a new background with stale portraits looks wrong.
    const nextLihui = Array.isArray(beat.lihui)
      ? [0, 1, 2].map(i => beat.lihui[i] ?? null)
      : (sceneChanged ? [null, null, null] : this.lihui);

    // scene effects -> effect layer (names only until Phase 2 assets exist)
    const effects = Array.isArray(beat.scene_effect) ? beat.scene_effect.filter(Boolean) : [];

    const shallow = {
      id: beat.id,
      scene: beat.scene ?? null,
      sceneShown: this.bg,
      effects,
      music: beat.music ?? null,
      musicShown: this.music,
      voice: beat.voice ?? null,
      sound: beat.sound ?? null,
      lihui: nextLihui,
      speek: beat.speek ?? 0,
      name: isNarration(beat) ? null : beat.name,
      dialog: beat.dialog ?? 2,
      isWait: typeof beat.content === "number",
      waitSeconds: typeof beat.content === "number" ? beat.content : null,
      lines: Array.isArray(beat.content) ? beat.content : null,
      choices: beat.choices ?? null,
      nextTargets: Array.isArray(beat.next) ? beat.next : null,
      hasNext: beat.next !== undefined && beat.next !== null,
      speed: Array.isArray(beat.speed) ? beat.speed[0] : 0.2,
      isAuto: beat.isAuto === 1,
      label: `${beat.id} · ${this.idx + 1}/${this.chain.length}`,
    };
    this.lihui = nextLihui;
    this.view.onBeat?.(shallow, immediate);

    // numeric content: timed pause, everything hidden (client lines 977-998)
    if (shallow.isWait) {
      this.state = "wait";
      this.view.onWait?.(shallow.waitSeconds);
      this._timer = setTimeout(() => {
        this._timer = null;
        this.view.onWaitStop?.();
        this.advance();
      }, Math.round(shallow.waitSeconds * 1000));
      return;
    }

    // branching
    if (shallow.choices) {
      this.state = "choices";
      this.view.onChoices?.(shallow.choices, (picked) => this.pickChoice(picked), shallow.id);
      return;
    }

    if (Array.isArray(shallow.lines) && shallow.lines.length) {
      if (shallow.lines[0] !== "" && shallow.dialog !== 0) {
        this.backlog.push({ id: beat.id, name: shallow.name, lines: shallow.lines });
        this.view.onBacklogAppend?.({ id: beat.id, name: shallow.name, lines: shallow.lines });
      }
      this.startTypewriter(shallow);
      return;
    }

    // no content at all (84 beats): show staging box with id, like the client
    this.state = "idle";
    this.view.onNoContent?.(beat.id);
  }

  pickChoice(index) {
    const beat = this.beat;
    const targets = Array.isArray(beat.next) ? beat.next : [beat.next];
    const target = targets[index];
    if (target === undefined || target === null) return this.advance();
    this.view.onBranch?.(beat.id, index, targets[index]);
    // splice the branch target AND its continuation chain into the running
    // chain, so the story keeps playing after the choice instead of ending.
    const continuation = [target];
    const seen = new Set([target]);
    let cur = target;
    while (true) {
      const nb = this.beatOf(cur);
      if (!nb) break;
      const nt = nb.next;
      const nextId = Array.isArray(nt) ? nt[0] : nt;
      if (nextId === undefined || nextId === null || seen.has(nextId)) break;
      seen.add(nextId);
      continuation.push(nextId);
      cur = nextId;
      if (continuation.length > 5000) break;  // safety
    }
    this.chain = this.chain.slice(0, this.idx + 1).concat(continuation);
    this.idx += 1;
    this.renderBeat();
  }

  // ---- typewriter --------------------------------------------------------

  startTypewriter(shallow) {
    const view = this.view;
    view.onTextStart?.();
    const lines = shallow.lines;
    const base = typeof shallow.speed === "number" && shallow.speed > 0 ? shallow.speed : 0.2;
    let charBudget = 0;                       // chars to reveal per ~60fps tick
    if (base < 1) charBudget = Math.max(1, Math.round(1 / base));
    else charBudget = base;
    charBudget = Math.max(1, Math.round(charBudget * this.speedMultiplier));

    let li = 0, ci = 0;
    let text = lines[0] ?? "";
    this.state = "typing";
    this._typing = null;

    const tick = () => {
      ci += charBudget;
      if (ci >= text.length) { this.finishLine(); return; }
      view.onTextProgress?.(text.slice(0, ci));
    };
    const beginLine = () => {
      if (li >= lines.length) { this.finishLine(); return; }
      text = lines[li];
      ci = 0;
      view.onLineStart?.(text);
      if (this.speedMultiplier >= 999 || text.length === 0) { this.finishLine(); return; }
      this._typing = setInterval(tick, 16);
    };
    this._finishLine = () => {
      if (this._typing) { clearInterval(this._typing); this._typing = null; }
      while (li < lines.length) {
        view.onLineDone?.(lines[li], li === lines.length - 1);
        li += 1;
      }
      this.state = "idle";
      view.onTextDone?.(shallow);
      if (this.auto) {
        // The view may sync pacing to the voice line (voice-synced auto);
        // without a hook the historical fixed delays apply.
        const delay = view.autoDelay
          ? view.autoDelay(shallow)
          : (shallow.isAuto ? 800 : 1500);
        this._timer = setTimeout(() => {
          this._timer = null;
          this.advance();
        }, delay);
      }
    };
    beginLine();
  }

  finishLine() { this._finishLine?.(); }
}
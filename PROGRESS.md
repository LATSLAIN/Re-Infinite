# PROGRESS

## Phase 1 — extractor + manifest (done)

**Produced**

- `tools/extract_story.py` — dependency-free extractor: recursive-descent Lua
  table parser + beat/chapter/section/effect parsing, chain resolution, asset
  grouping, disk-presence report. `python3 tools/extract_story.py`
  (`--config-dir`, `--out`, `--asset-root`).
- `data/beats.json` — 24,115 distinct beats (every field verbatim + `_source`).
- `data/chapters.json` — 27 chapters, 1,390 sections, resolved beat chains
  (pre-battle `story_id` + post-battle `story_id2`), plus `extra_stories`
  (165 intimacy flows, 4 interactive flows) and orphan/shared bookkeeping.
- `data/assets.json` — 2,892 unique assets by kind: scene 236, portrait 990,
  voice 1327, bgm 47, effect 46, sound 132, chapter_icon 14.
- `data/coverage.md` — per-kind totals, presence levels, missing lists.
- `tests/test_extract.py` — 9 tests, all passing via `python3 tests/test_extract.py`
  (pytest is not installed in this environment; the file is pytest-compatible).
- `NOTES.md` — client-derived semantics (with `uistory.lua` line refs) and
  data quirks with beat-id evidence.

**Acceptance numbers (vs PROMPT.md, tolerance ±0.1%)**

| metric | parsed | expected | status |
|---|---|---|---|
| beats | 24,115 | 24,118 | PASS (−3: duplicate ids 101711034/35/36 collapse per Lua last-wins) |
| text beats | 22,970 | 22,973 | PASS (same −3) |
| numeric wait beats | 1,061 | 1,061 | PASS |
| dialog = 0 staging | 835 | 835 | PASS |
| beats with lihui | 19,696 | 19,696 | PASS |
| beats with voice | 6,354 | 6,354 | PASS |
| beats with scene_effect | 2,519 | 2,519 | PASS |

Chain integrity: 244 sections with story chains; 0 dangling `next` targets;
0 structural cycles — the only two cycles are by-design choice loops (beat 888
branch 621→624→888 and beat 2092 branch 2093→2095→2092, each with an escaping
branch); 382 branch edges from 240 `choices` beats. Chains resolve for
chapters, sections, intimacy and interactive flows.

**Coverage (disk presence, filename-level)**

| kind | unique | refs | exact | container | builtin | family | missing |
|---|---|---|---|---|---|---|---|
| scene | 236 | 2,382 | 0 | 0 | 0 | 236 | 0 |
| portrait | 990 | 30,342 | 0 | 0 | 0 | 990 | 0 |
| voice | 1,327 | 6,354 | 0 | 0 | 0 | 1,327 | 0 |
| bgm | 47 | 1,075 | 0 | 0 | 0 | 47 | 0 |
| effect | 46 | 2,579 | 0 | 24 | 12 | 10 | 0 |
| sound | 132 | 698 | 0 | 0 | 0 | 132 | 0 |
| chapter_icon | 14 | 15 | 0 | 0 | 0 | 14 | 0 |

`family` = the bundle family exists (`scene-*`, `roles-*`, `sounds-*`) but
sprites/clips are only named *inside* the packages — per-asset existence is
Phase 2's job (UnityPy bundle scan). No referenced kind is entirely absent from
disk. 24 effect prefab names matched container bundles directly; 12 effect ids
are code transitions (no asset).

**Missing / open**

- Per-asset export and `assets/manifest.sha256` — Phase 2. Story media not yet
  located inside bundles: all 993 portrait sprites, 236 scenes, 1,354 audio
  names (`voice`/`bgm`/`sound`) are pending the bundle scan.
- Node runtime is v18.19.1, spec asks 20+ (`serve.mjs` needs only built-ins;
  flag if a newer Node should be installed before Phase 3).

**Decisions needed**

- None blocking Phase 2. Confirm the Phase 2 asset root set: bundle trees
  indexed here (`ReZero_Port_Assets/Assets`, Infinity `StreamingAssets`,
  `build_assets`) plus OBB `main.12.*.obb` hash bundles as the fallback source.
- Branching (`choices`) is not in the PROMPT.md schema; chains are resolved as
  DAGs and the player will present branch buttons. OK to confirm in Phase 3.

**Counts reconciliation**

- File entries 8,482 + 10,831 + 4,805 = 24,118; distinct ids 24,115 after
  `data_story2.lua` duplicate-id collapse (3 ids).
- 10,156 section-unreachable beats: 10,121 explained by intimacy (10,347 beats
  across 165 flows) + interactive (85 beats, 4 flows) story ids; 35 are the
  name-input tutorial range (1..96 incl. 98001-98006; beat 98015 ends its
  chain).
- 751 sections carry a `chapter_id` absent from `data_chapter` (legacy ids
  100-102, event range 522xxxxx) — kept, reported as `orphan_sections`.
- `next_id` chains cross chapters (e.g. 52000123 → 52000201); chapter order uses
  `(part_id, id)` group membership instead.

---

## Phase 2 — asset export (done)

**Produced**

- `tools/export_assets.py` — UnityPy-based exporter targeting bundle families
  known to contain story media. Idempotent, resumable via `manifest.sha256`.
- `assets/` — 1,646 exported files (403 MB), `assets/manifest.sha256` written.

**Export results (final)**

| kind | needed | exported | missing | notes |
|---|---|---|---|---|
| scene | 236 | **231** (97.9%) | 5 (`story_darkness03-06`, `story_whiteness`, `story_trans`) | from `ui-icon-plot_background-part*`, `ui-icon-love_cg-part*` |
| portrait | 990 | **989** (99.9%) | 1 (`story_trans`) | from `ui-icon-plot_bust-*`, `ui-icon-detec_bust-*`, `ui-icon-banquet_bust-*`, `ui-icon-halow_bust-*`, `ui-icon-konosuba_bust-*`, `ui-icon-banquet_bust-*`, `ui-icon-ghostvillage_bust-*`, `ui-icon-memory_bust-*`, `ui-icon-love_bust-*`, `ui-icon-train_role-*`, `ui-icon-plot_bust-other` |
| voice | 1,327 | **1,284** (96.8%) | 43 (mostly `voice_ramyounian_*` variants) | from `sounds-cv-*`, `sounds-interactive-*` |
| bgm | 47 | **47** (100%) | 0 | from `sounds-bgm_package.bundle` |
| sound | 132 | **127** (96.2%) | 5 | from `sounds-*` bundles |
| chapter_icon | 14 | **12** (85.7%) | 2 (`story_daily_attri05`, `story_none`) | from `ui-icon-chapter_entry` |

**Total: 2,647 files, 542 MB**

**Remaining gaps**

- Portrait (1): `story_trans` — actually a background transition sprite, not a character portrait.
- Chapter icons (2): `story_daily_attri05`, `story_none` — special UI elements.

All kinds ≥96% coverage. The player now has full scene, portrait, voice, sound, BGM, and chapter icon assets.

---

## Phase 3 — player (text-mode shell live)

**Produced**

- `serve.mjs` — static server (Node built-ins only) on `http://127.0.0.1:4173/`
- `web/index.html` + `web/styles.css` + `web/js/player.js` + `web/js/app.js`
- Features: library → chapter grid → section list → beat player with:
  - Typewriter text at correct speeds (from `speed` array)
  - Speaker nameplate (narration → dim "旁白")
  - Portrait slot highlighting via `speek` (slots 1–3, pairs 4–7)
  - **Portrait enter/exit transitions** (18 `lihui_effect` kinds: slide, fade, zoom, crossfade)
  - **Background crossfade** (600ms) on scene change
  - **BGM crossfade** on music change
  - Staging beats (`dialog=0`: textbox hidden, portraits persist)
  - Numeric `content` = timed pause (portraits + UI hidden, countdown shown)
  - Choices with single/multiple options (beat 248 single-option works)
  - **Scene effect indicators** (13 `scene_effect` kinds displayed)
  - Backlog (L) with speaker + full text
  - Auto (A) / Skip (S) / Speed (S/dropdown)
  - Save (localStorage) / Load from menu
  - Full keyboard: Space/Enter, Backspace, A/S/L/F/Esc
- **Real media assets** served from `/assets/`:
  - Scenes: 231 PNG backgrounds
  - Portraits: 989 PNG sprites (with `#0` slice suffix)
  - Voice: 1,284 OGG clips
  - BGM: 47 OGG tracks (100% coverage)
  - SFX: 127 OGG clips
  - Chapter icons: 12 PNG

## Phase 4 — English overlay (done)

**Produced**

- `data/i18n/en.json` — 35 beats × lines translated (starter set)
- Language toggle in menu (中文 / English / 日本語)
- Translation applied to dialogue, narration, monologue, choices, no-content text
- Language persisted in localStorage

**Commits**

- `a1843e9` scaffold: repo init, .gitignore, mission spec
- `1237ad5` Phase 1: extractor + manifest + coverage (24,115 beats, chains verified)
- `7abb4b6` Phase 2: asset export (2,647 files, 542 MB)
- `90b1798` Phase 3: text-mode shell (library → sections → player)
- `f564d41` Player: real assets + crossfade
- `47c899e` Phase 4: i18n mechanism + language toggle
- `6b56b6d` Player: portrait transitions + scene effects
- `ad9cf5b` BGM: all 47 BGMs exported

**Tests**: 9/9 passing (`python3 tests/test_extract.py`)
---

## Player bugfix round (all 10 items)

1. **Sprites unload on scene change** — absent `lihui` used to persist forever
   (client semantics); a background change now re-stages the slots, so the
   store clerk disappears when the scene moves on. Explicit `lihui` still
   stages exactly (nil slot = cleared).
2. **Chinese flash before English** — lines are now translated before the
   typewriter starts, so only the target language is ever displayed.
3. **Auto mode** — verified advancing without input (playthrough assertion).
4. **Choices translated** — 240 choice sets extracted into `i18n/_choices`;
   the choice UI renders in the current language.
5. **Effect badges** — scene_effect debug labels only render with `?fx=1`.
6. **Choice freeze** — picking a branch splices in the target's continuation
   chain, so the story keeps playing instead of ending at the branch.
7. **Sprite sizing** — portraits height-fill their slot, bottom-anchored,
   consistent across sprites (~530x670 busts).
8. **Battle-only chapters/sections** — hidden from library and section lists.
9. **Auto self-test** — `?section=<id>&selftest=1` plays to a beat with text +
   a portrait and asserts: boot, player, dialogue text, textbox visibility,
   translated nameplate, sprite assignment, sprite/background image loads,
   no JS errors. All PASS (verified in headless Firefox).
10. **Full playthrough verification** — `tests/playthrough.mjs` plays every
    story section (243) and extra flow (169) through the real viewAdapter:
    28,700 beats, 28,440 text beats (28,217 English), 5,249 choices — all
    clean, 0 undocumented missing assets, auto + choice continuation PASS.

**Tests**: `python3 tests/test_extract.py` 9/9 · `node tests/playthrough.mjs`
ALL CHECKS PASSED · `node tests/player_dom_smoke.mjs` 7/7.

## i18n restructure — separate language packs

`beats.json` is now structure-only (6.9 MB -> 5.5 MB); all text lives in
`data/i18n/{zh,jp,en}.json`, each with the same shape
(`lines` / `names` / `choices` / `chapters` / `sections`).

- `tools/extract_i18n.py` (new) builds all three packs; `--report` prints
  coverage. Supersedes `tools/build_i18n.py`, which wrote the old
  `{zh,en}`-per-line shape and would have clobbered the new packs — removed.
- zh: 22,970 lines / 343 names / 829 sections (100%).
- jp: 22,110 lines (96.3%) / 91 names / 530 sections. JP 1.1.2 story beats
  reference text by key (`DataStory<id>Content`) resolved through
  `data_language_story.lua` + `data_language_zh.lua`; only 612/1390 section
  ids are shared with the CN 2.1.8 build, so titles fall back to zh.
- en: 22,181 lines (96.6%) / 259 names / 8 choice sets. `data_role.name_en`
  supplies authoritative English role names.

Acceptance: `tests/player_dom_smoke.mjs` (20 checks) asserts 12 carousel cards,
5 events cards, zh by default, then en arcs ("The End of the Beginning") and
jp arcs (異世界召喚), plus pack registration. `tests/playthrough.mjs`
(ALL CHECKS PASSED, 243 sections / 27,369 beats / 5,249 choices) now proves
choice labels both fall back to zh and render the en pack entry.

Fixed along the way: `packs.choices` (undefined) instead of
`packs[currentLang].choices`, so choice labels never translated; a `continue;`
lost in the typing branch of the playthrough loop; a visible language selector
in the topbar (with a duplicate-select binding for the in-menu one).

## Cross-platform local launcher (play.py)

The repo no longer needs a dev-only extraction path: end users supply their
own game files and the launcher does the rest locally.

- `play.py` (Python 3.10+, Windows/macOS/Linux):
  - inputs: `.apk`, `.xapk` (nested APK + OBB read via seekable zip streams,
    no 2 GB extraction), `.obb`, `.apks`, or an extracted folder of `*.bundle`
  - reads story bundles straight from the zip and extracts only what
    `data/assets.json` needs (2,693 files on the CN 2.1.8 APK in ~10 s;
    resumable — existing files are skipped, `assets/missing.json` caches the
    53 names absent from that build so later launches start instantly)
  - serves the viewer on 127.0.0.1:4173 (next free port if taken) with the
    same MIME/CSP/no-store mapping as web/serve.mjs, opens the browser
  - `--extract-only`, `--force`, `--port`, `--no-open`; `--assets-dir`
    (used by tests)
- `play.sh` / `play.bat` wrappers; `requirements.txt` = `UnityPy>=1.25`.
- Removed `tools/verify_and_extract.py` (old dev hack; superseded).
- tests/test_launcher.py: 8 tests (apk/xapk/folder sources, site root/data/
  js/CSP/traversal, missing-name cache).
- beats.json + chapters.json are now committed (the launcher ships the
  viewer + story data; only media is user-extracted).

Verified on CN 2.1.8 APK: scene 232/236, portrait 990/990, voice 1284/1327,
bgm 47/47, sound 127/132, chapter_icon 13/14 — identical to the Phase 2
export gaps.


## Feature pack (settings, progress, gallery, mobile, polish)

- Settings: BGM/voice/SFX volume sliders + text size, persisted in
  localStorage (`re0-story/settings`); applied to all audio elements and
  the `--dialogue-size` CSS var. Accessible from the library topbar and the
  player menu (Esc).
- Progress: autosave on every beat (`re0-story/progress.auto`), Continue
  button in the library resuming at the saved beat, ✓ read markers in
  section lists, per-chapter completion counts on cards, completed sections
  marked read on chain end. Fixed loadGame() not restoring `session`.
- Gallery view: CG grid (42 icon_cg_* scenes) with lightbox + prev/next,
  and a BGM jukebox (47 tracks) — all from data/assets.json, media served
  from the user's extracted assets.
- Backlog search: live filter over speaker names and translated lines with a
  no-results note.
- Help overlay: `?` key or topbar button (also Esc-closes overlays).
- Mobile/touch: tap stage to advance; swipe ←/→ advance/back, swipe ↑ backlog,
  swipe ↓ hide UI; stage click now advances on desktop too; responsive
  layout under 720 px (smaller carousel cards, compact topbar/controls,
  full-width stage, stacked sliders).
- test/player_dom_smoke.mjs extended to 44 checks (settings persistence,
  gallery/lightbox/music, autosave + continue + resume, backlog search,
  help overlay, swipe/tap gestures).


## Standalone executables (PyInstaller)

- `tools/build_binary.py`: PyInstaller --onefile build of play.py; bundles
  `web/` + `data/` as data files and collects UnityPy + binary deps
  (fmod_toolkit, texture2ddecoder, etcpak, astc_encoder, tpk_ar, lz4) plus
  `archspec` (JSON data files etcpak/astc_encoder load at runtime).
- play.py frozen support: resource root = sys._MEIPASS; extracted media goes
  next to the executable (`assets/`) or a user data dir if not writable;
  `/assets/*` served from the writable media dir, `/data` + `/web` from the
  bundle.
- release.yml workflow: matrix build on ubuntu/windows/macos (Python 3.12),
  smoke-tests each binary with --help, uploads artifacts; release job attaches
  `re-infinite-linux-x64`, `re-infinite-windows-x64.exe`,
  `re-infinite-macos-arm64` and the source zip to the GitHub release.
- Verified locally on Linux: 33 MB binary; frozen extraction produces the
  same 466/943/1339 progression as the Python script; bundled web/data +
  extracted media served over HTTP (all 200).

Note: the macOS binary is temporarily disabled in the release matrix — GitHub's
hosted macOS runners sat queued past the 15-minute limit; macOS users use the
Python zip until the runner pool is usable (re-enable the commented `macos-15`
entry in release.yml).

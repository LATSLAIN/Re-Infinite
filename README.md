# re0-story — offline story viewer for Re:Zero INFINITY (CN 2.1.8)

Landing page: **https://latslain.github.io/Re-Infinite/**

Fan project, non-commercial. Game assets are **not** redistributed here: this
repo holds code, data, tests and the launcher only. Story media is extracted
locally from the copy of the game **you** own. Re:Zero © White Fox / Kadokawa /
Komoejoy; this is a viewer, not a redistribution.

## Quick start

**Requirements:** Python 3.10+ (Windows, macOS or Linux).

```sh
# 1. Install the extractor dependency (once)
python -m pip install -r requirements.txt        # on macOS/Linux use python3

# 2. Point the launcher at your own game file
python3 play.py /path/to/game.apk                # or .xapk / .obb / extracted folder
python3 play.py                                  # or run with no argument and paste the path
```

On Windows you can also double-click `play.bat`, on macOS/Linux run `./play.sh`.
The launcher:

1. reads your `.apk` / `.xapk` (inner APK + OBB) / `.obb` / extracted game
   folder — the bundles are read straight from the archive, nothing is uploaded;
2. scans the story bundles (`ui-icon-plot_bust-*`, `story_bg*`, sounds-*,
   `ui-icon-chapter_entry*`) and extracts only the files the viewer needs into
   `assets/` (resumable; re-running skips what is already there);
3. serves the viewer on `http://127.0.0.1:4173/` and opens your browser.

Options: `--extract-only` (no server), `--force` (re-extract everything),
`--port N`, `--no-open`.

The viewer's UI and story text (`data/*.json`) ship in the repo; the media
(backgrounds, portraits, voice, BGM, SFX, chapter art) comes from your own
game file via the launcher.

### Standalone executables (no Python needed)

Self-contained single-file builds are attached to the
[latest release](https://github.com/LATSLAIN/Re-Infinite/releases/latest):

| Platform | File |
|---|---|
| Windows x64 | `re-infinite-windows-x64.exe` |
| Linux x64 | `re-infinite-linux-x64` (run `chmod +x` first) |

macOS isn't in the release yet — use the Python zip there for now (`python3 play.py game.apk`).

Run the executable with your game file as the argument, or drag the game file
onto it. It extracts the story media into an `assets/` folder next to the
executable and opens the viewer — Python, UnityPy and the viewer are all bundled.
If an `assets/` folder is already there, just run the executable with no
arguments and it starts the viewer immediately.

Build locally with `pip install pyinstaller && python tools/build_binary.py`
(output in `dist/`).

## Supported game builds

The launcher reads `.apk` / `.xapk` / `.obb` files or an extracted game
folder. Known builds are sha256-verified locally before extraction (files
never leave your machine); anything unrecognized proceeds best-effort instead
of being blocked, so future game versions keep working:

| Client | File | Story | Voice/BGM |
|---|---|---|---|
| CN 2.1.8 (reference) | `CN_com.skymoons.re0.MC_2.1.8.apk` | full | yes |
| JP 1.1.2 | `…INFINITY_1.1.2_APKPure.xapk` | partial — older build | yes |
| TW 2.2.0 | `TW_com.skymoons.re0.tw_2.2.0.xapk` | full visuals | no — this XAPK ships no audio bundles |
| KR / bilibili | `main.12.*.obb` | none — config-only OBB, refused with a hint to use the game APK | — |

The hash table lives in `data/known_builds.json`; media the current build
doesn't contain falls back to placeholders in the viewer (never a crash).

## Features

- **Story playback** — dialogue, portraits, backgrounds, voice, BGM, SFX, scene
  effects, choices, auto/skip/speed, backlog (with search), hide-UI, fullscreen
- **Library carousel** — ornate arc cards for the 12 main chapters plus an
  events strip, with keyboard navigation (arrows / Enter) and hover titles
- **Three languages** — 中文 / English / 日本語, switchable at any time
- **Continue & progress** — autosaves your beat, "Continue" button in the
  library, ✓ read markers and per-chapter completion counts
- **Settings** — BGM / voice / SFX volume sliders and text size, persisted
- **Gallery** — 42 CG illustrations in a lightbox viewer, plus a music player
  for all 47 BGM tracks
- **Global search** — find any line across chapters and side stories in any
  language (press `/`), then jump straight to that beat
- **CG gallery with official titles** — all 42 illustrations with their game
  titles, descriptions and chapter filters, plus a jukebox with search,
  shuffle and repeat
- **Favorites & reading stats** — star episodes, sort modes (unread / A–Z /
  favorites), reading time and completion in Settings, full backup export
- **Mobile / touch** — tap to advance, swipe left/right to advance/back,
  swipe up for backlog, swipe down to hide UI; responsive phone layout
- **Controls help** — `?` or the `?` button shows keyboard/touch shortcuts

## Layout

```
play.py                  cross-platform launcher (extract + local server + open browser)
play.sh / play.bat       launcher wrappers for macOS/Linux and Windows
requirements.txt         Python deps for the launcher (UnityPy)
tools/extract_story.py   Phase 1: Lua config -> data/*.json + coverage.md
tools/extract_i18n.py    i18n packs: data/i18n/{zh,jp,en}.json
tools/export_assets.py   developer asset exporter (bundle roots / manifest)
tests/test_extract.py    acceptance tests (pytest or plain python3)
data/                    generated artifacts (beats/chapters large -> gitignored)
assets/                  media extracted from the user's own copy (gitignored)
web/ serve.mjs           viewer + Node dev server (serve.mjs)
NOTES.md                 client-derived semantics + data quirks (with evidence)
PROGRESS.md              milestone log with acceptance numbers
```

## Languages

One pack per language in `data/i18n/`, all with the same shape:

```json
{ "lines": {"<beat_id>": "text"},
  "names": {"<zh_key>": "display name"},
  "choices": {"<beat_id>": ["opt0", "opt1"]},
  "chapters": {"<zh_title>": "title"},
  "sections": {"<zh_name>": "name"} }
```

| pack | source | coverage |
|------|--------|----------|
| `zh.json` | TW client Lua (`data_story*.lua`, `data_chapter/section.lua`) | 100% — 22,970 lines, 343 names |
| `jp.json` | JP client `jp_tree` (`DataStory<id>Content` keys) | 96.3% lines, 91 names, 14/27 chapters |
| `en.json` | translated story scripts + `data_role.name_en` | 96.6% lines (rest are `……`), 259 names, 240/240 choice sets |

`beats.json` holds structure only (scene/effects/choices/next); all text comes
from the packs, so `zh` is both the fallback language and the key space for
speaker names. Missing entries fall back `current → zh → en → jp`, so a JP beat
added after the JP 1.1.2 build (or an untranslated EN line) still renders.

Regenerate with `python3 tools/extract_i18n.py` (`--report` for coverage only).
Switch language with the selector in the topbar or the menu (Esc).

## Developer quick start

```sh
python3 tools/extract_story.py     # needs the read-only TW dump (default path)
python3 tests/test_extract.py      # 9 acceptance tests
node tests/playthrough.mjs         # full playthrough (243 sections)
node tests/player_dom_smoke.mjs    # DOM smoke test (24 checks)
node web/serve.mjs                 # dev server at http://127.0.0.1:4173/
```

See `PROGRESS.md` for current status and `NOTES.md` for the exact playback
semantics recovered from the client (`uistory.lua`).

# re0-story — offline story viewer for Re:Zero INFINITY (CN 2.1.8)

Fan project, non-commercial. Game assets are **not** redistributed here: this
repo holds code, schemas, tests and manifests only. Story media stays in the
ignored `assets/` dir, exported locally by Phase 2 from the user's own client
dump. Re:Zero © White Fox / Kadokawa / Komoejoy; this is a viewer, not a
redistribution.

## Layout

```
tools/extract_story.py   Phase 1: Lua config -> data/*.json + coverage.md
tools/extract_i18n.py    i18n packs: data/i18n/{zh,jp,en}.json
tests/test_extract.py    acceptance tests (pytest or plain python3)
data/                    generated artifacts (beats/chapters large -> gitignored)
assets/                  Phase 2 exports (gitignored)
web/ serve.mjs play.*    Phase 3 player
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

## Quick start

```sh
python3 tools/extract_story.py     # needs the read-only TW dump (default path)
python3 tests/test_extract.py      # 9 acceptance tests
```

See `PROGRESS.md` for current status and `NOTES.md` for the exact playback
semantics recovered from the client (`uistory.lua`).
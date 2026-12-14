# re0-story — offline story viewer for Re:Zero INFINITY (CN 2.1.8)

Fan project, non-commercial. Game assets are **not** redistributed here: this
repo holds code, schemas, tests and manifests only. Story media stays in the
ignored `assets/` dir, exported locally by Phase 2 from the user's own client
dump. Re:Zero © White Fox / Kadokawa / Komoejoy; this is a viewer, not a
redistribution.

## Layout

```
tools/extract_story.py   Phase 1: Lua config -> data/*.json + coverage.md
tests/test_extract.py    acceptance tests (pytest or plain python3)
data/                    generated artifacts (beats/chapters large -> gitignored)
assets/                  Phase 2 exports (gitignored)
web/ serve.mjs play.*    Phase 3 player (not built yet)
NOTES.md                 client-derived semantics + data quirks (with evidence)
PROGRESS.md              milestone log with acceptance numbers
```

## Quick start

```sh
python3 tools/extract_story.py     # needs the read-only TW dump (default path)
python3 tests/test_extract.py      # 9 acceptance tests
```

See `PROGRESS.md` for current status and `NOTES.md` for the exact playback
semantics recovered from the client (`uistory.lua`).
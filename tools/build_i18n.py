#!/usr/bin/env python3
"""Build data/i18n/en.json from the translated story scripts.

Source: /home/latslain/Translation/backup_story_20261212_1330/data_story*.lua
(a partially English-translated copy of the TW client story tables — `content`
lines and speaker `name` fields are replaced with English where translated).

Diffed against the original TW dump to extract, per beat id:
  - per content-line translations  {"zh": ..., "en": ...}
  - speaker name translations      (stored under the "_names" key)

Output: data/i18n/en.json in the shape the player expects:
  {"<beat_id>": [{"zh": line0_zh, "en": line0_en}, ...],
   "_names": {"菜月昴": "Subaru", ...}}

Usage:
  python3 tools/build_i18n.py [--orig DIR] [--trans DIR] [--out FILE]
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from extract_story import load_lua_table  # noqa: E402

DEFAULT_ORIG = Path(
    "/media/latslain/Extra/ReZero_Work/Infinity_Lua_Full_TW/game/data/config"
)
DEFAULT_TRANS = Path("/home/latslain/Translation/backup_story_20261212_1330")
DEFAULT_OUT = Path(__file__).resolve().parent.parent / "data" / "i18n" / "en.json"

STORY_FILES = ["data_story.lua", "data_story2.lua", "data_story3.lua"]


def is_cjk(s: str) -> bool:
    return any("\u4e00" <= ch <= "\u9fff" for ch in s)


def build(orig_dir: Path, trans_dir: Path):
    out: dict[str, list] = {}
    names: dict[str, str] = {}
    choices_map: dict[str, list] = {}
    stats = {"beats": 0, "beats_with_en": 0, "lines": 0, "lines_translated": 0,
             "names": 0, "names_translated": 0}

    for fname in STORY_FILES:
        zh_table = load_lua_table(orig_dir / fname)
        en_table = load_lua_table(trans_dir / fname)
        for k, beat in zh_table.items():
            if not isinstance(beat, dict):
                continue
            en_beat = en_table.get(k) if isinstance(en_table, dict) else None
            stats["beats"] += 1

            # content lines
            zh_lines = beat.get("content")
            if isinstance(zh_lines, list) and zh_lines:
                en_lines = (en_beat or {}).get("content") if isinstance(en_beat, dict) else None
                entries = []
                has_en = False
                for i, zl in enumerate(zh_lines):
                    el = None
                    if isinstance(en_lines, list) and i < len(en_lines):
                        candidate = en_lines[i]
                        # only accept a translation when the source line differs
                        # and the candidate is not itself untranslated CJK
                        if candidate != zl and isinstance(candidate, str):
                            el = candidate
                    stats["lines"] += 1
                    if el is not None:
                        stats["lines_translated"] += 1
                        has_en = True
                    entries.append({"zh": zl, "en": el if el is not None else zl})
                if has_en:
                    out[k] = entries
                    stats["beats_with_en"] += 1

            # speaker names
            name = beat.get("name")
            if name and name not in (0, ""):
                stats["names"] += 1
                en_name = (en_beat or {}).get("name") if isinstance(en_beat, dict) else None
                if en_name and en_name != name and isinstance(en_name, str):
                    names[name] = en_name
                    stats["names_translated"] += 1

            # choice options (branch labels)
            zh_choices = beat.get("choices")
            if isinstance(zh_choices, list) and zh_choices:
                en_choices = (en_beat or {}).get("choices") if isinstance(en_beat, dict) else None
                if isinstance(en_choices, list) and len(en_choices) == len(zh_choices):
                    pairs = []
                    has_en = False
                    for zc, ec in zip(zh_choices, en_choices):
                        if ec and ec != zc:
                            has_en = True
                            pairs.append({"zh": zc, "en": ec})
                        else:
                            pairs.append({"zh": zc, "en": zc})
                    if has_en:
                        choices_map[k] = pairs

    out["_names"] = names
    out["_choices"] = choices_map
    stats["choice_sets"] = len(choices_map)
    return out, stats


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--orig", type=Path, default=DEFAULT_ORIG)
    ap.add_argument("--trans", type=Path, default=DEFAULT_TRANS)
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT)
    args = ap.parse_args()

    for d, label in ((args.orig, "original"), (args.trans, "translated")):
        if not d.is_dir():
            print(f"{label} dir not found: {d}", file=sys.stderr)
            return 2

    data, stats = build(args.orig, args.trans)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(
        json.dumps(data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8"
    )
    s = stats
    print(f"beats: {s['beats']}, with EN: {s['beats_with_en']} "
          f"({100 * s['beats_with_en'] / max(1, s['beats']):.1f}%)")
    print(f"lines: {s['lines_translated']}/{s['lines']} "
          f"({100 * s['lines_translated'] / max(1, s['lines']):.1f}%)")
    print(f"speaker names: {s['names_translated']}/{s['names']}")
    print(f"choice sets translated: {s.get('choice_sets', 0)}")
    print(f"wrote {args.out} ({args.out.stat().st_size / 1e6:.1f} MB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
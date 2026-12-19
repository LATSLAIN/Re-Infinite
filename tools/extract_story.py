#!/usr/bin/env python3
"""Phase 1 extractor for the Re:Zero INFINITY story viewer.

Parses the read-only Chinese client 2.1.8 Lua config:

  data_story.lua / data_story2.lua / data_story3.lua   (story beats)
  data_chapter.lua / data_section.lua                  (chapter/section index)
  data_ui_effect.lua                                    (scene effect semantics)

and emits:

  data/beats.json      beat id -> beat (every field verbatim, Lua semantics)
  data/chapters.json   books -> chapters -> sections -> resolved beat chains
  data/assets.json     every referenced asset, grouped by kind, with counts
  data/coverage.md     per-kind totals + on-disk existence report

Semantics documented from the client (game/ui/story/uistory.lua,
game/util/define.lua) are reproduced in NOTES.md.

No third-party dependencies. Idempotent: re-running overwrites the outputs.

Usage:
  python3 tools/extract_story.py [--config-dir DIR] [--out DIR]
                                    [--asset-root DIR ...]
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent

STORY_FILES = [
    ("story", "data_story.lua"),
    ("story2", "data_story2.lua"),
    ("story3", "data_story3.lua"),
]

# Acceptance numbers from PROMPT.md (tolerance +-0.1% is checked by tests).
EXPECTED = {
    "beats": 24118,
    "text_beats": 22973,
    "numeric_wait_beats": 1061,
    "dialog0_staging_beats": 835,
    "lihui_beats": 19696,
    "voice_beats": 6354,
    "scene_effect_beats": 2519,
}

DEFAULT_CONFIG_DIR = Path(
    "/media/latslain/Extra/ReZero_Work/Infinity_Lua_Full_TW/game/data/config"
)

# Semantically named bundle trees (hash-named OBB bundles are NOT name-indexable;
# see coverage.md). Default order: biggest/most specific first.
DEFAULT_ASSET_ROOTS = [
    Path("/Extra/ReZero_Port_Assets/Assets"),
    Path("/media/latslain/Extra/ReZero_Work/UnityProjects/Infinity/Assets/StreamingAssets"),
    Path("/media/latslain/Extra/ReZero_Work/Builds/build_assets/assets/StreamingAssets"),
]

# Container-bundle classes per asset kind.  The client keeps sprites/clips inside
# shared packages, so the best "exists on disk" signal without opening bundles
# is: does a bundle whose name belongs to the kind's family exist, and does it
# carry the asset's name token (where the naming scheme exposes one)?
CONTAINER_PREFIX = {
    "scene": ["scene"],
    "bgm": ["sounds-bgm"],
    "sound": ["sounds"],
    "voice": ["sounds"],
    "portrait": ["roles"],
    "chapter_icon": ["ui"],
    "section_icon": ["ui-icon-love_story_head"],
    "effect": ["effects"],
}

MAX_SAMPLE_IDS = 8


# ---------------------------------------------------------------------------
# Minimal Lua table parser (subset used by the config dumps)
# ---------------------------------------------------------------------------


class LuaError(Exception):
    pass


class LuaTable:
    """A parsed Lua table: ordered items of (key|None, value).

    key None = positional entry.  Positional ``nil`` (e.g. ``{nil,"x",nil}``)
    is preserved as a hole so sprite slots stay sparse.
    """

    __slots__ = ("items",)

    def __init__(self, items):
        self.items = items

    def to_py(self):
        if all(k is None for k, _ in self.items):
            out = []
            for _, v in self.items:
                out.append(v.to_py() if isinstance(v, LuaTable) else v)
            return out
        out = {}
        for k, v in self.items:
            if isinstance(v, LuaTable):
                v = v.to_py()
            # Duplicate keys: Lua table constructors let the last one win.
            key = k if isinstance(k, str) else str(k)
            out[key] = v
        return out


_NAME_START = set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_")
_NAME_CHARS = _NAME_START | set("0123456789")
_NUM_RE = re.compile(
    r"[+-]?(?:0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)"
)
_ESCAPES = {
    "a": "\a", "b": "\b", "f": "\f", "n": "\n", "r": "\r",
    "t": "\t", "v": "\v", "\\": "\\", '"': '"', "'": "'",
}


class LuaParser:
    def __init__(self, text, src="<lua>"):
        self.s = text
        self.i = 0
        self.n = len(text)
        self.src = src
        # bare identifiers found in value position (authoring typos, e.g.
        # `voice = voice_remyounian_uni2`); kept as literal strings.
        self.bare_names = []

    def error(self, msg):
        line = self.s.count("\n", 0, min(self.i, self.n)) + 1
        raise LuaError(f"{self.src}:{line}: {msg}")

    def skip_ws(self):
        while self.i < self.n:
            c = self.s[self.i]
            if c in " \t\r\n":
                self.i += 1
            elif self.s.startswith("--", self.i):
                self.i += 2
                if self.s.startswith("[[", self.i):
                    j = self.s.find("]]", self.i)
                    self.i = self.n if j < 0 else j + 2
                else:
                    j = self.s.find("\n", self.i)
                    self.i = self.n if j < 0 else j
            else:
                return

    def parse_top_table(self):
        """Parse the first top-level `{...}` table of the chunk."""
        self.skip_ws()
        while self.i < self.n and self.s[self.i] != "{":
            self.i += 1
        if self.i >= self.n:
            self.error("no top-level table found")
        return self.parse_table()

    def parse_table(self):
        self.i += 1  # consume '{'
        items = []
        while True:
            self.skip_ws()
            if self.i >= self.n:
                self.error("unterminated table")
            c = self.s[self.i]
            if c == "}":
                self.i += 1
                return LuaTable(items)
            if c == ",":
                self.i += 1
                continue
            if c == "[":
                self.i += 1
                self.skip_ws()
                key = self.parse_value()
                self.skip_ws()
                if self.i >= self.n or self.s[self.i] != "]":
                    self.error("expected ']' after table key")
                self.i += 1
                self.skip_ws()
                if self.i >= self.n or self.s[self.i] != "=":
                    self.error("expected '=' after table key")
                self.i += 1
                items.append((key, self.parse_value()))
            elif c in _NAME_START:
                j = self.i
                while j < self.n and self.s[j] in _NAME_CHARS:
                    j += 1
                name = self.s[self.i:j]
                k = j
                while k < self.n and self.s[k] in " \t":
                    k += 1
                if k < self.n and self.s[k] == "=":
                    self.i = k + 1
                    items.append((name, self.parse_value()))
                elif name == "nil":
                    self.i = j
                    items.append((None, None))  # positional nil hole
                else:
                    self.error(f"unexpected name {name!r} in table")
            else:
                items.append((None, self.parse_value()))
            self.skip_ws()
            if self.i < self.n and self.s[self.i] == ",":
                self.i += 1
            elif self.i < self.n and self.s[self.i] == "}":
                self.i += 1
                return LuaTable(items)
            else:
                self.error("expected ',' or '}' in table")

    def parse_value(self):
        self.skip_ws()
        if self.i >= self.n:
            self.error("expected value")
        c = self.s[self.i]
        if c == "{":
            return self.parse_table()
        if c in "\"'":
            return self.parse_string()
        if c == "[" and self.s.startswith("[[", self.i):
            return self.parse_long_string()
        if c in "+-" or c.isdigit() or (c == "." and self._NUM_RE.match(self.s, self.i)):
            return self.parse_number()
        if c in _NAME_START:
            j = self.i
            while j < self.n and self.s[j] in _NAME_CHARS:
                j += 1
            word = self.s[self.i:j]
            if word == "true":
                self.i = j
                return True
            if word == "false":
                self.i = j
                return False
            if word == "nil":
                self.i = j
                return None
            # Bare identifier in value position: the dump contains a few
            # authoring typos such as `voice = voice_xxx` (a nil global in
            # real Lua).  Keep the token verbatim as a string so nothing is
            # silently dropped; quirks are listed in coverage.md.
            line = self.s.count("\n", 0, self.i) + 1
            self.bare_names.append((line, word))
            self.i = j
            return word
        self.error(f"unexpected character {c!r}")

    def parse_string(self):
        quote = self.s[self.i]
        self.i += 1
        buf = []
        while True:
            if self.i >= self.n:
                self.error("unterminated string")
            c = self.s[self.i]
            if c == quote:
                self.i += 1
                return "".join(buf)
            if c == "\\":
                self.i += 1
                if self.i >= self.n:
                    self.error("unterminated escape")
                e = self.s[self.i]
                if e in _ESCAPES:
                    buf.append(_ESCAPES[e])
                    self.i += 1
                elif e.isdigit():
                    j = self.i
                    while j < self.n and j - self.i < 3 and self.s[j].isdigit():
                        j += 1
                    buf.append(chr(int(self.s[self.i:j])))
                    self.i = j
                elif e == "\n":
                    # Lua eats a newline right after a backslash
                    self.i += 1
                    while self.i < self.n and self.s[self.i] in " \t":
                        self.i += 1
                else:
                    self.error(f"unsupported escape \\{e}")
            else:
                buf.append(c)
                self.i += 1

    def parse_long_string(self):
        level = 0
        j = self.i
        while j < self.n and self.s[j] == "=":
            level += 1
            j += 1
        close = "]" + "=" * level + "]"
        end = self.s.find(close, j)
        if end < 0:
            self.error("unterminated long string")
        text = self.s[j:end]
        self.i = end + len(close)
        if text.startswith("\n"):
            text = text[1:]
        return text

    def parse_number(self):
        m = _NUM_RE.match(self.s, self.i)
        if not m:
            self.error("invalid number")
        tok = m.group(0)
        self.i = m.end()
        if tok[:1] in "+-":
            sign = -1 if tok[0] == "-" else 1
            body = tok[1:]
        else:
            sign, body = 1, tok
        if body[:2] in ("0x", "0X"):
            return sign * int(body[2:], 16)
        if re.fullmatch(r"\d+", body):
            return sign * int(body)
        return sign * float(body)


def load_lua_table(path: Path, collect_bare=False):
    text = path.read_text(encoding="utf-8-sig")
    p = LuaParser(text, src=path.name)
    lt = p.parse_top_table()
    table = lt.to_py()
    raw_keys = [k for k, _ in lt.items if k is not None]
    if collect_bare:
        return table, p.bare_names, raw_keys
    return table


# ---------------------------------------------------------------------------
# Extraction
# ---------------------------------------------------------------------------


def load_beats(cfg_dir: Path):
    """Return (beats, source, duplicate_ids, per_file_counts, quirks)."""
    beats = {}          # int beat id -> beat dict (verbatim fields + _source)
    source = {}         # int beat id -> file tag
    dups = []
    quirks = []         # (beat_id, field, bare token, file, line)
    per_file = {}
    for tag, name in STORY_FILES:
        table, bare, raw_keys = load_lua_table(cfg_dir / name, collect_bare=True)
        per_file[tag] = len(raw_keys)
        from collections import Counter
        for bid, count in Counter(raw_keys).items():
            if count > 1:
                quirks.append((int(bid), "id",
                               f"duplicated {count}x in {name} (last wins)", name, None))
        # attribute each bare identifier to the beat that actually contains it
        if bare:
            lines = (cfg_dir / name).read_text(encoding="utf-8-sig").splitlines()
            for line_no, word in bare:
                for back in range(line_no - 1, -1, -1):
                    m = re.match(r"\t\[(\d+)\] = \{id = \1,", lines[back])
                    if m:
                        bid = int(m.group(1))
                        beat = table.get(str(bid))
                        if beat is None:
                            break
                        for field, v in beat.items():
                            if v == word:
                                quirks.append((bid, field, word, name, line_no))
                        break
        for k, beat in table.items():
            bid = int(k)
            if bid in beats:
                dups.append((bid, source[bid], tag))
                continue
            if isinstance(beat, dict):
                beat["_source"] = tag
                beats[bid] = beat
                source[bid] = tag
            else:
                raise LuaError(f"{name}: entry [{k}] is not a table")
    return beats, source, dups, per_file, quirks


def strip_text(beat):
    """Remove language text from a beat so data/i18n/<lang>.json owns it.

      content  list  -> []      (still a table => text beat; packs supply lines)
      content  number-> number  (untouched: it is a timed-wait beat)
      name     str   -> kept    (the speaker key the packs map from)
    """
    b = dict(beat)
    if isinstance(b.get("content"), list):
        b["content"] = []
    return b


def beat_stats(beats):
    stats = {
        "total": len(beats),
        "content_table": 0,
        "content_number": 0,
        "content_absent": 0,
        "content_other": [],
        "dialog0": 0,
        "with_lihui": 0,
        "with_voice": 0,
        "with_scene_effect": 0,
        "with_music": 0,
        "with_scene": 0,
        "with_sound": 0,
        "with_choices": 0,
        "with_next": 0,
        "next_is_list": 0,
        "isauto1": 0,
        "fields": {},
    }
    for bid, b in beats.items():
        content = b.get("content")
        if content is None:
            stats["content_absent"] += 1
        elif isinstance(content, list):
            stats["content_table"] += 1
        elif isinstance(content, (int, float)) and not isinstance(content, bool):
            stats["content_number"] += 1
        else:
            stats["content_other"].append(bid)
        if b.get("dialog") == 0:
            stats["dialog0"] += 1
        if b.get("lihui") is not None:
            stats["with_lihui"] += 1
        if b.get("voice"):
            stats["with_voice"] += 1
        if b.get("scene_effect"):
            stats["with_scene_effect"] += 1
        if b.get("music"):
            stats["with_music"] += 1
        if b.get("scene"):
            stats["with_scene"] += 1
        if b.get("sound"):
            stats["with_sound"] += 1
        if b.get("choices"):
            stats["with_choices"] += 1
        nxt = b.get("next")
        if nxt is not None:
            stats["with_next"] += 1
            if isinstance(nxt, list):
                stats["next_is_list"] += 1
        if b.get("isAuto") == 1:
            stats["isauto1"] += 1
        for f in b:
            stats["fields"][f] = stats["fields"].get(f, 0) + 1
    return stats


def next_targets(beat):
    """Normalized list of successor beat ids (empty = chain end)."""
    nxt = beat.get("next")
    if nxt is None:
        return []
    if isinstance(nxt, list):
        return [int(x) for x in nxt if x is not None]
    return [int(nxt)]


def walk_chain(start, beats):
    """DFS from `start` following `next`.  Reports order, dangling, cycles.

    Cycle detection tracks the current DFS path (``onpath``): a node reached
    again through a *different* path (choice branches converging, e.g. beats
    118/123 both flowing into 124) is a diamond, not a cycle — only an edge
    back onto the active path is reported.  Cycles through a `choices` beat are
    *by design*: one branch loops back to re-present the choice (beat 888:
    next = {621, 625}, 623 -> 624 -> 888; beat 2092: next = {2093, 2096},
    2094 -> 2095 -> 2092).  They are classified, not suppressed.
    """
    start = int(start)
    order = [start]
    seen = {start}
    dangling = set()
    cycles = {}
    branches = set()

    def targets_of(bid):
        beat = beats.get(bid)
        if beat is None:
            dangling.add(bid)
            return []
        ts = next_targets(beat)
        if len(ts) > 1:
            for t in ts:
                branches.add((bid, t))
        return ts

    frames = [(start, iter(targets_of(start)))]
    onpath = {start}
    while frames:
        bid, it = frames[-1]
        nxt = next(it, None)
        if nxt is None:
            frames.pop()
            onpath.discard(bid)
            continue
        if nxt in onpath:
            path = [f[0] for f in frames]
            loop = path[path.index(nxt):]
            key = tuple(loop)
            if key not in cycles:
                choices_beat = next(
                    (x for x in loop if beats.get(x, {}).get("choices")), None)
                escapes = []
                if choices_beat is not None:
                    opts = beats[choices_beat].get("choices") or []
                    in_loop = set(loop)
                    escapes = [t for t in next_targets(beats[choices_beat])
                               if t not in in_loop]
                cycles[key] = {
                    "loop": list(key),
                    "edge": [bid, nxt],
                    "choice_loop": choices_beat is not None,
                    "choices_beat": choices_beat,
                    "options": len(beats[choices_beat]["choices"])
                    if choices_beat is not None else 0,
                    "escaping_branches": escapes,
                }
            continue
        if nxt in seen:
            continue
        seen.add(nxt)
        order.append(nxt)
        frames.append((nxt, iter(targets_of(nxt))))
        onpath.add(nxt)
    return {
        "order": order,
        "dangling": sorted(dangling),
        "cycles": list(cycles.values()),
        "branches": sorted(list(b) for b in branches),
    }


def load_sections(cfg_dir: Path):
    table = load_lua_table(cfg_dir / "data_section.lua")
    return {int(k): v for k, v in table.items() if isinstance(v, dict)}


def load_chapters(cfg_dir: Path):
    table = load_lua_table(cfg_dir / "data_chapter.lua")
    return {int(k): v for k, v in table.items() if isinstance(v, dict)}


def load_ui_effects(cfg_dir: Path):
    path = cfg_dir / "data_ui_effect.lua"
    if not path.exists():
        return {}
    table = load_lua_table(path)
    return {int(k): v for k, v in table.items() if isinstance(v, dict)}


EXTRA_STORY_CONFIGS = [
    ("intimacy", "data_role_intimacy_section.lua"),
    ("detec_interactive", "data_detec_interactive.lua"),
]


def load_role_names(cfg_dir: Path) -> dict[int, str]:
    """role_id -> character name (data_role_favour.lua)."""
    path = cfg_dir / "data_role_favour.lua"
    if not path.exists():
        return {}
    table = load_lua_table(path)
    return {int(k): v.get("name") for k, v in table.items()
            if isinstance(v, dict) and v.get("name")}


def load_detec_titles(cfg_dir: Path) -> dict[int, str]:
    """story_id -> official detective-case title.

    data_section rows carry the story_id, data_detec rows (same id) carry the
    display title in sec_name."""
    sec_path, det_path = cfg_dir / "data_section.lua", cfg_dir / "data_detec.lua"
    if not (sec_path.exists() and det_path.exists()):
        return {}
    sections = load_lua_table(sec_path)
    detec = load_lua_table(det_path)
    story_to_section = {}
    for v in sections.values():
        if isinstance(v, dict) and v.get("story_id") is not None:
            story_to_section.setdefault(int(v["story_id"]), int(v["id"]))
    out = {}
    for story_id, sid in story_to_section.items():
        row = detec.get(str(sid)) or detec.get(sid)
        if isinstance(row, dict) and row.get("sec_name"):
            out[story_id] = row["sec_name"]
    return out


def _first(v):
    """Lua array field -> first item (fields like approach_desc1 are lists)."""
    if isinstance(v, list):
        return v[0] if v else None
    return v


def load_cgs(cfg_dir: Path) -> dict:
    """Gallery metadata: icon_cg_* -> {title, desc, cat, pos, section}.

    data_collection.lua rows pair each CG prefab with its official title,
    description and story position (approach_desc2 like "1-2")."""
    path = cfg_dir / "data_collection.lua"
    if not path.exists():
        return {}
    table = load_lua_table(path)
    out = {}
    for v in table.values():
        if not isinstance(v, dict):
            continue
        prefab = v.get("prefab")
        if not isinstance(prefab, str) or not prefab.startswith("icon_cg_"):
            continue
        out[prefab] = {
            "title": v.get("name"),
            "desc": v.get("describe"),
            "cat": _first(v.get("approach_desc1")),
            "pos": _first(v.get("approach_desc2")),
            "section": _first(v.get("section_id")),
        }
    return out


def load_extra_stories(cfg_dir: Path, beats):
    """Story flows that reference beat ids directly, bypassing the section
    tree: character-intimacy stories and interactive/detective stories."""
    out = {}
    role_names = load_role_names(cfg_dir)
    detec_titles = load_detec_titles(cfg_dir)
    for key, fname in EXTRA_STORY_CONFIGS:
        entries = []
        path = cfg_dir / fname
        if path.exists():
            table = load_lua_table(path)
            for k, v in sorted(table.items()):
                if not isinstance(v, dict):
                    continue
                sid = v.get("story_id")
                if sid is None:
                    continue
                w = walk_chain(int(sid), beats)
                entries.append({
                    "id": int(k),
                    "name": v.get("name"),
                    "role_id": v.get("role_id"),
                    "role_name": role_names.get(v.get("role_id")),
                    "story_id": int(sid),
                    "story_id_des": v.get("story_id_des"),
                    # section art for the Side Stories cards
                    # (data_role_intimacy_section.section_icon / detec icon)
                    "icon": v.get("section_icon") or v.get("icon"),
                    # official detective-case title (data_detec.sec_name)
                    "title": detec_titles.get(int(sid)),
                    "beats": w["order"],
                    "beat_count": len(w["order"]),
                    "dangling": w["dangling"],
                    "cycles": w["cycles"],
                })
        out[key] = entries
    return out


def resolve_chapters(chapters, sections, beats):
    """Group sections under chapters; resolve per-chapter section order and
    each section's beat chains."""
    sections_by_chapter = {}
    orphan_sections = []
    for sid, sec in sections.items():
        cid = sec.get("chapter_id")
        if sections_by_chapter is not None and cid not in chapters:
            orphan_sections.append(sid)
            continue
        sections_by_chapter.setdefault(cid, []).append(sid)

    chain_cache = {}

    def chain_for(story_id):
        if story_id in chain_cache:
            return chain_cache[story_id]
        if story_id is None:
            res = {"start": None, "order": [], "beat_count": 0,
                   "dangling": [], "cycles": [], "branches": []}
        elif int(story_id) not in beats:
            res = {"start": int(story_id), "missing_start": True,
                   "order": [], "beat_count": 0,
                   "dangling": [int(story_id)], "cycles": [], "branches": []}
        else:
            w = walk_chain(int(story_id), beats)
            res = {"start": int(story_id), "order": w["order"],
                   "beat_count": len(w["order"]), "dangling": w["dangling"],
                   "cycles": w["cycles"],
                   "branches": [list(b) for b in w["branches"]]}
        chain_cache[story_id if story_id is None else int(story_id)] = res
        return res

    out_sections = {}
    for sid, sec in sections.items():
        entry = {
            "id": sid,
            "chapter_id": sec.get("chapter_id"),
            "book_id": sec.get("book_id"),
            "part_id": sec.get("part_id"),
            "prev_id": sec.get("prev_id"),
            "next_id": sec.get("next_id"),
            "name": sec.get("name"),
            "section_tp": sec.get("section_tp"),
            "story_id": sec.get("story_id"),
            "story_id_des": sec.get("story_id_des"),
            "story_id2": sec.get("story_id2"),
            "story_id2_des": sec.get("story_id2_des"),
            "section_icon": sec.get("section_icon"),
            "chains": {
                "story": chain_for(sec.get("story_id")),
                "story_after": chain_for(sec.get("story_id2")),
            },
        }
        out_sections[sid] = entry

    out_chapters = {}
    cross_chapter_next = []
    for cid, chap in chapters.items():
        sids = sorted(sections_by_chapter.get(cid, []))
        # Sections belong to a chapter via `chapter_id`; the client's `next_id`
        # chain walks *across* chapter boundaries (e.g. 52000123 -> 52000201,
        # which has chapter_id of the next chapter), so ordering inside a
        # chapter is (part_id, id) and those boundary links are reported.
        ordered = sorted(sids, key=lambda s: (sections[s].get("part_id") or 0, s))
        out_chapters[cid] = {
            "id": cid,
            "chapter_text": chap.get("chapter_text"),
            "chapter_book": chap.get("chapter_book"),
            "chapter_icon": chap.get("chapter_icon"),
            "chapter_bg": chap.get("chapter_bg"),
            "first_section_id": chap.get("first_section_id"),
            "section_ids": ordered,
            "section_count": len(ordered),
            "story_beats": sum(
                out_sections[s]["chains"]["story"]["beat_count"]
                + out_sections[s]["chains"]["story_after"]["beat_count"]
                for s in ordered
            ),
        }
    for sid, sec in sections.items():
        nxt = sec.get("next_id")
        if nxt and nxt in sections and sections[nxt].get("chapter_id") != sec.get("chapter_id"):
            cross_chapter_next.append([sid, nxt,
                                       sec.get("chapter_id"),
                                       sections[nxt].get("chapter_id")])

    books = {}
    for cid in sorted(out_chapters):
        book = out_chapters[cid]["chapter_book"]
        books.setdefault(str(book), []).append(cid)

    # beats reachable from more than one section, and orphan beats
    beat_to_sections = {}
    for sid, entry in out_sections.items():
        for key in ("story", "story_after"):
            for bid in entry["chains"][key]["order"]:
                beat_to_sections.setdefault(bid, set()).add(sid)
    shared = sorted(b for b, owners in beat_to_sections.items() if len(owners) > 1)
    orphans = sorted(b for b in beats if b not in beat_to_sections)

    return {
        "books": {k: v for k, v in sorted(books.items(), key=lambda kv: int(kv[0]))},
        "chapters": out_chapters,
        "sections": out_sections,
        "orphan_sections": sorted(orphan_sections),
        "cross_chapter_next": cross_chapter_next,
        "shared_beats": shared,
        "orphan_beats": orphans,
    }


def collect_assets(beats, chapters, ui_effects):
    """Group every referenced asset by kind.  Returns (assets, quirks).

    A numeric `scene` (e.g. beat 63010145 `scene = 2`) is a broken reference in
    the dump: the client feeds `story.scene` to setImage as a sprite name.
    Such values are not collectable as assets; they are reported as quirks.
    """
    assets = {
        "scene": {},
        "portrait": {},
        "voice": {},
        "bgm": {},
        "effect": {},
        "sound": {},
        "chapter_icon": {},
        "section_icon": {},
    }
    quirks = []

    def bump(kind, name, bid, extra=None):
        entries = assets[kind].setdefault(name, {"refs": 0, "beats": []})
        entries["refs"] += 1
        if len(entries["beats"]) < MAX_SAMPLE_IDS:
            entries["beats"].append(bid)
        if extra:
            entries.update(extra)

    def named(kind, value, bid, extra=None):
        if isinstance(value, str) and value:
            bump(kind, value, bid, extra)
            return True
        quirks.append((bid, kind, f"non-string asset reference {value!r}", "", None))
        return False

    for bid in sorted(beats):
        b = beats[bid]
        if b.get("scene"):
            named("scene", b["scene"], bid)
        lihui = b.get("lihui")
        if isinstance(lihui, list):
            for slot in lihui:
                if slot:
                    named("portrait", slot, bid, {"load_name": f"{slot}#0"})
        if b.get("voice"):
            named("voice", b["voice"], bid)
        if b.get("music"):
            named("bgm", b["music"], bid)
        eff = b.get("scene_effect")
        if isinstance(eff, list):
            for eid in eff:
                if eid is None:
                    continue
                meta = ui_effects.get(int(eid), {})
                bump(
                    "effect",
                    str(eid),
                    bid,
                    {
                        "type": meta.get("type"),
                        "effect_name": meta.get("effect_name"),
                        "transition_ms": int(meta["dialog"] * 1000)
                        if isinstance(meta.get("dialog"), (int, float))
                        else None,
                    },
                )
        snd = b.get("sound")
        if isinstance(snd, list):
            for token in snd:
                if not token or token == "*":
                    continue  # channel control, no asset
                if not isinstance(token, str):
                    quirks.append((bid, "sound", f"non-string sound token {token!r}", "", None))
                    continue
                if token.startswith("@"):
                    named("sound", token[1:], bid)
                elif token.startswith("#"):
                    if len(token) > 1:
                        named("sound", token[1:], bid)
                    # bare '#' = fade-out control, no asset
                else:
                    named("sound", token, bid)

    for cid in sorted(chapters):
        icon = chapters[cid].get("chapter_icon")
        if icon:
            bump("chapter_icon", icon, f"chapter:{cid}")

    for kind in assets:
        for entry in assets[kind].values():
            entry["beats"] = list(entry["beats"])
    return assets, quirks


# ---------------------------------------------------------------------------
# On-disk existence index
# ---------------------------------------------------------------------------


def build_disk_index(roots):
    """basename (no extension) -> [paths] for every file under the roots."""
    index = {}
    stats = {"roots": [], "files": 0}
    for root in roots:
        if not root.is_dir():
            stats["roots"].append({"path": str(root), "exists": False})
            continue
        stats["roots"].append({"path": str(root), "exists": True})
        for p in root.rglob("*"):
            if not p.is_file():
                continue
            stats["files"] += 1
            name = p.name
            for ext in (".bundle", ".png", ".tga", ".jpg", ".wav", ".ogg",
                        ".mp3", ".acb", ".bytes", ".sprites", ".asset"):
                if name.endswith(ext):
                    name = name[: -len(ext)]
                    break
            key = name
            if "." in name:
                key = name.rsplit(".", 1)[0]
            index.setdefault(key, []).append(str(p))
    stats["unique_names"] = len(index)
    return index, stats


def asset_presence(kind, name, index, effect_name=None):
    """On-disk presence for one asset name.

    Returns (status, path):
      exact     — a file/bundle carries the asset's own basename
      container — a family bundle exists whose name carries the asset token
      builtin   — numeric scene-effect "kind" 0..12: tween/shader transition
                  implemented in code, no asset file involved
      family    — the kind's bundle family exists on disk but the asset itself
                  can only be located by opening bundles (Phase 2 scan)
      missing   — nothing on disk matches
    """
    if name in index:
        return "exact", index[name][0]
    prefixes = CONTAINER_PREFIX.get(kind, [])
    if kind == "effect":
        if isinstance(effect_name, str) and effect_name:
            tokens = [effect_name]
        else:
            return "builtin", None
    else:
        tokens = [name.rsplit("#", 1)[0]]
    for token in tokens:
        for key, paths in index.items():
            for pref in prefixes:
                if key.startswith(pref) and token in key:
                    return "container", paths[0]
    for token in tokens:
        for key, paths in index.items():
            if token and token in key:
                return "container", paths[0]
    for key in index:
        for pref in prefixes:
            if key.startswith(pref):
                return "family", None
    return "missing", None


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------


def extract(cfg_dir: Path, out_dir: Path, asset_roots):
    beats, source, dups, per_file, quirks = load_beats(cfg_dir)
    stats = beat_stats(beats)
    sections = load_sections(cfg_dir)
    chapters = load_chapters(cfg_dir)
    ui_effects = load_ui_effects(cfg_dir)
    structure = resolve_chapters(chapters, sections, beats)
    structure["extra_stories"] = load_extra_stories(cfg_dir, beats)
    assets, asset_quirks = collect_assets(beats, chapters, ui_effects)
    # Section art: extra-story configs carry their own icons (not beat refs)
    for entries in structure["extra_stories"].values():
        for e in entries:
            icon = e.get("icon")
            if not icon:
                continue
            meta = assets["section_icon"].setdefault(
                icon, {"refs": 0, "beats": []})
            meta["refs"] += 1
            if len(meta["beats"]) < MAX_SAMPLE_IDS:
                meta["beats"].append(e["id"])
    quirks += asset_quirks
    index, disk_stats = build_disk_index(asset_roots)

    # --- coverage: per-asset disk presence -------------------------------
    coverage = {}
    for kind, entries in assets.items():
        rows = []
        for name, meta in entries.items():
            status, path = asset_presence(kind, name, index,
                                          effect_name=meta.get("effect_name"))
            rows.append({
                "name": name,
                "refs": meta["refs"],
                "status": status,
                "path": path,
            })
        rows.sort(key=lambda r: (-r["refs"], r["name"]))
        tally = {"exact": 0, "container": 0, "builtin": 0, "family": 0,
                 "missing": 0}
        for r in rows:
            tally[r["status"]] += 1
        coverage[kind] = {
            "unique": len(rows),
            "refs": sum(r["refs"] for r in rows),
            "tally": tally,
            "rows": rows,
            "missing_refs": sum(r["refs"] for r in rows if r["status"] == "missing"),
        }

    # --- write outputs ----------------------------------------------------
    out_dir.mkdir(parents=True, exist_ok=True)
    beats_out = {str(bid): strip_text(beats[bid]) for bid in sorted(beats)}
    write_json(out_dir / "beats.json", beats_out)
    write_json(out_dir / "chapters.json", structure)
    write_json(out_dir / "cgs.json", load_cgs(cfg_dir))
    write_json(out_dir / "assets.json", {
        kind: {
            name: {
                k: v for k, v in meta.items() if k != "beats"
            } | {"sample_beats": meta["beats"]}
            for name, meta in sorted(entries.items())
        }
        for kind, entries in assets.items()
    })
    (out_dir / "coverage.md").write_text(
        render_coverage(stats, per_file, dups, quirks, structure, coverage, disk_stats),
        encoding="utf-8",
    )
    return {
        "beats": beats,
        "stats": stats,
        "per_file": per_file,
        "dups": dups,
        "quirks": quirks,
        "structure": structure,
        "assets": assets,
        "coverage": coverage,
        "disk_stats": disk_stats,
    }


def write_json(path: Path, obj):
    path.write_text(
        json.dumps(obj, ensure_ascii=False, indent=None, sort_keys=False) + "\n",
        encoding="utf-8",
    )


def render_coverage(stats, per_file, dups, quirks, structure, coverage, disk_stats):
    L = []
    add = L.append
    add("# Phase 1 coverage report")
    add("")
    add("Generated by `tools/extract_story.py` from the read-only TW client 2.1.8")
    add("config dump. Counts are factual; every number below comes from the parse.")
    add("")

    add("## Beat table parse")
    add("")
    add("| file | entries |")
    add("|---|---|")
    for tag, name in STORY_FILES:
        add(f"| {name} | {per_file[tag]} |")
    add(f"| **combined (deduplicated by id)** | **{stats['total']}** |")
    add("")
    if dups:
        add(f"Duplicate ids across tables (GetStoryById first-match order kept): "
            f"{len(dups)} — {dups[:10]}")
    else:
        add("No duplicate beat ids across the three tables.")
    add("")
    if quirks:
        add(f"### Bare-identifier values (authoring typos, kept verbatim)")
        add("")
        for bid, field, tok, fname, _ in quirks[:20]:
            add(f"- beat {bid}: `{field} = {tok}` (unquoted in {fname}; nil global "
                f"in the client, preserved as the literal token)")
        add("")

    add("## Per-field counts vs PROMPT.md acceptance numbers")
    add("")
    add("| metric | parsed | expected | delta | tolerance |")
    add("|---|---|---|---|---|")
    rows = [
        ("beats", stats["total"], EXPECTED["beats"]),
        ("text beats (content = table)", stats["content_table"], EXPECTED["text_beats"]),
        ("numeric wait beats (content = number)", stats["content_number"],
         EXPECTED["numeric_wait_beats"]),
        ("dialog = 0 staging beats", stats["dialog0"], EXPECTED["dialog0_staging_beats"]),
        ("beats with lihui", stats["with_lihui"], EXPECTED["lihui_beats"]),
        ("beats with voice", stats["with_voice"], EXPECTED["voice_beats"]),
        ("beats with scene_effect", stats["with_scene_effect"],
         EXPECTED["scene_effect_beats"]),
    ]
    for label, got, want in rows:
        delta = got - want
        tol = want * 0.001
        ok = "PASS" if abs(delta) <= tol else "CHECK"
        add(f"| {label} | {got} | {want} | {delta:+d} | {ok} |")
    add("")
    add(f"- beats with `content` absent: {stats['content_absent']}")
    if stats["content_other"]:
        add(f"- beats with unexpected content type: {stats['content_other']}")
    add(f"- beats with choices (branching `next`): {stats['with_choices']} "
        f"(of which `next` is a list: {stats['next_is_list']})")
    add(f"- beats with sound: {stats['with_sound']} · with music: {stats['with_music']} "
        f"· with scene: {stats['with_scene']} · isAuto=1: {stats['isauto1']}")
    add("")
    add("All observed beat fields (count of beats carrying each field): "
        + ", ".join(f"`{k}`={v}" for k, v in sorted(stats["fields"].items())))
    add("")

    add("## Chain integrity")
    add("")
    dangling_starts = []
    choice_loops = []
    bad_cycles = []
    dangling_next = 0
    branch_total = 0
    for sid, sec in structure["sections"].items():
        for key, ch in sec["chains"].items():
            if ch["beat_count"] == 0:
                if ch.get("missing_start"):
                    dangling_starts.append([sid, key, ch["start"]])
                continue
            dangling_next += len(ch["dangling"]) - (1 if ch.get("missing_start") else 0)
            for cyc in ch["cycles"]:
                if cyc["choice_loop"] and cyc["escaping_branches"]:
                    choice_loops.append([sid, key, cyc])
                else:
                    bad_cycles.append([sid, key, cyc])
            branch_total += len(ch["branches"])
    for group, entries in structure.get("extra_stories", {}).items():
        for e in entries:
            for cyc in e["cycles"]:
                if cyc["choice_loop"] and cyc["escaping_branches"]:
                    choice_loops.append([group, e["id"], cyc])
                else:
                    bad_cycles.append([group, e["id"], cyc])
    add(f"- sections parsed: {len(structure['sections'])} "
        f"(chapters: {len(structure['chapters'])})")
    add(f"- sections with a story chain (story_id and/or story_id2): "
        f"{sum(1 for s in structure['sections'].values() if any(c['beat_count'] for c in s['chains'].values()))}")
    add(f"- sections whose chain start beat is missing from the beat tables: "
        f"{len(dangling_starts)} {dangling_starts[:5]}")
    add(f"- dangling `next` targets inside chains: {dangling_next}")
    add(f"- choice loops (a `choices` branch that re-presents the choice, by "
        f"design): {len(choice_loops)} — " +
        "; ".join(f"section {r[0]} {r[1]}: beat {r[2]['choices_beat']} "
                  f"loops via {r[2]['edge']}, escapes via {r[2]['escaping_branches']}"
                  for r in choice_loops[:5]))
    add(f"- structural cycles (unintended, would hang the client): "
        f"{len(bad_cycles)} {bad_cycles[:5]}")
    add(f"- branch edges (choices): {branch_total}")
    add(f"- sections with chapter_id not present in data_chapter: "
        f"{len(structure['orphan_sections'])} {structure['orphan_sections'][:8]}")
    add(f"- beats reachable from >1 section: {len(structure['shared_beats'])}")
    add("")
    extra = structure.get("extra_stories", {})
    covered = set()
    for group in extra.values():
        for entry in group:
            covered.update(entry["beats"])
    unexplained = [b for b in structure["orphan_beats"] if b not in covered]
    add("### Beats outside the chapter/section tree")
    add("")
    for group, entries in extra.items():
        n_beats = sum(e["beat_count"] for e in entries)
        add(f"- {group} stories: {len(entries)} flows, {n_beats} beats "
            f"(resolved chains in chapters.json `extra_stories.{group}`)")
    add(f"- beats reachable from no section: {len(structure['orphan_beats'])}; "
        f"of those, explained by the flows above: "
        f"{len(structure['orphan_beats']) - len(unexplained)}")
    add(f"- still unexplained: {len(unexplained)} {unexplained[:12]} "
        f"(name-input tutorial range; see NOTES.md)")
    add("")

    add("## Assets by kind")
    add("")
    add("| kind | unique assets | total references | exact | container | builtin | family | missing |")
    add("|---|---|---|---|---|---|---|---|")
    for kind in ("scene", "portrait", "voice", "bgm", "effect", "sound",
                 "chapter_icon"):
        c = coverage[kind]
        t = c["tally"]
        add(f"| {kind} | {c['unique']} | {c['refs']} | {t['exact']} | "
            f"{t['container']} | {t['builtin']} | {t['family']} | {t['missing']} |")
    add("")
    add("Disk presence levels (see NOTES.md 'coverage' for the reasoning):")
    add("")
    add("- `exact` — a file/bundle with the asset's own name exists in the "
        "semantically named trees.")
    add("- `container` — a shared package bundle whose name belongs to the "
        "kind's family carries the asset token (e.g. `roles-crusch*` for "
        "`story_crusch_csa`). Per-asset bytes still need the Phase 2 scan.")
    add("- `builtin` — numeric scene-effect ids (ui_effect `effect_name` 0..12) "
        "are tween/shader transitions implemented in code; no asset file.")
    add("- `family` — the kind's bundle family exists on disk (e.g. "
        "`sounds-*`, `scene-*`, `roles-*`) but sprites/clips are only named "
        "*inside* those packages, so individual existence is proven by Phase 2's "
        "UnityPy bundle scan/export.")
    add("- `missing` — neither a name match nor a family bundle found.")
    add("")
    for kind in ("scene", "portrait", "voice", "bgm", "effect", "sound",
                 "chapter_icon"):
        c = coverage[kind]
        miss = [r for r in c["rows"] if r["status"] == "missing"]
        if not miss:
            continue
        add(f"### {kind} — missing ({len(miss)} assets, "
            f"{c['missing_refs']} beat references)")
        add("")
        for r in miss[:20]:
            add(f"- `{r['name']}` — {r['refs']} refs")
        if len(miss) > 20:
            add(f"- ... and {len(miss) - 20} more (see data/assets.json)")
        add("")

    add("## Disk index")
    add("")
    add(f"- indexed files: {disk_stats['files']} "
        f"({disk_stats['unique_names']} unique basenames)")
    for r in disk_stats["roots"]:
        add(f"- root: {r['path']} ({'found' if r['exists'] else 'MISSING'})")
    add("- Note: the original OBB (`main.12.*.obb`) holds the hash-named "
        "`assets/bin/Data/<md5>` bundles — not name-indexable from filenames. "
        "`BUNDLE_NAMES.jsonl` in ReZero_Work indexes base UI bundles only and "
        "contains none of the story media names. Phase 2 resolves those "
        "per-asset by opening the bundles.")
    add("")
    return "\n".join(L) + "\n"


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--config-dir", type=Path, default=DEFAULT_CONFIG_DIR,
                    help="directory containing data_story*.lua etc.")
    ap.add_argument("--out", type=Path, default=REPO_ROOT / "data",
                    help="output directory")
    ap.add_argument("--asset-root", type=Path, action="append", default=None,
                    help="asset tree root (repeatable); defaults built in")
    args = ap.parse_args(argv)

    cfg_dir = args.config_dir
    if not cfg_dir.is_dir():
        print(f"config dir not found: {cfg_dir}", file=sys.stderr)
        return 2
    roots = args.asset_root if args.asset_root else DEFAULT_ASSET_ROOTS

    r = extract(cfg_dir, args.out, roots)
    s = r["stats"]
    print(f"beats: {s['total']} "
          f"(text={s['content_table']} numeric={s['content_number']} "
          f"absent={s['content_absent']})")
    print(f"lihui={s['with_lihui']} voice={s['with_voice']} "
          f"scene_effect={s['with_scene_effect']} dialog0={s['dialog0']} "
          f"choices={s['with_choices']}")
    print(f"sections={len(r['structure']['sections'])} "
          f"chapters={len(r['structure']['chapters'])} "
          f"shared_beats={len(r['structure']['shared_beats'])} "
          f"orphan_beats={len(r['structure']['orphan_beats'])}")
    for kind, c in r["coverage"].items():
        print(f"assets[{kind}]: unique={c['unique']} refs={c['refs']} "
              f"exact={c['tally']['exact']} container={c['tally']['container']} "
              f"missing={c['tally']['missing']}")
    print(f"outputs written to {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
#!/usr/bin/env python3
"""Build the per-language story packs: data/i18n/{zh,jp,en}.json.

Each pack has the same shape:

    {
      "lines":    { "<beat_id>": "dialogue text", ... },
      "names":    { "<zh_speaker_key>": "display name", ... },
      "chapters": { "<zh_chapter_text>": "chapter title", ... },
      "sections": { "<zh_section_name>": "section name", ... }
    }

`lines` is keyed by story beat id. Speaker names in beats.json stay Chinese
(they act as the neutral key); each pack maps that key to its own spelling.

Sources
-------
zh  : CN/TW client Lua tables (data_story*.lua, data_chapter.lua,
      data_section.lua) — the same input Phase 1 reads. 100% coverage.
jp  : JP client tree (jp_tree/.../config). JP story beats reference text by
      key ("DataStory<id>Content", "StoryNpcName1") which resolves through
      data_language_story.lua / data_language_zh.lua. Beats added after the
      JP build (1.1.2) have no entry — the player falls back to zh for those.
en  : the translated story scripts (diffed against the CN copy) plus the
      hand-maintained chapter/section title maps.

Usage:
    python3 tools/extract_i18n.py                 # all three packs
    python3 tools/extract_i18n.py --only zh jp    # subset
    python3 tools/extract_i18n.py --report        # coverage only
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from extract_story import load_lua_table  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
I18N = ROOT / "data" / "i18n"

CN_CONFIG = Path("/Extra/ReZero_Work/Infinity_Lua_Full_TW/game/data/config")
JP_CONFIG = Path("/Extra/ReZero_Work/JP/jp_tree/Scripts/game/data/config")
EN_TRANS = Path("/home/latslain/Translation/backup_story_20261212_1330")

STORY_FILES = ["data_story.lua", "data_story2.lua", "data_story3.lua"]

# ---------------------------------------------------------------------------


def lang_table(path: Path) -> dict[str, str]:
    """Parse a JP-style language table: [key] = {id = key, value = "..."}."""
    out: dict[str, str] = {}
    if not path.exists():
        return out
    pat = re.compile(r'\["?([^\]"\s]+)"?\]\s*=\s*\{[^}]*?value\s*=\s*"((?:[^"\\]|\\.)*)"')
    for k, v in pat.findall(path.read_text(encoding="utf-8", errors="replace")):
        out[k] = v.replace('\\"', '"').replace("\\\\", "\\")
    return out


def beat_name(beat) -> str | None:
    n = beat.get("name") if isinstance(beat, dict) else None
    if isinstance(n, str) and n.strip():
        return n
    return None


def is_story_key(s: str) -> bool:
    return bool(re.fullmatch(r"[A-Za-z][A-Za-z0-9_&]*", s or ""))


# --------------------------------------------------------------------------- zh
def build_zh() -> dict:
    lines: dict[str, str] = {}
    names: dict[str, str] = {}
    choices: dict[str, list] = {}
    for fname in STORY_FILES:
        for bid, beat in load_lua_table(CN_CONFIG / fname).items():
            content = beat.get("content") if isinstance(beat, dict) else None
            if isinstance(content, list) and content:
                # every CN text beat carries exactly one line
                lines[str(bid)] = "\n".join(str(c) for c in content)
            if isinstance(beat, dict):
                nm = beat_name(beat)
                if nm:
                    names[nm] = nm                       # key == display text
                ch = beat.get("choices")
                if isinstance(ch, list) and ch:
                    choices[str(bid)] = [str(c) for c in ch]
    chapters, sections = cn_titles()
    return {"lines": lines, "names": names, "choices": choices,
            "chapters": chapters, "sections": sections}


def cn_titles():
    chapters, sections = {}, {}
    ch = load_lua_table(CN_CONFIG / "data_chapter.lua")
    for cid, c in ch.items():
        t = c.get("chapter_text") if isinstance(c, dict) else None
        if isinstance(t, str) and t:
            chapters[t] = t
    sec = load_lua_table(CN_CONFIG / "data_section.lua")
    for sid, s in sec.items():
        n = s.get("name") if isinstance(s, dict) else None
        if isinstance(n, str) and n:
            sections[n] = n
    return chapters, sections


# --------------------------------------------------------------------------- jp
def build_jp(zh_pack: dict) -> dict:
    story_lang = lang_table(JP_CONFIG / "data_language_story.lua")
    misc_lang = lang_table(JP_CONFIG / "data_language_zh.lua")

    lines: dict[str, str] = {}
    choices: dict[str, list] = {}
    for bid in zh_pack["lines"]:                       # only ids we actually ship
        t = story_lang.get(f"DataStory{bid}Content")
        if t:
            lines[bid] = t
    # choice labels: JP story tables keep them inline
    for fname in STORY_FILES:
        for bid, beat in load_lua_table(JP_CONFIG / fname).items():
            if str(bid) not in zh_pack["lines"]:
                continue
            ch = beat.get("choices") if isinstance(beat, dict) else None
            if isinstance(ch, list) and ch and any(str(c) for c in ch):
                choices[str(bid)] = [str(c) for c in ch]

    # speaker names: align CN and JP story tables by beat id, then resolve the
    # JP name key. CN keeps the Chinese name; JP uses a key into misc_lang.
    names: dict[str, str] = {}
    for fname in STORY_FILES:
        cn_t = load_lua_table(CN_CONFIG / fname)
        jp_t = load_lua_table(JP_CONFIG / fname)
        for bid, cn_beat in cn_t.items():
            cn_nm = beat_name(cn_beat)
            if not cn_nm:
                continue
            if cn_nm in names:
                continue
            jp_beat = jp_t.get(bid) if isinstance(jp_t, dict) else None
            jp_nm = beat_name(jp_beat) if isinstance(jp_beat, dict) else None
            if jp_nm and is_story_key(jp_nm):
                val = misc_lang.get(jp_nm)
                if val:
                    names[cn_nm] = val
    # a JP name key may embed several concatenated keys ("A&B") — take part A
    for k, v in list(names.items()):
        if "&" in v:
            names[k] = v.split("&")[0]

    # chapter + section titles: JP tables carry keys, resolved via misc_lang.
    chapters = jp_chapters(misc_lang, story_lang)
    sections = jp_sections(misc_lang, story_lang)
    return {"lines": lines, "names": names, "choices": choices,
            "chapters": chapters, "sections": sections}


def jp_key_titles(cn_table_path: Path, jp_table_path: Path, cn_field, jp_field,
                  misc_lang, story_lang, key_field=None):
    """Map ZH title -> JP title by aligning rows on their shared row id."""
    out = {}
    cn_t = load_lua_table(cn_table_path)
    jp_t = load_lua_table(jp_table_path)
    for cid, cn_row in cn_t.items():
        if not isinstance(cn_row, dict):
            continue
        zh_title = cn_row.get(cn_field)
        if not isinstance(zh_title, str) or not zh_title:
            continue
        jp_row = jp_t.get(cid) if isinstance(jp_t, dict) else None
        if not isinstance(jp_row, dict):
            continue
        jp_key = jp_row.get(jp_field)
        if not isinstance(jp_key, str) or not jp_key:
            continue
        val = misc_lang.get(jp_key) or story_lang.get(jp_key)
        if val:
            out[zh_title] = val
    return out


def jp_chapters(misc_lang, story_lang):
    return jp_key_titles(CN_CONFIG / "data_chapter.lua", JP_CONFIG / "data_chapter.lua",
                         "chapter_text", "chapter_text", misc_lang, story_lang)


def jp_sections(misc_lang, story_lang):
    return jp_key_titles(CN_CONFIG / "data_section.lua", JP_CONFIG / "data_section.lua",
                         "name", "name", misc_lang, story_lang)


# --------------------------------------------------------------------------- en
def build_en(trans_dir: Path) -> dict:
    lines: dict[str, str] = {}
    names: dict[str, str] = {}
    choices: dict[str, list] = {}
    for fname in STORY_FILES:
        cn_t = load_lua_table(CN_CONFIG / fname)
        en_t = load_lua_table(trans_dir / fname)
        for bid, cn_beat in cn_t.items():
            en_beat = en_t.get(bid) if isinstance(en_t, dict) else None
            if not isinstance(en_beat, dict):
                continue
            en_lines = en_beat.get("content")
            if isinstance(en_lines, str) and en_lines:
                en_lines = [en_lines]
            if isinstance(en_lines, list) and en_lines:
                zh_c = cn_beat.get("content")
                text = "\n".join(str(c) for c in en_lines)
                # accept only when it actually differs from the Chinese source
                # (candidates equal to zh are untranslated)
                if text.strip() and text != (("\n".join(str(c) for c in zh_c)) if isinstance(zh_c, list) else None):
                    lines[str(bid)] = text
            cn_nm = beat_name(cn_beat)
            en_nm = en_beat.get("name") if isinstance(en_beat, dict) else None
            if cn_nm and isinstance(en_nm, str) and en_nm.strip() and en_nm != cn_nm:
                names[cn_nm] = en_nm
            zh_c = cn_beat.get("choices")
            en_c = en_beat.get("choices")
            if isinstance(zh_c, list) and zh_c and isinstance(en_c, list) and len(en_c) == len(zh_c):
                if [str(x) for x in en_c] != [str(x) for x in zh_c]:
                    choices[str(bid)] = [str(c) for c in en_c]

    # role names from data_role.name_en (authoritative English spellings)
    try:
        roles = load_lua_table(CN_CONFIG / "data_role.lua")
        for r in roles.values():
            if not isinstance(r, dict):
                continue
            nm, en = r.get("name"), r.get("name_en")
            if isinstance(nm, str) and isinstance(en, str) and en:
                names.setdefault(nm, en)
    except Exception as e:                                    # pragma: no cover
        print(f"[en] role names skipped: {e}", file=sys.stderr)

    # frame/stage directions that leaked into `name` in the CN dump are not
    # speaker names — drop them from every name map.
    chapters = load_en_map("chapters.json")
    sections = load_en_map("sections.json")
    sections.update(load_en_map("sections_extra.json"))
    return {"lines": lines, "names": drop_stage_dirs(names),
            "choices": choices,          # keys are beat ids — do NOT drop as "numbering"
            "chapters": drop_stage_dirs(chapters), "sections": drop_stage_dirs(sections)}


def load_en_map(fname: str) -> dict:
    p = I18N / fname
    if not p.exists():
        return {}
    d = json.loads(p.read_text(encoding="utf-8"))
    return {k: v for k, v in d.items() if k != "_comment"}


STAGE_DIR = re.compile(r"^[\(\[【『（].*|^[\d\-]{1,8}$|^BGM|^CG|^scene", re.I)


def drop_stage_dirs(d: dict) -> dict:
    """Remove entries that are stage directions or bare numbering, not names."""
    return {k: v for k, v in d.items() if not STAGE_DIR.match(k.strip())}


# ------------------------------------------------------------- side stories
SIDE_FILE = I18N / "side_titles.json"


def load_side_hand() -> dict:
    """Hand-maintained translations for content no client ships
    (data/i18n/side_titles.json — see its _comment)."""
    if not SIDE_FILE.exists():
        return {}
    d = json.loads(SIDE_FILE.read_text(encoding="utf-8"))
    return {k: v for k, v in d.items() if not k.startswith("_")}


def side_title_maps() -> tuple[dict, dict]:
    """(ZH identity titles, ZH->JP titles) for intimacy episodes.

    ZH: literal names from the TW tree. JP: the JP client keeps titles as
    keys (data_love_section.name -> data_language_zh value), aligned on row id.
    """
    zh_rows = load_lua_table(CN_CONFIG / "data_role_intimacy_section.lua")
    zh_titles = {v.get("name") for v in zh_rows.values()
                 if isinstance(v, dict) and isinstance(v.get("name"), str)}
    jp_rows = load_lua_table(JP_CONFIG / "data_love_section.lua")
    jp_lang = lang_table(JP_CONFIG / "data_language_zh.lua")
    jp_by_id: dict[int, str] = {}
    for k, v in jp_rows.items():
        if not isinstance(v, dict):
            continue
        key = v.get("name")
        if not isinstance(key, str):
            continue
        val = jp_lang.get(key) if key.startswith("Data") else key
        if val:
            jp_by_id[int(k)] = val
    zh2jp: dict[str, str] = {}
    for k, v in zh_rows.items():
        if not isinstance(v, dict):
            continue
        name = v.get("name")
        jp = jp_by_id.get(int(k))
        if isinstance(name, str) and jp:
            zh2jp.setdefault(name, jp)
    return {t: t for t in zh_titles}, zh2jp


def cg_maps() -> tuple[dict, dict, dict, dict, dict, dict]:
    """(ZH identity titles, ZH identity descs, ZH identity non-numeric pos,
    ZH->JP titles, ZH->JP descs, ZH->JP non-numeric positions).

    Both clients carry data_collection rows keyed by prefab; the JP tree
    stores its display strings as language keys (DataCollectionNName...),
    resolved through its language table."""
    tw_rows = load_lua_table(CN_CONFIG / "data_collection.lua")
    jp_rows = load_lua_table(JP_CONFIG / "data_collection.lua")
    jp_lang = lang_table(JP_CONFIG / "data_language_zh.lua")

    def res(v):
        if isinstance(v, list):
            v = v[0] if v else None
        if not isinstance(v, str) or not v:
            return None
        if v.startswith(("Data", "Section")):
            return jp_lang.get(v)
        return v

    def unwrap(v):
        if isinstance(v, list):
            return v[0] if v else None
        return v

    jp_by_prefab = {v.get("prefab"): v for v in jp_rows.values()
                    if isinstance(v, dict) and isinstance(v.get("prefab"), str)}

    id_titles: dict[str, str] = {}
    id_descs: dict[str, str] = {}
    id_pos: dict[str, str] = {}
    zh2jp_t: dict[str, str] = {}
    zh2jp_d: dict[str, str] = {}
    zh2jp_p: dict[str, str] = {}
    for v in tw_rows.values():
        if not isinstance(v, dict):
            continue
        prefab = v.get("prefab")
        if not isinstance(prefab, str) or not prefab.startswith("icon_cg_"):
            continue
        zt = v.get("name")
        zd = v.get("describe")
        zp = unwrap(v.get("approach_desc2"))
        if isinstance(zt, str):
            id_titles[zt] = zt
        if isinstance(zd, str):
            id_descs[zd] = zd
        if isinstance(zp, str) and zp and not zp[0].isdigit():
            id_pos[zp] = zp
        jrow = jp_by_prefab.get(prefab)
        if not jrow:
            continue
        jt = res(jrow.get("name"))
        if isinstance(zt, str) and jt:
            zh2jp_t[zt] = jt
        jd = res(jrow.get("describe"))
        if isinstance(zd, str) and jd:
            zh2jp_d[zd] = jd
        jp_p = res(jrow.get("approach_desc2"))
        if isinstance(zp, str) and zp and not zp[0].isdigit() and jp_p:
            zh2jp_p[zp] = jp_p          # non-numeric positions only (chips are numbers)
    return id_titles, id_descs, id_pos, zh2jp_t, zh2jp_d, zh2jp_p


def merge_side(packs: dict) -> None:
    """Fold side-story titles + role names into every pack.

    Game data wins over hand edits for JP titles (hand only fills client
    gaps); hand wins for role names (deliberate display overrides, e.g.
    幼年ラム vs the collection-voice's bare ラム).
    """
    hand = load_side_hand()
    zh_identity, zh2jp = side_title_maps()
    sec = {
        # zh: identity for every hand key (incl. detective-case titles) so a
        # zh-mode lookup can never fall through to the en pack
        "zh": {**zh_identity, **{t: t for t in hand.get("en_titles", {})}},
        "en": dict(hand.get("en_titles", {})),
        "jp": {**hand.get("jp_titles", {}), **zh2jp},
    }
    for lang in ("en", "jp"):
        miss = [t for t in zh_identity if t not in sec[lang]]
        if miss:
            print(f"[side] {lang}: {len(miss)} titles untranslated: {miss[:5]}",
                  file=sys.stderr)
    for lang, pack in packs.items():
        pack.setdefault("sections", {}).update(sec.get(lang, {}))
        pack.setdefault("names", {}).update(hand.get(f"{lang}_names", {}))

    # CG gallery: titles/descriptions/positions (zh identity, en hand, jp game)
    cg_id_t, cg_id_d, cg_id_p, cg2jp_t, cg2jp_d, cg2jp_p = cg_maps()
    cgs = {"zh": dict(cg_id_t),
           "en": dict(hand.get("en_cgs", {})),
           "jp": {**hand.get("jp_cgs", {}), **cg2jp_t}}
    cg_descs = {"zh": dict(cg_id_d),
                "en": dict(hand.get("en_cg_descs", {})),
                "jp": {**hand.get("jp_cg_descs", {}), **cg2jp_d}}
    cg_pos = {"zh": dict(cg_id_p),
              "en": dict(hand.get("en_cg_pos", {})),
              "jp": {**hand.get("jp_cg_pos", {}), **cg2jp_p}}
    for field, mapping in (("cgs", cgs), ("cg_descs", cg_descs),
                           ("cg_pos", cg_pos)):
        for lang2, pack in packs.items():
            pack.setdefault(field, {}).update(mapping.get(lang2, {}))
    en_missing = [t for t in cg_id_t if t not in cgs["en"]]
    if en_missing:
        print(f"[cgs] en: {len(en_missing)} titles untranslated: {en_missing[:5]}",
              file=sys.stderr)


# --------------------------------------------------------------------------- main
def report(packs: dict[str, dict], base: dict) -> None:
    print(f"\n{'lang':4} {'lines':>8} ({'% of zh':>7})  {'names':>7}  {'chapters':>9}  {'sections':>9}")
    for lang, pack in packs.items():
        pct = 100 * len(pack["lines"]) / max(1, len(base["lines"]))
        print(f"{lang:4} {len(pack['lines']):8d} ({pct:6.1f}%) {len(pack['names']):7d} "
              f"{len(pack['chapters']):9d} {len(pack['sections']):9d}")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", nargs="*", choices=["zh", "jp", "en"], default=None)
    ap.add_argument("--trans", default=str(EN_TRANS), help="translated story script dir")
    ap.add_argument("--report", action="store_true")
    args = ap.parse_args(argv)

    wanted = args.only or ["zh", "jp", "en"]
    packs: dict[str, dict] = {}

    if "zh" in wanted:
        packs["zh"] = build_zh()
    if "jp" in wanted:
        packs["jp"] = build_jp(packs.get("zh") or build_zh())
    if "en" in wanted:
        packs["en"] = build_en(Path(args.trans))

    merge_side(packs)

    base = packs.get("zh") or {"lines": {}}
    report(packs, base)

    if not args.report:
        I18N.mkdir(parents=True, exist_ok=True)
        for lang, pack in packs.items():
            out = I18N / f"{lang}.json"
            out.write_text(json.dumps(pack, ensure_ascii=False, indent=1,
                                      sort_keys=True), encoding="utf-8")
            print(f"wrote {out} ({out.stat().st_size/1e6:.1f} MB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
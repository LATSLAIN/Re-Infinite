#!/usr/bin/env python3
"""Phase 1 acceptance tests for tools/extract_story.py.

Runnable two ways:
    python3 -m pytest -q tests/test_extract.py
    python3 tests/test_extract.py

The tests parse the real (read-only) client dump.  They assert the acceptance
numbers from PROMPT.md within the documented +-0.1% tolerance, plus chain
integrity (termination, no cycles, no dangling links) and output sanity.
The asset-presence heuristics are unit-tested against a synthetic tree so the
suite stays fast and offline.
"""

from __future__ import annotations

import json
import sys
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "tools"))

import extract_story as ex  # noqa: E402

TOL = 0.001  # PROMPT.md acceptance tolerance


def _within(got, want):
    return abs(got - want) <= want * TOL


def _run_extract(tmp: Path, asset_roots=None):
    return ex.extract(ex.DEFAULT_CONFIG_DIR, tmp, asset_roots or [])


# ---------------------------------------------------------------------------
# tests (plain functions; pytest collects them, __main__ runs them all)
# ---------------------------------------------------------------------------


def test_parse_counts():
    with tempfile.TemporaryDirectory() as td:
        r = _run_extract(Path(td))
    s = r["stats"]
    checks = [
        ("total beats", s["total"], ex.EXPECTED["beats"]),
        ("text beats", s["content_table"], ex.EXPECTED["text_beats"]),
        ("numeric wait beats", s["content_number"], ex.EXPECTED["numeric_wait_beats"]),
        ("dialog=0 beats", s["dialog0"], ex.EXPECTED["dialog0_staging_beats"]),
        ("lihui beats", s["with_lihui"], ex.EXPECTED["lihui_beats"]),
        ("voice beats", s["with_voice"], ex.EXPECTED["voice_beats"]),
        ("scene_effect beats", s["with_scene_effect"],
         ex.EXPECTED["scene_effect_beats"]),
    ]
    bad = [(label, got, want) for label, got, want in checks
           if not _within(got, want)]
    assert not bad, f"acceptance counts out of tolerance: {bad}"
    # every beat is either text, a numeric wait, or has no content at all
    assert s["content_table"] + s["content_number"] + s["content_absent"] == s["total"]
    assert not s["content_other"], f"unexpected content types: {s['content_other']}"


def test_known_data_quirks():
    """The two authoring typos + the duplicated ids are tracked, not dropped."""
    with tempfile.TemporaryDirectory() as td:
        r = _run_extract(Path(td))
    quirk_ids = {q[0] for q in r["quirks"]}
    for bid in (63010354, 63130055):  # unquoted voice = voice_xxx
        assert bid in quirk_ids, f"bare-identifier quirk not tracked for beat {bid}"
    assert r["beats"][63010354]["voice"] == "voice_remyounian_uni2"
    for bid in (101711034, 101711035, 101711036):  # duplicated ids, last wins
        assert bid in quirk_ids, f"duplicate-id quirk not tracked for beat {bid}"
    # Lua semantics: the later entry (with lihui) survived
    assert r["beats"][101711034].get("lihui") == [None, "story_felixbanquet_mmc", None]


def test_beat_semantics_spot_checks():
    with tempfile.TemporaryDirectory() as td:
        r = _run_extract(Path(td))
    b = r["beats"]
    b1 = b[98001]
    assert b1["scene"] == "story_darkness02"
    assert b1["dialog"] == 2 and b1["content"] == 1 and b1["name"] == 0
    assert b1["next"] == 98002 and b1["speed"] == [0.2]
    assert "next" not in b[98015], "beat 98015 must end its chain (next absent)"
    # lihui holes preserved as JSON null
    assert b[100410002]["lihui"] == [None, "story_crusch_csa", None]
    # a choices beat branches through a list `next`
    assert b[44]["choices"] == ["伸出胳膊嘗試發出射線", "伸出手掌嘗試衝擊氣流"]
    assert b[44]["next"] == [45, 45]
    # GetStoryById first-match order == story, story2, story3
    assert set(r["per_file"]) == {"story", "story2", "story3"}


def test_chain_integrity():
    with tempfile.TemporaryDirectory() as td:
        r = _run_extract(Path(td))
    beats, structure = r["beats"], r["structure"]
    problems = []
    choice_loops = 0
    for sid, sec in structure["sections"].items():
        for key, ch in sec["chains"].items():
            if not ch["order"]:
                if ch.get("missing_start"):
                    problems.append(f"section {sid} {key}: start {ch['start']} missing")
                continue
            if ch["dangling"]:
                problems.append(f"section {sid} {key}: dangling {ch['dangling'][:3]}")
            for cyc in ch["cycles"]:
                # cycles are only allowed when they pass through a `choices`
                # beat that also has a branch leaving the loop (by design)
                if cyc["choice_loop"] and cyc["escaping_branches"]:
                    choice_loops += 1
                else:
                    problems.append(f"section {sid} {key}: structural cycle {cyc}")
            # Termination: choice branches may converge, so the DFS preorder
            # tail is not necessarily the story's last beat.
            terminals = [b for b in ch["order"] if not ex.next_targets(beats[b])]
            order_set = set(ch["order"])
            converged = all(
                all(t in order_set for t in ex.next_targets(beats[b]))
                for b in ch["order"] if ex.next_targets(beats[b])
            )
            assert terminals or converged, \
                f"section {sid} {key}: chain neither terminates nor converges"
            for bid in ch["order"]:
                for t in ex.next_targets(beats[bid]):
                    if t not in beats:
                        problems.append(f"beat {bid}: next {t} missing")
    assert not problems, f"chain problems: {problems[:10]}"
    # the two by-design choice loops (beats 888 and 2092) are expected and
    # classified; nothing else may cycle
    assert choice_loops == 2, f"expected 2 choice loops, got {choice_loops}"
    # branching beats: list `next`, 1..4 options, one target per option
    for bid, beat in beats.items():
        if beat.get("choices"):
            opts = beat["choices"]
            targets = ex.next_targets(beat)
            assert 1 <= len(opts) <= 4, f"choices beat {bid}: {len(opts)} options"
            assert len(targets) == len(opts), \
                f"choices beat {bid}: {len(opts)} options vs {len(targets)} targets"
            assert all(t in beats for t in targets), \
                f"choices beat {bid} has bad branch targets {targets}"


def test_chapter_section_structure():
    with tempfile.TemporaryDirectory() as td:
        r = _run_extract(Path(td))
    structure = r["structure"]
    chapters, sections = structure["chapters"], structure["sections"]
    assert chapters and sections
    for cid, chap in chapters.items():
        if chap["first_section_id"] is not None:
            assert chap["first_section_id"] in sections, \
                f"chapter {cid}: first_section_id missing"
        for sid in chap["section_ids"]:
            assert sid in sections, f"chapter {cid}: unknown section {sid}"
            assert sections[sid]["chapter_id"] == cid, \
                f"chapter {cid}: section {sid} belongs elsewhere"
    # sections whose chapter is absent from data_chapter are reported, not lost
    reported = set(structure["orphan_sections"])
    for sid, sec in sections.items():
        if sec["chapter_id"] not in chapters:
            assert sid in reported, f"section {sid} orphan not reported"
    # beat totals per chapter match the sum of section chains
    for cid, chap in chapters.items():
        total = sum(
            sections[s]["chains"]["story"]["beat_count"]
            + sections[s]["chains"]["story_after"]["beat_count"]
            for s in chap["section_ids"]
        )
        assert total == chap["story_beats"], f"chapter {cid}: beat total mismatch"


def test_assets_collection():
    with tempfile.TemporaryDirectory() as td:
        r = _run_extract(Path(td))
    assets, stats, beats = r["assets"], r["stats"], r["beats"]
    for kind in ("scene", "portrait", "voice", "bgm", "effect", "sound",
                 "chapter_icon"):
        assert assets[kind], f"no {kind} assets collected"

    def refs(kind):
        return sum(a["refs"] for a in assets[kind].values())

    # expected reference counts: string-valued fields only (numeric `scene`
    # typos are reported as quirks, never collected as assets)
    exp_scene = sum(1 for b in beats.values() if isinstance(b.get("scene"), str))
    exp_voice = sum(1 for b in beats.values() if isinstance(b.get("voice"), str))
    exp_bgm = sum(1 for b in beats.values() if isinstance(b.get("music"), str))
    exp_eff = sum(1 for b in beats.values() for e in (b.get("scene_effect") or [])
                  if e is not None)
    assert refs("scene") == exp_scene
    assert refs("voice") == exp_voice == stats["with_voice"]
    assert refs("bgm") == exp_bgm == stats["with_music"]
    assert refs("effect") == exp_eff
    assert refs("portrait") == sum(
        len([s for s in b["lihui"] if isinstance(s, str)])
        for b in beats.values() if isinstance(b.get("lihui"), list))
    # portrait load name carries the '#0' slice suffix the client appends
    sample = next(iter(assets["portrait"].values()))
    assert sample["load_name"].endswith("#0")
    # every scene_effect id resolves to ui_effect metadata
    for eid, meta in assets["effect"].items():
        assert meta.get("effect_name") is not None, \
            f"effect {eid} missing in data_ui_effect.lua"
    # numeric-scene quirks are tracked (beats 63010145 scene=2, 63401026 scene=9)
    quirk_ids = {q[0] for q in r["quirks"]}
    assert {63010145, 63401026} <= quirk_ids


def test_json_outputs():
    with tempfile.TemporaryDirectory() as td:
        r = _run_extract(Path(td))
        beats = json.loads((Path(td) / "beats.json").read_text(encoding="utf-8"))
        chapters = json.loads((Path(td) / "chapters.json").read_text(encoding="utf-8"))
        assets = json.loads((Path(td) / "assets.json").read_text(encoding="utf-8"))
        cov = (Path(td) / "coverage.md").read_text(encoding="utf-8")
    assert len(beats) == r["stats"]["total"]
    assert isinstance(beats["98001"]["content"], int)  # numeric wait kept a number
    assert beats["100410002"]["lihui"] == [None, "story_crusch_csa", None]
    assert chapters["chapters"]["51000001"]["section_count"] >= 9
    assert set(assets) >= {"scene", "portrait", "voice", "bgm", "effect"}
    for needle in ("## Beat table parse", "## Chain integrity", "## Assets by kind"):
        assert needle in cov, f"coverage.md missing section {needle}"


def test_asset_presence_heuristics():
    from extract_story import asset_presence
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        (root / "scene-story_unity.bundle").write_bytes(b"")
        (root / "sounds-bgm_package.bundle").write_bytes(b"")
        (root / "roles-crusch_package.bundle").write_bytes(b"")
        (root / "effects-ui-effect_monvyanwu-ui_monvyanwu_01_effect_prefab.bundle").write_bytes(b"")
        index, _ = ex.build_disk_index([root])
        empty, _ = ex.build_disk_index([root / "does-not-exist"])
        # exact: a bundle/file carries the asset's own basename
        assert asset_presence("scene", "scene-story_unity", index)[0] == "exact"
        # container: family bundle whose name carries the asset token
        assert asset_presence("effect", "82300004", index,
                              effect_name="ui_monvyanwu")[0] == "container"
        assert asset_presence("scene", "story_unity", index)[0] == "container"
        # family: kind's bundle family exists, asset named only inside it
        assert asset_presence("bgm", "bgm_nervous", index)[0] == "family"
        assert asset_presence("portrait", "story_crusch_csa", index)[0] == "family"
        assert asset_presence("voice", "voice_subaru_st253", index)[0] == "family"
        # empty index: nothing matches
        assert asset_presence("scene", "story_bg0001", empty)[0] == "missing"
        assert asset_presence("effect", "plot_toggle", empty,
                              effect_name="plot_toggle")[0] == "missing"
        # numeric effect_name (transition kind 0..12) is code, not an asset
        assert asset_presence("effect", "82300001", empty, effect_name=None)[0] == "builtin"


def test_extra_stories():
    """Intimacy + interactive stories reference beat ids directly."""
    with tempfile.TemporaryDirectory() as td:
        r = _run_extract(Path(td))
    extra = r["structure"]["extra_stories"]
    assert len(extra["intimacy"]) == 165, "intimacy story count changed"
    # 30 detec_interactive entries exist but only 4 reference a story_id
    assert len(extra["detec_interactive"]) == 4, "detec_interactive count changed"
    beats = r["beats"]
    for group, entries in extra.items():
        for e in entries:
            assert e["story_id"] in beats, f"{group} {e['id']}: start missing"
            assert not e["cycles"], f"{group} {e['id']}: cycle"
            assert not e["dangling"], f"{group} {e['id']}: dangling {e['dangling']}"
    covered = {b for entries in extra.values() for e in entries for b in e["beats"]}
    unexplained = [b for b in r["structure"]["orphan_beats"] if b not in covered]
    assert len(unexplained) <= 40, f"too many unexplained orphans: {len(unexplained)}"


def main():
    if not ex.DEFAULT_CONFIG_DIR.exists():
        print(f"SKIP: source Lua dump not found at {ex.DEFAULT_CONFIG_DIR}")
        print("      (needed only to regenerate data/*.json; committed data + other tests work without it)")
        return 0
    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_")]
    failed = 0
    for fn in tests:
        try:
            fn()
            print(f"PASS {fn.__name__}")
        except AssertionError as e:
            failed += 1
            print(f"FAIL {fn.__name__}: {e}")
    print(f"{len(tests) - failed}/{len(tests)} passed")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
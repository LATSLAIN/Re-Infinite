#!/usr/bin/env python3
"""Tests for play.py (the cross-platform launcher) — no game files needed."""
from __future__ import annotations

import importlib.util
import io
import json
import sys
import tempfile
import threading
import unittest
import urllib.request
import zipfile
from http.server import ThreadingHTTPServer
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("play", REPO / "play.py")
play = importlib.util.module_from_spec(spec)
spec.loader.exec_module(play)

WANTED = "assets/Assets/ui-icon-plot_bust-x_package.bundle"
WANTED2 = "assets/Assets/sounds-cv-x_package.bundle"
UNWANTED = "assets/Assets/effects-unrelated_package.bundle"


def make_zip(path: Path, entries: dict[str, bytes]):
    with zipfile.ZipFile(path, "w") as z:
        for k, v in entries.items():
            z.writestr(k, v)
    return path


class TestSource(unittest.TestCase):
    def test_apk_zip_selects_story_bundles_only(self):
        with tempfile.TemporaryDirectory() as d:
            p = make_zip(Path(d) / "game.apk", {
                WANTED: b"x", WANTED2: b"y", UNWANTED: b"z",
                "AndroidManifest.xml": b"<manifest/>",
            })
            s = play.Source(p)
            names = [b.name for b in s.bundles]
            self.assertEqual(sorted(names), sorted([WANTED, WANTED2]))
            self.assertEqual(s.bundles[0].read(), b"x" if s.bundles[0].name == WANTED else b"y")
            s.close()

    def test_xapk_nested_apk_and_obb(self):
        with tempfile.TemporaryDirectory() as d:
            inner_apk = io.BytesIO()
            with zipfile.ZipFile(inner_apk, "w") as z:
                z.writestr(WANTED, b"apk-bytes")
            inner_obb = io.BytesIO()
            with zipfile.ZipFile(inner_obb, "w") as z:
                z.writestr(WANTED2, b"obb-bytes")
            p = Path(d) / "game.xapk"
            with zipfile.ZipFile(p, "w") as z:
                z.writestr("com.example.apk", inner_apk.getvalue())
                z.writestr("Android/obb/com.example/main.1.com.example.obb", inner_obb.getvalue())
            s = play.Source(p)
            by_name = {b.name: b.read() for b in s.bundles}
            self.assertEqual(by_name[WANTED], b"apk-bytes")
            self.assertEqual(by_name[WANTED2], b"obb-bytes")
            s.close()

    def test_folder_source(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / "assets").mkdir()
            (root / "assets" / Path(WANTED).name).write_bytes(b"dir-bytes")
            (root / "assets" / Path(UNWANTED).name).write_bytes(b"no")
            s = play.Source(root)
            self.assertEqual([b.name for b in s.bundles], [Path(WANTED).name])
            self.assertEqual(s.bundles[0].read(), b"dir-bytes")
            s.close()


class TestBuildVerify(unittest.TestCase):
    def test_sha256_file(self):
        import hashlib
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "f.bin"
            p.write_bytes(b"hello infinity")
            self.assertEqual(play.sha256_file(p),
                             hashlib.sha256(b"hello infinity").hexdigest())

    def test_verify_known_unknown_and_renamed(self):
        import hashlib
        with tempfile.TemporaryDirectory() as d:
            known = Path(d) / "game.apk"
            known.write_bytes(b"real-game-bytes")
            digest = hashlib.sha256(b"real-game-bytes").hexdigest()
            table = {digest: {"client": "CN", "version": "9.9", "file": "game.apk",
                              "story": "full", "audio": True}}
            info = play.verify_build(known, table=table)
            self.assertEqual(info["client"], "CN")
            self.assertEqual(info["sha256"], digest)
            # unknown build -> None (best-effort, never blocked)
            other = Path(d) / "other.apk"
            other.write_bytes(b"different-bytes")
            self.assertIsNone(play.verify_build(other, table=table))
            # right name, wrong bytes (corrupted download) -> still None
            fake = Path(d) / "fake" / "game.apk"
            fake.parent.mkdir()
            fake.write_bytes(b"tampered")
            self.assertIsNone(play.verify_build(fake, table=table))

    def test_known_builds_table_shape(self):
        table = json.loads((REPO / "data" / "known_builds.json").read_text(encoding="utf-8"))
        self.assertGreaterEqual(len(table), 6)
        for digest, rec in table.items():
            self.assertRegex(digest, r"^[0-9a-f]{64}$")
            self.assertIn(rec["story"], ("full", "partial", "visuals only", "none"))
            self.assertIn("client", rec)
            self.assertIn("version", rec)
            self.assertIn("file", rec)
            self.assertIsInstance(rec["audio"], bool)
            if rec["story"] == "none":
                self.assertTrue(rec.get("note"), f"{digest} needs a note")
        # the reference build must stay full+audio, and exactly one KR set
        cn = [r for r in table.values() if r["client"] == "CN"]
        self.assertTrue(cn and cn[0]["story"] == "full" and cn[0]["audio"] is True)
        kr = [r for r in table.values() if r["client"] == "KR"]
        self.assertTrue(kr and all(r["story"] == "none" for r in kr))

    def test_audio_bundle_count(self):
        with tempfile.TemporaryDirectory() as d:
            both = make_zip(Path(d) / "a.apk", {WANTED: b"x", WANTED2: b"y"})
            visuals = make_zip(Path(d) / "b.apk", {WANTED: b"x", UNWANTED: b"z"})
            s1, s2 = play.Source(both), play.Source(visuals)
            try:
                self.assertEqual(play.audio_bundle_count([s1]), 1)
                self.assertEqual(play.audio_bundle_count([s2]), 0)
            finally:
                s1.close()
                s2.close()

    def test_main_blocks_story_none_build(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "config.obb"
            p.write_bytes(b"config-only")
            digest = play.sha256_file(p)
            table_path = Path(d) / "known_builds.json"
            table_path.write_text(json.dumps(
                {digest: {"client": "KR", "version": "9.9", "file": "config.obb",
                          "story": "none", "audio": False,
                          "note": "no story media here"}}), encoding="utf-8")
            orig_table, orig_assets = play.KNOWN_BUILDS, play.ASSETS
            try:
                play.KNOWN_BUILDS = table_path
                rc = play.main([str(p), "--extract-only", "--no-open",
                                "--assets-dir", str(Path(d) / "assets")])
            finally:
                play.KNOWN_BUILDS, play.ASSETS = orig_table, orig_assets
            self.assertEqual(rc, 1)


    def test_merge_missing_preserves_unscanned_kinds(self):
        with tempfile.TemporaryDirectory() as d:
            orig = play.ASSETS
            try:
                play.ASSETS = Path(d)
                # seed a cached gap for a kind this run never scans
                play.save_missing_cache({k: {"gap_" + k} for k in play.KINDS})
                # a run that only looked for section_icon leaves others empty
                remaining = {k: set() for k in play.KINDS}
                merged = play.merge_missing(remaining)
                for k in play.KINDS:
                    self.assertEqual(merged[k], {"gap_" + k}, k)
                # a gap whose file appeared on disk drops out
                p = play.asset_path("scene", "gap_scene")
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(b"x")
                merged2 = play.merge_missing({k: set() for k in play.KINDS})
                self.assertEqual(merged2["scene"], set())
                self.assertEqual(merged2["voice"], {"gap_voice"})
            finally:
                play.ASSETS = orig


    def test_startup_mode(self):
        # no media at all -> must ask for a game file
        self.assertEqual(play.startup_mode({}, False), "prompt")
        self.assertEqual(play.startup_mode(None, False), "prompt")
        self.assertEqual(play.startup_mode(None, True), "prompt")
        # media present -> serve, even with pending assets (update case)
        self.assertEqual(play.startup_mode({}, True), "serve")
        self.assertEqual(play.startup_mode({"section_icon": {"a"}}, True), "serve")
        # --extract-only with work left still needs a path
        self.assertEqual(play.startup_mode({"section_icon": {"a"}}, True, True), "prompt")
        self.assertEqual(play.startup_mode({}, True, True), "serve")


class TestSite(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), play.ViewerHandler)
        cls.port = cls.httpd.server_address[1]
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def get(self, path: str):
        return urllib.request.urlopen(f"http://127.0.0.1:{self.port}{path}")

    def test_root_serves_index(self):
        r = self.get("/")
        body = r.read().decode("utf-8", "replace")
        self.assertIn("Re:Zero", body)
        self.assertIn("text/html", r.headers.get("content-type", ""))

    def test_data_and_js_and_csp(self):
        r = self.get("/data/assets.json")
        self.assertIn("application/json", r.headers.get("content-type", ""))
        self.assertEqual(r.headers.get("cache-control"), "no-store")
        self.assertIn("default-src 'self'", r.headers.get("content-security-policy", ""))
        body = json.loads(r.read())
        self.assertIn("scene", body)
        r = self.get("/js/app.js")
        self.assertIn("javascript", r.headers.get("content-type", ""))
        self.assertEqual(r.headers.get("cache-control"), "no-store")
        r = self.get("/styles.css")
        self.assertIn("text/css", r.headers.get("content-type", ""))

    def test_traversal_blocked(self):
        with self.assertRaises(urllib.error.HTTPError) as cm:
            self.get("/../../etc/passwd")
        self.assertIn(cm.exception.code, (403, 404))
        with self.assertRaises(urllib.error.HTTPError) as cm:
            self.get("/data/does-not-exist.json")
        self.assertEqual(cm.exception.code, 404)

    def test_assets_served_from_assets_dir(self):
        with tempfile.TemporaryDirectory() as d:
            orig = play.ASSETS
            try:
                play.ASSETS = Path(d)
                # /assets/ serves from the writable assets dir (play.ASSETS)
                f = play.ViewerHandler._resolve(None, "/assets/scene/foo%20bar.png")
                self.assertEqual(f, (Path(d) / "scene/foo bar.png").resolve())
            finally:
                play.ASSETS = orig


class TestMissing(unittest.TestCase):
    def test_missing_names_empty_when_all_present(self):
        with tempfile.TemporaryDirectory() as d:
            orig = play.ASSETS
            try:
                play.ASSETS = Path(d)
                # no files exist -> everything from assets.json is missing
                miss = play.missing_names()
                assets = json.loads((REPO / "data" / "assets.json").read_text())
                self.assertEqual(len(miss["scene"]), len(assets["scene"]))
                self.assertEqual(len(miss["voice"]), len(assets["voice"]))
                # create one portrait file -> it disappears from missing
                name = sorted(assets["portrait"])[0]
                p = play.asset_path("portrait", name)
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(b"x")
                miss2 = play.missing_names()
                self.assertNotIn(name, miss2["portrait"])
            finally:
                play.ASSETS = orig


if __name__ == "__main__":
    unittest.main(verbosity=2)

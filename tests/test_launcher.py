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
                # assets are resolved from the repo's assets/ dir, not play.ASSETS,
                # so test the mapping function directly
                f = play.ViewerHandler._resolve(None, "/assets/scene/foo%20bar.png")
                self.assertEqual(f, (REPO / "assets/scene/foo bar.png").resolve())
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

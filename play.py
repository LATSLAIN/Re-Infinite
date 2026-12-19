#!/usr/bin/env python3
"""Re:Zero INFINITY Story Viewer — cross-platform launcher.

Extracts the story assets from the game files YOU own (APK / XAPK / OBB /
extracted game folder) into ./assets, then serves the viewer locally and opens
it in your browser. Everything runs on your machine; nothing is uploaded.

Usage:
    python3 play.py [PATH]           # PATH = .apk / .xapk / .obb / folder
    python3 play.py --extract-only   # just extract, don't serve
    python3 play.py --help

Works on Windows, macOS and Linux (Python 3.10+; `pip install -r requirements.txt`).
"""
from __future__ import annotations

import argparse
import json
import mimetypes
import os
import socket
import sys
import threading
import webbrowser
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

# Frozen builds (PyInstaller --onefile) unpack the bundled web/ + data/ into
# a temp dir exposed as sys._MEIPASS; the extracted media lives next to the
# executable (or in a user data dir when that isn't writable).
FROZEN = bool(getattr(sys, "frozen", False))
RES = (Path(getattr(sys, "_MEIPASS", "")) if FROZEN else Path(__file__).resolve().parent)
DATA = RES / "data"


def _default_assets_dir() -> Path:
    if not FROZEN:
        return RES / "assets"
    exe_dir = Path(sys.executable).resolve().parent
    cand = exe_dir / "assets"
    try:
        cand.mkdir(parents=True, exist_ok=True)
        probe = cand / ".write-test"
        probe.write_text("ok")
        probe.unlink()
        return cand
    except Exception:
        base = Path(os.environ.get("LOCALAPPDATA") or (Path.home() / ".local" / "share"))
        return base / "re-infinite" / "assets"


ASSETS = _default_assets_dir()

SPRITE_KINDS = {"scene", "portrait", "chapter_icon", "section_icon"}
AUDIO_KINDS = {"voice", "bgm", "sound"}
KINDS = [k for k in ["scene", "portrait", "voice", "bgm", "sound", "chapter_icon",
                     "section_icon"]
         if k in SPRITE_KINDS or k in AUDIO_KINDS]

# Bundle filenames that can contain story assets (see tools/export_assets.py).
BUNDLE_PREFIXES = (
    "ui-icon-plot_bust",
    "ui-icon-detec_bust",
    "ui-icon-banquet_bust",
    "ui-icon-halow_bust",
    "ui-icon-konosuba_bust",
    "ui-icon-bonus_bust",
    "ui-icon-ghostvillage_bust",
    "ui-icon-memory_bust",
    "ui-icon-love_bust",
    "ui-icon-love_story_head",
    "ui-icon-train_role",
    "ui-icon-plot_background",
    "ui-icon-love_cg",
    "ui-icon-chapter_entry",
    "sounds-",
)


# ---------------------------------------------------------------- input sources

class SliceReader:
    """Read-only seekable view of a byte range of a file.

    XAPK entries are stored uncompressed, so an inner APK/OBB is a contiguous
    slice of the outer .xapk. Reading it through this view avoids Python's
    zipfile hanging on nested ZipExtFile streams (and avoids extracting 2 GB).
    """
    def __init__(self, fh, start: int, size: int):
        self._fh = fh
        self._start = start
        self._size = size
        self._pos = 0

    def seekable(self): return True
    def readable(self): return True
    def writable(self): return False

    def seek(self, off: int, whence: int = 0) -> int:
        if whence == 0: self._pos = off
        elif whence == 1: self._pos += off
        elif whence == 2: self._pos = self._size + off
        self._pos = max(0, min(self._pos, self._size))
        return self._pos

    def tell(self) -> int: return self._pos

    def read(self, n: int = -1) -> bytes:
        if n is None or n < 0:
            n = self._size - self._pos
        n = min(n, self._size - self._pos)
        if n <= 0:
            return b""
        self._fh.seek(self._start + self._pos)
        data = self._fh.read(n)
        self._pos += len(data)
        return data

    def readinto(self, b):
        data = self.read(len(b))
        b[:len(data)] = data
        return len(data)

    def close(self): pass


def _stored_data_offset(zf: zipfile.ZipFile, info: zipfile.ZipInfo) -> int:
    """Offset of a STORED entry's payload inside the outer zip file."""
    import struct
    zf.fp.seek(info.header_offset)
    hdr = zf.fp.read(30)
    fnlen, extralen = struct.unpack_from("<HH", hdr, 26)
    return info.header_offset + 30 + fnlen + extralen


class Bundle:
    """One .bundle entry somewhere (zip member, nested zip member, or file)."""
    def __init__(self, name: str, opener):
        self.name = name
        self._open = opener

    def read(self) -> bytes:
        return self._open()


class Source:
    """A place the user pointed us at (APK, XAPK, OBB, folder)."""
    def __init__(self, path: Path):
        self.path = path
        self.bundles: list[Bundle] = []
        self._keep_open = []          # zip handles we must not close
        self._collect()

    def _collect(self):
        p = self.path
        if p.is_dir():
            for f in sorted(p.rglob("*.bundle")):
                if self._wanted(f.name):
                    self.bundles.append(Bundle(f.name, lambda f=f: f.read_bytes()))
            return

        suffix = p.suffix.lower()
        if suffix in (".apk", ".obb", ".zip"):
            self._zip_bundles(p)
        elif suffix in (".xapk", ".apks"):
            # xapk = zip of inner .apk/.obb archives; apks = zip of split apks
            outer = zipfile.ZipFile(p)
            self._keep_open.append(outer)
            raw = open(p, "rb")
            self._keep_open.append(raw)
            for info in outer.infolist():
                n = info.filename.lower()
                wanted_inner = (n.endswith((".apk", ".obb")) if suffix == ".xapk"
                                else n.endswith(".apk"))
                if not wanted_inner:
                    continue
                if info.compress_type == zipfile.ZIP_STORED:
                    start = _stored_data_offset(outer, info)
                    view = SliceReader(raw, start, info.file_size)
                else:
                    view = outer.open(info)          # slow fallback for deflated entries
                try:
                    inner = zipfile.ZipFile(view)
                except Exception:
                    continue
                self._keep_open.append(inner)
                for e in inner.infolist():
                    if e.filename.lower().endswith(".bundle") and self._wanted(e.filename):
                        self.bundles.append(Bundle(e.filename,
                                                   lambda z=inner, nm=e.filename: z.read(nm)))
        else:
            raise SystemExit(f"Unsupported input: {p}. Use your game's .apk, .xapk, .obb or an extracted folder.")

    def _zip_bundles(self, p: Path):
        try:
            z = zipfile.ZipFile(p)
        except zipfile.BadZipFile:
            raise SystemExit(f"Not a zip/APK file: {p}")
        self._keep_open.append(z)
        for e in z.infolist():
            if e.filename.lower().endswith(".bundle") and self._wanted(e.filename):
                self.bundles.append(Bundle(e.filename, lambda k=e.filename: z.read(k)))

    @staticmethod
    def _wanted(entry_name: str) -> bool:
        base = entry_name.rsplit("/", 1)[-1].lower()
        return base.endswith(".bundle") and any(base.startswith(p) for p in BUNDLE_PREFIXES)

    def close(self):
        for z in self._keep_open:
            try:
                z.close()
            except Exception:
                pass
        self._keep_open.clear()


# ---------------------------------------------------------- build verification

KNOWN_BUILDS = DATA / "known_builds.json"


def sha256_file(path: Path, chunk: int = 1 << 20) -> str:
    import hashlib
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(chunk), b""):
            h.update(block)
    return h.hexdigest()


def verify_build(path: Path, table: dict | None = None) -> dict | None:
    """Identify a game file by sha256 against data/known_builds.json.

    Returns the known-build record ("sha256" added) or None when the build
    isn't listed. Unknown builds are never blocked — they extract best-effort;
    only files that provably contain no story assets make the caller refuse.
    """
    if table is None:
        try:
            table = json.loads(KNOWN_BUILDS.read_text(encoding="utf-8"))
        except Exception:
            table = {}
    digest = sha256_file(path)
    info = table.get(digest)
    if info:
        info = dict(info, sha256=digest)
        print(f"  verified build: {info.get('client', '?')} {info.get('version', '?')} "
              f"(sha256 match) — story: {info.get('story', '?')}")
        if info.get("note"):
            print(f"  note: {info['note']}")
        return info
    named = next((r for r in table.values() if r.get("file") == path.name), None)
    if named:
        print(f"  WARNING: named like {named.get('client')} {named.get('version')} "
              f"but sha256 differs — corrupted download or modified build; "
              f"extracting best-effort")
    else:
        print(f"  unrecognized build (sha256 {digest[:16]}…) — extracting best-effort")
    return None


def audio_bundle_count(sources: list[Source]) -> int:
    """How many story-relevant audio bundles (sounds-*) the sources carry."""
    return sum(1 for s in sources for b in s.bundles
               if b.name.rsplit("/", 1)[-1].lower().startswith("sounds-"))


# ---------------------------------------------------------------- extraction

MISSING_CACHE = "missing.json"     # names scanned for and absent from this game build


def cached_missing() -> dict[str, set[str]]:
    try:
        raw = json.loads((ASSETS / MISSING_CACHE).read_text(encoding="utf-8"))
        return {k: set(raw.get(k, [])) for k in KINDS}
    except Exception:
        return {k: set() for k in KINDS}


def missing_names(use_cache: bool = True) -> dict[str, set[str]]:
    """Asset names from data/assets.json that have no exported file yet."""
    assets = json.loads((DATA / "assets.json").read_text(encoding="utf-8"))
    cached = cached_missing() if use_cache else {}
    out = {}
    for kind in KINDS:
        names = set(assets.get(kind, {}).keys())
        out[kind] = {n for n in names
                     if not asset_path(kind, n).exists() and n not in cached.get(kind, ())}
    return out


def save_missing_cache(remaining: dict[str, set[str]]):
    try:
        ASSETS.mkdir(parents=True, exist_ok=True)
        (ASSETS / MISSING_CACHE).write_text(
            json.dumps({k: sorted(v) for k, v in remaining.items()}, ensure_ascii=False, indent=1),
            encoding="utf-8")
    except Exception:
        pass


def merge_missing(remaining: dict[str, set[str]]) -> dict[str, set[str]]:
    """Union this run's unfound names with previously-known gaps.

    Kinds the run never scanned start with an empty remaining set, so a plain
    save would wipe their cached gaps — keep every old entry still absent on
    disk."""
    old = cached_missing()
    return {k: set(v) | {n for n in old.get(k, set())
                         if not asset_path(k, n).exists()}
            for k, v in remaining.items()}


def asset_path(kind: str, name: str) -> Path:
    if kind == "portrait":
        return ASSETS / "portrait" / f"{name}#0.png"
    ext = ".png" if kind in SPRITE_KINDS else ".ogg"
    return ASSETS / kind / f"{name}{ext}"


def extract(sources: list[Source], force: bool = False) -> dict:
    try:
        import UnityPy
    except ImportError:
        raise SystemExit("UnityPy is not installed. Run:  pip install -r requirements.txt")

    remaining = missing_names(use_cache=not force)
    if force:
        assets = json.loads((DATA / "assets.json").read_text(encoding="utf-8"))
        remaining = {k: set(assets.get(k, {}).keys()) for k in KINDS}

    total_needed = sum(len(v) for v in remaining.values())
    if total_needed == 0:
        cached = cached_missing()
        n_cached = sum(len(v) for v in cached.values())
        if n_cached:
            print(f"Assets already extracted ({n_cached} not available in this game build; "
                  f"run with --force to rescan).")
        else:
            print("Assets already extracted — nothing to do.")
        return {"extracted": 0, "missing": {k: len(cached.get(k, ())) for k in KINDS}}

    # Capability report: builds like TW 2.2.0 ship no audio bundles at all.
    audio_needed = sum(1 for k in AUDIO_KINDS for n in remaining[k]
                       if not asset_path(k, n).exists())
    if audio_needed and not audio_bundle_count(sources):
        print(f"Note: this build ships no audio bundles — {audio_needed} voice/BGM/sound "
              "files can't be extracted from it (story will play silent for those).")

    # name -> kind lookup (names don't collide across kinds)
    sprite_map = {n: k for k in SPRITE_KINDS for n in remaining[k]}
    audio_map = {n: k for k in AUDIO_KINDS for n in remaining[k]}

    for kind in KINDS:
        (ASSETS / kind).mkdir(parents=True, exist_ok=True)

    stats = {"bundles": 0, "extracted": 0, "errors": 0}
    seen_bundles = 0
    all_bundles = [b for s in sources for b in s.bundles]

    for bundle in all_bundles:
        if not sprite_map and not audio_map:
            break
        seen_bundles += 1
        try:
            env = UnityPy.load(bundle.read())
        except Exception as e:
            if stats["errors"] < 3:
                print(f"  ! could not load {bundle.name}: {type(e).__name__}: {e}", flush=True)
            stats["errors"] += 1
            continue
        stats["bundles"] += 1
        for obj in env.objects:
            t = obj.type.name
            if t == "Sprite":
                try:
                    d = obj.read()
                    nm = getattr(d, "m_Name", None)
                except Exception as e:
                    if stats["errors"] < 3:
                        print(f"  ! sprite read failed: {type(e).__name__}: {e}", flush=True)
                    stats["errors"] += 1
                    continue
                if nm not in sprite_map:
                    continue
                kind = sprite_map[nm]
                try:
                    img = d.image
                    if img is None:
                        continue
                    out = asset_path(kind, nm)
                    out.parent.mkdir(parents=True, exist_ok=True)
                    img.save(out)
                    stats["extracted"] += 1
                    del sprite_map[nm]
                    remaining[kind].discard(nm)
                except Exception as e:
                    if stats["errors"] < 3:
                        print(f"  ! sprite extract failed ({nm}): {type(e).__name__}: {e}", flush=True)
                    stats["errors"] += 1
            elif t == "AudioClip":
                try:
                    d = obj.read()
                    nm = getattr(d, "m_Name", None)
                except Exception as e:
                    if stats["errors"] < 3:
                        print(f"  ! audio read failed: {type(e).__name__}: {e}", flush=True)
                    stats["errors"] += 1
                    continue
                if nm not in audio_map:
                    continue
                kind = audio_map[nm]
                try:
                    samples = d.samples
                    if not samples:
                        continue
                    clip = next(iter(samples.values()))
                    out = asset_path(kind, nm)
                    out.parent.mkdir(parents=True, exist_ok=True)
                    out.write_bytes(clip)
                    stats["extracted"] += 1
                    del audio_map[nm]
                    remaining[kind].discard(nm)
                except Exception as e:
                    if stats["errors"] < 3:
                        print(f"  ! audio extract failed ({nm}): {type(e).__name__}: {e}", flush=True)
                    stats["errors"] += 1
        if seen_bundles % 25 == 0 or seen_bundles == len(all_bundles):
            done = sum(len(v) for v in remaining.values())
            print(f"  scanned {seen_bundles}/{len(all_bundles)} bundles — "
                  f"extracted {stats['extracted']}, {done} still missing", flush=True)

    remaining = merge_missing(remaining)
    save_missing_cache(remaining)
    print(f"\nExtraction summary: loaded {stats['bundles']} bundles, "
          f"extracted {stats['extracted']}, errors {stats['errors']}")
    for kind in KINDS:
        miss = remaining[kind]
        print(f"  {kind:12} {len(miss):4} still missing" +
              (f"  e.g. {sorted(miss)[:3]}" if miss else ""))
    print(flush=True)
    stats["missing"] = {k: len(v) for k, v in remaining.items()}
    return stats


# ---------------------------------------------------------------- local server

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".ogg": "audio/ogg",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".woff2": "font/woff2",
}


class ViewerHandler(BaseHTTPRequestHandler):
    server_version = "re0-story"

    def log_message(self, fmt, *args):       # keep the console quiet
        pass

    def _resolve(self, url_path: str) -> Path | None:
        path = unquote(urlsplit(url_path).path)
        if path.startswith("/assets/"):
            # extracted media lives in the writable assets dir (not in the bundle)
            base, rel = ASSETS, path[len("/assets/"):]
        elif path == "/":
            base, rel = RES, "web/index.html"
        elif path.startswith("/data/"):
            base, rel = RES, path.lstrip("/")
        elif path.startswith("/web/"):
            base, rel = RES, path.lstrip("/")
        else:
            base, rel = RES, "web" + path
        try:
            f = (base / rel).resolve()
            if not str(f).startswith(str(base.resolve())):
                return None
        except Exception:
            return None
        return f

    def _serve(self, head_only: bool):
        f = self._resolve(self.path)
        url = urlsplit(self.path).path
        if f is None:
            self.send_error(403)
            return
        if not f.is_file():
            self.send_error(404, f"not found: {url}")
            return
        data = f.read_bytes()
        ext = f.suffix.lower()
        ctype = MIME.get(ext) or mimetypes.guess_type(str(f))[0] or "application/octet-stream"
        no_store = url.startswith("/js/") or url.startswith("/data/")
        self.send_response(200)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(data)))
        self.send_header("cache-control", "no-store" if no_store else "no-cache")
        self.send_header("content-security-policy",
                         "default-src 'self'; script-src 'self' 'unsafe-inline'; "
                         "style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
                         "font-src 'self' data:; connect-src 'self';")
        self.end_headers()
        if not head_only:
            self.wfile.write(data)

    def do_GET(self):
        self._serve(head_only=False)

    def do_HEAD(self):
        self._serve(head_only=True)


def pick_port(preferred: int) -> int:
    for port in range(preferred, preferred + 20):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                s.bind(("127.0.0.1", port))
                return port
            except OSError:
                continue
    return preferred


def local_version() -> str:
    try:
        return str(json.loads((DATA / "version.json").read_text(encoding="utf-8"))["version"])
    except Exception:
        return ""


def _version_key(v: str) -> tuple:
    parts = []
    for seg in str(v).split("."):
        parts.append(int(seg) if seg.isdigit() else 0)
    return tuple(parts)


def check_for_update(current: str, timeout: float = 4.0) -> None:
    """Best-effort GitHub release check. Daemon thread: startup is never
    delayed, and offline / rate-limited environments stay silent."""
    if not current:
        return

    def _run():
        try:
            import urllib.request
            req = urllib.request.Request(
                "https://api.github.com/repos/LATSLAIN/Re-Infinite/releases/latest",
                headers={"User-Agent": "re-infinite-launcher"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                latest = str(json.load(resp).get("tag_name") or "").lstrip("v")
            if latest and _version_key(latest) > _version_key(current):
                print(f"  ↻ update available: v{latest} (you have v{current}) — "
                      "https://github.com/LATSLAIN/Re-Infinite/releases")
        except Exception:
            pass

    threading.Thread(target=_run, daemon=True).start()


def serve(port: int, open_browser: bool):
    requested = port
    port = pick_port(port)
    httpd = ThreadingHTTPServer(("127.0.0.1", port), ViewerHandler)
    url = f"http://127.0.0.1:{port}/"
    print(f"\nRe:Zero INFINITY — Story Viewer: {url}")
    version = local_version()
    if version:
        print(f"version {version}")
    if port != requested:
        print(f"(port {requested} busy — using {port})")
    check_for_update(version)
    print("Press Ctrl+C to stop.\n")
    if open_browser:
        try:
            webbrowser.open(url)
        except Exception:
            pass
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
    finally:
        httpd.server_close()


# ---------------------------------------------------------------- main

def describe(sources: list[Source]) -> str:
    total = sum(len(s.bundles) for s in sources)
    names = ", ".join(s.path.name for s in sources)
    return f"{names}: {total} story bundle entries"


def startup_mode(pending: dict | None, have_any: bool, extract_only: bool = False) -> str:
    """What a no-path launch should do: 'serve' the viewer or 'prompt' for a
    game file. Any extracted media means the viewer can run — a few pending
    assets (e.g. a kind added by an update) render with placeholders instead
    of blocking the launch."""
    if pending is None or not have_any:
        return "prompt"
    if extract_only and sum(len(v) for v in pending.values()) > 0:
        return "prompt"          # extraction needs a path
    return "serve"


def main(argv=None) -> int:
    global ASSETS
    try:
        sys.stdout.reconfigure(line_buffering=True)
    except Exception:
        pass
    ap = argparse.ArgumentParser(
        description="Extract story assets from your own Re:Zero INFINITY game files "
                    "and open the viewer in your browser.")
    ap.add_argument("path", nargs="?", help="game .apk / .xapk / .obb / extracted folder")
    ap.add_argument("--port", type=int, default=4173)
    ap.add_argument("--no-open", action="store_true", help="don't open the browser")
    ap.add_argument("--extract-only", action="store_true", help="extract and exit")
    ap.add_argument("--force", action="store_true", help="re-extract existing files")
    ap.add_argument("--assets-dir", type=Path, default=ASSETS, help=argparse.SUPPRESS)
    args = ap.parse_args(argv)
    ASSETS = args.assets_dir

    p = args.path
    if not p:
        # If media is already extracted next to the executable, skip the game
        # file and start the viewer directly.
        try:
            pending = missing_names(use_cache=not args.force)
            have_any = any(f.is_file() for f in ASSETS.glob("*/*") if f.suffix in (".png", ".ogg"))
        except Exception:
            pending, have_any = None, False
        if startup_mode(pending, have_any, args.extract_only) == "serve":
            n_pending = sum(len(v) for v in pending.values())
            if n_pending:
                print(f"Starting the viewer — {n_pending} assets not yet extracted "
                      "(missing media renders with placeholders; point the launcher at "
                      "your game file any time to add them).")
            else:
                print(f"Assets already extracted in {ASSETS} — starting the viewer directly.")
            if args.extract_only:
                return 0
            serve(args.port, open_browser=not args.no_open)
            return 0
        print("Point this at your own copy of the game: an .apk / .xapk / .obb, or an extracted folder.")
        try:
            p = input("Path: ").strip().strip('"').strip("'")
        except EOFError:
            p = ""
    if not p:
        ap.print_help()
        return 1

    path = Path(p).expanduser()
    if not path.exists():
        print(f"Path not found: {path}")
        return 1

    print(f"Reading game files: {path}")
    if path.is_file():
        info = verify_build(path)
        if info is not None and info.get("story") == "none":
            print("Nothing to extract from this file.")
            return 1
    sources = [Source(path)]
    print(f"Found {describe(sources)}")

    if not any(s.bundles for s in sources):
        print("No Re:Zero INFINITY story bundles found in that path.")
        print("Expected entries like assets/Assets/ui-icon-plot_bust-*.bundle or sounds-*.bundle.")
        print("Note: Korean/bilibili .obb files hold only code+config — use the game .apk instead.")
        return 1

    try:
        stats = extract(sources, force=args.force)
    finally:
        for s in sources:
            s.close()

    if args.extract_only:
        return 0

    have_assets = any(f.is_file() for f in ASSETS.glob("*/*") if f.suffix in (".png", ".ogg"))
    if not have_assets and sum(stats["missing"].values()) > 0:
        print("\nNo assets extracted — the viewer will start but media will be missing.")
    serve(args.port, open_browser=not args.no_open)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

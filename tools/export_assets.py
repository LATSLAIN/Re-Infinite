#!/usr/bin/env python3
"""Phase 2 asset exporter for the Re:Zero INFINITY story viewer.

Exports story media from Unity bundles into assets/<kind>/ with exact names
referenced by the beats (data/assets.json). Idempotent and resumable.

Asset kinds:
  - scene: background sprites (story_bg*, icon_cg*, story_darkness*)
  - portrait: lihui sprites (story_* names, exported as <name>#0)
  - voice: AudioClip voice lines (voice_*)
  - bgm: AudioClip background music (bgm_*)
  - sound: AudioClip SFX (sound_*)
  - chapter_icon: chapter icon sprites (story_chapter*)

Uses UnityPy to scan bundle trees and extract by m_Name. Writes
assets/manifest.sha256 for verification.

Usage:
  python3 tools/export_assets.py [--assets-dir DIR] [--bundle-root DIR ...]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from dataclasses import dataclass
from pathlib import Path

try:
    import UnityPy
except ImportError:
    print("UnityPy not installed: pip install UnityPy", file=sys.stderr)
    sys.exit(1)

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_BUNDLE_ROOTS = [
    Path("/Extra/ReZero_Port_Assets/Assets"),
    Path("/Extra/ReZero_Work/UnityProjects/Infinity/Assets/StreamingAssets"),
]
DEFAULT_ASSETS_DIR = REPO_ROOT / "assets"
MANIFEST_FILE = "manifest.sha256"

# Kind -> (output subdir, Unity type name, file extension, name filter fn)
KIND_SPEC = {
    "scene": ("scene", "Sprite", ".png", lambda n: n.startswith("story_bg") or n.startswith("icon_cg") or n.startswith("story_darkness")),
    "portrait": ("portrait", "Sprite", ".png", lambda n: n.startswith("story_")),
    "voice": ("voice", "AudioClip", ".ogg", lambda n: n.startswith("voice_")),
    "bgm": ("bgm", "AudioClip", ".ogg", lambda n: n.startswith("bgm_")),
    "sound": ("sound", "AudioClip", ".ogg", lambda n: n.startswith("sound_")),
    "chapter_icon": ("chapter_icon", "Sprite", ".png", lambda n: n.startswith("story_chapter")),
}

# Known bundle families that contain story assets (from manual inspection)
TARGET_BUNDLE_PATTERNS = {
    "scene": ["ui-icon-plot_background-part", "ui-icon-love_cg-part", "ui-story-story_map"],
    "portrait": ["ui-icon-plot_bust-", "ui-icon-detec_bust-", "ui-icon-banquet_bust-", "ui-icon-halow_bust-", "ui-icon-konosuba_bust-", "ui-icon-bonus_bust-", "ui-icon-ghostvillage_bust-", "ui-icon-memory_bust-", "ui-icon-love_bust-", "ui-icon-train_role-", "ui-icon-plot_bust-other", "ui-icon-detec_bust-", "ui-icon-konosuba_bust-", "ui-icon-memory_bust-"],
    "voice": ["sounds-cv-", "sounds-voice-", "sounds-interactive-"],
    "bgm": ["sounds-bgm-", "sounds-bgm_package"],
    "sound": ["sounds-"],
    "chapter_icon": ["ui-icon-chapter_entry"],
}


@dataclass
class ExportStats:
    scanned: int = 0
    exported: int = 0
    skipped: int = 0
    errors: int = 0


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def load_manifest(assets_dir: Path) -> dict[str, str]:
    mf = assets_dir / MANIFEST_FILE
    if not mf.exists():
        return {}
    return dict(line.strip().split("  ", 1) for line in mf.read_text().splitlines() if line.strip())


def write_manifest(assets_dir: Path, manifest: dict[str, str]) -> None:
    (assets_dir / MANIFEST_FILE).write_text(
        "\n".join(f"{h}  {n}" for n, h in sorted(manifest.items())) + "\n"
    )


def extract_kind(
    assets_dir: Path,
    kind: str,
    needed: set[str],
    bundle_roots: list[Path],
    manifest: dict[str, str],
    stats: ExportStats,
) -> int:
    out_dir = assets_dir / KIND_SPEC[kind][0]
    out_dir.mkdir(parents=True, exist_ok=True)
    unity_type = KIND_SPEC[kind][1]
    ext = KIND_SPEC[kind][2]
    name_filter = KIND_SPEC[kind][3]
    target_patterns = TARGET_BUNDLE_PATTERNS.get(kind, [])

    extracted = 0
    for root in bundle_roots:
        for bundle_path in root.rglob("*.bundle"):
            # Skip bundles that don't match target patterns for this kind
            if target_patterns and not any(p in bundle_path.name for p in target_patterns):
                continue
            try:
                env = UnityPy.load(str(bundle_path))
            except Exception as e:
                stats.errors += 1
                continue
            stats.scanned += 1
            for obj in env.objects:
                if obj.type.name != unity_type:
                    continue
                try:
                    data = obj.read()
                    name = getattr(data, "m_Name", None)
                    if not name or not name_filter(name):
                        continue
                    if name not in needed:
                        continue
                    # Determine output filename
                    if kind == "portrait":
                        out_name = f"{name}#0{ext}"
                    else:
                        out_name = f"{name}{ext}"
                    out_path = out_dir / out_name
                    # Skip if already exported with correct hash
                    rel = out_path.relative_to(assets_dir).as_posix()
                    if rel in manifest and out_path.exists():
                        if sha256_file(out_path) == manifest[rel]:
                            stats.skipped += 1
                            continue
                    # Extract
                    if kind in ("voice", "bgm", "sound"):
                        samples = data.samples
                        if samples:
                            for clip_name, clip_data in samples.items():
                                clip_path = out_dir / f"{name}{ext}"
                                clip_path.write_bytes(clip_data)
                                manifest[clip_path.relative_to(assets_dir).as_posix()] = sha256_file(clip_path)
                                extracted += 1
                                stats.exported += 1
                                needed.discard(name)
                                break
                    elif kind in ("scene", "portrait", "chapter_icon"):
                        img = data.image
                        if img:
                            img.save(out_path)
                            manifest[out_path.relative_to(assets_dir).as_posix()] = sha256_file(out_path)
                            extracted += 1
                            stats.exported += 1
                            needed.discard(name)
                except Exception as e:
                    stats.errors += 1
    return extracted


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--assets-dir", type=Path, default=DEFAULT_ASSETS_DIR)
    ap.add_argument("--bundle-root", type=Path, action="append", default=None)
    ap.add_argument("--kind", choices=list(KIND_SPEC.keys()), action="append", help="Export only specific kind(s)")
    args = ap.parse_args()

    bundle_roots = args.bundle_root if args.bundle_root else DEFAULT_BUNDLE_ROOTS
    for r in bundle_roots:
        if not r.exists():
            print(f"Warning: bundle root not found: {r}", file=sys.stderr)

    assets_dir = args.assets_dir
    assets_dir.mkdir(parents=True, exist_ok=True)

    assets_json = REPO_ROOT / "data" / "assets.json"
    if not assets_json.exists():
        print(f"Run Phase 1 first: {assets_json} not found", file=sys.stderr)
        sys.exit(1)
    with assets_json.open(encoding="utf-8") as f:
        assets_data = json.load(f)

    kinds = args.kind if args.kind else list(KIND_SPEC.keys())

    manifest = load_manifest(assets_dir)
    stats = ExportStats()

    for kind in kinds:
        needed = set(assets_data.get(kind, {}).keys())
        print(f"[{kind}] needed: {len(needed)}")
        extract_kind(assets_dir, kind, needed, bundle_roots, manifest, stats)
        missing = sorted(needed)
        if missing:
            print(f"  MISSING ({len(missing)}): {missing[:10]}{'...' if len(missing) > 10 else ''}")

    write_manifest(assets_dir, manifest)
    print(f"\nDone: scanned {stats.scanned} bundles, exported {stats.exported}, skipped {stats.skipped}, errors {stats.errors}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
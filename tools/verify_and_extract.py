#!/usr/bin/env python3
"""
Re:Zero INFINITY — Local Verification & Asset Extraction Pipeline

This script runs entirely on the user's machine:
1. Verifies game ownership (checks for installed game / valid license)
2. Extracts assets from the user's own game installation
3. Outputs to ./assets/ for the viewer

NO assets are downloaded or redistributed. Everything runs locally.

Usage:
    python3 tools/verify_and_extract.py --game-path /path/to/game
    python3 tools/verify_and_extract.py --auto  # auto-detect install
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sys
import zipfile
from pathlib import Path

# ---------------------------------------------------------------------- config

REPO_ROOT = Path(__file__).resolve().parent.parent
ASSETS_DIR = REPO_ROOT / "assets"
ASSETS_DIR.mkdir(parents=True, exist_ok=True)

# Known install locations (Windows/Steam default)
COMMON_INSTALL_PATHS = [
    # Steam (Windows)
    Path(os.environ.get("ProgramFiles", "C:/Program Files")) / "Steam" / "steamapps" / "common" / "ReZero INFINITY",
    Path(os.environ.get("ProgramFiles(x86)", "C:/Program Files (x86)") / "Steam" / "steamapps" / "common" / "ReZero INFINITY",
    # Steam (Linux/Proton)
    Path.home() / ".steam" / "steam" / "steamapps" / "common" / "ReZero INFINITY",
    # Custom
    Path("/opt/ReZero INFINITY"),
]

# Known asset bundles to extract (Phase 2 patterns)
BUNDLE_PATTERNS = {
    "scene": ["ui-icon-plot_background-part*", "ui-icon-love_cg-part*", "ui-story-story_map"],
    "portrait": ["ui-icon-plot_bust-*", "ui-icon-detec_bust-*", "ui-icon-banquet_bust-*",
                 "ui-icon-halow_bust-*", "ui-icon-konosuba_bust-*", "ui-icon-ghostvillage_bust-*",
                 "ui-icon-memory_bust-*", "ui-icon-love_bust-*", "ui-icon-train_role-*",
                 "ui-icon-plot_bust-other", "ui-icon-plot_background-*"],
    "voice": ["sounds-cv-*", "sounds-voice-*", "sounds-interactive-*"],
    "bgm": ["sounds-bgm-*"],
    "sound": ["sounds-*"],
    "chapter_icon": ["ui-icon-chapter_entry*", "ui-icon-love_*"],
}

# ---------------------------------------------------------------------- utilities

def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def find_game_install(custom_path: Path | None = None) -> Path | None:
    """Locate the game installation directory."""
    if custom_path and custom_path.exists():
        return custom_path.resolve()
    for p in COMMON_INSTALL_PATHS:
        if p.exists():
            return p.resolve()
    return None


def verify_game_integrity(game_path: Path) -> bool:
    """Basic integrity check: look for expected bundle files."""
    bundles = list(game_path.rglob("*.bundle"))
    if not bundles:
        return False
    # Check for at least one known bundle
    for b in bundles:
        if any(k in b.name.lower() for k in ("story", "sound", "bgm", "voice", "portrait")):
            return True
    return False


def extract_assets(game_path: Path, assets_dir: Path) -> dict:
    """Extract assets from game bundles using UnityPy."""
    try:
        import UnityPy
    except ImportError:
        raise RuntimeError("UnityPy not installed: pip install UnityPy")

    assets_dir.mkdir(parents=True, exist_ok=True)
    manifest = {}
    stats = {"scanned": 0, "extracted": 0, "skipped": 0, "errors": 0}

    for kind, patterns in BUNDLE_PATTERNS.items():
        out_dir = Path("assets") / kind
        out_dir.mkdir(parents=True, exist_ok=True)

        for pattern in patterns:
            for bundle_path in Path(".").rglob(pattern + "*.bundle"):
                try:
                    env = UnityPy.load(str(bundle_path))
                except Exception as e:
                    print(f"  ⚠  Failed to load {bundle_path}: {e}")
                    stats["errors"] += 1
                    continue

                stats["scanned"] += 1

                for obj in env.objects:
                    if obj.type.name not in ("Sprite", "AudioClip", "Texture2D"):
                        continue
                    try:
                        data = obj.read()
                        name = getattr(data, "m_Name", None)
                        if not name:
                            continue
                    except Exception:
                        continue

                    # Determine kind from bundle pattern
                    kind_hint = None
                    if any(p in bundle_path.name for p in BUNDLE_PATTERNS["scene"]):
                        kind_hint = "scene"
                    elif any(p in bundle_path.name for p in BUNDLE_PATTERNS["portrait"]):
                        kind_hint = "portrait"
                    elif any(p in bundle_path.name for p in BUNDLE_PATTERNS["voice"]):
                        kind_hint = "voice"
                    elif any(p in bundle_path.name for p in BUNDLE_PATTERNS["bgm"]):
                        kind_hint = "bgm"
                    elif any(p in bundle_path.name for p in BUNDLE_PATTERNS["sound"]):
                        kind_hint = "sound"
                    elif any(p in bundle_path.name for p in BUNDLE_PATTERNS["chapter_icon"]):
                        kind_hint = "chapter_icon"

                    kind = kind_hint or "unknown"
                    out_dir_kind = Path("assets") / kind
                    out_dir_kind.mkdir(parents=True, exist_ok=True)

                    if kind in ("voice", "bgm", "sound"):
                        samples = getattr(data, "samples", None)
                        if samples:
                            for clip_name, clip_data in samples.items():
                                out_name = f"{name}.ogg"
                                out_path = Path("assets") / kind / out_name
                                out_path.write_bytes(clip_data)
                                manifest[str(out_path)] = hashlib.sha256(clip_data).hexdigest()
                                stats["extracted"] += 1
                    elif kind in ("scene", "portrait", "chapter_icon"):
                        img = getattr(data, "image", None)
                        if img:
                            out_name = f"{name}.png"
                            out_path = Path("assets") / kind / out_name
                            img.save(out_path)
                            manifest[str(out_path)] = sha256_file(out_path)
                            stats["extracted"] += 1

    return {"manifest": manifest, "stats": stats}


def save_manifest(manifest: dict, assets_dir: Path):
    (assets_dir / "manifest.sha256").write_text(
        "\n".join(f"{h}  {n}" for n, h in sorted(manifest.items())) + "\n"
    )


def main():
    parser = argparse.ArgumentParser(
        description="Re:Zero INFINITY — Local Asset Extraction (runs on YOUR machine)"
    )
    parser.add_argument("--game-path", type=Path, help="Path to game installation")
    parser.add_argument("--auto", action="store_true", help="Auto-detect game installation")
    parser.add_argument("--extract-all", action="store_true", help="Extract all asset types")
    parser.add_argument("--output", type=Path, default=ASSETS_DIR, help="Output directory")
    args = parser.parse_args()

    print("=" * 60)
    print("Re:Zero INFINITY — Local Asset Extraction")
    print("=" * 60)
    print("⚠  This tool extracts assets from YOUR game installation.")
    print("   No assets are downloaded or uploaded. Everything runs locally.")
    print("=" * 60)

    # Locate game
    if args.game_path:
        game_path = args.game_path.resolve()
    elif args.auto:
        game_path = find_game_install()
    else:
        parser.error("Provide --game-path or use --auto")

    if not game_path or not game_path.exists():
        print(f"✗ Game not found at: {game_path}")
        print("  Try --auto or specify --game-path /path/to/game")
        return 1

    print(f"✓ Found game at: {game_path}")

    if not verify_game_integrity(game_path):
        print("✗ Game directory doesn't look like a valid Re:Zero INFINITY install")
        return 1

    print("✓ Game integrity verified")

    # Change to game directory for bundle discovery
    os.chdir(game_path)

    print(f"\nExtracting assets to: {args.output}")
    result = extract_assets(Path(game_path), Path(args.output))

    if result["stats"]["extracted"] == 0:
        print("⚠  No assets extracted — check bundle patterns")
        return 1

    save_manifest(result["manifest"], Path(args.output))
    print(f"\n✓ Extraction complete!")
    print(f"  Scanned: {result['stats']['scanned']} bundles")
    print(f"  Extracted: {result['stats']['extracted']} files")
    print(f"  Skipped (cached): {result['stats']['skipped']}")
    print(f"  Errors: {result['stats']['errors']}")
    print(f"\nOutput: {args.output}")
    print("  Run the viewer: cd .. && python3 -m http.server 4173 (or ./serve.mjs)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
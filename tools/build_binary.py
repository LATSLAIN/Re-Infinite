#!/usr/bin/env python3
"""Build a standalone single-file executable of play.py with PyInstaller.

Output: dist/re-infinite (or dist/re-infinite.exe on Windows)

Usage:
    pip install pyinstaller
    python tools/build_binary.py
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
NAME = "re-infinite"


def main() -> int:
    try:
        import PyInstaller.__main__ as pyi
    except ImportError:
        print("PyInstaller is not installed:  pip install pyinstaller", file=sys.stderr)
        return 1

    sep = os.pathsep
    args = [
        str(ROOT / "play.py"),
        "--onefile",
        "--noconfirm",
        "--clean",
        "--name", NAME,
        "--distpath", str(ROOT / "dist"),
        "--workpath", str(ROOT / "build" / "pyinstaller"),
        "--specpath", str(ROOT / "build"),
        # viewer + story data are bundled inside the executable
        "--add-data", f"{ROOT / 'web'}{sep}web",
        "--add-data", f"{ROOT / 'data'}{sep}data",
    ]
    # UnityPy and its binary/data dependencies are loaded lazily / by extension
    for mod in ["UnityPy", "fmod_toolkit", "texture2ddecoder", "etcpak",
                "astc_encoder", "tpk_ar", "lz4", "archspec"]:
        args += ["--collect-all", mod]

    pyi.run(args)
    print(f"\nBuilt: {ROOT / 'dist' / (NAME + ('.exe' if os.name == 'nt' else ''))}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

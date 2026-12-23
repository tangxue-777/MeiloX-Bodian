#!/usr/bin/env python3
"""Packs manifest.json, index.js, LICENSE and NOTICE into dist/*.meisource (a ZIP)."""
import json
import pathlib
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent
FILES = ("manifest.json", "index.js", "LICENSE", "NOTICE")


def main():
    version = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))["version"]
    out = ROOT / "dist" / f"Bodian-MeiloX-{version}.meisource"
    out.parent.mkdir(exist_ok=True)
    with zipfile.ZipFile(out, "w") as archive:
        for name in FILES:
            # A fixed timestamp keeps the package byte-for-byte reproducible.
            entry = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            entry.compress_type = zipfile.ZIP_DEFLATED
            entry.external_attr = 0o644 << 16
            archive.writestr(entry, (ROOT / name).read_bytes())
    print(out)


if __name__ == "__main__":
    main()

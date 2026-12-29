#!/usr/bin/env python3
"""Verify release AAB/APK bytecode against R8 horizontal foreground-service merging.

Inspired by expressive-clock's Play Store Android 15 FGS boundary verifier.
Checks that `Service.startForeground` calls stay strictly inside allowed service
classes and that R8 did not merge BootReceiver/CommandReceiver coroutine classes
into foreground service coroutine classes.

Example:
    python3 companion/scripts/check_release_foreground_boundary.py companion-release.apk \
        --allowed-service Lcom/lucasdeeiroz/robotrunner/server/CompanionServerService; \
        --allowed-service Lcom/lucasdeeiroz/robotrunner/overlay/StopwatchOverlayService;
"""

from __future__ import annotations

import argparse
import os
import re
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path


def find_dexdump() -> Path | None:
    on_path = shutil.which("dexdump")
    if on_path:
        return Path(on_path)
    for env_var in ("ANDROID_HOME", "ANDROID_SDK_ROOT"):
        val = os.environ.get(env_var)
        if not val:
            continue
        found = sorted((Path(val) / "build-tools").glob("*/dexdump*"))
        if found:
            return found[-1]
    return None


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("artifact", type=Path, help="Path to release .aab or .apk")
    parser.add_argument(
        "--allowed-service",
        action="append",
        default=[],
        help="Allowed DEX class descriptor owning startForeground (repeatable).",
    )
    parser.add_argument(
        "--boot-class",
        action="append",
        default=["BootReceiver$", "CompanionCommandReceiver$"],
        help="Class name fragment that must never be merged with a foreground service in proguard.map.",
    )
    parser.add_argument(
        "--service-class",
        action="append",
        default=["CompanionServerService$", "StopwatchOverlayService$"],
        help="Foreground service class fragment to guard against R8 merging in proguard.map.",
    )
    parser.add_argument("--mapping", type=Path, default=None, help="Optional external proguard mapping.txt")
    parser.add_argument("--dexdump", type=Path, default=find_dexdump())
    args = parser.parse_args()

    if args.dexdump is None or not args.dexdump.is_file():
        parser.error("Android SDK dexdump not found; pass --dexdump /path/to/dexdump")

    calls: list[tuple[str, str]] = []
    mapping_text: str | None = None

    with zipfile.ZipFile(args.artifact) as archive, tempfile.TemporaryDirectory() as folder:
        for name in archive.namelist():
            is_dex = (name.startswith("base/dex/") and name.endswith(".dex")) or (
                "/" not in name and name.endswith(".dex")
            )
            if not is_dex:
                continue
            dex = Path(folder) / Path(name).name
            dex.write_bytes(archive.read(name))
            dump = subprocess.check_output([str(args.dexdump), "-d", str(dex)]).decode(errors="replace")
            for block in re.split(r"(?m)(?=^Class #)", dump):
                owner_match = re.search(r"Class descriptor\s+: '([^']+)'", block)
                owner = owner_match.group(1) if owner_match else "unknown"
                for line in block.splitlines():
                    if "invoke-" in line and "Landroid/app/Service;.startForeground:" in line:
                        calls.append((owner, line.strip()))

        aab_mapping = "BUNDLE-METADATA/com.android.tools.build.obfuscation/proguard.map"
        if args.mapping and args.mapping.is_file():
            mapping_text = args.mapping.read_text(encoding="utf-8", errors="replace")
        elif aab_mapping in archive.namelist():
            mapping_text = archive.read(aab_mapping).decode("utf-8", errors="replace")

    for owner, line in calls:
        print(f"  startForeground: {owner} -> {line}")

    if args.allowed_service:
        allowed = set(args.allowed_service)
        unexpected = [c for c in calls if c[0] not in allowed]
        if unexpected:
            raise SystemExit(
                f"FAIL: startForeground found outside allowed services: {[u[0] for u in unexpected]}"
            )

    if mapping_text:
        for section in re.split(r"(?m)(?=^[^ #\n].* -> .*:$)", mapping_text):
            has_service = any(s in section for s in args.service_class)
            has_boot = any(b in section for b in args.boot_class)
            if has_service and has_boot:
                header = section.splitlines()[0] if section.splitlines() else "(unknown)"
                raise SystemExit(
                    f"FAIL: R8 horizontally merged boot/receiver and foreground service classes in: {header}"
                )

    print(f"PASS: foreground boundary verified ({len(calls)} startForeground call(s) inspected)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

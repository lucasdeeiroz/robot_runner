#!/usr/bin/env python3
"""Transverse security & supply-chain baseline gate (stdlib-only, zero deps).

Checks:
1. Lockfile supply-chain registries (package-lock.json -> registry.npmjs.org,
   Cargo.lock -> crates.io-index).
2. Forbidden secret/keystore files tracked by Git (or present in non-git trees).
3. High-confidence leaked credentials (private keys, GitHub/GitLab/AWS tokens)
   in tracked text files.

Usage:
    python3 scripts/check_security_baseline.py
    python3 scripts/check_security_baseline.py --strict-api-keys
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]

LOCKFILE_CANDIDATES_NPM = (
    "package-lock.json",
    "web/package-lock.json",
    "firestore-tests/package-lock.json",
)
LOCKFILE_CANDIDATES_CARGO = (
    "Cargo.lock",
    "src-tauri/Cargo.lock",
)

FORBIDDEN_EXACT_NAMES = {
    ".env",
    ".env.local",
    ".env.production",
    ".env.development.local",
    "keystore.properties",
    "google-services.json",
    "segredos.local.json",
    "senha.txt",
}
FORBIDDEN_SUFFIXES = (".jks", ".keystore", ".p12", ".pfx")
ALLOWED_FILENAMES = {
    ".env.example",
    ".env.sample",
    "test-google-services.json",
    "segredos.exemplo.json",
}

SKIP_DIRS = {
    ".git",
    ".gradle",
    ".kotlin",
    ".venv",
    ".firebase",
    ".local_db",
    "node_modules",
    "build",
    "dist",
    "dist-ssr",
    "target",
    "__pycache__",
    "scratch",
    "logs",
}

TEXT_EXTENSIONS = {
    ".kt", ".kts", ".java", ".xml", ".gradle", ".properties", ".pro", ".aidl",
    ".rs", ".toml", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".jsx", ".css",
    ".html", ".json", ".yml", ".yaml", ".py", ".sh", ".ps1", ".bat", ".cmd",
    ".md", ".rules", ".txt", ".robot", ".resource",
}

SECRET_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("Private key block", re.compile(r"-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----")),
    ("GitHub classic PAT", re.compile(r"\bghp_[A-Za-z0-9]{36}\b")),
    ("GitHub fine-grained PAT", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{22,}\b")),
    ("GitLab PAT", re.compile(r"\bglpat-[A-Za-z0-9_-]{20,}\b")),
    ("AWS Access Key ID", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("Stripe live secret key", re.compile(r"\bsk_live_[A-Za-z0-9]{20,}\b")),
]

GOOGLE_API_KEY_RE = re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b")
ALLOW_MARKER = "security-baseline: allow"
MAX_SCAN_BYTES = 1_048_576


def list_candidate_files() -> list[Path]:
    """Return tracked files via `git ls-files` (fast), or walk tree if not a git repo."""
    if (ROOT / ".git").exists():
        res = subprocess.run(
            ["git", "-C", str(ROOT), "ls-files", "-z"],
            capture_output=True,
            check=False,
        )
        if res.returncode == 0:
            entries = [e for e in res.stdout.decode("utf-8", errors="replace").split("\0") if e]
            return [ROOT / e for e in entries if (ROOT / e).is_file()]

    files: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(ROOT):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        base = Path(dirpath)
        for name in filenames:
            files.append(base / name)
    return files


def check_npm_lockfiles(errors: list[str]) -> int:
    checked = 0
    for rel in LOCKFILE_CANDIDATES_NPM:
        path = ROOT / rel
        if not path.is_file():
            continue
        checked += 1
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:
            errors.append(f"{rel}: failed to parse JSON ({exc})")
            continue
        packages = data.get("packages", {})
        if isinstance(packages, dict):
            for pkg_name, pkg in packages.items():
                if not isinstance(pkg, dict) or "resolved" not in pkg:
                    continue
                url = str(pkg["resolved"])
                parsed = urlsplit(url)
                if parsed.scheme != "https" or parsed.netloc != "registry.npmjs.org":
                    errors.append(f"{rel} ({pkg_name}): non-public npm registry URL: {url}")
    return checked


def check_cargo_lockfiles(errors: list[str]) -> int:
    checked = 0
    source_re = re.compile(r'^source\s*=\s*"([^"]+)"\s*$')
    for rel in LOCKFILE_CANDIDATES_CARGO:
        path = ROOT / rel
        if not path.is_file():
            continue
        checked += 1
        for lineno, line in enumerate(path.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
            m = source_re.match(line.strip())
            if not m:
                continue
            src = m.group(1)
            if src == "registry+https://github.com/rust-lang/crates.io-index":
                continue
            if src.startswith("git+https://github.com/"):
                continue
            errors.append(f"{rel}:{lineno}: unexpected Cargo source: {src}")
    return checked


def check_files_and_secrets(
    files: list[Path],
    errors: list[str],
    warnings: list[str],
    strict_api_keys: bool,
) -> int:
    scanned = 0
    self_path = Path(__file__).resolve()
    for path in files:
        if path.resolve() == self_path:
            continue
        rel = path.relative_to(ROOT).as_posix()
        name = path.name

        if name not in ALLOWED_FILENAMES:
            if name in FORBIDDEN_EXACT_NAMES or name.lower().endswith(FORBIDDEN_SUFFIXES):
                errors.append(f"Forbidden secret/keystore file tracked or present: {rel}")
                continue
            if name.startswith(".env.") and not name.endswith((".example", ".sample")):
                errors.append(f"Forbidden env file tracked or present: {rel}")
                continue

        if path.suffix.lower() not in TEXT_EXTENSIONS:
            continue
        try:
            if path.stat().st_size > MAX_SCAN_BYTES:
                continue
            content = path.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue

        scanned += 1
        for lineno, line in enumerate(content.splitlines(), 1):
            if ALLOW_MARKER in line:
                continue
            for label, pattern in SECRET_PATTERNS:
                if pattern.search(line):
                    errors.append(f"{rel}:{lineno}: {label} detected")
            if GOOGLE_API_KEY_RE.search(line):
                msg = f"{rel}:{lineno}: Google API key literal (AIza...) detected"
                is_firebase_client_cfg = any(
                    hint in rel.lower() for hint in ("firebase", "login.html", "google-services")
                )
                if strict_api_keys and not is_firebase_client_cfg:
                    errors.append(msg)
                elif not is_firebase_client_cfg:
                    warnings.append(msg)
    return scanned


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--strict-api-keys",
        action="store_true",
        help="Fail on Google API key literals (AIza...) outside Firebase client config files.",
    )
    args = parser.parse_args()

    errors: list[str] = []
    warnings: list[str] = []

    npm_count = check_npm_lockfiles(errors)
    cargo_count = check_cargo_lockfiles(errors)
    files = list_candidate_files()
    scanned = check_files_and_secrets(files, errors, warnings, args.strict_api_keys)

    for w in warnings:
        print(f"[WARN] {w}", file=sys.stderr)

    if errors:
        print("Security baseline check FAILED:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    print(
        f"PASS: security baseline ok "
        f"(npm_locks={npm_count}, cargo_locks={cargo_count}, files_scanned={scanned}, warnings={len(warnings)})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

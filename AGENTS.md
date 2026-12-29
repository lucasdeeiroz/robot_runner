# Robot Runner — Agent & Engineering Contract

## 1. Overview & Stack
- **Desktop & Web Edition**: Tauri v2 + Rust (`src-tauri/`) + React 19 / Vite 8 / TypeScript 7 / i18next (`en_US`, `pt_BR`, `es_ES`) + Firebase (Auth, Firestore, Remote Config).
- **Android Companion (`companion/`)**: Native Kotlin, Jetpack Compose, Material 3 Expressive, local HTTP server (`127.0.0.1:9876`), AccessibilityService, CameraX + ML Kit Barcode, RRT engine.
- **Canonical AI Hub**: `.agents/` holds stack-scoped rules, skills, and profiles; `CLAUDE.md` files wire them into Claude Code without duplication.

## 2. Git & Branch Safety
- Inspect active branch and uncommitted changes before editing.
- Never switch branches, create commits, push, rebase, reset, clean, or stash without explicit user approval.

## 3. Non-Negotiable Architecture & Security Invariants
- **Secrets & Auth**: Never derive encryption keys from hardcoded strings/usernames; use OS keystore/DPAPI. OAuth callbacks (`public/login.html` / `auth.rs`) must validate loopback ports strictly and enforce CSRF `state`. Never print live bearer tokens to stdout/stderr.
- **Filesystem, Shell & Network Guards**: Validate all paths (no traversal, no UNC/NTLM `\\host\share`, bounded reads), restrict custom ADB executables and shell arguments, block SSRF on telemetry webhooks, and enforce strict `Origin` checks + constant-time token comparison on `bridge.rs`.
- **Android Companion Boundary**: Keep HTTP binding strictly on `127.0.0.1`, preserve `android.permission.DUMP` guard on `CompanionCommandReceiver` for `AUTH_TOKEN` provisioning, keep `MessageDigest.isEqual` constant-time auth, and declare required FGS subtypes (`PROPERTY_SPECIAL_USE_FGS_SUBTYPE`).
- **Command Parity**: Keep `src-tauri/src/lib.rs` (`generate_handler!`) and `src-tauri/src/bridge.rs` aligned when adding or changing Tauri commands.

## 4. Verification Commands
- Security & lockfile baseline: `python3 scripts/check_security_baseline.py`
- Frontend typecheck & build: `npm run build:web`
- Rust backend tests & lint: `cargo test --manifest-path src-tauri/Cargo.toml && cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets`
- Android Companion tests & debug build: `(cd companion && ./gradlew testDebugUnitTest assembleDebug)`
- Release FGS bytecode check (on release APK/AAB): `python3 companion/scripts/check_release_foreground_boundary.py <artifact>`
- Before committing security-sensitive changes, run the read-only `revisor-seguranca` checklist (`.claude/agents/revisor-seguranca.md`).

## 5. Reporting Discipline
Always separate verified command results from unverified/skipped checks, and report exact modified files.

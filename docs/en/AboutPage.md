# About Page

Provides metadata regarding the current build, licensing, and update mechanisms for Robot Runner.

### Key Features

- **Version Control:** Displays the current semantic version of the installed client.
- **Update Channel Configuration:** Select between `stable`, `beta`, or `alpha` update channels to receive early-access features.
- **OTA Updates:** Click the check for updates button to trigger the built-in Tauri updater, avoiding the need to manually download new releases.
- **Architecture Info:** Lists the underlying open-source technologies (Rust, Tauri, React, Tailwind) powering the tool.

### Update Integrity
Before replacing the portable executable or opening an installer, Robot Runner verifies the download:
1. The update file is downloaded from the GitHub release.
2. The app downloads `SHA256SUMS.txt` and its signature (`SHA256SUMS.txt.sig`) from the **same release** and checks the **Ed25519 signature** with the public key built into the app. The list must also have been signed for that exact version.
3. The app computes the SHA-256 of the downloaded file and only continues if it **matches** the signed list. Only plain release file names (`Robot.Runner_*`) are accepted.
4. If the signature is missing or invalid, the file is not listed or the hash does not match, the update is **refused**, the downloaded file is deleted and you are asked to download the new version manually from the GitHub **Releases** page.

### How to Use
Click the Info icon in the bottom left corner to access. Use this page to force a manual update check if you suspect a new version has been published to GitHub Releases.

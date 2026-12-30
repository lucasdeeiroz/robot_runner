use crate::errors::{AppError, AppResult};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use ed25519_dalek::{Signature, VerifyingKey};
use std::fs;
use std::path::{Path, PathBuf};
use sha2::{Digest, Sha256};
use std::io::Read;
use tauri::{command, AppHandle};

const RELEASE_DOWNLOAD_PREFIX: &str = "https://github.com/lucasdeeiroz/robot_runner/releases/download/";
const CHECKSUM_ERROR_PREFIX: &str = "UPDATE_CHECKSUM_";
/// First line of a signed `SHA256SUMS.txt`: `robot_runner <tag>`.
const SUMS_PRODUCT: &str = "robot_runner";
const MAX_SUMS_BYTES: usize = 64 * 1024;

/// Ed25519 public key of the releases (32 bytes, Base64), from `scripts/generate_update_key.mjs`.
/// Not a secret. While empty, every in-app update is refused and the release workflow fails.
pub const UPDATE_PUBLIC_KEY: &str = "thuvRBran7Hw0Y9M/mJbxF8+R2d5n20i49JsgaQ8EB0=";

/// Accepts only a plain release file name (`Robot.Runner_*`), never a path.
fn validate_asset_name(asset_name: &str) -> AppResult<String> {
    let name = asset_name.trim();
    let is_plain = !name.is_empty()
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains("..")
        && !name.contains(':')
        && !Path::new(name).is_absolute()
        && Path::new(name).file_name().and_then(|n| n.to_str()) == Some(name);
    if !is_plain || !name.starts_with("Robot.Runner_") {
        return Err(AppError::FileSystemError(format!(
            "{}INVALID_ASSET: Refusing to apply update with unexpected asset name '{}'",
            CHECKSUM_ERROR_PREFIX, name
        )));
    }
    Ok(name.to_string())
}

fn sha256_file(path: &Path) -> AppResult<String> {
    let mut file = fs::File::open(path)
        .map_err(|e| AppError::FileSystemError(format!("Failed to open downloaded update: {}", e)))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| AppError::FileSystemError(format!("Failed to read downloaded update: {}", e)))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize().iter().map(|b| format!("{:02x}", b)).collect())
}

/// Parses `sha256sum` output lines: `<64 hex>  <name>` or `<64 hex> *<name>`.
fn find_expected_hash(sums: &str, asset_name: &str) -> Option<String> {
    sums.lines().find_map(|line| {
        let line = line.trim();
        let (hash, rest) = line.split_once(char::is_whitespace)?;
        let file = rest.trim().trim_start_matches('*').trim();
        let file = file.rsplit(['/', '\\']).next().unwrap_or(file);
        if file == asset_name && hash.len() == 64 && hash.chars().all(|c| c.is_ascii_hexdigit()) {
            Some(hash.to_ascii_lowercase())
        } else {
            None
        }
    })
}

fn signature_error(detail: impl std::fmt::Display) -> AppError {
    AppError::FileSystemError(format!("{}SIGNATURE: {}", CHECKSUM_ERROR_PREFIX, detail))
}

/// Release tag of a `SHA256SUMS.txt` URL of this project (`.../download/<tag>/SHA256SUMS.txt`).
fn release_tag_from_url(url: &str) -> Option<&str> {
    url.strip_prefix(RELEASE_DOWNLOAD_PREFIX)?
        .strip_suffix("/SHA256SUMS.txt")
        .filter(|tag| {
            tag.starts_with('v') && tag.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
        })
}

/// Checks the Ed25519 signature of `SHA256SUMS.txt` and that it was signed for release `tag`, so a
/// genuine list of an older release cannot be served as a newer one.
fn verify_signed_sums(sums: &str, signature_b64: &str, public_key_b64: &str, tag: &str) -> AppResult<()> {
    let key: [u8; 32] = STANDARD
        .decode(public_key_b64.trim())
        .ok()
        .and_then(|raw| raw.try_into().ok())
        .ok_or_else(|| signature_error("this build has no update verification key"))?;
    let key = VerifyingKey::from_bytes(&key)
        .map_err(|_| signature_error("this build has an invalid update verification key"))?;
    let signature = STANDARD
        .decode(signature_b64.trim())
        .ok()
        .and_then(|raw| Signature::from_slice(&raw).ok())
        .ok_or_else(|| signature_error("malformed release signature"))?;
    // `verify_strict` rejects malleable and small-order signatures.
    key.verify_strict(sums.as_bytes(), &signature)
        .map_err(|_| signature_error("SHA256SUMS.txt was not signed with the project key"))?;

    let header = sums.lines().next().unwrap_or("").trim_end();
    if header != format!("{} {}", SUMS_PRODUCT, tag) {
        return Err(signature_error(format!("SHA256SUMS.txt was not signed for release {}", tag)));
    }
    Ok(())
}

async fn download_text(client: &reqwest::Client, url: &str) -> AppResult<String> {
    let missing = |detail: String| AppError::NetworkError(format!("{}MISSING: {}", CHECKSUM_ERROR_PREFIX, detail));
    let mut resp = client.get(url).send().await.map_err(|e| missing(e.to_string()))?;
    if !resp.status().is_success() {
        return Err(missing(format!("{} returned HTTP {}", url, resp.status())));
    }
    let mut body = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| missing(e.to_string()))? {
        if body.len() + chunk.len() > MAX_SUMS_BYTES {
            return Err(missing(format!("{} is too large", url)));
        }
        body.extend_from_slice(&chunk);
    }
    String::from_utf8(body).map_err(|e| missing(e.to_string()))
}

/// Accepts a downloaded release file only when the signed `SHA256SUMS.txt` of its release lists its hash.
async fn verify_release_asset(path: &Path, asset_name: &str, checksums_url: Option<&str>) -> AppResult<()> {
    let url = checksums_url.map(str::trim).unwrap_or("");
    let tag = release_tag_from_url(url).ok_or_else(|| {
        AppError::FileSystemError(format!(
            "{}MISSING: SHA256SUMS.txt is not available for this release",
            CHECKSUM_ERROR_PREFIX
        ))
    })?;
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .user_agent("RobotRunner-App")
        .build()
        .map_err(|e| AppError::NetworkError(e.to_string()))?;
    let sums = download_text(&client, url).await?;
    let signature = download_text(&client, &format!("{}.sig", url)).await?;
    verify_signed_sums(&sums, &signature, UPDATE_PUBLIC_KEY, tag)?;

    let expected = find_expected_hash(&sums, asset_name).ok_or_else(|| {
        AppError::FileSystemError(format!(
            "{}MISSING: no SHA-256 entry for {} in SHA256SUMS.txt",
            CHECKSUM_ERROR_PREFIX, asset_name
        ))
    })?;

    let path = path.to_path_buf();
    let actual = tokio::task::spawn_blocking(move || sha256_file(&path))
        .await
        .map_err(|e| AppError::FileSystemError(format!("Checksum task failed: {}", e)))??;

    if actual != expected {
        return Err(AppError::FileSystemError(format!(
            "{}MISMATCH: expected {}, got {}",
            CHECKSUM_ERROR_PREFIX, expected, actual
        )));
    }
    Ok(())
}

/// The installer the frontend downloaded, always inside the temp folder: the only file this command
/// may read or delete.
fn downloaded_asset_path(asset_name: &str) -> AppResult<PathBuf> {
    Ok(std::env::temp_dir().join(validate_asset_name(asset_name)?))
}

/// Verifies a downloaded installer before the frontend opens it; deletes it when it is refused.
#[command]
pub async fn verify_update_asset(asset_name: String, checksums_url: Option<String>) -> AppResult<()> {
    let path = downloaded_asset_path(&asset_name)?;
    let result = verify_release_asset(&path, asset_name.trim(), checksums_url.as_deref()).await;
    if result.is_err() {
        let _ = fs::remove_file(&path);
    }
    result
}

/// Rejects characters that can escape a double-quoted argument in a Windows `.bat` script.
/// `&`, `|`, `<`, `>`, `^` and `!` are literal inside quotes (delayed expansion is disabled).
fn validate_batch_safe_path(path: &Path) -> AppResult<String> {
    let s = path.to_string_lossy().to_string();
    const FORBIDDEN: &[char] = &['"', '%'];
    if s.is_empty() || s.chars().any(|c| c.is_control() || FORBIDDEN.contains(&c)) {
        return Err(AppError::FileSystemError(
            "Refusing to generate updater batch script for path containing unsafe characters".to_string(),
        ));
    }
    Ok(s)
}

#[command]
pub async fn apply_portable_update(
    app: AppHandle,
    temp_download_path: String,
    asset_name: String,
    checksums_url: Option<String>,
) -> AppResult<()> {
    let current_exe = std::env::current_exe()
        .map_err(|e| AppError::FileSystemError(format!("Failed to get current exe path: {}", e)))?;

    let exe_dir = current_exe
        .parent()
        .ok_or_else(|| AppError::FileSystemError("Failed to get current exe directory".to_string()))?;

    let temp_path = Path::new(&temp_download_path);
    if !temp_path.exists() {
        return Err(AppError::FileSystemError(
            "Downloaded update file does not exist".to_string(),
        ));
    }

    let clean_asset_name = validate_asset_name(&asset_name)?;

    // Integrity gate: refuse to apply anything the signed SHA256SUMS.txt of the release does not list.
    if let Err(e) = verify_release_asset(temp_path, &clean_asset_name, checksums_url.as_deref()).await {
        let _ = fs::remove_file(temp_path);
        return Err(e);
    }

    let primary_target_path = current_exe.clone();
    let fallback_target_path = exe_dir.join(&clean_asset_name);
    let old_exe_path = current_exe.with_extension("exe.old");

    #[cfg(target_os = "windows")]
    {
        // Validate every path the script may use before touching the installed executable.
        for path in [&primary_target_path, &fallback_target_path, &old_exe_path] {
            validate_batch_safe_path(path)?;
        }

        let mut final_launch_path: Option<PathBuf> = None;
        let mut old_to_delete: Option<PathBuf> = None;

        // Attempt 1: In-Place Replacement (Rename running current_exe -> current_exe.old, copy temp_path -> current_exe)
        let _ = fs::remove_file(&old_exe_path);
        if fs::rename(&current_exe, &old_exe_path).is_ok() {
            if fs::copy(temp_path, &primary_target_path).is_ok() {
                final_launch_path = Some(primary_target_path.clone());
                old_to_delete = Some(old_exe_path.clone());
            } else {
                // Restore original executable if copy failed
                let _ = fs::rename(&old_exe_path, &current_exe);
            }
        }

        // Attempt 2: If in-place replacement failed (e.g. permissions), move downloaded asset to same directory with original asset_name
        if final_launch_path.is_none() {
            if fs::copy(temp_path, &fallback_target_path).is_ok() {
                final_launch_path = Some(fallback_target_path.clone());
            }
        }

        let _ = fs::remove_file(temp_path);

        if let Some(target_path) = final_launch_path {
            use std::io::Write;
            let safe_target = validate_batch_safe_path(&target_path)?;
            let old_del_cmd = if let Some(ref old_p) = old_to_delete {
                let safe_old = validate_batch_safe_path(old_p)?;
                format!("if exist \"{}\" del /f /q \"{}\"\r\n", safe_old, safe_old)
            } else {
                String::new()
            };

            let temp_dir = std::env::temp_dir();
            let suffix: u64 = rand::random();
            let bat_path = temp_dir.join(format!("robot_runner_updater_{:016x}.bat", suffix));

            let bat_content = format!(
                "@echo off\r\nsetlocal DisableDelayedExpansion\r\ntimeout /t 1 /nobreak >NUL\r\n{}start \"\" \"{}\"\r\n(goto) 2>nul & del \"%~f0\"\r\n",
                old_del_cmd,
                safe_target
            );

            let mut bat_file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&bat_path)
                .map_err(|e| AppError::FileSystemError(format!("Failed to create updater script: {}", e)))?;
            bat_file
                .write_all(bat_content.as_bytes())
                .map_err(|e| AppError::FileSystemError(format!("Failed to write updater script: {}", e)))?;

            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;

            std::process::Command::new("cmd")
                .args(["/C", &bat_path.to_string_lossy().to_string()])
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .map_err(|e| AppError::FileSystemError(format!("Failed to spawn updater batch script: {}", e)))?;

            app.exit(0);
        } else {
            return Err(AppError::FileSystemError(
                "Could not copy portable update to application directory. Permission denied.".to_string(),
            ));
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        let mut final_launch_path: Option<PathBuf> = None;
        let mut old_to_delete: Option<PathBuf> = None;

        let _ = fs::remove_file(&old_exe_path);
        if fs::rename(&current_exe, &old_exe_path).is_ok() {
            if fs::copy(temp_path, &primary_target_path).is_ok() {
                final_launch_path = Some(primary_target_path.clone());
                old_to_delete = Some(old_exe_path.clone());
            } else {
                let _ = fs::rename(&old_exe_path, &current_exe);
            }
        }

        if final_launch_path.is_none() {
            if fs::copy(temp_path, &fallback_target_path).is_ok() {
                final_launch_path = Some(fallback_target_path.clone());
            }
        }

        let _ = fs::remove_file(temp_path);

        if let Some(target_path) = final_launch_path {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&target_path, fs::Permissions::from_mode(0o755));
            }

            std::process::Command::new(&target_path)
                .spawn()
                .map_err(|e| AppError::FileSystemError(format!("Failed to launch new binary: {}", e)))?;

            if let Some(old_p) = old_to_delete {
                let _ = fs::remove_file(old_p);
            }

            app.exit(0);
        } else {
            return Err(AppError::FileSystemError(
                "Could not copy portable update to application directory. Permission denied.".to_string(),
            ));
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_release_asset_names() {
        assert!(validate_asset_name("Robot.Runner_3.3.0_x64.exe").is_ok());
        assert!(validate_asset_name("../Robot.Runner_3.3.0.exe").is_err());
        assert!(validate_asset_name("other.exe").is_err());
    }

    const HASH: &str = "4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b";
    const ASSET: &str = "Robot.Runner_3.4.0_windows_x64-setup.exe";

    fn signed(tag: &str, seed: u8) -> (String, String, String) {
        use ed25519_dalek::{Signer, SigningKey};
        let key = SigningKey::from_bytes(&[seed; 32]);
        let sums = format!("robot_runner {}\n{}  {}\n", tag, HASH, ASSET);
        let signature = STANDARD.encode(key.sign(sums.as_bytes()).to_bytes());
        (sums, signature, STANDARD.encode(key.verifying_key().to_bytes()))
    }

    #[test]
    fn accepts_sums_signed_for_the_release() {
        let (sums, signature, public_key) = signed("v3.4.0", 7);
        assert!(verify_signed_sums(&sums, &signature, &public_key, "v3.4.0").is_ok());
        assert_eq!(find_expected_hash(&sums, ASSET).as_deref(), Some(HASH));
    }

    #[test]
    fn refuses_tampered_foreign_or_replayed_sums() {
        let (sums, signature, public_key) = signed("v3.4.0", 7);
        let (_, foreign, _) = signed("v3.4.0", 9);
        let refused = |sums: &str, signature: &str, key: &str, tag: &str| {
            let error = verify_signed_sums(sums, signature, key, tag).unwrap_err().to_string();
            assert!(error.contains("UPDATE_CHECKSUM_SIGNATURE"), "{error}");
        };
        refused(&sums.replace("4a5e", "4a5f"), &signature, &public_key, "v3.4.0");
        refused(&sums, &foreign, &public_key, "v3.4.0");
        refused(&sums, "", &public_key, "v3.4.0");
        refused(&sums, "not base64!", &public_key, "v3.4.0");
        // A genuine list of another release
        refused(&sums, &signature, &public_key, "v3.5.0");
        // A build without the key refuses everything
        refused(&sums, &signature, "", "v3.4.0");
    }

    /// What `scripts/ci/sign_checksums.mjs` (Node `crypto`) produces is what the app accepts.
    #[test]
    fn accepts_a_signature_made_by_the_release_script() {
        let (sums, _, public_key) = signed("v3.4.0", 7);
        assert!(verify_signed_sums(&sums, "ZwPmY9+JgPv2qh4y/wy5pC3Iv6+pmWDb3vhnUpKmQbt8ppJoiNSHrrHP5kd0Q5Qa54ZnvhBn9P3NYeCjrdu0BQ==\n", &public_key, "v3.4.0").is_ok());
    }

    #[test]
    fn reads_the_tag_only_from_this_project_release_urls() {
        let url = |tag: &str| format!("{}{}/SHA256SUMS.txt", RELEASE_DOWNLOAD_PREFIX, tag);
        assert_eq!(release_tag_from_url(&url("v3.4.0-beta1")), Some("v3.4.0-beta1"));
        assert_eq!(release_tag_from_url(&url("v3.4.0/../v3.3.0")), None);
        assert_eq!(release_tag_from_url(&url("")), None);
        assert_eq!(release_tag_from_url("https://example.com/v3.4.0/SHA256SUMS.txt"), None);
    }

    #[test]
    fn the_built_in_update_key_is_absent_or_valid() {
        if !UPDATE_PUBLIC_KEY.is_empty() {
            let raw: [u8; 32] = STANDARD.decode(UPDATE_PUBLIC_KEY).unwrap().try_into().unwrap();
            assert!(VerifyingKey::from_bytes(&raw).is_ok());
        }
    }

    #[test]
    fn rejects_unsafe_batch_metacharacters() {
        assert!(validate_batch_safe_path(Path::new(r"C:\Users\tester\Robot Runner\app.exe")).is_ok());
        assert!(validate_batch_safe_path(Path::new(r"C:\Tools & Apps\app.exe")).is_ok());
        assert!(validate_batch_safe_path(Path::new(r"C:\Users\%TEMP%\app.exe")).is_err());
        assert!(validate_batch_safe_path(Path::new("C:\\Users\\a\"b\\app.exe")).is_err());
    }
}

use crate::adb::AdbState;
use crate::errors::{AppError, AppResult};
use once_cell::sync::Lazy;
use regex::Regex;
use std::path::{Component, Path, Prefix};
use tauri::{AppHandle, Manager};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

static RE_WIN_ENV: Lazy<Regex> = Lazy::new(|| Regex::new(r"%([^%]+)%").unwrap());
static RE_UNIX_ENV: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"\$\{?([a-zA-Z_][a-zA-Z0-9_]*)\}?").unwrap());

/// Expands environment variables in a path string (e.g., %VAR% or $VAR).
pub fn expand_env_vars(path: &str) -> String {
    let mut expanded = RE_WIN_ENV
        .replace_all(path, |caps: &regex::Captures| {
            std::env::var(&caps[1]).unwrap_or_else(|_| caps[0].to_string())
        })
        .into_owned();

    expanded = RE_UNIX_ENV
        .replace_all(&expanded, |caps: &regex::Captures| {
            std::env::var(&caps[1]).unwrap_or_else(|_| caps[0].to_string())
        })
        .into_owned();

    // Fix path separators for Windows if there are mixed slashes
    #[cfg(target_os = "windows")]
    {
        expanded = expanded.replace("/", "\\");
    }

    expanded
}

/// Returns true if a path targets a Windows UNC share, device namespace (`\\.\`), or `//host/share`.
pub fn is_remote_or_device_path(path: &Path) -> bool {
    match path.components().next() {
        Some(Component::Prefix(prefix)) => {
            !matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
        }
        _ => {
            let s = path.to_string_lossy();
            s.starts_with("//") || s.starts_with(r"\\")
        }
    }
}

/// Validates an ADB device serial before passing it to `-s <serial>`.
pub fn validate_device_serial(serial: &str) -> AppResult<()> {
    let trimmed = serial.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err(AppError::AdbError("Invalid ADB device serial".to_string()));
    }
    if trimmed.starts_with('-')
        || trimmed
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || c == '\0')
    {
        return Err(AppError::AdbError(format!(
            "Unsafe ADB device serial rejected: '{}'",
            trimmed
        )));
    }
    Ok(())
}

/// Validates a user-configured custom ADB binary or platform-tools directory path.
pub fn validate_custom_adb_path(raw: &str) -> AppResult<String> {
    let trimmed = raw.trim();
    if trimmed.contains('\0') || trimmed.chars().any(|c| c.is_control()) {
        return Err(AppError::AdbError(
            "Custom ADB path contains invalid control characters".to_string(),
        ));
    }

    let expanded = expand_env_vars(trimmed);
    let path = Path::new(&expanded);
    if is_remote_or_device_path(path) {
        return Err(AppError::AdbError(
            "Network (UNC) and device namespace paths are not allowed for ADB".to_string(),
        ));
    }

    if path.is_dir() {
        #[cfg(target_os = "windows")]
        let candidate = path.join("adb.exe");
        #[cfg(not(target_os = "windows"))]
        let candidate = path.join("adb");
        if !candidate.is_file() {
            return Err(AppError::AdbError(format!(
                "Directory '{}' does not contain an adb executable",
                expanded
            )));
        }
        return Ok(trimmed.to_string());
    }

    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if file_name != "adb" && file_name != "adb.exe" {
        return Err(AppError::AdbError(
            "Custom ADB path must point to 'adb', 'adb.exe', or a folder containing it".to_string(),
        ));
    }
    if !path.is_file() {
        return Err(AppError::AdbError(format!(
            "Custom ADB executable '{}' does not exist",
            expanded
        )));
    }
    Ok(trimmed.to_string())
}

/// Gets the current ADB program name or path from state.
pub fn get_adb_program(app: &AppHandle) -> String {
    let state = app.state::<AdbState>();
    let custom_path = state
        .custom_path
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(path) = &*custom_path {
        let expanded_path = expand_env_vars(path);
        let path_path = std::path::Path::new(&expanded_path);
        if path_path.is_dir() {
            #[cfg(target_os = "windows")]
            {
                return path_path.join("adb.exe").to_string_lossy().to_string();
            }
            #[cfg(not(target_os = "windows"))]
            {
                return path_path.join("adb").to_string_lossy().to_string();
            }
        }
        return expanded_path;
    }
    "adb".to_string()
}

/// Creates a new synchronous std::process::Command with suppression of console windows on Windows.
pub fn new_std_command(program: &str) -> std::process::Command {
    let mut cmd = std::process::Command::new(program);
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    cmd
}

/// Creates a new asynchronous tokio::process::Command with suppression of console windows on Windows.
pub fn new_tokio_command(program: &str) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(program);
    #[cfg(target_os = "windows")]
    {
        cmd.as_std_mut().creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    cmd
}

/// Formats an adb process failure output, falling back to stdout and then exit code if stderr is empty.
pub fn format_adb_error(output: &std::process::Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if !stderr.is_empty() {
        stderr
    } else {
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !stdout.is_empty() {
            stdout
        } else {
            format!(
                "Process exited with status code: {}",
                output.status.code().unwrap_or(-1)
            )
        }
    }
}

/// Validates an Android package name (`^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)+$`) before it is
/// interpolated into a device-side shell script or URL.
pub fn is_valid_android_package(pkg: &str) -> bool {
    let segments: Vec<&str> = pkg.split('.').collect();
    segments.len() >= 2
        && segments
            .iter()
            .all(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_device_serials() {
        assert!(validate_device_serial("R58M000TEST").is_ok());
        assert!(validate_device_serial("192.168.1.50:5555").is_ok());
        assert!(validate_device_serial("emulator-5554").is_ok());
        assert!(validate_device_serial("").is_err());
        assert!(validate_device_serial("-s").is_err());
        assert!(validate_device_serial("abc; rm -rf /").is_err());
        assert!(validate_device_serial("abc\ndef").is_err());
    }

    #[test]
    fn rejects_arbitrary_or_unc_adb_paths() {
        assert!(validate_custom_adb_path(r"\\evil\share\adb.exe").is_err());
        assert!(validate_custom_adb_path("//evil/share/adb").is_err());
        assert!(validate_custom_adb_path(r"C:\Windows\System32\cmd.exe").is_err());
    }
}

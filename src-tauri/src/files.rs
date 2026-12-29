use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use crate::cmd_utils::{expand_env_vars, is_remote_or_device_path};
use crate::errors::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use tauri::command;

const MAX_TEXT_READ_BYTES: u64 = 32 * 1024 * 1024; // 32 MiB
const MAX_IMAGE_READ_BYTES: u64 = 64 * 1024 * 1024; // 64 MiB
const MAX_RECURSIVE_DEPTH: usize = 32;
const MAX_RECURSIVE_ENTRIES: usize = 50_000;

/// Expands env vars and rejects null bytes and remote UNC / Windows device paths
/// (preventing NTLM credential leaks and special-device reads).
fn resolve_safe_local_path(raw: &str) -> AppResult<PathBuf> {
    if raw.contains('\0') {
        return Err(AppError::FileSystemError(
            "Invalid path: contains null byte".to_string(),
        ));
    }
    let expanded = expand_env_vars(raw);
    if expanded.contains('\0') {
        return Err(AppError::FileSystemError(
            "Invalid expanded path: contains null byte".to_string(),
        ));
    }
    let path = PathBuf::from(&expanded);
    if is_remote_or_device_path(&path) {
        return Err(AppError::FileSystemError(
            "Network (UNC) and device namespace paths are not allowed".to_string(),
        ));
    }
    Ok(path)
}

fn read_bytes_limited(path: &Path, max_bytes: u64) -> AppResult<Vec<u8>> {
    let file = fs::File::open(path).map_err(|e| AppError::FileSystemError(e.to_string()))?;
    let meta = file
        .metadata()
        .map_err(|e| AppError::FileSystemError(e.to_string()))?;
    if !meta.is_file() {
        return Err(AppError::FileSystemError(
            "Target path is not a regular file".to_string(),
        ));
    }
    let mut buf = Vec::new();
    file.take(max_bytes + 1)
        .read_to_end(&mut buf)
        .map_err(|e| AppError::FileSystemError(e.to_string()))?;
    if buf.len() as u64 > max_bytes {
        return Err(AppError::FileSystemError(format!(
            "File exceeds maximum allowed read size ({} MiB)",
            max_bytes / (1024 * 1024)
        )));
    }
    Ok(buf)
}

fn read_to_string_limited(path: &Path, max_bytes: u64) -> AppResult<String> {
    let bytes = read_bytes_limited(path, max_bytes)?;
    String::from_utf8(bytes)
        .map_err(|e| AppError::FileSystemError(format!("File is not valid UTF-8: {}", e)))
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct FileEntry {
    name: String,
    path: String,
    is_dir: bool,
}

#[command]
pub fn list_directory(path: Option<String>) -> AppResult<Vec<FileEntry>> {
    let target_path = match path {
        Some(p) if !p.is_empty() => resolve_safe_local_path(&p)?,
        _ => PathBuf::from("."),
    };

    let read_dir =
        fs::read_dir(&target_path).map_err(|e| AppError::FileSystemError(e.to_string()))?;
    let mut entries = Vec::new();

    for entry in read_dir {
        let entry = entry.map_err(|e| AppError::FileSystemError(e.to_string()))?;
        let path_buf = entry.path();
        let metadata =
            fs::metadata(&path_buf).map_err(|e| AppError::FileSystemError(e.to_string()))?;

        // Skip hidden files/dirs (starting with dot)
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }

        entries.push(FileEntry {
            name,
            path: path_buf.to_string_lossy().to_string(),
            is_dir: metadata.is_dir(),
        });
    }

    // Sort: Dirs first, then files
    entries.sort_by(|a, b| {
        if a.is_dir && !b.is_dir {
            std::cmp::Ordering::Less
        } else if !a.is_dir && b.is_dir {
            std::cmp::Ordering::Greater
        } else {
            a.name.to_lowercase().cmp(&b.name.to_lowercase())
        }
    });

    Ok(entries)
}

#[command]
pub fn list_directory_recursive(path: String) -> AppResult<Vec<FileEntry>> {
    let root_path = resolve_safe_local_path(&path)?;
    let mut entries = Vec::new();
    let mut stack = vec![(root_path.clone(), 0usize)];

    while let Some((current_dir, depth)) = stack.pop() {
        if depth > MAX_RECURSIVE_DEPTH {
            continue;
        }
        if let Ok(read_dir) = fs::read_dir(&current_dir) {
            for entry in read_dir.flatten() {
                if entries.len() >= MAX_RECURSIVE_ENTRIES {
                    return Ok(entries);
                }
                let path_buf = entry.path();
                // Do not follow symlinks during recursive traversal to prevent cycles/escapes.
                let Ok(metadata) = fs::symlink_metadata(&path_buf) else {
                    continue;
                };
                if metadata.file_type().is_symlink() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with('.') {
                    continue;
                }

                if metadata.is_dir() && depth < MAX_RECURSIVE_DEPTH {
                    stack.push((path_buf.clone(), depth + 1));
                }

                // Use relative path for name to show folder structure
                let relative_name = if let Ok(rel) = path_buf.strip_prefix(&root_path) {
                    rel.to_string_lossy().to_string().replace('\\', "/")
                } else {
                    name.clone()
                };

                entries.push(FileEntry {
                    name: relative_name,
                    path: path_buf.to_string_lossy().to_string(),
                    is_dir: metadata.is_dir(),
                });
            }
        }
    }

    Ok(entries)
}

#[command]
pub fn save_file(path: String, content: String, append: bool) -> AppResult<()> {
    use std::io::Write;

    let safe_path = resolve_safe_local_path(&path)?;

    let mut file = if append {
        fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&safe_path)
            .map_err(|e| AppError::FileSystemError(e.to_string()))?
    } else {
        fs::File::create(&safe_path).map_err(|e| AppError::FileSystemError(e.to_string()))?
    };

    file.write_all(content.as_bytes())
        .map_err(|e| AppError::FileSystemError(e.to_string()))?;
    Ok(())
}

#[command]
pub fn read_file(path: String) -> AppResult<String> {
    let safe_path = resolve_safe_local_path(&path)?;
    read_to_string_limited(&safe_path, MAX_TEXT_READ_BYTES)
}

pub fn read_file_tail_internal(path: &str, max_bytes: u64) -> AppResult<String> {
    use std::io::{Seek, SeekFrom};
    let safe_path = resolve_safe_local_path(path)?;
    let clamped_max = max_bytes.min(MAX_TEXT_READ_BYTES);
    let mut file = fs::File::open(&safe_path).map_err(|e| AppError::FileSystemError(e.to_string()))?;
    let metadata = file
        .metadata()
        .map_err(|e| AppError::FileSystemError(e.to_string()))?;
    let size = metadata.len();

    let start = size.saturating_sub(clamped_max);
    file.seek(SeekFrom::Start(start))
        .map_err(|e| AppError::FileSystemError(e.to_string()))?;

    let mut buffer = Vec::with_capacity(std::cmp::min(size, clamped_max) as usize);
    file.take(clamped_max)
        .read_to_end(&mut buffer)
        .map_err(|e| AppError::FileSystemError(e.to_string()))?;

    // Safety: use lossy conversion to handle cases where we split a multi-byte character
    Ok(String::from_utf8_lossy(&buffer).to_string())
}

#[command]
pub fn read_file_tail(path: String, max_bytes: u64) -> AppResult<String> {
    read_file_tail_internal(&path, max_bytes)
}

#[command]
pub fn read_image_base64(path: String) -> AppResult<String> {
    use base64::{engine::general_purpose, Engine as _};
    let safe_path = resolve_safe_local_path(&path)?;
    let bytes = read_bytes_limited(&safe_path, MAX_IMAGE_READ_BYTES)?;
    let b64 = general_purpose::STANDARD.encode(bytes);
    Ok(b64)
}

#[command]
pub fn read_compressed_image_base64(
    path: String,
    max_width: Option<u32>,
    max_height: Option<u32>,
) -> AppResult<String> {
    use crate::image_utils;
    let safe_path = resolve_safe_local_path(&path)?;
    let w = max_width.unwrap_or(800);
    let h = max_height.unwrap_or(800);
    image_utils::compress_image_path(&safe_path.to_string_lossy(), w, h, 80)
}

#[command]
pub fn save_image(path: String, content: Vec<u8>) -> AppResult<()> {
    use std::io::Write;
    let safe_path = resolve_safe_local_path(&path)?;
    let mut file =
        fs::File::create(&safe_path).map_err(|e| AppError::FileSystemError(e.to_string()))?;
    file.write_all(&content)
        .map_err(|e| AppError::FileSystemError(e.to_string()))?;
    Ok(())
}

#[command]
pub fn resolve_test_path(root: String, name: String) -> AppResult<Option<String>> {
    fn find_file_bounded(root: &Path, target_name: &str) -> Option<PathBuf> {
        const MAX_DEPTH: usize = 32;
        const MAX_ENTRIES: usize = 10_000;

        let target_lower = target_name.to_lowercase();
        let mut visited_entries = 0usize;
        let mut stack = vec![(root.to_path_buf(), 0usize)];

        while let Some((dir, depth)) = stack.pop() {
            if depth > MAX_DEPTH {
                continue;
            }

            let entries = match fs::read_dir(&dir) {
                Ok(entries) => entries,
                Err(_) => continue,
            };

            for entry in entries.flatten() {
                visited_entries += 1;
                if visited_entries > MAX_ENTRIES {
                    return None;
                }

                let path = entry.path();
                let metadata = match fs::symlink_metadata(&path) {
                    Ok(metadata) => metadata,
                    Err(_) => continue,
                };
                let file_type = metadata.file_type();

                // Do not follow symlinks to avoid cycles and unexpected traversal.
                if file_type.is_symlink() {
                    continue;
                }

                if file_type.is_dir() {
                    if depth < MAX_DEPTH {
                        stack.push((path, depth + 1));
                    }
                } else if let Some(file_name) = path.file_name().and_then(|s| s.to_str()) {
                    let file_name_lower = file_name.to_lowercase();
                    if file_name_lower == target_lower
                        || path
                            .file_stem()
                            .and_then(|s| s.to_str())
                            .map(|s| s.to_lowercase())
                            == Some(target_lower.clone())
                    {
                        return Some(path);
                    }
                }
            }
        }

        None
    }

    if root.trim().is_empty() {
        return Err(AppError::StringError(
            "resolve_test_path: root path must not be empty".to_string(),
        ));
    }

    let root_path = resolve_safe_local_path(&root)?;

    if !root_path.exists() || !root_path.is_dir() {
        return Err(AppError::StringError(format!(
            "resolve_test_path: root '{}' does not exist or is not a directory",
            root_path.display()
        )));
    }

    if let Some(found) = find_file_bounded(&root_path, &name) {
        Ok(Some(found.to_string_lossy().to_string()))
    } else {
        Ok(None)
    }
}

#[command]
pub fn fs_exists(path: String) -> bool {
    resolve_safe_local_path(&path)
        .map(|p| p.exists())
        .unwrap_or(false)
}

#[command]
pub fn fs_mkdir(path: String) -> AppResult<()> {
    let safe_path = resolve_safe_local_path(&path)?;
    fs::create_dir_all(&safe_path).map_err(|e| AppError::FileSystemError(e.to_string()))
}

#[command]
pub fn fs_write_text_file(path: String, content: String) -> AppResult<()> {
    let safe_path = resolve_safe_local_path(&path)?;
    if let Some(parent) = safe_path.parent() {
        if !parent.exists() {
            fs::create_dir_all(parent).map_err(|e| AppError::FileSystemError(e.to_string()))?;
        }
    }
    fs::write(&safe_path, content).map_err(|e| AppError::FileSystemError(e.to_string()))
}

#[command]
pub fn fs_read_text_file(path: String) -> AppResult<String> {
    let safe_path = resolve_safe_local_path(&path)?;
    read_to_string_limited(&safe_path, MAX_TEXT_READ_BYTES)
}

#[command]
pub fn fs_remove_file(path: String) -> AppResult<()> {
    let safe_path = resolve_safe_local_path(&path)?;
    fs::remove_file(&safe_path).map_err(|e| AppError::FileSystemError(e.to_string()))
}

#[command]
pub fn fs_read_dir_names(path: String) -> AppResult<Vec<String>> {
    let safe_path = resolve_safe_local_path(&path)?;
    let read_dir = fs::read_dir(&safe_path).map_err(|e| AppError::FileSystemError(e.to_string()))?;
    let mut names = Vec::new();
    for entry in read_dir {
        if let Ok(entry) = entry {
            if let Some(name) = entry.file_name().to_str() {
                names.push(name.to_string());
            }
        }
    }
    Ok(names)
}

#[command]
pub fn get_portable_settings() -> AppResult<Option<String>> {
    let cwd_path = Path::new("settings.json");
    if cwd_path.exists() {
        if let Ok(content) = read_to_string_limited(cwd_path, MAX_TEXT_READ_BYTES) {
            return Ok(Some(content));
        }
    }

    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            let exe_settings_path = exe_dir.join("settings.json");
            if exe_settings_path.exists() {
                if let Ok(content) = read_to_string_limited(&exe_settings_path, MAX_TEXT_READ_BYTES) {
                    return Ok(Some(content));
                }
            }
        }
    }

    Ok(None)
}

#[command]
pub fn save_portable_settings(content: String) -> AppResult<bool> {
    let cwd_path = Path::new("settings.json");
    if cwd_path.exists() {
        fs::write(cwd_path, &content).map_err(|e| AppError::FileSystemError(e.to_string()))?;
        return Ok(true);
    }

    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            let exe_settings_path = exe_dir.join("settings.json");
            if exe_settings_path.exists() {
                fs::write(exe_settings_path, &content)
                    .map_err(|e| AppError::FileSystemError(e.to_string()))?;
                return Ok(true);
            }
        }
    }

    Ok(false)
}

/// Reverts the escaping applied to report metadata. `&amp;` goes last so nothing is decoded twice.
fn decode_html_entities(value: &str) -> String {
    value
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct ReportFileInfo {
    pub name: String,
    pub path: String,
    pub size_bytes: u64,
    pub modified_timestamp: u64,
    pub title: Option<String>,
    pub result: Option<String>,
    pub analyst: Option<String>,
    pub comments: Option<String>,
}

fn resolve_reports_dir() -> PathBuf {
    // 1. Check if exe directory has a reports folder or is portable/installed root
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            let reports_dir = exe_dir.join("reports");
            if reports_dir.exists() || exe_dir.join("settings.json").exists() {
                let _ = fs::create_dir_all(&reports_dir);
                return reports_dir;
            }
        }
    }

    // 2. Check current working directory
    let cwd_reports = Path::new("reports");
    if cwd_reports.exists() {
        let _ = fs::create_dir_all(cwd_reports);
        if let Ok(abs) = cwd_reports.canonicalize() {
            return abs;
        }
        return cwd_reports.to_path_buf();
    }

    // 3. Fallback to exe directory / reports or current_dir / reports
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            let reports_dir = exe_dir.join("reports");
            let _ = fs::create_dir_all(&reports_dir);
            return reports_dir;
        }
    }

    let default_dir = PathBuf::from("reports");
    let _ = fs::create_dir_all(&default_dir);
    default_dir
}

fn sanitize_report_filename(filename: &str) -> AppResult<String> {
    let mut safe_name = filename
        .trim()
        .replace(|c: char| !c.is_alphanumeric() && c != '_' && c != '-' && c != '.', "_");
    while safe_name.contains("..") {
        safe_name = safe_name.replace("..", "_");
    }
    let trimmed = safe_name.trim_matches('.');
    if !trimmed.chars().any(char::is_alphanumeric) {
        return Err(AppError::FileSystemError(
            "Invalid report filename".to_string(),
        ));
    }
    Ok(trimmed.to_string())
}

#[command]
pub fn get_reports_dir() -> AppResult<String> {
    let dir = resolve_reports_dir();
    Ok(dir.to_string_lossy().to_string())
}

#[command]
pub fn save_app_report(filename: String, content: String) -> AppResult<String> {
    let reports_dir = resolve_reports_dir();
    fs::create_dir_all(&reports_dir).map_err(|e| AppError::FileSystemError(e.to_string()))?;

    let safe_name = sanitize_report_filename(&filename)?;
    let file_path = reports_dir.join(&safe_name);

    fs::write(&file_path, &content).map_err(|e| AppError::FileSystemError(e.to_string()))?;
    Ok(file_path.to_string_lossy().to_string())
}

#[command]
pub fn list_app_reports() -> AppResult<Vec<ReportFileInfo>> {
    let reports_dir = resolve_reports_dir();
    if !reports_dir.exists() {
        return Ok(Vec::new());
    }

    let read_dir =
        fs::read_dir(&reports_dir).map_err(|e| AppError::FileSystemError(e.to_string()))?;
    let mut reports = Vec::new();

    for entry in read_dir.flatten() {
        let path = entry.path();
        if path.is_file() && path.extension().and_then(|e| e.to_str()) == Some("html") {
            let metadata =
                fs::metadata(&path).map_err(|e| AppError::FileSystemError(e.to_string()))?;
            let size_bytes = metadata.len();
            let modified_timestamp = metadata
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);

            let name = entry.file_name().to_string_lossy().to_string();

            // Peek metadata from html if present
            let mut title = None;
            let mut result = None;
            let mut analyst = None;
            let mut comments = None;

            if let Ok(content_snippet) = read_to_string_limited(&path, MAX_TEXT_READ_BYTES) {
                if let Some(start) = content_snippet.find("<title>") {
                    if let Some(end) = content_snippet[start + 7..].find("</title>") {
                        title = Some(decode_html_entities(content_snippet[start + 7..start + 7 + end].trim()));
                    }
                }

                // Extract meta tags: report-result, report-analyst, report-comments
                let find_meta = |meta_name: &str| -> Option<String> {
                    let pattern = format!("name=\"{}\" content=\"", meta_name);
                    if let Some(start) = content_snippet.find(&pattern) {
                        let val_start = start + pattern.len();
                        if let Some(end) = content_snippet[val_start..].find('"') {
                            return Some(decode_html_entities(&content_snippet[val_start..val_start + end]));
                        }
                    }
                    None
                };

                result = find_meta("report-result");
                analyst = find_meta("report-analyst");
                comments = find_meta("report-comments");
            }

            reports.push(ReportFileInfo {
                name,
                path: path.to_string_lossy().to_string(),
                size_bytes,
                modified_timestamp,
                title,
                result,
                analyst,
                comments,
            });
        }
    }

    // Sort newest first
    reports.sort_by(|a, b| b.modified_timestamp.cmp(&a.modified_timestamp));
    Ok(reports)
}

#[command]
pub fn delete_app_report(path: String) -> AppResult<()> {
    let path_buf = resolve_safe_local_path(&path)?;
    if !path_buf.exists() {
        return Ok(());
    }
    // Only files inside the app-managed reports directory may be deleted through this command.
    let reports_dir = resolve_reports_dir()
        .canonicalize()
        .map_err(|e| AppError::FileSystemError(format!("Failed to resolve reports directory: {}", e)))?;
    let target = path_buf
        .canonicalize()
        .map_err(|e| AppError::FileSystemError(format!("Failed to resolve report path: {}", e)))?;
    if !target.starts_with(&reports_dir) || target == reports_dir {
        return Err(AppError::FileSystemError(
            "Refusing to delete a file outside the reports directory".to_string(),
        ));
    }
    if target.is_file() {
        fs::remove_file(target).map_err(|e| AppError::FileSystemError(e.to_string()))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unc_device_and_null_paths() {
        assert!(resolve_safe_local_path(r"\\evil\share\secret.txt").is_err());
        assert!(resolve_safe_local_path(r"\\?\UNC\evil\share\secret.txt").is_err());
        assert!(resolve_safe_local_path(r"\\.\pipe\something").is_err());
        assert!(resolve_safe_local_path("//evil/share/file.txt").is_err());
        assert!(resolve_safe_local_path("valid\0path.txt").is_err());
        assert!(resolve_safe_local_path("relative/file.txt").is_ok());
    }

    #[test]
    fn sanitizes_report_filenames_against_traversal() {
        assert_eq!(sanitize_report_filename("run_01.html").unwrap(), "run_01.html");
        assert!(sanitize_report_filename("..").is_err());
        assert!(sanitize_report_filename(".").is_err());
        let cleaned = sanitize_report_filename("../../evil.html").unwrap();
        assert!(!cleaned.contains(".."));
        assert!(!cleaned.contains('/'));
    }

    #[test]
    fn enforces_read_size_cap() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("big.txt");
        fs::write(&file, vec![b'a'; 128]).unwrap();
        assert!(read_bytes_limited(&file, 128).is_ok());
        assert!(read_bytes_limited(&file, 64).is_err());
    }
}

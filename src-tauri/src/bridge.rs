//! Opt-in Local Bridge HTTP + SSE server (`127.0.0.1:<port>`).
//!
//! Disabled by default so installable and portable Desktop instances open zero ports.
//! Activated only when launched with `--bridge` or toggled explicitly via `start_local_bridge`.
//! Security:
//! - Loopback-only bind (`127.0.0.1`)
//! - 256-bit CSPRNG Bearer token required on `/api/invoke` and `/api/events`
//! - Strict CORS origin allowlist (GitHub Pages + localhost dev origins) with PNA header

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Listener, Manager, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, watch};

pub const DEFAULT_BRIDGE_PORT: u16 = 17890;

const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_INVOKE_BODY_BYTES: u64 = 64 * 1024 * 1024;
const MAX_UPLOAD_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const MAX_SKIPPED_BYTES: u64 = 256 * 1024 * 1024;
const HEAD_READ_TIMEOUT: Duration = Duration::from_secs(15);
const BODY_READ_TIMEOUT: Duration = Duration::from_secs(60);
const SKIP_BODY_TIMEOUT: Duration = Duration::from_secs(10);
const TEMP_FILE_TTL: Duration = Duration::from_secs(15 * 60);
/// Prefix the web app uses for "save to the browser's downloads" destinations
const WEB_DOWNLOAD_PREFIX: &str = "web-download/";
/// Optional features the web app checks before using them
const CAPABILITIES: &[&str] = &["file-transfer"];

const ALLOWED_ORIGINS: &[&str] = &[
    "https://lucasdeeiroz.github.io",
    "http://localhost:1420",
    "http://127.0.0.1:1420",
    "http://localhost:4173",
    "http://127.0.0.1:4173",
    "http://localhost:5173",
    "http://127.0.0.1:5173",
];

const FORWARDED_EVENTS: &[&str] = &[
    "logcat-data",
    "dmesg-data",
    "device-performance",
    "process_monitor_update",
    "test-output",
    "test-finished",
    "appium-output",
    "env-install-log",
    "service-status-update",
    "xml-parse-progress",
];

pub struct RunningBridge {
    port: u16,
    token: String,
    shutdown_tx: watch::Sender<bool>,
    event_listener_ids: Vec<tauri::EventId>,
    dynamic_listener_ids: Arc<Mutex<HashSet<tauri::EventId>>>,
}

pub struct BridgeState(pub Arc<Mutex<Option<RunningBridge>>>);

impl Default for BridgeState {
    fn default() -> Self {
        Self(Arc::new(Mutex::new(None)))
    }
}

#[derive(Debug, Serialize, Clone)]
pub struct BridgeStatus {
    pub running: bool,
    pub url: Option<String>,
    pub port: u16,
    pub token: Option<String>,
}

#[derive(Debug, Deserialize)]
struct InvokeRequest {
    cmd: String,
    #[serde(default)]
    args: Value,
}

fn generate_token() -> String {
    let bytes: [u8; 32] = rand::random();
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

fn is_allowed_origin(origin: &str) -> bool {
    let normalized = origin.trim().trim_end_matches('/');
    ALLOWED_ORIGINS.iter().any(|allowed| *allowed == normalized)
}

fn cors_headers(origin: Option<&str>) -> String {
    let allow_origin = match origin {
        Some(o) if is_allowed_origin(o) => o.trim(),
        _ => "https://lucasdeeiroz.github.io",
    };
    format!(
        "Access-Control-Allow-Origin: {}\r\n\
         Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n\
         Access-Control-Allow-Headers: Content-Type, Authorization\r\n\
         Access-Control-Allow-Private-Network: true\r\n\
         Vary: Origin\r\n",
        allow_origin
    )
}

async fn write_http_response(
    stream: &mut TcpStream,
    status_line: &str,
    content_type: &str,
    origin: Option<&str>,
    body: &[u8],
) {
    let header = format!(
        "HTTP/1.1 {}\r\n\
         Content-Type: {}\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\
         {}\r\n",
        status_line,
        content_type,
        body.len(),
        cors_headers(origin)
    );
    let _ = stream.write_all(header.as_bytes()).await;
    let _ = stream.write_all(body).await;
    let _ = stream.flush().await;
}

async fn write_error(stream: &mut TcpStream, status_line: &str, origin: Option<&str>, message: &str) {
    let body = json!({ "ok": false, "error": message }).to_string();
    write_http_response(stream, status_line, "application/json", origin, body.as_bytes()).await;
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

struct RequestHead {
    method: String,
    target: String,
    headers: HashMap<String, String>,
    content_length: u64,
    /// Body bytes that arrived together with the headers
    body_start: Vec<u8>,
}

async fn read_request_head(stream: &mut TcpStream) -> Result<RequestHead, String> {
    let mut buffer = Vec::with_capacity(4096);
    let mut temp = [0u8; 4096];
    let hdr_end = loop {
        if let Some(end) = find_header_end(&buffer) {
            break end;
        }
        if buffer.len() > MAX_HEADER_BYTES {
            return Err("HTTP header too large".into());
        }
        let n = stream.read(&mut temp).await.map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("Connection closed before HTTP headers completed".into());
        }
        buffer.extend_from_slice(&temp[..n]);
    };

    let header_str = String::from_utf8_lossy(&buffer[..hdr_end]).into_owned();
    let mut lines = header_str.split("\r\n");
    let mut parts = lines.next().unwrap_or_default().split_whitespace();
    let (Some(method), Some(target)) = (parts.next(), parts.next()) else {
        return Err("Malformed HTTP request line".into());
    };

    let headers: HashMap<String, String> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(k, v)| (k.trim().to_lowercase(), v.trim().to_string()))
        .collect();
    let content_length = match headers.get("content-length") {
        Some(v) => v.parse::<u64>().map_err(|_| "Invalid Content-Length".to_string())?,
        None => 0,
    };

    let mut body_start = buffer[hdr_end + 4..].to_vec();
    body_start.truncate(usize::try_from(content_length).unwrap_or(usize::MAX));
    Ok(RequestHead {
        method: method.to_string(),
        target: target.to_string(),
        headers,
        content_length,
        body_start,
    })
}

impl RequestHead {
    fn unread_body_bytes(&self) -> u64 {
        self.content_length - self.body_start.len() as u64
    }
}

async fn read_body(stream: &mut TcpStream, head: &RequestHead) -> Result<Vec<u8>, String> {
    let mut body = head.body_start.clone();
    stream
        .take(head.unread_body_bytes())
        .read_to_end(&mut body)
        .await
        .map_err(|e| e.to_string())?;
    if body.len() as u64 != head.content_length {
        return Err("Connection closed before the request body completed".into());
    }
    Ok(body)
}

/// Reads and ignores the body: closing with unread data resets the connection, and the browser
/// would report a network failure instead of our response.
async fn skip_body(stream: &mut TcpStream, head: &RequestHead) {
    let mut unread = stream.take(head.unread_body_bytes().min(MAX_SKIPPED_BYTES));
    let _ = tokio::io::copy(&mut unread, &mut tokio::io::sink()).await;
}

/// Files exchanged with the browser, kept in a private temp folder only while needed.
/// Only files created here are ever deleted, one by one: paths sent by the client are compared
/// with this list and never used to decide what to delete.
struct BridgeFiles {
    dir: PathBuf,
    created: Mutex<HashMap<PathBuf, Instant>>,
    downloads: Mutex<HashMap<String, (PathBuf, Instant)>>,
}

impl BridgeFiles {
    fn new() -> Self {
        Self {
            dir: std::env::temp_dir().join(format!("robot_runner_bridge_{}", generate_token())),
            created: Mutex::new(HashMap::new()),
            downloads: Mutex::new(HashMap::new()),
        }
    }

    /// Removes abandoned uploads and uncollected downloads older than `max_age`.
    fn prune_expired(&self, max_age: Duration) {
        let now = Instant::now();
        let expired_downloads: Vec<String> = self
            .downloads
            .lock()
            .map(|dl| {
                dl.iter()
                    .filter(|(_, (_, created_at))| now.duration_since(*created_at) >= max_age)
                    .map(|(id, _)| id.clone())
                    .collect()
            })
            .unwrap_or_default();
        for id in expired_downloads {
            if let Some(path) = self.take_download(&id) {
                self.remove(&path);
            }
        }

        let expired_files: Vec<PathBuf> = self
            .created
            .lock()
            .map(|files| {
                files
                    .iter()
                    .filter(|(_, created_at)| now.duration_since(**created_at) >= max_age)
                    .map(|(path, _)| path.clone())
                    .collect()
            })
            .unwrap_or_default();
        for path in expired_files {
            self.remove(&path);
        }
    }

    /// New path in its own folder, keeping the original file name (some tools check the extension).
    fn new_file(&self, name: &str) -> Result<PathBuf, String> {
        self.prune_expired(TEMP_FILE_TTL);
        let safe: String = name
            .chars()
            .map(|c| if c.is_alphanumeric() || matches!(c, '.' | '-' | '_') { c } else { '_' })
            .collect();
        let safe = safe.trim_matches('.');
        let folder = self.dir.join(generate_token());
        std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
        let path = folder.join(if safe.is_empty() { "file" } else { safe });
        self.created.lock().map_err(|e| e.to_string())?.insert(path.clone(), Instant::now());
        Ok(path)
    }

    fn is_created(&self, path: &Path) -> bool {
        self.created.lock().map(|created| created.contains_key(path)).unwrap_or(false)
    }

    /// Deletes one file created by `new_file` and its (then empty) folder.
    fn remove(&self, path: &Path) {
        let was_created = self.created.lock().map(|mut created| created.remove(path).is_some()).unwrap_or(false);
        if was_created {
            let _ = std::fs::remove_file(path);
            if let Some(folder) = path.parent() {
                let _ = std::fs::remove_dir(folder);
            }
        }
    }

    fn offer_download(&self, path: PathBuf) -> Result<String, String> {
        self.prune_expired(TEMP_FILE_TTL);
        let id = generate_token();
        self.downloads.lock().map_err(|e| e.to_string())?.insert(id.clone(), (path, Instant::now()));
        Ok(id)
    }

    fn take_download(&self, id: &str) -> Option<PathBuf> {
        self.downloads.lock().ok()?.remove(id).map(|(path, _)| path)
    }
}

impl Drop for BridgeFiles {
    fn drop(&mut self) {
        let remaining: Vec<PathBuf> = self.created.lock().map(|c| c.keys().cloned().collect()).unwrap_or_default();
        for path in remaining {
            self.remove(&path);
        }
        // Only succeeds when empty
        let _ = std::fs::remove_dir(&self.dir);
    }
}

async fn receive_upload(stream: &mut TcpStream, head: &RequestHead, files: &BridgeFiles) -> Result<PathBuf, String> {
    let name = extract_query_param(&head.target, "name").unwrap_or_default();
    let path = files.new_file(&name)?;
    let result = async {
        let mut file = tokio::fs::File::create(&path).await?;
        file.write_all(&head.body_start).await?;
        let expected = head.unread_body_bytes();
        let copied = tokio::io::copy(&mut stream.take(expected), &mut file).await?;
        file.flush().await?;
        if copied == expected {
            Ok(())
        } else {
            Err(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "Upload was interrupted"))
        }
    }
    .await;
    if let Err(e) = result {
        files.remove(&path);
        return Err(e.to_string());
    }
    Ok(path)
}

async fn send_download(stream: &mut TcpStream, origin: Option<&str>, files: &BridgeFiles, path: &Path) {
    let opened = async {
        let file = tokio::fs::File::open(path).await?;
        let size = file.metadata().await?.len();
        Ok::<_, std::io::Error>((file, size))
    }
    .await;
    match opened {
        Ok((mut file, size)) => {
            let header = format!(
                "HTTP/1.1 200 OK\r\n\
                 Content-Type: application/octet-stream\r\n\
                 Content-Length: {}\r\n\
                 Connection: close\r\n\
                 {}\r\n",
                size,
                cors_headers(origin)
            );
            if stream.write_all(header.as_bytes()).await.is_ok() {
                let _ = tokio::io::copy(&mut file, stream).await;
                let _ = stream.flush().await;
            }
        }
        Err(e) => write_error(stream, "404 Not Found", origin, &e.to_string()).await,
    }
    files.remove(path);
}

/// Runs a command, exchanging `web-download/<name>` destinations for temporary files that the
/// browser downloads afterwards, and deleting uploaded files once they were used.
async fn run_command(
    app: AppHandle,
    event_tx: broadcast::Sender<String>,
    dynamic_listeners: Arc<Mutex<HashSet<tauri::EventId>>>,
    files: &BridgeFiles,
    cmd: &str,
    mut args: Value,
) -> Result<Value, String> {
    let mut download: Option<(PathBuf, String)> = None;
    let mut uploads: Vec<PathBuf> = Vec::new();
    if let Some(map) = args.as_object_mut() {
        for value in map.values_mut() {
            let Some(text) = value.as_str() else { continue };
            if let Some(name) = text.strip_prefix(WEB_DOWNLOAD_PREFIX) {
                let name = name.to_string();
                let path = files.new_file(&name)?;
                *value = Value::String(path.to_string_lossy().into_owned());
                if let Some((prev_path, _)) = download.replace((path, name)) {
                    files.remove(&prev_path);
                }
            } else if files.is_created(Path::new(text)) {
                uploads.push(PathBuf::from(text));
            }
        }
    }

    let result = dispatch_bridge_command(app, event_tx, dynamic_listeners, cmd, args).await;
    for path in &uploads {
        files.remove(path);
    }
    match (result, download) {
        (Ok(_), Some((path, name))) => {
            let id = files.offer_download(path)?;
            Ok(json!({ "ok": true, "data": name, "download": { "id": id, "name": name } }))
        }
        (Ok(data), None) => Ok(json!({ "ok": true, "data": data })),
        (Err(e), download) => {
            if let Some((path, _)) = download {
                files.remove(&path);
            }
            Err(e)
        }
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok();
            if let Some(val) = hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
                decoded.push(val);
                i += 3;
                continue;
            }
        }
        decoded.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

fn extract_query_param(target: &str, key: &str) -> Option<String> {
    let (_, query) = target.split_once('?')?;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == key {
                return Some(percent_decode(v));
            }
        }
    }
    None
}

fn check_auth(headers: &HashMap<String, String>, target: &str, expected_token: &str) -> bool {
    if let Some(auth) = headers.get("authorization") {
        if let Some(bearer) = auth.strip_prefix("Bearer ").or_else(|| auth.strip_prefix("bearer ")) {
            return bearer.trim() == expected_token;
        }
    }
    if let Some(qtok) = extract_query_param(target, "token") {
        return qtok == expected_token;
    }
    false
}

fn missing_arg(keys: &[&str]) -> String {
    format!("Missing or invalid \"{}\" argument", keys.first().unwrap_or(&""))
}

/// Required text argument. An empty string is a valid value; a missing one is an error, as in Tauri IPC.
fn arg_str(args: &Value, keys: &[&str]) -> Result<String, String> {
    for k in keys {
        if let Some(v) = args.get(*k) {
            if let Some(s) = v.as_str() {
                return Ok(s.to_string());
            }
            if v.is_number() || v.is_boolean() {
                return Ok(v.to_string());
            }
        }
    }
    Err(missing_arg(keys))
}

fn arg_opt_str(args: &Value, keys: &[&str]) -> Option<String> {
    for k in keys {
        if let Some(v) = args.get(*k) {
            if let Some(s) = v.as_str() {
                if !s.is_empty() {
                    return Some(s.to_string());
                }
            }
        }
    }
    None
}

fn arg_bool(args: &Value, keys: &[&str]) -> Result<bool, String> {
    arg_opt_bool(args, keys).ok_or_else(|| missing_arg(keys))
}

fn arg_i32(args: &Value, keys: &[&str]) -> Result<i32, String> {
    arg_opt_i32(args, keys).ok_or_else(|| missing_arg(keys))
}

fn arg_u32(args: &Value, keys: &[&str]) -> Option<u32> {
    for k in keys {
        if let Some(v) = args.get(*k) {
            if let Some(n) = v.as_u64() {
                return Some(n as u32);
            }
            if let Some(s) = v.as_str() {
                if let Ok(n) = s.parse::<u32>() {
                    return Some(n);
                }
            }
        }
    }
    None
}

fn arg_opt_bool(args: &Value, keys: &[&str]) -> Option<bool> {
    for k in keys {
        if let Some(v) = args.get(*k).and_then(|v| v.as_bool()) {
            return Some(v);
        }
    }
    None
}

fn arg_opt_i32(args: &Value, keys: &[&str]) -> Option<i32> {
    for k in keys {
        if let Some(v) = args.get(*k) {
            if let Some(n) = v.as_i64() {
                return Some(n as i32);
            }
            if let Some(s) = v.as_str() {
                if let Ok(n) = s.parse::<i32>() {
                    return Some(n);
                }
            }
        }
    }
    None
}

fn arg_u64(args: &Value, keys: &[&str]) -> Option<u64> {
    for k in keys {
        if let Some(v) = args.get(*k) {
            if let Some(n) = v.as_u64() {
                return Some(n);
            }
            if let Some(s) = v.as_str() {
                if let Ok(n) = s.parse::<u64>() {
                    return Some(n);
                }
            }
        }
    }
    None
}

fn arg_str_vec(args: &Value, key: &str) -> Vec<String> {
    args.get(key)
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default()
}

fn arg_opt_str_vec(args: &Value, keys: &[&str]) -> Option<Vec<String>> {
    for k in keys {
        if let Some(arr) = args.get(*k).and_then(|v| v.as_array()) {
            let items: Vec<String> = arr
                .iter()
                .filter_map(|item| item.as_str().map(|s| s.to_string()))
                .collect();
            return Some(items);
        }
    }
    None
}

fn arg_u8_vec(args: &Value, keys: &[&str]) -> Vec<u8> {
    for k in keys {
        if let Some(arr) = args.get(*k).and_then(|v| v.as_array()) {
            return arr
                .iter()
                .filter_map(|item| item.as_u64().map(|n| n as u8))
                .collect();
        }
    }
    Vec::new()
}

fn to_json<T: Serialize, E: std::fmt::Display>(res: Result<T, E>) -> Result<Value, String> {
    match res {
        Ok(val) => serde_json::to_value(val).map_err(|e| e.to_string()),
        Err(err) => Err(err.to_string()),
    }
}

async fn dispatch_bridge_command(
    app: AppHandle,
    event_tx: broadcast::Sender<String>,
    dynamic_listeners: Arc<Mutex<HashSet<tauri::EventId>>>,
    cmd: &str,
    args: Value,
) -> Result<Value, String> {
    match cmd {
        // ---- Device & ADB Server ----
        "get_connected_devices" => to_json(crate::adb::device::get_connected_devices(app).await),
        "get_fleet_health" => to_json(crate::adb::device::get_fleet_health(app).await),
        "get_host_local_ip" => to_json(crate::adb::device::get_host_local_ip().await),
        "is_adb_server_running" => Ok(json!(crate::adb::shell::is_adb_server_running(app).await)),
        "get_adb_version" => to_json(crate::adb::shell::get_adb_version(app).await),
        "start_adb_server" => to_json(crate::adb::shell::start_adb_server(app).await),
        "kill_adb_server" => to_json(crate::adb::shell::kill_adb_server(app).await),
        "restart_adb_server" => to_json(crate::adb::shell::restart_adb_server(app).await),
        "get_device_ip" => to_json(crate::adb::network::get_device_ip(app, arg_str(&args, &["device"])?).await),
        "get_tool_version" => to_json(crate::system::get_tool_version(app, arg_str(&args, &["tool"])?).await),

        // ---- Wireless ADB ----
        "adb_connect" => to_json(
            crate::adb::wireless::adb_connect(
                app,
                arg_opt_str(&args, &["ip"]),
                arg_opt_str(&args, &["port"]),
                arg_opt_str(&args, &["target"]),
            )
            .await,
        ),
        "adb_pair" => to_json(
            crate::adb::wireless::adb_pair(
                app,
                arg_opt_str(&args, &["ip"]),
                arg_opt_str(&args, &["port"]),
                arg_opt_str(&args, &["target"]),
                arg_str(&args, &["code"])?,
            )
            .await,
        ),
        "adb_pair_device" => to_json(
            crate::adb::device::adb_pair_device(
                app,
                arg_str(&args, &["ip"])?,
                arg_str(&args, &["port"])?,
                arg_str(&args, &["code"])?,
            )
            .await,
        ),
        "adb_disconnect" => to_json(
            crate::adb::wireless::adb_disconnect(
                app,
                arg_opt_str(&args, &["ip"]),
                arg_opt_str(&args, &["port"]),
                arg_opt_str(&args, &["target", "device"]),
            )
            .await,
        ),
        "adb_disconnect_all" => to_json(crate::adb::wireless::adb_disconnect_all(app).await),

        // ---- Shell & Input ----
        "run_adb_command" => to_json(
            crate::adb::shell::run_adb_command(app, arg_str(&args, &["device"])?, arg_str_vec(&args, "args")).await,
        ),
        "start_adb_command" => {
            // Read every argument before registering listeners, so an invalid call leaves none behind
            let cmd_id = arg_str(&args, &["id"])?;
            let device = arg_str(&args, &["device"])?;
            let command = arg_str(&args, &["command"])?;
            let out_event = format!("cmd-output-{}", cmd_id);
            let close_event = format!("cmd-close-{}", cmd_id);

            let tx_out = event_tx.clone();
            let out_name = out_event.clone();
            let out_listener_id = app.listen_any(&out_event, move |evt| {
                let payload_val: Value = serde_json::from_str(evt.payload())
                    .unwrap_or_else(|_| Value::String(evt.payload().to_string()));
                let envelope = json!({ "event": out_name, "payload": payload_val }).to_string();
                let _ = tx_out.send(envelope);
            });

            let app_unlisten = app.clone();
            let tx_close = event_tx.clone();
            let close_name = close_event.clone();
            let close_listener_slot = Arc::new(Mutex::new(None::<tauri::EventId>));
            let close_slot_cb = close_listener_slot.clone();
            let dyn_cb = dynamic_listeners.clone();
            let close_listener_id = app.listen_any(&close_event, move |evt| {
                let payload_val: Value = serde_json::from_str(evt.payload())
                    .unwrap_or_else(|_| Value::String(evt.payload().to_string()));
                let envelope = json!({ "event": close_name, "payload": payload_val }).to_string();
                let _ = tx_close.send(envelope);
                app_unlisten.unlisten(out_listener_id);
                if let Ok(mut guard) = dyn_cb.lock() {
                    guard.remove(&out_listener_id);
                }
                if let Ok(mut guard) = close_slot_cb.lock() {
                    if let Some(cid) = guard.take() {
                        app_unlisten.unlisten(cid);
                        if let Ok(mut dguard) = dyn_cb.lock() {
                            dguard.remove(&cid);
                        }
                    }
                }
            });
            if let Ok(mut guard) = close_listener_slot.lock() {
                *guard = Some(close_listener_id);
            }
            if let Ok(mut guard) = dynamic_listeners.lock() {
                guard.insert(out_listener_id);
                guard.insert(close_listener_id);
            }

            let state = app.state::<crate::adb::shell::ShellState>();
            let res = crate::adb::shell::start_adb_command(
                app.clone(),
                state,
                cmd_id,
                device,
                command,
            )
            .await;
            if res.is_err() {
                app.unlisten(out_listener_id);
                if let Ok(mut dguard) = dynamic_listeners.lock() {
                    dguard.remove(&out_listener_id);
                }
                if let Ok(mut guard) = close_listener_slot.lock() {
                    if let Some(cid) = guard.take() {
                        app.unlisten(cid);
                        if let Ok(mut dguard) = dynamic_listeners.lock() {
                            dguard.remove(&cid);
                        }
                    }
                }
            }
            to_json(res)
        }
        "stop_adb_command" => {
            let state = app.state::<crate::adb::shell::ShellState>();
            to_json(crate::adb::shell::stop_adb_command(state, arg_str(&args, &["id"])?).await)
        }
        "adb_input_tap" => to_json(
            crate::adb::shell::adb_input_tap(
                app,
                arg_str(&args, &["device"])?,
                arg_i32(&args, &["x"])?,
                arg_i32(&args, &["y"])?,
            )
            .await,
        ),
        "adb_input_swipe" => to_json(
            crate::adb::shell::adb_input_swipe(
                app,
                arg_str(&args, &["device"])?,
                arg_i32(&args, &["x1"])?,
                arg_i32(&args, &["y1"])?,
                arg_i32(&args, &["x2"])?,
                arg_i32(&args, &["y2"])?,
                arg_opt_i32(&args, &["ms"]).unwrap_or(300),
            )
            .await,
        ),
        "adb_input_keyevent" => to_json(
            crate::adb::shell::adb_input_keyevent(
                app,
                arg_str(&args, &["device"])?,
                arg_str(&args, &["keycode"])?,
            )
            .await,
        ),
        "adb_input_text" => to_json(
            crate::adb::shell::adb_input_text(
                app,
                arg_str(&args, &["device"])?,
                arg_str(&args, &["text"])?,
            )
            .await,
        ),
        "adb_settings_put" => to_json(
            crate::adb::shell::adb_settings_put(
                app,
                arg_str(&args, &["device"])?,
                arg_str(&args, &["namespace"])?,
                arg_str(&args, &["key"])?,
                arg_str(&args, &["value"])?,
            )
            .await,
        ),
        "adb_settings_get" => to_json(
            crate::adb::shell::adb_settings_get(
                app,
                arg_str(&args, &["device"])?,
                arg_str(&args, &["namespace"])?,
                arg_str(&args, &["key"])?,
            )
            .await,
        ),
        "get_notifications" => to_json(crate::adb::shell::get_notifications(app, arg_str(&args, &["device"])?).await),
        "get_events" => to_json(crate::adb::shell::get_events(app, arg_str(&args, &["device"])?).await),

        // ---- Inspector, Scrcpy & Media ----
        "get_screenshot" => to_json(
            crate::inspector::get_screenshot(
                app,
                arg_str(&args, &["deviceId", "device_id", "device"])?,
                arg_opt_str(&args, &["webUrl", "web_url"]),
            )
            .await,
        ),
        "get_compressed_screenshot" => to_json(
            crate::inspector::get_compressed_screenshot(
                app,
                arg_str(&args, &["deviceId", "device_id", "device"])?,
                arg_u32(&args, &["maxWidth", "max_width"]),
                arg_u32(&args, &["maxHeight", "max_height"]),
                arg_opt_str(&args, &["webUrl", "web_url"]),
            )
            .await,
        ),
        "get_xml_dump" => to_json(
            crate::inspector::get_xml_dump(
                app,
                arg_str(&args, &["deviceId", "device_id", "device"])?,
                arg_opt_str(&args, &["webUrl", "web_url"]),
            )
            .await,
        ),
        "get_device_screen_size" => to_json(
            crate::inspector::get_device_screen_size(
                app,
                arg_str(&args, &["deviceId", "device_id", "device"])?,
            )
            .await,
        ),
        "open_scrcpy" => to_json(
            crate::adb::scrcpy::open_scrcpy(
                app,
                arg_str(&args, &["device"])?,
                arg_opt_str(&args, &["args"]),
            )
            .await,
        ),
        "save_screenshot" => to_json(
            crate::adb::media::save_screenshot(
                app,
                arg_str(&args, &["device"])?,
                arg_str(&args, &["path"])?,
            )
            .await,
        ),
        "start_screen_recording" => to_json(
            crate::adb::media::start_screen_recording(app, arg_str(&args, &["device"])?).await,
        ),
        "stop_screen_recording" => to_json(
            crate::adb::media::stop_screen_recording(
                app,
                arg_str(&args, &["device"])?,
                arg_str(&args, &["localPath", "local_path"])?,
            )
            .await,
        ),

        // ---- Packages / Apps ----
        "get_installed_packages" => to_json(
            crate::adb::packages::get_installed_packages(app, arg_str(&args, &["device"])?).await,
        ),
        "uninstall_package" => to_json(
            crate::adb::packages::uninstall_package(app, arg_str(&args, &["device"])?, arg_str(&args, &["package"])?).await,
        ),
        "enable_package" => to_json(
            crate::adb::packages::enable_package(app, arg_str(&args, &["device"])?, arg_str(&args, &["package"])?).await,
        ),
        "disable_package" => to_json(
            crate::adb::packages::disable_package(app, arg_str(&args, &["device"])?, arg_str(&args, &["package"])?).await,
        ),
        "clear_package" => to_json(
            crate::adb::packages::clear_package(app, arg_str(&args, &["device"])?, arg_str(&args, &["package"])?).await,
        ),
        "launch_package" => to_json(
            crate::adb::packages::launch_package(app, arg_str(&args, &["device"])?, arg_str(&args, &["package"])?).await,
        ),
        "force_stop_package" => to_json(
            crate::adb::packages::force_stop_package(app, arg_str(&args, &["device"])?, arg_str(&args, &["package"])?).await,
        ),
        "get_focused_package" => to_json(
            crate::adb::packages::get_focused_package(app, arg_str(&args, &["device"])?).await,
        ),
        "set_stay_on" => to_json(
            crate::adb::packages::set_stay_on(app, arg_str(&args, &["device"])?, arg_bool(&args, &["enabled"])?).await,
        ),
        "get_app_version" => to_json(
            crate::adb::packages::get_app_version(app, arg_str(&args, &["device"])?, arg_str(&args, &["package"])?).await,
        ),
        "pull_apk" => to_json(
            crate::adb::packages::pull_apk(
                app,
                arg_str(&args, &["device"])?,
                arg_str(&args, &["path"])?,
                arg_str(&args, &["destination"])?,
            )
            .await,
        ),

        // ---- Hardware ----
        "adb_hardware_battery_set" => to_json(
            crate::adb::hardware::adb_hardware_battery_set(app, arg_str(&args, &["device"])?, arg_i32(&args, &["level"])?).await,
        ),
        "adb_hardware_battery_reset" => to_json(
            crate::adb::hardware::adb_hardware_battery_reset(app, arg_str(&args, &["device"])?).await,
        ),
        "adb_hardware_battery_unplug" => to_json(
            crate::adb::hardware::adb_hardware_battery_unplug(app, arg_str(&args, &["device"])?).await,
        ),
        "adb_hardware_network_wifi" => to_json(
            crate::adb::hardware::adb_hardware_network_wifi(app, arg_str(&args, &["device"])?, arg_bool(&args, &["enable"])?).await,
        ),
        "adb_hardware_network_data" => to_json(
            crate::adb::hardware::adb_hardware_network_data(app, arg_str(&args, &["device"])?, arg_bool(&args, &["enable"])?).await,
        ),
        "adb_hardware_airplane_mode" => to_json(
            crate::adb::hardware::adb_hardware_airplane_mode(app, arg_str(&args, &["device"])?, arg_bool(&args, &["enable"])?).await,
        ),
        "adb_hardware_send_broadcast" => to_json(
            crate::adb::hardware::adb_hardware_send_broadcast(
                app,
                arg_str(&args, &["device"])?,
                arg_str(&args, &["action"])?,
                arg_str_vec(&args, "extras"),
            )
            .await,
        ),
        "adb_hardware_dnd" => to_json(
            crate::adb::hardware::adb_hardware_dnd(app, arg_str(&args, &["device"])?, arg_bool(&args, &["enable"])?).await,
        ),
        "adb_hardware_dark_mode" => to_json(
            crate::adb::hardware::adb_hardware_dark_mode(app, arg_str(&args, &["device"])?, arg_bool(&args, &["enable"])?).await,
        ),
        "adb_hardware_screen_rotation" => to_json(
            crate::adb::hardware::adb_hardware_screen_rotation(
                app,
                arg_str(&args, &["device"])?,
                arg_bool(&args, &["autoRotate", "auto_rotate"])?,
                arg_i32(&args, &["rotation"])?,
            )
            .await,
        ),
        "adb_hardware_keep_awake" => to_json(
            crate::adb::hardware::adb_hardware_keep_awake(app, arg_str(&args, &["device"])?, arg_bool(&args, &["enable"])?).await,
        ),
        "adb_hardware_volume_mute" => to_json(
            crate::adb::hardware::adb_hardware_volume_mute(app, arg_str(&args, &["device"])?, arg_bool(&args, &["mute"])?).await,
        ),
        "adb_hardware_deep_link" => to_json(
            crate::adb::hardware::adb_hardware_deep_link(
                app,
                arg_str(&args, &["device"])?,
                arg_str(&args, &["uri"])?,
                arg_str(&args, &["package"])?,
            )
            .await,
        ),
        "adb_hardware_permission" => to_json(
            crate::adb::hardware::adb_hardware_permission(
                app,
                arg_str(&args, &["device"])?,
                arg_str(&args, &["package"])?,
                arg_str(&args, &["permission"])?,
                arg_bool(&args, &["grant"])?,
            )
            .await,
        ),
        "adb_hardware_locale" => to_json(
            crate::adb::hardware::adb_hardware_locale(app, arg_str(&args, &["device"])?, arg_str(&args, &["locale"])?).await,
        ),

        // ---- Logcat, Dmesg & Performance ----
        "start_logcat" => {
            let state = app.state::<crate::adb::logcat::LogcatState>();
            to_json(crate::adb::logcat::start_logcat(
                app.clone(),
                state,
                arg_str(&args, &["device"])?,
                arg_opt_str(&args, &["sessionId", "session_id"]).unwrap_or_else(|| "default".into()),
                arg_opt_str(&args, &["filter"]),
                arg_opt_str(&args, &["level"]),
                arg_opt_str(&args, &["outputFile", "output_file"]),
                arg_opt_str(&args, &["extraTags", "extra_tags"]),
            ))
        }
        "stop_logcat" => {
            let state = app.state::<crate::adb::logcat::LogcatState>();
            to_json(crate::adb::logcat::stop_logcat(
                state,
                arg_str(&args, &["device"])?,
                arg_opt_str(&args, &["sessionId", "session_id"]).unwrap_or_else(|| "default".into()),
            ))
        }
        "is_logcat_active" => {
            let state = app.state::<crate::adb::logcat::LogcatState>();
            to_json(crate::adb::logcat::is_logcat_active(
                state,
                arg_str(&args, &["device"])?,
                arg_opt_str(&args, &["sessionId", "session_id"]).unwrap_or_else(|| "default".into()),
            ))
        }
        "fetch_logcat_buffer" => {
            let state = app.state::<crate::adb::logcat::LogcatState>();
            to_json(crate::adb::logcat::fetch_logcat_buffer(
                state,
                arg_str(&args, &["device"])?,
                arg_opt_str(&args, &["sessionId", "session_id"]).unwrap_or_else(|| "default".into()),
                arg_opt_i32(&args, &["offset"]).unwrap_or(0).max(0) as usize,
            ))
        }
        "get_logcat_details" => {
            let state = app.state::<crate::adb::logcat::LogcatState>();
            to_json(crate::adb::logcat::get_logcat_details(
                state,
                arg_str(&args, &["device"])?,
                arg_opt_str(&args, &["sessionId", "session_id"]).unwrap_or_else(|| "default".into()),
            ))
        }
        "start_dmesg" => {
            let state = app.state::<crate::adb::dmesg::DmesgState>();
            to_json(crate::adb::dmesg::start_dmesg(
                app.clone(),
                state,
                arg_str(&args, &["device"])?,
                arg_opt_str(&args, &["outputFile", "output_file"]),
            ))
        }
        "stop_dmesg" => {
            let state = app.state::<crate::adb::dmesg::DmesgState>();
            to_json(crate::adb::dmesg::stop_dmesg(state, arg_str(&args, &["device"])?))
        }
        "is_dmesg_active" => {
            let state = app.state::<crate::adb::dmesg::DmesgState>();
            to_json(crate::adb::dmesg::is_dmesg_active(state, arg_str(&args, &["device"])?))
        }
        "fetch_dmesg_buffer" => {
            let state = app.state::<crate::adb::dmesg::DmesgState>();
            to_json(crate::adb::dmesg::fetch_dmesg_buffer(
                state,
                arg_str(&args, &["device"])?,
                arg_opt_i32(&args, &["offset"]).unwrap_or(0).max(0) as usize,
            ))
        }
        "get_dmesg_details" => {
            let state = app.state::<crate::adb::dmesg::DmesgState>();
            to_json(crate::adb::dmesg::get_dmesg_details(state, arg_str(&args, &["device"])?))
        }
        "get_device_stats" => to_json(
            crate::adb::stats::get_device_stats(
                app,
                arg_str(&args, &["device"])?,
                arg_opt_str(&args, &["package"]),
            )
            .await,
        ),
        "start_performance_stream" => {
            let state = app.state::<crate::adb::stats::PerformanceState>();
            to_json(
                crate::adb::stats::start_performance_stream(
                    app.clone(),
                    state,
                    arg_str(&args, &["device"])?,
                    arg_opt_str(&args, &["package"]),
                    arg_u32(&args, &["intervalMs", "interval_ms"]).unwrap_or(3000) as u64,
                )
                .await,
            )
        }
        "stop_performance_stream" => {
            let state = app.state::<crate::adb::stats::PerformanceState>();
            to_json(crate::adb::stats::stop_performance_stream(state, arg_str(&args, &["device"])?).await)
        }
        "reset_battery_stats" => to_json(
            crate::adb::stats::reset_battery_stats(app, arg_str(&args, &["device"])?).await,
        ),
        "get_battery_audit" => to_json(
            crate::adb::stats::get_battery_audit(app, arg_str(&args, &["device"])?).await,
        ),

        // ---- Companion Gateway ----
        "check_companion_installed" => to_json(
            crate::companion::check_companion_installed(app, arg_str(&args, &["device"])?).await,
        ),
        "start_companion_forward" => to_json(
            crate::companion::start_companion_forward(
                app,
                arg_str(&args, &["device"])?,
                arg_u32(&args, &["localPort", "local_port"]).map(|p| p as u16),
                arg_u32(&args, &["remotePort", "remote_port"]).map(|p| p as u16),
            )
            .await,
        ),
        "stop_companion_forward" => to_json(
            crate::companion::stop_companion_forward(
                app,
                arg_str(&args, &["device"])?,
                arg_u32(&args, &["localPort", "local_port"]).map(|p| p as u16),
            )
            .await,
        ),
        "start_companion_server" => to_json(
            crate::companion::start_companion_server(
                app,
                arg_str(&args, &["device"])?,
                arg_u32(&args, &["timeoutSeconds", "timeout_seconds"]),
            )
            .await,
        ),
        "stop_companion_server" => to_json(
            crate::companion::stop_companion_server(app, arg_str(&args, &["device"])?).await,
        ),
        "launch_companion_app" => to_json(
            crate::companion::launch_companion_app(app, arg_str(&args, &["device"])?).await,
        ),
        "enable_companion_accessibility" => to_json(
            crate::companion::enable_companion_accessibility(app, arg_str(&args, &["device"])?).await,
        ),
        "grant_companion_permissions" => to_json(
            crate::companion::grant_companion_permissions(app, arg_str(&args, &["device"])?).await,
        ),
        "fetch_companion_info" => to_json(
            crate::companion::fetch_companion_info(app, None, arg_opt_str(&args, &["device"])).await,
        ),
        "fetch_companion_ui_tree" => to_json(
            crate::companion::fetch_companion_ui_tree(app, None, arg_opt_str(&args, &["device"])).await,
        ),
        "fetch_companion_events" => to_json(
            crate::companion::fetch_companion_events(app, None, arg_opt_str(&args, &["device"])).await,
        ),
        "fetch_companion_pending_snippet" => to_json(
            crate::companion::fetch_companion_pending_snippet(app, None, arg_opt_str(&args, &["device"])).await,
        ),
        "fetch_companion_screenshot" => to_json(
            crate::companion::fetch_companion_screenshot(app, None, arg_opt_str(&args, &["device"])).await,
        ),
        "fetch_companion_fast_screenshot" => to_json(
            crate::companion::fetch_companion_fast_screenshot(app, None, arg_opt_str(&args, &["device"])).await,
        ),
        "run_companion_standalone_checkup" => to_json(
            crate::companion::run_companion_standalone_checkup(app, None, arg_opt_str(&args, &["device"])).await,
        ),
        "generate_companion_pdf_report" => to_json(
            crate::companion::generate_companion_pdf_report(app, None, arg_opt_str(&args, &["device"])).await,
        ),
        "trigger_companion_action" => to_json(
            crate::companion::trigger_companion_action(
                app,
                None,
                arg_str(&args, &["endpoint"])?,
                arg_opt_str(&args, &["payload"]),
                arg_opt_str(&args, &["method"]),
                arg_opt_str(&args, &["device"]),
            )
            .await,
        ),
        "perform_companion_node_action" => to_json(
            crate::companion::perform_companion_node_action(
                app,
                None,
                arg_opt_str(&args, &["resourceId", "resource_id"]),
                arg_opt_str(&args, &["text"]),
                arg_opt_str(&args, &["contentDescription", "content_description"]),
                arg_str(&args, &["action"])?,
                arg_opt_str(&args, &["value"]),
                arg_opt_str(&args, &["device"]),
            )
            .await,
        ),
        "get_host_metadata" => to_json(crate::companion::get_host_metadata().await),

        // ---- Appium & History & Reports ----
        "get_appium_status" => {
            let state = app.state::<crate::appium::AppiumState>();
            to_json(
                crate::appium::get_appium_status(
                    state,
                    arg_opt_str(&args, &["host"]),
                    arg_u32(&args, &["port"]),
                    arg_opt_str(&args, &["basePath", "base_path"]),
                    args.get("is_test_running").and_then(|v| v.as_bool()),
                )
                .await,
            )
        }
        "start_appium_server" => {
            let state = app.state::<crate::appium::AppiumState>();
            to_json(
                crate::appium::start_appium_server(
                    state,
                    arg_opt_str(&args, &["host"]).unwrap_or_else(|| "127.0.0.1".into()),
                    arg_u32(&args, &["port"]).unwrap_or(4723),
                    arg_opt_str(&args, &["basePath", "base_path"]).unwrap_or_else(|| "/".into()),
                    arg_opt_str(&args, &["args"]).unwrap_or_default(),
                    app.clone(),
                )
                .await,
            )
        }
        "stop_appium_server" => {
            let state = app.state::<crate::appium::AppiumState>();
            to_json(
                crate::appium::stop_appium_server(
                    state,
                    arg_opt_str(&args, &["host"]),
                    arg_u32(&args, &["port"]),
                )
                .await,
            )
        }
        "get_test_history" => to_json(
            crate::logs::get_test_history(
                arg_opt_str(&args, &["customPath", "custom_path"]),
                args.get("refresh").and_then(|v| v.as_bool()),
            )
            .await,
        ),
        "list_app_reports" => to_json(crate::files::list_app_reports()),
        "get_reports_dir" => to_json(crate::files::get_reports_dir()),
        "stop_test" => {
            let state = app.state::<crate::runner::TestState>();
            to_json(crate::runner::stop_test(state, arg_str(&args, &["runId", "run_id"])?).await)
        }

        // ---- Test Runners ----
        "run_robot_test" => {
            let state = app.state::<crate::runner::TestState>();
            to_json(
                crate::runner::run_robot_test(
                    app.clone(),
                    state,
                    arg_str(&args, &["runId", "run_id"])?,
                    arg_opt_str(&args, &["testPath", "test_path"]),
                    arg_str(&args, &["outputDir", "output_dir"])?,
                    arg_opt_str(&args, &["logsPath", "logs_path"]),
                    arg_opt_str(&args, &["device"]),
                    arg_opt_str(&args, &["deviceModel", "device_model"]),
                    arg_opt_str(&args, &["androidVersion", "android_version"]),
                    arg_opt_str(&args, &["workingDir", "working_dir"]),
                    arg_opt_str_vec(&args, &["selectedTests", "selected_tests"]),
                    arg_opt_str(&args, &["argumentsFile", "arguments_file"]),
                    arg_opt_bool(&args, &["timestampOutputs", "timestamp_outputs"]),
                    arg_opt_str(&args, &["rerunFailedFrom", "rerun_failed_from"]),
                )
                .await,
            )
        }
        "run_maestro_test" => {
            let state = app.state::<crate::runner::TestState>();
            to_json(
                crate::runner::run_maestro_test(
                    app.clone(),
                    state,
                    arg_str(&args, &["runId", "run_id"])?,
                    arg_str(&args, &["testPath", "test_path"])?,
                    arg_str(&args, &["outputDir", "output_dir"])?,
                    arg_opt_str(&args, &["device"]),
                    arg_opt_str(&args, &["maestroArgs", "maestro_args"]),
                    arg_opt_str(&args, &["workingDir", "working_dir"]),
                    arg_opt_str(&args, &["logsPath", "logs_path"]),
                    arg_opt_bool(&args, &["timestampOutputs", "timestamp_outputs"]),
                )
                .await,
            )
        }
        "run_appium_test" => {
            let state = app.state::<crate::runner::TestState>();
            to_json(
                crate::runner::run_appium_test(
                    app.clone(),
                    state,
                    arg_str(&args, &["runId", "run_id"])?,
                    arg_str(&args, &["projectPath", "project_path"])?,
                    arg_str(&args, &["outputDir", "output_dir"])?,
                    arg_opt_str(&args, &["logsPath", "logs_path"]),
                    arg_opt_str(&args, &["appiumJavaArgs", "appium_java_args"]),
                )
                .await,
            )
        }
        "run_cypress_test" => {
            let state = app.state::<crate::runner::TestState>();
            to_json(
                crate::runner::run_cypress_test(
                    app.clone(),
                    state,
                    arg_str(&args, &["runId", "run_id"])?,
                    arg_str(&args, &["testPath", "test_path"])?,
                    arg_str(&args, &["outputDir", "output_dir"])?,
                    arg_opt_str(&args, &["logsPath", "logs_path"]),
                    arg_opt_str(&args, &["browser"]),
                    arg_opt_str(&args, &["cypressArgs", "cypress_args"]),
                    arg_opt_str(&args, &["workingDir", "working_dir"]),
                )
                .await,
            )
        }
        "run_selenium_test" => {
            let state = app.state::<crate::runner::TestState>();
            to_json(
                crate::runner::run_selenium_test(
                    app.clone(),
                    state,
                    arg_str(&args, &["runId", "run_id"])?,
                    arg_str(&args, &["testPath", "test_path"])?,
                    arg_str(&args, &["outputDir", "output_dir"])?,
                    arg_opt_str(&args, &["logsPath", "logs_path"]),
                    arg_opt_str(&args, &["browser"]),
                    arg_opt_str(&args, &["seleniumArgs", "selenium_args"]),
                    arg_opt_str(&args, &["workingDir", "working_dir"]),
                )
                .await,
            )
        }
        "compile_and_send_rrt" => {
            let state = app.state::<crate::runner::TestState>();
            to_json(
                crate::runner::compile_and_send_rrt(
                    app.clone(),
                    state,
                    arg_str(&args, &["runId", "run_id"])?,
                    arg_opt_str(&args, &["testPath", "test_path"]),
                    arg_str(&args, &["outputDir", "output_dir"])?,
                    arg_opt_str(&args, &["logsPath", "logs_path"]),
                    arg_opt_str(&args, &["device"]),
                    arg_opt_str(&args, &["deviceModel", "device_model"]),
                    arg_opt_str(&args, &["androidVersion", "android_version"]),
                    arg_opt_str(&args, &["workingDir", "working_dir"]),
                    arg_opt_str_vec(&args, &["selectedTests", "selected_tests"]),
                    arg_opt_str(&args, &["argumentsFile", "arguments_file"]),
                    arg_opt_bool(&args, &["timestampOutputs", "timestamp_outputs"]),
                )
                .await,
            )
        }
        "get_robot_test_cases" => to_json(
            crate::runner::get_robot_test_cases(arg_str(&args, &["path"])?).await,
        ),

        // ---- XML Parser & Execution History ----
        "parse_robot_xml" => to_json(
            crate::xml_parser::parse_robot_xml(app, arg_str(&args, &["xmlPath", "xml_path"])?).await,
        ),
        "get_node_children" => to_json(
            crate::xml_parser::get_node_children(
                arg_str(&args, &["dbPath", "db_path"])?,
                arg_str(&args, &["parentId", "parent_id"])?,
            )
            .await,
        ),
        "get_execution_failures" => to_json(
            crate::xml_parser::get_execution_failures(arg_str(&args, &["dbPath", "db_path"])?).await,
        ),
        "save_node_ai_analysis" => to_json(
            crate::xml_parser::save_node_ai_analysis(
                arg_str(&args, &["dbPath", "db_path"])?,
                arg_str(&args, &["nodeId", "node_id"])?,
                arg_str(&args, &["analysis"])?,
            )
            .await,
        ),
        "get_node_ai_analysis" => to_json(
            crate::xml_parser::get_node_ai_analysis(
                arg_str(&args, &["dbPath", "db_path"])?,
                arg_str(&args, &["nodeId", "node_id"])?,
            )
            .await,
        ),
        "save_test_summary" => to_json(
            crate::logs::save_test_summary(
                arg_str(&args, &["xmlPath", "xml_path"])?,
                arg_str(&args, &["summary"])?,
                arg_opt_str(&args, &["customPath", "custom_path"]),
            )
            .await,
        ),
        "open_log_folder" => to_json(crate::logs::open_log_folder(arg_str(&args, &["path"])?)),
        "open_path" => to_json(crate::logs::open_path(arg_str(&args, &["path"])?)),

        // ---- Spec Runner ----
        "find_spec_directories" => to_json(
            crate::spec_runner::find_spec_directories(
                arg_str(&args, &["rootPath", "root_path"])?,
                arg_opt_str(&args, &["baseSpecsDir", "base_specs_dir"]),
            )
            .await,
        ),
        "read_spec_file" => to_json(
            crate::spec_runner::read_spec_file(arg_str(&args, &["filePath", "file_path"])?).await,
        ),
        "write_spec_file" => to_json(
            crate::spec_runner::write_spec_file(
                arg_str(&args, &["filePath", "file_path"])?,
                arg_str(&args, &["content"])?,
            )
            .await,
        ),
        "save_spec_evidence_screenshot" => to_json(
            crate::spec_runner::save_spec_evidence_screenshot(
                arg_str(&args, &["targetDir", "target_dir"])?,
                arg_str(&args, &["filename"])?,
                arg_str(&args, &["base64Data", "base64_data"])?,
            )
            .await,
        ),

        // ---- Filesystem, Images & App Reports ----
        "list_directory" => to_json(crate::files::list_directory(arg_opt_str(&args, &["path"]))),
        "list_directory_recursive" => to_json(crate::files::list_directory_recursive(arg_str(&args, &["path"])?)),
        "save_file" => to_json(crate::files::save_file(
            arg_str(&args, &["path"])?,
            arg_str(&args, &["content"])?,
            arg_opt_bool(&args, &["append"]).unwrap_or(false),
        )),
        "read_file" => to_json(crate::files::read_file(arg_str(&args, &["path"])?)),
        "read_file_tail" => to_json(crate::files::read_file_tail(
            arg_str(&args, &["path"])?,
            arg_u64(&args, &["maxBytes", "max_bytes"]).unwrap_or(65536),
        )),
        "read_image_base64" => to_json(crate::files::read_image_base64(arg_str(&args, &["path"])?)),
        "read_compressed_image_base64" => to_json(crate::files::read_compressed_image_base64(
            arg_str(&args, &["path"])?,
            arg_u32(&args, &["maxWidth", "max_width"]),
            arg_u32(&args, &["maxHeight", "max_height"]),
        )),
        "save_image" => to_json(crate::files::save_image(
            arg_str(&args, &["path"])?,
            arg_u8_vec(&args, &["content"]),
        )),
        "resolve_test_path" => to_json(crate::files::resolve_test_path(
            arg_str(&args, &["root"])?,
            arg_str(&args, &["name"])?,
        )),
        "fs_exists" => Ok(json!(crate::files::fs_exists(arg_str(&args, &["path"])?))),
        "fs_mkdir" => to_json(crate::files::fs_mkdir(arg_str(&args, &["path"])?)),
        "fs_write_text_file" => to_json(crate::files::fs_write_text_file(
            arg_str(&args, &["path"])?,
            arg_str(&args, &["content"])?,
        )),
        "fs_read_text_file" => to_json(crate::files::fs_read_text_file(arg_str(&args, &["path"])?)),
        "fs_remove_file" => to_json(crate::files::fs_remove_file(arg_str(&args, &["path"])?)),
        "fs_read_dir_names" => to_json(crate::files::fs_read_dir_names(arg_str(&args, &["path"])?)),
        "save_app_report" => to_json(crate::files::save_app_report(
            arg_str(&args, &["filename"])?,
            arg_str(&args, &["content"])?,
        )),
        "delete_app_report" => to_json(crate::files::delete_app_report(arg_str(&args, &["path"])?)),
        "get_folder_size" => to_json(crate::system::get_folder_size(arg_str(&args, &["path"])?).await),

        // ---- Git ----
        "get_git_status" => to_json(
            crate::git::get_git_status(arg_str(&args, &["repoPath", "repo_path"])?).await,
        ),
        "git_stage_file" => to_json(
            crate::git::git_stage_file(
                arg_str(&args, &["repoPath", "repo_path"])?,
                arg_str(&args, &["filePath", "file_path"])?,
            )
            .await,
        ),
        "git_unstage_file" => to_json(
            crate::git::git_unstage_file(
                arg_str(&args, &["repoPath", "repo_path"])?,
                arg_str(&args, &["filePath", "file_path"])?,
            )
            .await,
        ),
        "git_commit" => to_json(
            crate::git::git_commit(
                arg_str(&args, &["repoPath", "repo_path"])?,
                arg_str(&args, &["message"])?,
            )
            .await,
        ),
        "git_push" => to_json(
            crate::git::git_push(arg_str(&args, &["repoPath", "repo_path"])?).await,
        ),
        "git_fetch" => to_json(
            crate::git::git_fetch(arg_str(&args, &["repoPath", "repo_path"])?).await,
        ),
        "git_pull" => to_json(
            crate::git::git_pull(arg_str(&args, &["repoPath", "repo_path"])?).await,
        ),

        // ---- Environment Setup, Appium Terminals & Ngrok ----
        "check_environment" => to_json(
            crate::env_setup::check_environment(arg_str(&args, &["projectPath", "project_path"])?).await,
        ),
        "create_venv" => to_json(
            crate::env_setup::create_venv(app, arg_str(&args, &["projectPath", "project_path"])?).await,
        ),
        "install_requirements" => to_json(
            crate::env_setup::install_requirements(
                app,
                arg_str(&args, &["projectPath", "project_path"])?,
                arg_str(&args, &["requirementsFile", "requirements_file"])?,
            )
            .await,
        ),
        "open_appium_log_terminal" => to_json(crate::appium::open_appium_log_terminal(app)),
        "start_appium_in_terminal" => to_json(crate::appium::start_appium_in_terminal(
            arg_opt_str(&args, &["host"]).unwrap_or_else(|| "127.0.0.1".into()),
            arg_u32(&args, &["port"]).unwrap_or(4723),
            arg_opt_str(&args, &["basePath", "base_path"]).unwrap_or_else(|| "/".into()),
            arg_opt_str(&args, &["args"]).unwrap_or_default(),
        )),
        "start_ngrok" => {
            let state = app.state::<crate::ngrok::NgrokState>();
            to_json(
                crate::ngrok::start_ngrok(
                    state,
                    arg_u32(&args, &["port"]).unwrap_or(4723) as u16,
                    arg_opt_str(&args, &["token"]),
                )
                .await,
            )
        }
        "stop_ngrok" => {
            let state = app.state::<crate::ngrok::NgrokState>();
            to_json(crate::ngrok::stop_ngrok(state).await)
        }

        // ---- Remaining Companion, Stats, Logcat & Package Commands ----
        "companion_http_request" => to_json(
            crate::companion::companion_http_request(
                app,
                arg_str(&args, &["device"])?,
                arg_str(&args, &["method"])?,
                arg_str(&args, &["endpoint"])?,
                arg_opt_str(&args, &["body"]),
            )
            .await,
        ),
        "fetch_companion_artifacts" => to_json(
            crate::companion::fetch_companion_artifacts(
                app,
                arg_u32(&args, &["port"]).map(|p| p as u16),
                arg_opt_str(&args, &["device"]),
            )
            .await,
        ),
        "fetch_companion_fleet_peers" => to_json(
            crate::companion::fetch_companion_fleet_peers(
                app,
                arg_u32(&args, &["port"]).map(|p| p as u16),
                arg_opt_str(&args, &["device"]),
            )
            .await,
        ),
        "push_companion_payload" => to_json(
            crate::companion::push_companion_payload(
                app,
                arg_u32(&args, &["port"]).map(|p| p as u16),
                arg_str(&args, &["payload"])?,
                arg_opt_str(&args, &["device"]),
            )
            .await,
        ),
        "get_companion_frame_delta" => to_json(
            crate::adb::stats::get_companion_frame_delta(app, arg_str(&args, &["device"])?).await,
        ),
        "check_ui_change" => to_json(
            crate::adb::logcat::check_ui_change(
                app,
                arg_str(&args, &["device"])?,
                arg_str(&args, &["lastFocus", "last_focus"])?,
            )
            .await,
        ),
        "start_process_monitor_stream" => {
            let state = app.state::<crate::adb::stats::PerformanceState>();
            to_json(
                crate::adb::stats::start_process_monitor_stream(
                    app.clone(),
                    state,
                    arg_str(&args, &["device"])?,
                    arg_u64(&args, &["intervalMs", "interval_ms"]).unwrap_or(3000),
                )
                .await,
            )
        }
        "stop_process_monitor_stream" => {
            let state = app.state::<crate::adb::stats::PerformanceState>();
            to_json(
                crate::adb::stats::stop_process_monitor_stream(state, arg_str(&args, &["device"])?).await,
            )
        }
        "get_app_icon" => to_json(
            crate::adb::packages::get_app_icon(
                app,
                arg_str(&args, &["device"])?,
                arg_str(&args, &["package"])?,
            )
            .await,
        ),
        "install_package" => to_json(
            crate::adb::packages::install_package(
                app,
                arg_str(&args, &["device"])?,
                arg_str(&args, &["path"])?,
                arg_opt_bool(&args, &["reinstall"]),
                arg_opt_bool(&args, &["downgrade"]),
                arg_opt_bool(&args, &["grantPermissions", "grant_permissions"]),
                arg_opt_bool(&args, &["allowTest", "allow_test"]),
                arg_opt_bool(&args, &["installSdcard", "install_sdcard"]),
            )
            .await,
        ),

        // ---- Web Inspector & Recording ----
        "send_web_input" => to_json(
            crate::inspector::send_web_input(
                app,
                arg_str(&args, &["actionType", "action_type"])?,
                arg_i32(&args, &["x"])?,
                arg_i32(&args, &["y"])?,
                arg_opt_i32(&args, &["endX", "end_x"]),
                arg_opt_i32(&args, &["endY", "end_y"]),
                arg_opt_str(&args, &["webUrl", "web_url"]),
            )
            .await,
        ),
        "save_web_screenshot" => to_json(
            crate::inspector::save_web_screenshot(
                app,
                arg_str(&args, &["deviceId", "device_id", "device"])?,
                arg_str(&args, &["path"])?,
            )
            .await,
        ),
        "start_web_recording" => to_json(crate::inspector::start_web_recording(app).await),
        "stop_web_recording" => to_json(
            crate::inspector::stop_web_recording(arg_str(&args, &["outputPath", "output_path"])?).await,
        ),

        // ---- AI Context, Local CLIs, Telemetry & System ----
        "get_ai_context" => {
            let ctx_val = args
                .get("contextType")
                .or_else(|| args.get("context_type"))
                .cloned()
                .ok_or_else(|| "Missing contextType parameter".to_string())?;
            let context_type: crate::ai_context::AiContextType =
                serde_json::from_value(ctx_val).map_err(|e| format!("Invalid contextType: {}", e))?;
            let params_val = args.get("params").cloned().unwrap_or_else(|| json!({}));
            let params: crate::ai_context::AiContextParams =
                serde_json::from_value(params_val).map_err(|e| format!("Invalid params: {}", e))?;
            to_json(crate::ai_context::get_ai_context(app, context_type, params).await)
        }
        "call_claude_code_cli" => to_json(
            crate::ai::call_claude_code_cli(
                arg_str(&args, &["prompt"])?,
                arg_str(&args, &["projectRoot", "project_root"])?,
                arg_opt_str(&args, &["token"]),
                arg_opt_str(&args, &["imageBase64", "image_base_64"]),
                arg_opt_str_vec(&args, &["allowedTools", "allowed_tools"]),
                arg_opt_str(&args, &["jsonSchema", "json_schema"]),
                arg_opt_str(&args, &["resumeSessionId", "resume_session_id"]),
            )
            .await,
        ),
        "call_antigravity_cli" => to_json(
            crate::ai::call_antigravity_cli(
                arg_str(&args, &["prompt"])?,
                arg_str(&args, &["projectRoot", "project_root"])?,
                arg_opt_str(&args, &["apiKey", "api_key"]),
                arg_opt_str(&args, &["systemInstruction", "system_instruction"]),
                arg_opt_str(&args, &["imageBase64", "image_base_64"]),
                arg_opt_str(&args, &["jsonSchema", "json_schema"]),
                arg_opt_str(&args, &["resumeSessionId", "resume_session_id"]),
            )
            .await,
        ),
        "dispatch_telemetry_event" => {
            let headers: Option<HashMap<String, String>> = args
                .get("headers")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            let payload = args.get("payload").cloned().unwrap_or(Value::Null);
            to_json(
                crate::telemetry_dispatcher::dispatch_telemetry_event(
                    arg_str(&args, &["endpointUrl", "endpoint_url"])?,
                    headers,
                    payload,
                )
                .await,
            )
        }
        "sync_workspace_permissions" => to_json(
            crate::system::sync_workspace_permissions(
                arg_opt_str_vec(&args, &["paths", "_paths"]).unwrap_or_default(),
            )
            .await,
        ),
        "toggle_wakelock" => {
            let state = app.state::<crate::system::WakelockState>();
            to_json(crate::system::toggle_wakelock(
                state,
                arg_bool(&args, &["enabled"])?,
            ))
        }
        "enable_keep_awake" => {
            let state = app.state::<crate::system::WakelockState>();
            to_json(crate::system::toggle_wakelock(state, true))
        }
        "disable_keep_awake" => {
            let state = app.state::<crate::system::WakelockState>();
            to_json(crate::system::toggle_wakelock(state, false))
        }
        "greet" => Ok(json!(format!(
            "Hello, {}! You've been greeted from Rust!",
            arg_str(&args, &["name"])?
        ))),

        _ => Err(format!("Bridge command '{}' is not mapped yet.", cmd)),
    }
}

async fn handle_client(
    mut stream: TcpStream,
    app: AppHandle,
    token: String,
    event_tx: broadcast::Sender<String>,
    dynamic_listeners: Arc<Mutex<HashSet<tauri::EventId>>>,
    files: Arc<BridgeFiles>,
) {
    let head = match tokio::time::timeout(HEAD_READ_TIMEOUT, read_request_head(&mut stream)).await {
        Ok(Ok(head)) => head,
        Ok(Err(e)) => {
            write_error(&mut stream, "400 Bad Request", None, &e).await;
            return;
        }
        Err(_) => {
            write_error(&mut stream, "408 Request Timeout", None, "Timed out waiting for HTTP headers").await;
            return;
        }
    };

    let origin = head.headers.get("origin").map(|s| s.as_str());
    let method = head.method.as_str();
    let path = head.target.split('?').next().unwrap_or(&head.target);

    if method == "OPTIONS" {
        write_http_response(&mut stream, "204 No Content", "text/plain", origin, b"").await;
        return;
    }

    if path == "/health" && method == "GET" {
        let payload = json!({
            "status": "ok",
            "version": env!("CARGO_PKG_VERSION"),
            "mode": "bridge",
            "capabilities": CAPABILITIES
        })
        .to_string();
        write_http_response(&mut stream, "200 OK", "application/json", origin, payload.as_bytes()).await;
        return;
    }

    if !check_auth(&head.headers, &head.target, &token) {
        write_error(&mut stream, "401 Unauthorized", origin, "Unauthorized: invalid or missing bridge token").await;
        return;
    }

    if path == "/api/events" && method == "GET" {
        let sse_header = format!(
            "HTTP/1.1 200 OK\r\n\
             Content-Type: text/event-stream\r\n\
             Cache-Control: no-cache\r\n\
             Connection: keep-alive\r\n\
             {}\r\n\
             : connected\n\n",
            cors_headers(origin)
        );
        if stream.write_all(sse_header.as_bytes()).await.is_err() {
            return;
        }
        let mut rx = event_tx.subscribe();
        loop {
            match tokio::time::timeout(std::time::Duration::from_secs(20), rx.recv()).await {
                Ok(Ok(msg)) => {
                    let frame = format!("data: {}\n\n", msg);
                    if stream.write_all(frame.as_bytes()).await.is_err() {
                        break;
                    }
                }
                Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
                Ok(Err(broadcast::error::RecvError::Closed)) => break,
                Err(_) => {
                    if stream.write_all(b": keepalive\n\n").await.is_err() {
                        break;
                    }
                }
            }
        }
        return;
    }

    if path == "/api/upload" && method == "POST" {
        if head.content_length > MAX_UPLOAD_BYTES {
            write_error(&mut stream, "413 Content Too Large", origin, "The file is too large to upload").await;
            return;
        }
        match receive_upload(&mut stream, &head, &files).await {
            Ok(path) => {
                let body = json!({ "ok": true, "data": path.to_string_lossy() }).to_string();
                write_http_response(&mut stream, "200 OK", "application/json", origin, body.as_bytes()).await;
            }
            Err(e) => write_error(&mut stream, "400 Bad Request", origin, &e).await,
        }
        return;
    }

    if let (Some(id), "GET") = (path.strip_prefix("/api/download/"), method) {
        match files.take_download(id) {
            Some(file_path) => send_download(&mut stream, origin, &files, &file_path).await,
            None => write_error(&mut stream, "404 Not Found", origin, "Download not found or already used").await,
        }
        return;
    }

    if path == "/api/invoke" && method == "POST" {
        if head.content_length > MAX_INVOKE_BODY_BYTES {
            let _ = tokio::time::timeout(SKIP_BODY_TIMEOUT, skip_body(&mut stream, &head)).await;
            write_error(&mut stream, "413 Content Too Large", origin, "The request is too large for the Local Bridge").await;
            return;
        }
        let body_res = match tokio::time::timeout(BODY_READ_TIMEOUT, read_body(&mut stream, &head)).await {
            Ok(res) => res,
            Err(_) => {
                write_error(&mut stream, "408 Request Timeout", origin, "Timed out reading request body").await;
                return;
            }
        };
        let request = body_res
            .and_then(|body| serde_json::from_slice::<InvokeRequest>(&body).map_err(|e| format!("Invalid JSON body: {}", e)));
        let req = match request {
            Ok(req) => req,
            Err(e) => {
                write_error(&mut stream, "400 Bad Request", origin, &e).await;
                return;
            }
        };

        let response = run_command(app, event_tx.clone(), dynamic_listeners, &files, &req.cmd, req.args)
            .await
            .unwrap_or_else(|error| json!({ "ok": false, "error": error }))
            .to_string();
        write_http_response(&mut stream, "200 OK", "application/json", origin, response.as_bytes()).await;
        return;
    }

    write_error(&mut stream, "404 Not Found", origin, "Not found").await;
}

pub async fn start_bridge_internal(
    app: AppHandle,
    state_arc: Arc<Mutex<Option<RunningBridge>>>,
    port: Option<u16>,
    custom_token: Option<String>,
) -> Result<BridgeStatus, String> {
    {
        let guard = state_arc.lock().map_err(|e| e.to_string())?;
        if let Some(ref running) = *guard {
            return Ok(BridgeStatus {
                running: true,
                url: Some(format!("http://127.0.0.1:{}", running.port)),
                port: running.port,
                token: Some(running.token.clone()),
            });
        }
    }

    let target_port = port.unwrap_or(DEFAULT_BRIDGE_PORT);
    let token = custom_token
        .filter(|t| !t.trim().is_empty())
        .unwrap_or_else(generate_token);

    let listener = TcpListener::bind(("127.0.0.1", target_port))
        .await
        .map_err(|e| format!("Failed to bind Local Bridge on 127.0.0.1:{}: {}", target_port, e))?;

    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    let (event_tx, _) = broadcast::channel::<String>(256);

    let mut listener_ids = Vec::new();
    for event_name in FORWARDED_EVENTS {
        let tx = event_tx.clone();
        let name_owned = (*event_name).to_string();
        let id = app.listen_any(*event_name, move |evt| {
            let payload_val: Value = serde_json::from_str(evt.payload()).unwrap_or_else(|_| Value::String(evt.payload().to_string()));
            let envelope = json!({
                "event": name_owned,
                "payload": payload_val
            })
            .to_string();
            let _ = tx.send(envelope);
        });
        listener_ids.push(id);
    }

    let app_for_loop = app.clone();
    let token_for_loop = token.clone();
    let dynamic_listeners = Arc::new(Mutex::new(HashSet::new()));
    let dynamic_for_loop = dynamic_listeners.clone();
    let files = Arc::new(BridgeFiles::new());
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
                accept_res = listener.accept() => {
                    match accept_res {
                        Ok((stream, _addr)) => {
                            let app_c = app_for_loop.clone();
                            let tok_c = token_for_loop.clone();
                            let tx_c = event_tx.clone();
                            let dyn_c = dynamic_for_loop.clone();
                            let files_c = files.clone();
                            tauri::async_runtime::spawn(async move {
                                handle_client(stream, app_c, tok_c, tx_c, dyn_c, files_c).await;
                            });
                        }
                        Err(e) => {
                            eprintln!("[LocalBridge] Accept error: {}", e);
                            break;
                        }
                    }
                }
            }
        }
    });

    {
        let mut guard = state_arc.lock().map_err(|e| e.to_string())?;
        *guard = Some(RunningBridge {
            port: target_port,
            token: token.clone(),
            shutdown_tx,
            event_listener_ids: listener_ids,
            dynamic_listener_ids: dynamic_listeners,
        });
    }

    println!(
        "[LocalBridge] Listening on http://127.0.0.1:{} (token: {})",
        target_port, token
    );

    Ok(BridgeStatus {
        running: true,
        url: Some(format!("http://127.0.0.1:{}", target_port)),
        port: target_port,
        token: Some(token),
    })
}

pub fn shutdown_bridge(app: &AppHandle, state_arc: &Arc<Mutex<Option<RunningBridge>>>) {
    if let Ok(mut guard) = state_arc.lock() {
        if let Some(running) = guard.take() {
            let _ = running.shutdown_tx.send(true);
            for id in running.event_listener_ids {
                app.unlisten(id);
            }
            if let Ok(mut dyn_guard) = running.dynamic_listener_ids.lock() {
                for id in dyn_guard.drain() {
                    app.unlisten(id);
                }
            }
        }
    }
}

#[tauri::command]
pub async fn start_local_bridge(
    app: AppHandle,
    state: State<'_, BridgeState>,
    port: Option<u16>,
) -> Result<BridgeStatus, String> {
    start_bridge_internal(app, state.0.clone(), port, None).await
}

#[tauri::command]
pub async fn stop_local_bridge(
    app: AppHandle,
    state: State<'_, BridgeState>,
) -> Result<BridgeStatus, String> {
    shutdown_bridge(&app, &state.0);
    Ok(BridgeStatus {
        running: false,
        url: None,
        port: DEFAULT_BRIDGE_PORT,
        token: None,
    })
}

#[tauri::command]
pub async fn get_local_bridge_status(
    state: State<'_, BridgeState>,
) -> Result<BridgeStatus, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    if let Some(ref running) = *guard {
        Ok(BridgeStatus {
            running: true,
            url: Some(format!("http://127.0.0.1:{}", running.port)),
            port: running.port,
            token: Some(running.token.clone()),
        })
    } else {
        Ok(BridgeStatus {
            running: false,
            url: None,
            port: DEFAULT_BRIDGE_PORT,
            token: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn parse(raw: &'static [u8]) -> Result<(RequestHead, Result<Vec<u8>, String>), String> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let client = tokio::spawn(async move {
            let mut stream = TcpStream::connect(addr).await.unwrap();
            stream.write_all(raw).await.unwrap();
        });
        let (mut stream, _) = listener.accept().await.unwrap();
        client.await.unwrap();
        let head = read_request_head(&mut stream).await?;
        let body = read_body(&mut stream, &head).await;
        Ok((head, body))
    }

    #[tokio::test]
    async fn reads_a_complete_request() {
        let raw = b"POST /api/invoke?x=1 HTTP/1.1\r\nContent-Length: 4\r\nOrigin: http://a\r\n\r\nbodyEXTRA";
        let (head, body) = parse(raw).await.unwrap();
        assert_eq!((head.method.as_str(), head.target.as_str()), ("POST", "/api/invoke?x=1"));
        assert_eq!(head.headers.get("origin").map(String::as_str), Some("http://a"));
        assert_eq!(body.unwrap(), b"body");
    }

    #[tokio::test]
    async fn rejects_truncated_and_malformed_requests() {
        let (_, body) = parse(b"POST / HTTP/1.1\r\nContent-Length: 10\r\n\r\nabc").await.unwrap();
        assert!(body.is_err());
        assert!(parse(b"POST / HTTP/1.1\r\nContent-Length: abc\r\n\r\n").await.is_err());
        assert!(parse(b"\r\n\r\n").await.is_err());
    }

    #[test]
    fn required_arguments_must_be_present() {
        let args = json!({ "enabled": false, "text": "", "x": 0 });
        assert_eq!(arg_bool(&args, &["enabled"]), Ok(false));
        assert_eq!(arg_str(&args, &["text"]), Ok(String::new()));
        assert_eq!(arg_i32(&args, &["x"]), Ok(0));
        assert!(arg_bool(&args, &["enable"]).is_err());
        assert!(arg_str(&args, &["device"]).is_err());
        assert!(arg_i32(&args, &["y"]).is_err());
    }

    #[test]
    fn transfer_files_keep_their_extension_inside_the_private_folder() {
        let files = BridgeFiles::new();
        let path = files.new_file("../..\\my app.apk").unwrap();
        assert_eq!(path.parent().and_then(Path::parent), Some(files.dir.as_path()));
        assert_eq!(path.extension().and_then(|e| e.to_str()), Some("apk"));
        assert!(files.is_created(&path));

        let id = files.offer_download(path.clone()).unwrap();
        assert_eq!(files.take_download(&id), Some(path));
        assert_eq!(files.take_download(&id), None);
    }

    #[test]
    fn only_files_created_by_the_bridge_are_tracked_for_deletion() {
        let files = BridgeFiles::new();
        let path = files.new_file("a.txt").unwrap();
        // The same location written differently, or another path below the folder, is not ours
        let indirect = path.parent().unwrap().join("..").join("other").join("a.txt");
        assert!(!files.is_created(&indirect));
        assert!(!files.is_created(&files.dir));

        std::fs::write(&path, b"x").unwrap();
        files.remove(&path);
        assert!(!path.exists());
        assert!(!files.is_created(&path));
    }

    #[test]
    fn query_params_are_percent_decoded() {
        assert_eq!(
            extract_query_param("/api/upload?name=my%20app%20%281%29.apk", "name").as_deref(),
            Some("my app (1).apk")
        );
        assert_eq!(
            extract_query_param("/api/events?token=abc%2B123%3D", "token").as_deref(),
            Some("abc+123=")
        );
    }

    #[test]
    fn expired_temp_files_are_pruned() {
        let files = BridgeFiles::new();
        let path = files.new_file("stale.apk").unwrap();
        std::fs::write(&path, b"apk").unwrap();
        let id = files.offer_download(path.clone()).unwrap();
        files.prune_expired(Duration::ZERO);
        assert!(!path.exists());
        assert_eq!(files.take_download(&id), None);
    }
}

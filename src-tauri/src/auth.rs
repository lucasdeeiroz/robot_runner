use crate::errors::AppResult;
use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::net::TcpListener;
use tauri::{command, AppHandle, Emitter, Runtime};
use url::Url;

const MAX_AUTH_REQUEST_BYTES: usize = 16 * 1024;

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AuthResponse {
    pub code: String,
}

#[derive(Debug, Serialize, Clone)]
struct PortPayload {
    port: u16,
    state: String,
}

fn generate_oauth_state() -> String {
    let bytes: [u8; 24] = rand::random();
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

pub(crate) fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Reads until the end of the HTTP headers: the callback may arrive in several TCP segments.
fn read_request_head(stream: &mut impl Read) -> Option<String> {
    let mut request = Vec::new();
    let mut chunk = [0u8; 4096];
    while request.len() < MAX_AUTH_REQUEST_BYTES {
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => request.extend_from_slice(&chunk[..n]),
        }
        if request.windows(4).any(|w| w == b"\r\n\r\n") {
            return Some(String::from_utf8_lossy(&request).into_owned());
        }
    }
    None
}

fn parse_auth_callback(request: &str, expected_state: &str) -> Result<Option<String>, &'static str> {
    let Some(line) = request.lines().next() else {
        return Err("Requisição HTTP vazia.");
    };
    let Some(url_part) = line.split_whitespace().nth(1) else {
        return Err("Linha de requisição inválida.");
    };

    // Ignore benign browser probes (e.g. /favicon.ico) without aborting the OAuth flow.
    if url_part == "/favicon.ico" || url_part.starts_with("/favicon.") {
        return Ok(None);
    }

    let full_url = format!("http://127.0.0.1{}", url_part);
    let parsed_url = Url::parse(&full_url).map_err(|_| "URL de callback inválida.")?;
    let query_params: std::collections::HashMap<_, _> =
        parsed_url.query_pairs().into_owned().collect();

    let Some(state) = query_params.get("state") else {
        return Err("Parâmetro de segurança 'state' ausente no callback.");
    };
    if !constant_time_eq(state, expected_state) {
        return Err("Falha na validação CSRF (state inválido).");
    }

    let Some(code) = query_params.get("code").filter(|c| !c.trim().is_empty()) else {
        return Err("Requisição inválida ou sem código de autenticação.");
    };

    Ok(Some(code.clone()))
}

#[command]
pub async fn start_auth_server<R: Runtime>(handle: AppHandle<R>) -> AppResult<()> {
    // We run the server in a separate thread so it doesn't block the command
    // and we can emit the port + CSRF state back to the frontend immediately.
    std::thread::spawn(move || {
        match TcpListener::bind("127.0.0.1:0") {
            Ok(listener) => {
                let port = match listener.local_addr() {
                    Ok(addr) => addr.port(),
                    Err(e) => {
                        let _ = handle.emit("auth-error", format!("Erro ao obter porta: {}", e));
                        return;
                    }
                };
                let _ = listener.set_nonblocking(true);
                let expected_state = generate_oauth_state();

                // Tell the frontend we are ready and on which port + CSRF state
                let _ = handle.emit(
                    "auth-server-ready",
                    PortPayload {
                        port,
                        state: expected_state.clone(),
                    },
                );

                let start_time = std::time::Instant::now();
                let timeout_duration = std::time::Duration::from_secs(300); // 5 minutes

                loop {
                    if start_time.elapsed() > timeout_duration {
                        let _ = handle.emit(
                            "auth-error",
                            "Tempo esgotado aguardando autenticação (5 min).",
                        );
                        return;
                    }

                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            // Accepted sockets inherit non-blocking mode on Windows.
                            let _ = stream.set_nonblocking(false);
                            let _ = stream
                                .set_read_timeout(Some(std::time::Duration::from_secs(5)));

                            match read_request_head(&mut stream) {
                                Some(request) => {
                                    match parse_auth_callback(&request, &expected_state) {
                                        Ok(None) => {
                                            let _ = stream.write_all(
                                                b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                                            );
                                            let _ = stream.flush();
                                            continue;
                                        }
                                        Ok(Some(code)) => {
                                            let response = "HTTP/1.1 200 OK\r\n\
                                                Content-Type: text/html; charset=utf-8\r\n\
                                                Cache-Control: no-store\r\n\
                                                X-Content-Type-Options: nosniff\r\n\
                                                Connection: close\r\n\r\n\
                                                <html>\
                                                <body style='font-family: sans-serif; display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100vh; background: #121212; color: white;'>\
                                                    <h1 style='color: #4CAF50;'>Autenticação Concluída!</h1>\
                                                    <p>Você pode fechar esta janela agora.</p>\
                                                    <script>setTimeout(() => window.close(), 1000);</script>\
                                                </body>\
                                                </html>";
                                            let _ = stream.write_all(response.as_bytes());
                                            let _ = stream.flush();

                                            let _ = handle.emit(
                                                "auth-code-received",
                                                AuthResponse { code },
                                            );
                                            return;
                                        }
                                        Err(msg) => {
                                            let response = "HTTP/1.1 403 Forbidden\r\n\
                                                Content-Type: text/html; charset=utf-8\r\n\
                                                Cache-Control: no-store\r\n\
                                                Connection: close\r\n\r\n\
                                                <html><body style='font-family: sans-serif; background: #121212; color: #ef4444; display: flex; align-items: center; justify-content: center; height: 100vh;'><h1>Autenticação rejeitada</h1></body></html>";
                                            let _ = stream.write_all(response.as_bytes());
                                            let _ = stream.flush();
                                            // Keep waiting: a stray or forged local request must not
                                            // cancel the legitimate login.
                                            eprintln!("[Auth] Rejected callback: {}", msg);
                                            continue;
                                        }
                                    }
                                }
                                // Browsers open speculative connections without sending a request.
                                None => continue,
                            }
                        }
                        Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(std::time::Duration::from_millis(200));
                            continue;
                        }
                        Err(e) => {
                            let _ = handle.emit("auth-error", format!("Erro na conexão: {}", e));
                            return;
                        }
                    }
                }
            }
            Err(e) => {
                let _ = handle.emit("auth-error", format!("Erro ao iniciar servidor: {}", e));
            }
        }
    });

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_callback_split_across_segments() {
        let mut split = (&b"GET /?code=a"[..]).chain(&b"bc&state=ff HTTP/1.1\r\n\r\n"[..]);
        assert!(read_request_head(&mut split).unwrap().contains("code=abc&state=ff"));
        assert!(read_request_head(&mut &b"GET / HTTP/1.1\r\n"[..]).is_none());
        assert!(read_request_head(&mut &b""[..]).is_none());
    }

    #[test]
    fn validates_state_and_extracts_code() {
        let state = "a1b2c3d4e5f60708090a0b0c0d0e0f10";
        let req = format!("GET /?code=jwt.tok.en&state={} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n", state);
        assert_eq!(parse_auth_callback(&req, state), Ok(Some("jwt.tok.en".to_string())));

        let wrong_state = "GET /?code=jwt.tok.en&state=deadbeef HTTP/1.1\r\n\r\n";
        assert!(parse_auth_callback(wrong_state, state).is_err());

        let missing_state = "GET /?code=jwt.tok.en HTTP/1.1\r\n\r\n";
        assert!(parse_auth_callback(missing_state, state).is_err());

        let favicon = "GET /favicon.ico HTTP/1.1\r\n\r\n";
        assert_eq!(parse_auth_callback(favicon, state), Ok(None));
    }
}

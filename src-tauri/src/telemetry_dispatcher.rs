use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::IpAddr;
use std::time::Duration;
use tauri::command;
use url::Url;

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct TelemetryPayload {
    pub evento: String,
    pub timestamp: String,
    pub duracao_ms: Option<u64>,
    pub status: Option<String>,
    pub total_testes: Option<u32>,
    pub testes_pass: Option<u32>,
    pub testes_fail: Option<u32>,
    pub testes_manual: Option<u32>,
    pub tags: Option<HashMap<String, String>>,
    pub metadados: Option<serde_json::Value>,
}

fn is_disallowed_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.is_multicast()
                || v4.is_documentation()
                // Carrier-grade NAT 100.64.0.0/10
                || (v4.octets()[0] == 100 && (v4.octets()[1] & 0b1100_0000) == 64)
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_disallowed_ip(IpAddr::V4(v4));
            }
            let seg0 = v6.segments()[0];
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                // Unique local fc00::/7
                || (seg0 & 0xfe00) == 0xfc00
                // Link-local fe80::/10
                || (seg0 & 0xffc0) == 0xfe80
        }
    }
}

pub(crate) fn validate_telemetry_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid telemetry URL: {}", e))?;

    if parsed.scheme() != "https" {
        return Err("Telemetry endpoint must use HTTPS".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Telemetry endpoint must not embed credentials".to_string());
    }

    let host = parsed
        .host_str()
        .ok_or_else(|| "Telemetry endpoint is missing a host".to_string())?;
    let host_lower = host.trim_end_matches('.').to_ascii_lowercase();

    if host_lower == "localhost"
        || host_lower.ends_with(".localhost")
        || host_lower.ends_with(".local")
        || host_lower.ends_with(".internal")
        || host_lower == "metadata.google.internal"
    {
        return Err("Telemetry endpoint cannot target local or internal hosts".to_string());
    }

    let ip_candidate = host_lower.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = ip_candidate.parse::<IpAddr>() {
        if is_disallowed_ip(ip) {
            return Err("Telemetry endpoint cannot target private, loopback, or metadata IPs".to_string());
        }
    }

    Ok(parsed)
}

#[command]
pub async fn dispatch_telemetry_event(
    endpoint_url: String,
    headers: Option<HashMap<String, String>>,
    payload: serde_json::Value,
) -> Result<bool, String> {
    if endpoint_url.trim().is_empty() {
        return Ok(false);
    }

    let validated_url = validate_telemetry_url(&endpoint_url)?;

    // Reject headers containing control characters (header injection defense)
    if let Some(ref hdrs) = headers {
        for (k, v) in hdrs {
            if k.chars().any(|c| c.is_control()) || v.chars().any(|c| c.is_control()) {
                return Err("Telemetry headers contain invalid control characters".to_string());
            }
        }
    }

    let url_str = validated_url.to_string();

    tokio::spawn(async move {
        // Resolve DNS before sending to prevent DNS rebinding into loopback/metadata/private IPs.
        // The client is pinned to the checked addresses, so it never resolves the name again.
        let Some(host) = validated_url.host_str().map(str::to_string) else {
            return;
        };
        let port = validated_url.port_or_known_default().unwrap_or(443);
        let lookup_name = host.trim_start_matches('[').trim_end_matches(']').to_string();
        let addrs: Vec<std::net::SocketAddr> =
            match tokio::net::lookup_host((lookup_name.as_str(), port)).await {
                Ok(found) => found.collect(),
                Err(e) => {
                    eprintln!("[Telemetry Dispatcher] Failed to resolve {}: {}", host, e);
                    return;
                }
            };
        if addrs.is_empty() || addrs.iter().any(|a| is_disallowed_ip(a.ip())) {
            eprintln!("[Telemetry Dispatcher] Blocked non-public address for {}", host);
            return;
        }

        let client = reqwest::Client::builder()
            .resolve_to_addrs(&host, &addrs)
            .timeout(Duration::from_secs(5))
            .redirect(reqwest::redirect::Policy::none())
            .build();

        let client = match client {
            Ok(c) => c,
            Err(e) => {
                eprintln!("[Telemetry Dispatcher] Failed to build HTTP client: {}", e);
                return;
            }
        };

        let mut req = client.post(&url_str);

        if let Some(hdrs) = headers {
            for (k, v) in hdrs {
                req = req.header(&k, &v);
            }
        }

        match req.json(&payload).send().await {
            Ok(resp) => {
                if resp.status().is_success() {
                    eprintln!("[Telemetry Dispatcher] Event successfully dispatched to {}", url_str);
                } else {
                    eprintln!(
                        "[Telemetry Dispatcher] Server responded with error status: {} for {}",
                        resp.status(),
                        url_str
                    );
                }
            }
            Err(e) => {
                eprintln!(
                    "[Telemetry Dispatcher] Failed to send telemetry event to {}: {}",
                    url_str, e
                );
            }
        }
    });

    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_ssrf_targets_and_allows_public_https() {
        assert!(validate_telemetry_url("https://hooks.example.com/telemetry").is_ok());
        assert!(validate_telemetry_url("http://hooks.example.com/telemetry").is_err());
        assert!(validate_telemetry_url("https://169.254.169.254/latest/meta-data/").is_err());
        assert!(validate_telemetry_url("https://127.0.0.1:8080/admin").is_err());
        assert!(validate_telemetry_url("https://localhost/hook").is_err());
        assert!(validate_telemetry_url("https://[::1]/hook").is_err());
        assert!(validate_telemetry_url("https://10.0.0.1/internal").is_err());
        assert!(validate_telemetry_url("https://192.168.1.10/internal").is_err());
        assert!(validate_telemetry_url("https://metadata.google.internal/computeMetadata/v1/").is_err());
        assert!(validate_telemetry_url("https://user:pass@hooks.example.com/hook").is_err());
    }
}

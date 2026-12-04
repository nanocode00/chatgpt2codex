use serde::Serialize;
use std::io::{Read, Seek, SeekFrom, Write};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::cli_health::{inspect_local_cli, valid_instance};
use crate::managed_cli;

/// This stage is read-only and intentionally supports Cloudflare *Quick*
/// Tunnels only. Arbitrary URL probing or user-supplied hosts could turn a
/// desktop health check into SSRF against private devices. Named Tunnel
/// support requires its own explicit endpoint trust policy.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicTunnelHealth {
    pub state: &'static str,
    pub endpoint: Option<String>,
    pub details: String,
}

fn snapshot(state: &'static str, endpoint: Option<String>, details: &str) -> PublicTunnelHealth {
    PublicTunnelHealth {
        state,
        endpoint,
        details: details.into(),
    }
}

/// Accept only the exact Quick Tunnel origin recorded by our installed CLI.
/// Do not follow redirects, probe arbitrary addresses, or contact localhost.
pub(crate) fn quick_tunnel_health_url(mcp_url: &str) -> Option<String> {
    let hostname = mcp_url
        .strip_prefix("https://")?
        .strip_suffix("/mcp")?;
    if hostname.len() < ".trycloudflare.com".len() + 2
        || hostname.len() > 253
        || !hostname.ends_with(".trycloudflare.com")
        || hostname.starts_with('-')
        || hostname.contains("..")
        || !hostname
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'.' || c == b'-')
    {
        return None;
    }
    let subdomain = hostname.strip_suffix(".trycloudflare.com")?;
    if subdomain.is_empty() || subdomain.starts_with('.') || subdomain.ends_with('-') {
        return None;
    }
    Some(format!("https://{hostname}/healthz"))
}

fn valid_health_response(status: u16, content: &[u8]) -> bool {
    if status != 200 || content.len() > 8 * 1024 {
        return false;
    }
    match serde_json::from_slice::<serde_json::Value>(content) {
        Ok(value) => value["ok"] == true && value["name"] == "chatgpt2codex",
        Err(_) => false,
    }
}

fn inspect_public_tunnel(instance: String) -> PublicTunnelHealth {
    let cli = inspect_local_cli(instance);
    if !cli.available {
        return snapshot("unavailable", None, "Windows CLI 상태를 조회할 수 없습니다.");
    }
    if !cli.healthy {
        return snapshot("unavailable", None, "로컬 CLI 인스턴스가 응답하지 않습니다.");
    }
    let Some(connector) = cli.public_connector else {
        return snapshot("unavailable", None, "CLI에 공개 HTTPS 커넥터 주소가 기록되지 않았습니다.");
    };
    probe_quick_tunnel(connector).0
}

/// Probe only a fully validated Cloudflare Quick Tunnel hostname. No
/// redirects, no user-supplied URL, no token and no internal network access.
fn public_diagnostic_directory() -> Option<std::path::PathBuf> {
    Some(crate::managed_cli::runtime_home().ok()?.join(".local/share/chatgpt2codex/logs"))
}

#[tauri::command]
pub async fn read_owned_public_diagnostics() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let directory = public_diagnostic_directory().ok_or("로그 위치를 확인할 수 없습니다.")?;
        let mut file = match std::fs::File::open(directory.join(format!("{}.public-start.log", crate::managed_cli::INSTANCE))) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(String::new()),
            Err(_) => return Err("공개 연결 로그를 읽지 못했습니다.".into()),
        };
        let start = file.metadata().map_err(|_| "로그 크기를 확인하지 못했습니다.")?.len().saturating_sub(16_384);
        file.seek(SeekFrom::Start(start)).map_err(|_| "공개 연결 로그 위치를 확인하지 못했습니다.")?;
        let mut bytes = Vec::new();
        file.take(16_384).read_to_end(&mut bytes).map_err(|_| "공개 연결 로그를 읽지 못했습니다.")?;
        let text = String::from_utf8_lossy(&bytes);
        let mut lines: Vec<_> = text.lines().rev().filter(|line| {
            let fields: Vec<_> = line.split_whitespace().collect();
            matches!(fields.as_slice(), [time, event, result, elapsed]
                if time.strip_prefix("unix_ms=").is_some_and(|v| v.parse::<u64>().is_ok())
                && matches!(*event, "event=start-public" | "event=stop" | "event=restart" | "event=https_probe")
                && result.strip_prefix("result=").is_some_and(|v| !v.is_empty() && v.len() < 40
                    && v.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_'))
                && elapsed.strip_prefix("elapsed_ms=").is_some_and(|v| v.parse::<u64>().is_ok()))
        }).take(80).collect();
        lines.reverse();
        Ok(lines.join("\n"))
    }).await.map_err(|_| "공개 연결 로그 조회 작업이 중단됐습니다.".to_string())?
}

pub(crate) fn log_public_diagnostic(event: &str, outcome: &str, started: Instant) {
    let Some(directory) = public_diagnostic_directory() else { return };
    if std::fs::create_dir_all(&directory).is_err() { return; }
    let Ok(mut log) = std::fs::OpenOptions::new().create(true).append(true)
        .open(directory.join(format!("{}.public-start.log", crate::managed_cli::INSTANCE))) else { return };
    let epoch_ms = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis();
    let record = format!("unix_ms={epoch_ms} event={event} result={outcome} elapsed_ms={}\n", started.elapsed().as_millis());
    let _ = log.write_all(record.as_bytes());
}

fn probe_quick_tunnel(connector: String) -> (PublicTunnelHealth, String) {
    let Some(health_url) = quick_tunnel_health_url(&connector) else {
        return (snapshot(
            "unsupported",
            Some(connector),
            "이 버전은 Quick Tunnel만 직접 검사합니다. 고정 도메인/기타 주소는 외부 검증 전까지 미확인으로 표시합니다.",
        ), "unsupported".into());
    };

    // Native Rust HTTPS request. No Owner Token, no redirects, and no
    // arbitrary URL from JavaScript. A DNS failure after
    // laptop sleep is a real *public* failure even if localhost is healthy.
    let agent = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout_connect(Duration::from_secs(4))
        .timeout_read(Duration::from_secs(4))
        .timeout_write(Duration::from_secs(4))
        .build();

    match agent.get(&health_url).set("Accept", "application/json").call() {
        Ok(response) => {
            let status = response.status();
            let mut bytes = Vec::new();
            let length_ok = response
                .into_reader()
                .take(8 * 1024 + 1)
                .read_to_end(&mut bytes)
                .is_ok();
            if length_ok && valid_health_response(status, &bytes) {
                (snapshot("online", Some(connector), "외부 HTTPS Health가 C2C 서버임을 확인했습니다."), "online".into())
            } else {
                (snapshot("offline", Some(connector), "공개 주소가 올바른 C2C Health 응답을 반환하지 않습니다."),
                    if length_ok { format!("invalid_health_http_{status}") } else { "body_read_failed".into() })
            }
        }
        Err(ureq::Error::Status(status, _)) => (snapshot(
            "offline",
            Some(connector),
            "공개 주소가 오류 HTTP 상태를 반환했습니다. Quick Tunnel 주소를 확인하세요.",
        ), format!("http_{status}")),
        Err(ureq::Error::Transport(error)) => (snapshot(
            "offline",
            Some(connector),
            "공개 주소에 접근할 수 없습니다. 절전 복귀 후 터널 종료 또는 DNS 주소 만료 가능성이 있습니다.",
        ), format!("transport_{:?}", error.kind())),
    }
}

fn inspect_owned_public_tunnel() -> PublicTunnelHealth {
    let started = Instant::now();
    let (health, outcome): (PublicTunnelHealth, String) = match managed_cli::owned_public_connector() {
        Ok(Some(connector)) if quick_tunnel_health_url(&connector).is_some() || managed_cli::owned_named_connector(&connector) => {
            let outcome = match managed_cli::owned_quick_tunnel_health() {
                Ok(value) if connector.strip_suffix("/mcp").is_some_and(|origin|
                    value["endpoint"].as_str() == Some(format!("{origin}/healthz").as_str())) =>
                    match value["quickHealth"].as_str() {
                        Some("online") => "online",
                        Some("dns_local") => "dns_local",
                        Some("dns_pending") => "dns_pending",
                        Some("dns_unavailable") => "dns_unavailable",
                        Some("https_failed") => "https_failed",
                        _ => "no_result",
                    },
                _ => "no_result",
            };
            let (state, details) = match outcome {
                "online" => ("online", "외부 HTTPS Health가 C2C 서버임을 확인했습니다."),
                "dns_local" => ("offline", "이 PC의 DNS에서 아직 공개 주소를 찾지 못했습니다."),
                "dns_pending" => ("offline", "공개 주소가 아직 DNS에서 조회되지 않습니다."),
                "dns_unavailable" => ("offline", "공개 주소의 DNS 조회에 실패했습니다."),
                "https_failed" => ("offline", "공개 HTTPS 확인에 실패했습니다."),
                _ => ("unavailable", "CLI에서 공개 연결 확인 결과를 받지 못했습니다."),
            };
            (snapshot(state, Some(connector), details), outcome.into())
        }
        Ok(Some(connector)) => (snapshot("unsupported", Some(connector),
            "Quick Tunnel 주소만 확인할 수 있습니다."), "unsupported".into()),
        Ok(None) => (snapshot(
            "unavailable", None,
            "Tauri 전용 공개 MCP가 실행 중이지 않습니다. 관리 화면에서 공개 MCP를 먼저 시작하세요.",
        ), "no_connector".into()),
        Err(error) => (snapshot(
            "unavailable", None, &format!("Tauri 전용 인스턴스를 검증하지 못했습니다: {error}"),
        ), "ownership_check_failed".into()),
    };
    log_public_diagnostic("https_probe", &outcome, started);
    health
}

/// Separate from legacy default: no remote input, no legacy credentials,
/// no arbitrary hostname probing. Returns HTTPS identity only, not OAuth.
#[tauri::command]
pub async fn inspect_owned_public_tunnel_health() -> Result<PublicTunnelHealth, String> {
    tauri::async_runtime::spawn_blocking(inspect_owned_public_tunnel)
        .await
        .map_err(|_| "Tauri 전용 공개 연결 검사에 실패했습니다.".to_string())
}

#[tauri::command]
pub async fn inspect_public_tunnel_health(instance: String) -> Result<PublicTunnelHealth, String> {
    if !valid_instance(&instance) {
        return Err("허용되지 않은 CLI 인스턴스 이름입니다.".into());
    }
    tauri::async_runtime::spawn_blocking(move || inspect_public_tunnel(instance))
        .await
        .map_err(|_| "공개 상태 검사 작업이 실패했습니다.".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_exact_cloudflare_quick_tunnel_hostname_is_allowed() {
        assert_eq!(
            quick_tunnel_health_url("https://summer-fill-openings-chemistry.trycloudflare.com/mcp"),
            Some("https://summer-fill-openings-chemistry.trycloudflare.com/healthz".into()),
        );
        for candidate in [
            "http://valid.trycloudflare.com/mcp",
            "https://valid.trycloudflare.com.evil.test/mcp",
            "https://localhost/mcp",
            "https://127.0.0.1/mcp",
            "https://valid.trycloudflare.com:443/mcp",
            "https://user@valid.trycloudflare.com/mcp",
            "https://valid.trycloudflare.com/mcp?secret=x",
            "https://valid.trycloudflare.com/anything/mcp",
            "https://OTHER.trycloudflare.com/mcp",
            "https://bad..trycloudflare.com/mcp",
            "https://c2c.example.com/mcp",
        ] {
            assert_eq!(quick_tunnel_health_url(candidate), None, "{candidate}");
        }
    }

    #[test]
    fn public_health_requires_both_http_success_and_c2c_identity() {
        assert!(valid_health_response(200, br#"{"ok":true,"name":"chatgpt2codex"}"#));
        assert!(!valid_health_response(200, br#"{"ok":true,"name":"other"}"#));
        assert!(!valid_health_response(404, br#"{"ok":true,"name":"chatgpt2codex"}"#));
        assert!(!valid_health_response(200, b"<html>login</html>"));
    }
}

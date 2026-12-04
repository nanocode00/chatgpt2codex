use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cell::Cell;
use std::fs;
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant};

pub(crate) const SHARED_CLI: bool = cfg!(feature = "shared-cli");
pub(crate) const INSTANCE: &str = if SHARED_CLI { "default" } else { "tauri-preview-v1" };
const PREVIEW_INSTANCE: &str = "tauri-preview-v1";
const DEFAULT_PORT: u16 = 7979;
const MANIFEST_KIND: &str = "c2c-tauri-isolated-owned-cli-v1";
const MAX_OUTPUT: usize = 128 * 1024;
static MUTATION_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
thread_local! {
    static CI_CLI_HANDLER_MS: Cell<Option<u64>> = const { Cell::new(None) };
    static CI_BUNDLE_VERIFY_MS: Cell<Option<f64>> = const { Cell::new(None) };
    static CI_CHILD_PROCESS_MS: Cell<Option<f64>> = const { Cell::new(None) };
}

pub(crate) fn take_ci_cli_handler_ms() -> Option<u64> {
    CI_CLI_HANDLER_MS.with(|value| value.replace(None))
}

pub(crate) fn take_ci_execution_stages_ms() -> (Option<f64>, Option<f64>) {
    (
        CI_BUNDLE_VERIFY_MS.with(|value| value.replace(None)),
        CI_CHILD_PROCESS_MS.with(|value| value.replace(None)),
    )
}

fn parse_cli_perf_line(stderr: &str) -> Option<u64> {
    stderr.lines().filter_map(|line| {
        let body = line.strip_prefix("[c2c perf] ")?;
        let (_, value) = body.rsplit_once(": ")?;
        value.strip_suffix("ms")?.parse::<u64>().ok()
    }).last()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    version: u8,
    kind: String,
    cli_sha256: String,
    node_sha256: String,
    instance: String,
    tunnel: String,
    cloudflared_sha256: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedResult {
    pub available: bool,
    pub ready: bool,
    pub running: bool,
    pub instance: &'static str,
    pub port: u16,
    pub configured_port: u16,
    pub details: String,
    pub tunnel_capable: bool,
    pub tunnel_running: bool,
    pub token_copy_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub public_connector: Option<String>,
    // Only populated when the user explicitly chooses "Prepare". Never
    // logged, persisted in the frontend, or returned by any other action.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub one_time_owner_token: Option<String>,
}

struct Payload {
    node: PathBuf,
    cli: PathBuf,
    home: PathBuf,
    workspace: PathBuf,
    // A future F5-D operation will consume the *verified* owned executable,
    // never a cloudflared found on PATH or inside the legacy installation.
    cloudflared: Option<PathBuf>,
}

fn port_file(root: &Payload) -> PathBuf {
    root.home.join(".config").join("desktop-port.txt")
}

fn configured_port(root: &Payload) -> Result<u16, String> {
    if SHARED_CLI {
        let config = cli_command(root, &["config", "show", "--instance", INSTANCE], Duration::from_secs(10))?;
        return Ok(config["effective"]["port"].as_u64().and_then(|port| u16::try_from(port).ok())
            .filter(|port| *port != 0).unwrap_or(DEFAULT_PORT));
    }
    let shared_file = root.home.join(".config").join("chatgpt2codex").join("config.json");
    match fs::read(&shared_file) {
        Ok(bytes) => {
            let config: serde_json::Value = serde_json::from_slice(&bytes)
                .map_err(|_| "공통 서버 설정의 형식이 올바르지 않습니다.")?;
            if config["version"] != 1 {
                return Err("공통 서버 설정 버전을 확인할 수 없습니다.".into());
            }
            let port = config["instances"][INSTANCE].get("port")
                .or_else(|| config["defaults"].get("port"));
            if let Some(port) = port {
                return port.as_u64().and_then(|value| u16::try_from(value).ok())
                    .filter(|value| *value != 0)
                    .ok_or_else(|| "공통 서버 포트는 1~65535 범위여야 합니다.".into());
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err("공통 서버 설정을 읽지 못했습니다.".into()),
    }
    // Keep reading the previous desktop setting until a port is saved in
    // the CLI catalog. Existing installations retain their selected port.
    let file = port_file(root);
    match fs::symlink_metadata(&file) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(DEFAULT_PORT),
        Err(_) => return Err("서버 포트 설정을 확인할 수 없습니다.".into()),
        Ok(meta) if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > 5 => {
            return Err("저장된 서버 포트 설정이 유효하지 않습니다.".into());
        }
        Ok(_) => {}
    }
    let raw = fs::read_to_string(file).map_err(|_| "서버 포트 설정을 읽지 못했습니다.")?;
    if raw.is_empty() || raw.starts_with('0') || !raw.bytes().all(|c| c.is_ascii_digit()) {
        return Err("저장된 서버 포트는 1~65535 범위여야 합니다.".into());
    }
    let port = raw.parse::<u16>().map_err(|_| "저장된 서버 포트가 범위를 벗어납니다.")?;
    if port == 0 { return Err("서버 포트는 1~65535 범위여야 합니다.".into()); }
    Ok(port)
}

fn persist_port(root: &Payload, port: u16) -> Result<(), String> {
    if port == 0 { return Err("서버 포트는 1~65535 범위여야 합니다.".into()); }
    cli_command(root, &["config", "set", "port", &port.to_string(), "--instance", INSTANCE],
        Duration::from_secs(10))?;
    Ok(())
}

fn response(available: bool, ready: bool, running: bool, details: impl Into<String>) -> ManagedResult {
    ManagedResult {
        available, ready, running, instance: INSTANCE, port: DEFAULT_PORT, configured_port: DEFAULT_PORT,
        details: details.into(), one_time_owner_token: None,
        tunnel_capable: false, tunnel_running: false, token_copy_available: false, public_connector: None,
    }
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|_| "런타임 실행 파일을 열 수 없습니다.")?;
    let mut digest = Sha256::new();
    // Large verified binaries benefit from fewer read syscalls, especially
    // on Windows; the SHA-256 integrity check remains identical.
    let mut buffer = [0; 256 * 1024];
    loop {
        let len = file.read(&mut buffer).map_err(|_| "런타임 체크섬 검사에 실패했습니다.")?;
        if len == 0 { break; }
        digest.update(&buffer[..len]);
    }
    Ok(format!("{:x}", digest.finalize()))
}

fn verify_manifest(root: &Path) -> Result<(PathBuf, PathBuf, Option<PathBuf>), String> {
    let payload = root.join("c2c-runtime");
    let manifest_text = fs::read_to_string(payload.join("manifest.json"))
        .map_err(|_| "번들 CLI가 없습니다. 배포된 프리뷰 ZIP 전체를 압축 해제하세요.")?;
    let manifest: Manifest = serde_json::from_str(manifest_text.trim_start_matches('\u{feff}'))
        .map_err(|_| "번들 CLI 매니페스트를 읽을 수 없습니다.")?;
    let quick_ready = manifest.tunnel == "quick-ready";
    if manifest.version != 1 || manifest.kind != MANIFEST_KIND ||
        manifest.instance != PREVIEW_INSTANCE ||
        (manifest.tunnel != "none" && !quick_ready) ||
        (!quick_ready && manifest.cloudflared_sha256.is_some()) {
        return Err("검증되지 않은 번들 CLI 매니페스트입니다.".into());
    }
    let node = payload.join("bin").join("node.exe");
    let cli = payload.join("dist").join("cli.js");
    let payload_real = fs::canonicalize(&payload)
        .map_err(|_| "런타임 디렉터리가 유효하지 않습니다.")?;
    let node_real = fs::canonicalize(&node).map_err(|_| "번들 Node 실행 파일이 없습니다.")?;
    let cli_real = fs::canonicalize(&cli).map_err(|_| "번들 C2C CLI가 없습니다.")?;
    if !node_real.starts_with(&payload_real) || !cli_real.starts_with(&payload_real) {
        return Err("번들 런타임 파일이 프리뷰 디렉터리를 벗어납니다.".into());
    }
    if sha256_file(&node_real)? != manifest.node_sha256 ||
       sha256_file(&cli_real)? != manifest.cli_sha256 {
        return Err("번들 CLI 체크섬이 일치하지 않습니다. 프리뷰 ZIP을 다시 압축 해제하세요.".into());
    }
    let cloudflared = if quick_ready {
        let declared = manifest.cloudflared_sha256.as_deref()
            .ok_or("Cloudflare 번들 해시가 누락됐습니다.")?;
        if declared.len() != 64 || !declared.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("Cloudflare 번들 해시가 유효하지 않습니다.".into());
        }
        let binary = fs::canonicalize(payload.join("bin").join("cloudflared.exe"))
            .map_err(|_| "Cloudflare 번들 실행 파일이 없습니다.")?;
        if !binary.starts_with(&payload_real) || sha256_file(&binary)? != declared {
            return Err("Cloudflare 번들 파일 경로나 SHA-256이 일치하지 않습니다.".into());
        }
        Some(binary)
    } else {
        None // F5-C1/C2/C3 local-only artifacts remain readable.
    };
    Ok((node_real, cli_real, cloudflared))
}

// On Windows, keep the exact manifest/Node/CLI/tunnel files open with
// FILE_SHARE_READ only after the initial full SHA-256 verification. This
// denies writes, truncation and replacement while this app can launch the
// bundle. A cached result is never trusted solely on size/mtime.
#[cfg(windows)]
struct VerifiedBundle {
    root: PathBuf,
    verified: (PathBuf, PathBuf, Option<PathBuf>),
    sealed_files: Vec<(PathBuf, fs::File)>,
}

#[cfg(windows)]
static VERIFIED_BUNDLE: OnceLock<Mutex<Option<VerifiedBundle>>> = OnceLock::new();

#[cfg(windows)]
fn locked_bundle_file(path: &Path) -> Result<(PathBuf, fs::File), String> {
    use std::os::windows::fs::OpenOptionsExt;
    let canonical = fs::canonicalize(path)
        .map_err(|_| "번들 검증 대상 경로가 유효하지 않습니다.")?;
    // FILE_SHARE_READ=1. Do not permit FILE_SHARE_WRITE or FILE_SHARE_DELETE.
    let handle = fs::OpenOptions::new().read(true).share_mode(1).open(&canonical)
        .map_err(|_| "번들 실행 파일을 변경 방지 상태로 열 수 없습니다.")?;
    Ok((canonical, handle))
}

#[cfg(windows)]
fn verified_manifest_cached_with(
    root: &Path,
    cache: &Mutex<Option<VerifiedBundle>>,
) -> Result<(PathBuf, PathBuf, Option<PathBuf>), String> {
    let canonical_root = fs::canonicalize(root)
        .map_err(|_| "번들 런타임 경로가 유효하지 않습니다.")?;
    let mut guard = cache.lock()
        .map_err(|_| "번들 검증 캐시 잠금을 얻지 못했습니다.")?;
    if let Some(saved) = guard.as_ref() {
        if saved.root != canonical_root {
            return Err("검증된 번들 경로가 바뀌어 실행을 거부합니다.".into());
        }
        // Reject a reparse-point/directory swap even if the old files remain
        // locked. The handles themselves prevent in-place mutation/rename.
        for (path, _handle) in &saved.sealed_files {
            let actual = fs::canonicalize(path)
                .map_err(|_| "검증된 번들 파일이 사라졌습니다.")?;
            if &actual != path {
                return Err("검증된 번들 파일 경로가 바뀌었습니다.".into());
            }
        }
        return Ok(saved.verified.clone());
    }
    let payload = canonical_root.join("c2c-runtime");
    let mut sealed_files = Vec::new();
    for path in [
        payload.join("manifest.json"),
        payload.join("bin").join("node.exe"),
        payload.join("dist").join("cli.js"),
    ] {
        sealed_files.push(locked_bundle_file(&path)?);
    }
    let tunnel = payload.join("bin").join("cloudflared.exe");
    if tunnel.is_file() {
        sealed_files.push(locked_bundle_file(&tunnel)?);
    }
    // The locks are already held before reading/hash-checking the files.
    // Failure releases all temporary handles and is never cached.
    let verified = verify_manifest(&canonical_root)?;
    let trusted = VerifiedBundle {
        root: canonical_root, verified: verified.clone(), sealed_files,
    };
    *guard = Some(trusted);
    Ok(verified)
}

fn verified_manifest_for_launch(root: &Path) -> Result<(PathBuf, PathBuf, Option<PathBuf>), String> {
    #[cfg(windows)]
    {
        let cache = VERIFIED_BUNDLE.get_or_init(|| Mutex::new(None));
        verified_manifest_cached_with(root, cache)
    }
    #[cfg(not(windows))]
    {
        verify_manifest(root)
    }
}

fn payload_for(executable_dir: &Path, local_appdata: &Path) -> Result<Payload, String> {
    // Portable ZIP has <exe>/c2c-runtime; NSIS may place bundle resources
    // under <exe>/resources/c2c-runtime. Both paths are verified against
    // the same fixed no-tunnel manifest and immutable hash allowlist.
    let resource_root = if executable_dir.join("c2c-runtime").join("manifest.json").is_file() {
        executable_dir.to_path_buf()
    } else {
        executable_dir.join("resources")
    };
    let verify_start = Instant::now();
    let (node, cli, cloudflared) = verified_manifest_for_launch(&resource_root)?;
    if cfg!(debug_assertions) && std::env::var("C2C_CI_PERF_RUN").as_deref() == Ok("1") {
        CI_BUNDLE_VERIFY_MS.with(|value| {
            value.set(Some(verify_start.elapsed().as_secs_f64() * 1000.0))
        });
    }
    let base = local_appdata.join("ChatGPTToCodex-Tauri-Preview");
    let home = base.join("isolated-home");
    let workspace = base.join("workspace");
    Ok(Payload { node, cli, home, workspace, cloudflared })
}

pub(crate) fn runtime_home() -> Result<PathBuf, String> {
    if SHARED_CLI {
        return std::env::var_os("USERPROFILE").filter(|home| Path::new(home).is_absolute())
            .map(PathBuf::from).ok_or_else(|| "Windows 사용자 폴더를 확인할 수 없습니다.".into());
    }
    let local = std::env::var_os("LOCALAPPDATA").ok_or("LOCALAPPDATA를 확인할 수 없습니다.")?;
    Ok(PathBuf::from(local).join("ChatGPTToCodex-Tauri-Preview").join("isolated-home"))
}

fn config_home(root: &Payload) -> PathBuf {
    if SHARED_CLI {
        if let Ok(value) = std::env::var("XDG_CONFIG_HOME") {
            if !value.trim().is_empty() {
                return PathBuf::from(value.trim());
            }
        }
    }
    root.home.join(".config")
}

fn shared_payload() -> Result<Payload, String> {
    let (node, cli) = crate::cli_health::installed_windows_cli()
        .ok_or("설치된 C2C CLI를 찾지 못했습니다. Windows용 C2C CLI를 설치하세요.")?;
    let cloudflared = node.with_file_name("cloudflared.exe").canonicalize().ok().filter(|path| path.is_file());
    let canon = |path: PathBuf| path.canonicalize().map_err(|_| "설치된 C2C CLI 경로를 확인할 수 없습니다.".to_string());
    let home = runtime_home()?;
    let root = Payload {
        node: canon(node)?, cli: canon(cli)?, workspace: home.clone(), home, cloudflared,
    };
    let protocol = cli_command(&root, &["desktop-bridge"], Duration::from_secs(10)).unwrap_or(serde_json::Value::Null);
    validate_shared_cli_version(&protocol)?;
    Ok(root)
}

fn validate_shared_cli_version(protocol: &serde_json::Value) -> Result<(), String> {
    let expected = env!("C2C_CLI_VERSION");
    if protocol["protocol"] == 1 && protocol["version"] == expected {
        return Ok(());
    }
    let installed = protocol["version"].as_str().filter(|value|
        value.len() <= 40 && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || b".-+".contains(&byte)))
        .unwrap_or("확인 불가");
    Err(format!("CLI 버전: {installed} · 필요 버전: {expected}. 저장소에서 scripts\\Install-C2CCli.ps1 -Update를 실행하세요."))
}

fn payload() -> Result<Payload, String> {
    if !cfg!(target_os = "windows") {
        return Err("Tauri CLI 관리는 현재 Windows 전용입니다.".into());
    }
    if SHARED_CLI { return shared_payload(); }
    let exe = std::env::current_exe().map_err(|_| "Tauri 실행 위치를 찾지 못했습니다.")?;
    let directory = exe.parent().ok_or("프리뷰 EXE 경로가 유효하지 않습니다.")?;
    let local = std::env::var_os("LOCALAPPDATA").ok_or("LOCALAPPDATA를 확인할 수 없습니다.")?;
    payload_for(directory, &PathBuf::from(local))
}

fn state_record(root: &Payload) -> PathBuf {
    instance_record_path(&root.home)
}

fn instance_record_path(home: &Path) -> PathBuf {
    home.join(".local").join("share").join("chatgpt2codex")
        .join("runtime").join(format!("{INSTANCE}.json"))
}

fn expected_record(root: &Payload, record: &serde_json::Value) -> bool {
    // Never permit the preview to stop an instance which wasn't created
    // by this explicitly scoped, no-tunnel CLI bundle.
    let expected_cli = fs::canonicalize(&root.cli).ok();
    let observed_cli = record["entrypoint"].as_str()
        .and_then(|s| fs::canonicalize(s).ok());
    if SHARED_CLI {
        // The shared CLI verifies PID identity and tunnel ownership before
        // mutating the default instance, including when it was started in a terminal.
        return expected_cli.is_some() && expected_cli == observed_cli && record["name"] == INSTANCE
            && record["port"].as_u64().is_some_and(|port| (1..=65535).contains(&port))
            && record["host"] == "127.0.0.1"
            && matches!(record["tunnelMode"].as_str(), Some("none" | "cloudflare"));
    }
    // A pre-F5-C3 owned runtime may still be running in a user-selected
    // project. Accept that *existing* exact root for a guarded stop, while
    // all newly started preview servers use only the fixed owned workspace.
    // Both candidates are resolved by Rust/isolated CLI, never from WebView.
    let owned_workspace = fs::canonicalize(&root.workspace).ok();
    let observed_workspace = record["workspace"].as_str()
        .and_then(|s| fs::canonicalize(s).ok());
    // Fast path for every current Tauri-managed runtime: avoid querying the
    // Node CLI's selected repository on every status/health/ownership read.
    // The historical workspace compatibility check is only necessary for
    // records that do not point at the fixed, app-owned workspace.
    let workspace_owned = observed_workspace.as_ref().is_some_and(|observed| {
        owned_workspace.as_ref() == Some(observed) ||
            selected_workspace(root).ok().flatten()
                .and_then(|(_, path)| fs::canonicalize(path).ok()).as_ref() == Some(observed)
    });
    let active_port = record["port"].as_u64().and_then(|n| u16::try_from(n).ok()).unwrap_or(0);
    // The listener port may differ from the next start preference. CLI
    // operations still verify the actual process against this runtime record.
    let no_tunnel = record["tunnelMode"] == "none" &&
        record["tunnelPid"].is_null() &&
        record["publicUrl"] == format!("http://127.0.0.1:{active_port}");
    let quick_tunnel = root.cloudflared.is_some() && record["tunnelMode"] == "cloudflare" &&
        record["tunnelPid"].as_u64().is_some_and(|pid| pid > 0) &&
        record["publicUrl"].as_str().is_some_and(|origin| {
            crate::public_health::quick_tunnel_health_url(&format!("{origin}/mcp")).is_some() ||
            configured_named_hostname(root).ok().flatten().is_some_and(|host| origin == format!("https://{host}"))
        }) &&
        record["tunnelLogPath"].as_str().is_some_and(|log| {
            let expected = root.home.join(".local").join("share").join("chatgpt2codex")
                .join("logs").join(format!("{INSTANCE}.cloudflared.log"));
            fs::canonicalize(log).ok().is_some_and(|observed|
                fs::canonicalize(expected).ok().as_ref() == Some(&observed))
        });
    expected_cli.is_some() && expected_cli == observed_cli &&
        workspace_owned &&
        record["name"] == INSTANCE && active_port != 0 &&
        record["host"] == "127.0.0.1" && (no_tunnel || quick_tunnel)
}

fn record_if_any(root: &Payload) -> Result<Option<serde_json::Value>, String> {
    match fs::read(state_record(root)) {
        Ok(bytes) => {
            let v: serde_json::Value = serde_json::from_slice(&bytes)
                .map_err(|_| "인스턴스 기록이 유효하지 않아 서버를 조작하지 않습니다.")?;
            if !expected_record(root, &v) {
                // A detached serve --http process can write a provisional
                // record before 'c2c start' merges tunnel ownership metadata.
                // Never accept that partial record as authority to stop, rotate
                // or control a process: merely provide actionable diagnostics.
                if v["name"] == INSTANCE &&
                    v.get("tunnelMode").is_none() {
                    return Err("전용 MCP 시작 기록이 미완성입니다(tunnelMode 누락). 인스턴스 PID, 로컬 Health, Cloudflare 프로세스를 확인하세요. 안전한 소유권 확인 전 기록을 수정·삭제하거나 프로세스를 종료하지 않습니다.".into());
                }
                return Err(if SHARED_CLI {
                    "현재 서버가 설치된 C2C CLI의 인스턴스로 확인되지 않았습니다."
                } else {
                    "인스턴스 기록이 Tauri 소유로 확인되지 않아 조작을 거부했습니다."
                }.into());
            }
            Ok(Some(v))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("인스턴스 기록을 읽지 못했습니다.".into()),
    }
}

// Keep canonical paths for integrity/ownership checks. Node's Windows entry
// loader can fail with EISDIR/lstat on Rust's verbatim (\\?\) argv spelling.
// Convert only the already verified entrypoint at the process boundary.
fn node_entrypoint(path: &Path) -> PathBuf {
    #[cfg(windows)]
    if let Some(std::path::Component::Prefix(prefix)) = path.components().next() {
        use std::path::Prefix;
        use std::os::windows::ffi::{OsStrExt, OsStringExt};
        let wide: Vec<u16> = path.as_os_str().encode_wide().collect();
        match prefix.kind() {
            Prefix::VerbatimDisk(_) => {
                return PathBuf::from(std::ffi::OsString::from_wide(&wide[4..]));
            }
            Prefix::VerbatimUNC(_, _) => {
                let mut unc = vec![b'\\' as u16, b'\\' as u16];
                unc.extend_from_slice(&wide[8..]);
                return PathBuf::from(std::ffi::OsString::from_wide(&unc));
            }
            _ => {}
        }
    }
    path.to_path_buf()
}

fn stderr_category(bytes: &[u8]) -> &'static str {
    if bytes.is_empty() { return "empty"; }
    let text = String::from_utf8_lossy(bytes);
    if text.contains("Error: EISDIR:") && text.contains("lstat") {
        "node-eisdir-lstat"
    } else {
        "unclassified"
    }
}

struct CliDiagnostic {
    enabled: bool,
    command: &'static str,
    started: Instant,
    exit: Option<i32>,
    error: &'static str,
    stderr: &'static str,
}

impl CliDiagnostic {
    fn new(args: &[&str]) -> Self {
        Self {
            enabled: cfg!(debug_assertions)
                && std::env::var("C2C_CLI_DIAGNOSTICS").as_deref() == Ok("1"),
            // Never interpolate argv, paths, stdout, stderr or OS error text.
            command: match args.first().copied() {
                Some("owner-token") => "owner-token",
                Some("status") => "status",
                Some("config") => "config",
                Some("repository") => "repository",
                Some("catalog") => "catalog",
                Some("start") => "start",
                Some("stop") => "stop",
                _ => "other",
            },
            started: Instant::now(), exit: None, error: "spawn", stderr: "not-collected",
        }
    }

    fn summary(&self) -> String {
        format!("[c2c cli] command={} exit={:?} elapsed_ms={} error={} stderr={}",
            self.command, self.exit, self.started.elapsed().as_millis(), self.error, self.stderr)
    }
}

impl Drop for CliDiagnostic {
    fn drop(&mut self) {
        #[cfg(debug_assertions)]
        if self.enabled { eprintln!("{}", self.summary()); }
    }
}

fn cli_output(root: &Payload, args: &[&str], timeout: Duration, allow_nonzero: bool) -> Result<String, String> {
    cli_output_with_stdin(root, args, timeout, allow_nonzero, None)
}

fn cli_output_with_stdin(root: &Payload, args: &[&str], timeout: Duration,
                         allow_nonzero: bool, input: Option<&str>) -> Result<String, String> {
    let mut diagnostic = CliDiagnostic::new(args);
    let profiling = cfg!(debug_assertions) && std::env::var("C2C_CI_PERF_RUN").as_deref() == Ok("1");
    let process_started = Instant::now();
    let config = config_home(root);
    // Read-only list commands must work even before the preview workspace
    // has been initialized. Mutating operations always call ensure_workspace.
    let workdir = if root.workspace.is_dir() {
        root.workspace.as_path()
    } else {
        root.cli.parent().ok_or("검증된 CLI 작업 디렉터리를 찾지 못했습니다.")?
    };
    diagnostic.error = "entrypoint";
    let entrypoint = node_entrypoint(&root.cli);
    if fs::canonicalize(&entrypoint).ok().as_ref() != Some(&root.cli) {
        return Err("CLI 진입점 경로가 검증된 번들과 일치하지 않습니다.".into());
    }
    diagnostic.error = "spawn";
    let mut command = Command::new(&root.node);
    command.arg(entrypoint).args(args)
        .current_dir(workdir)
        .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped())
        .stderr(if profiling || diagnostic.enabled { Stdio::piped() } else { Stdio::null() });
    // A strict inherited-env allowlist prevents legacy C2C credentials,
    // Cloudflare tunnel tokens and host config from leaking into a child.
    command.env_clear();
    for name in ["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "LOCALAPPDATA"] {
        if let Some(value) = std::env::var_os(name) { command.env(name, value); }
    }
    command.env("USERPROFILE", &root.home)
        .env("HOME", &root.home)
        .env("XDG_CONFIG_HOME", &config);
    if profiling { command.env("C2C_CLI_PERF", "1"); }
    // The canonical CLI performs its own audited tunnel process ownership
    // checks. Supply an exact SHA-verified executable path, never PATH lookup.
    if let Some(binary) = &root.cloudflared {
        command.env("CHATGPT2CODEX_MANAGED_CLOUDFLARED", binary);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let mut child = command.spawn().map_err(|_| "번들 CLI를 실행할 수 없습니다.")?;
    let writer = input.map(|input| {
        let stdin = child.stdin.take();
        let bytes = input.as_bytes().to_vec();
        thread::spawn(move || stdin.is_some_and(|mut pipe| pipe.write_all(&bytes).is_ok()))
    });
    let stdout = child.stdout.take();
    let reader = thread::spawn(move || {
        let mut bytes = Vec::new();
        if let Some(pipe) = stdout {
            let _ = pipe.take((MAX_OUTPUT + 1) as u64).read_to_end(&mut bytes);
        }
        bytes
    });
    diagnostic.error = "wait";
    let stderr_reader = if profiling || diagnostic.enabled {
        let stderr = child.stderr.take();
        Some(thread::spawn(move || {
            let mut bytes = Vec::new();
            if let Some(mut pipe) = stderr {
                let _ = (&mut pipe).take(64 * 1024).read_to_end(&mut bytes);
                // Bound retained memory without breaking a verbose child's pipe.
                let _ = std::io::copy(&mut pipe, &mut std::io::sink());
            }
            bytes
        }))
    } else { None };
    let deadline = Instant::now() + timeout;
    let mut wait_failed = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break Some(s),
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(20)),
            Ok(None) => break None,
            Err(_) => { wait_failed = true; break None; }
        }
    };
    if status.is_none() {
        // Kill only the specific short-lived CLI command we started. The
        // detached managed MCP process, if spawned, is never force-killed.
        let _ = child.kill();
        let _ = child.wait();
    }
    let input_sent = writer.map_or(true, |writer| writer.join().unwrap_or(false));
    let bytes = reader.join().unwrap_or_default();
    if let Some(reader) = stderr_reader {
        let captured = reader.join().unwrap_or_default();
        diagnostic.stderr = stderr_category(&captured);
        // Only extract fixed error categories and numerical handler duration.
        // Never expose, persist or print raw stderr or its paths/credentials.
        let text = String::from_utf8_lossy(&captured);
        CI_CLI_HANDLER_MS.with(|value| value.set(parse_cli_perf_line(&text)));
    }
    if profiling {
        CI_CHILD_PROCESS_MS.with(|value| {
            value.set(Some(process_started.elapsed().as_secs_f64() * 1000.0))
        });
    }
    if status.is_none() {
        diagnostic.error = if wait_failed { "wait" } else { "timeout" };
        return Err("CLI 작업 시간이 초과됐습니다. 관리 상태를 새로 확인하세요.".into());
    }
    diagnostic.exit = status.and_then(|s| s.code());
    diagnostic.error = if status.is_some_and(|s| s.success()) { "none" } else { "exit" };
    if !allow_nonzero && !status.is_some_and(|s| s.success()) {
        if args.first() == Some(&"start") && bytes.len() <= MAX_OUTPUT &&
            serde_json::from_slice::<serde_json::Value>(&bytes).ok()
                .and_then(|value| value["code"].as_str().map(str::to_owned))
                .as_deref() == Some("QUICK_TUNNEL_RATE_LIMITED")
        {
            return Err("Cloudflare가 공개 주소 발급을 제한했습니다. 잠시 후 다시 시도하거나 외부 공개를 끄고 시작하세요.".into());
        }
        return Err("CLI가 요청을 거부했습니다. 기존 인스턴스와 충돌하거나 소유권을 확인하지 못했을 수 있습니다.".into());
    }
    if !input_sent { return Err("CLI에 입력을 전달하지 못했습니다.".into()); }
    if bytes.len() > MAX_OUTPUT {
        diagnostic.error = "output-limit";
        return Err("CLI 응답이 예상 범위를 초과했습니다.".into());
    }
    String::from_utf8(bytes).map_err(|_| {
        diagnostic.error = "utf8";
        "CLI 응답이 UTF-8이 아닙니다.".into()
    })
}

fn cli_command(root: &Payload, args: &[&str], timeout: Duration) -> Result<serde_json::Value, String> {
    let output = cli_output(root, args, timeout, false)?;
    serde_json::from_str(&output)
        .map_err(|_| "CLI가 유효한 상태 JSON을 반환하지 않았습니다.".into())
}

pub(crate) async fn change_owned_runtime_secret(name: String, value: Option<String>) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = payload()?;
        let _guard = MUTATION_LOCK.get_or_init(|| Mutex::new(())).lock()
            .map_err(|_| "비밀정보 변경을 시작할 수 없습니다.")?;
        if let Some(value) = value.as_deref() {
            if value.trim().is_empty() || value.len() > 4096 {
                return Err("비밀정보 값은 1~4096바이트여야 합니다.".into());
            }
            let output = cli_output_with_stdin(&root, &["secret", "set", &name, "--stdin"],
                Duration::from_secs(15), false, Some(value))?;
            let result: serde_json::Value = serde_json::from_str(&output)
                .map_err(|_| "비밀정보 저장을 확인할 수 없습니다.")?;
            if result["stored"] != true { return Err("비밀정보 저장을 확인할 수 없습니다.".into()); }
            return Ok(serde_json::json!({ "name": name, "stored": true }));
        }
        let result = cli_command(&root, &["secret", "remove", &name], Duration::from_secs(15))?;
        Ok(serde_json::json!({ "name": name, "removed": result["removed"] == true }))
    }).await.map_err(|_| "비밀정보 변경 작업에 실패했습니다.".to_string())?
}

#[derive(Deserialize, Serialize)]
struct ConfigImportChange {
    group: String,
    name: String,
    action: String,
}

#[derive(Serialize)]
pub struct ConfigImportPreview {
    serial: u64,
    changes: Vec<ConfigImportChange>,
}

struct PendingConfigImport {
    serial: u64,
    revision: String,
    input: String,
}

static CONFIG_IMPORT: Mutex<Option<PendingConfigImport>> = Mutex::new(None);
static CONFIG_IMPORT_SERIAL: AtomicU64 = AtomicU64::new(1);

#[tauri::command]
#[cfg(target_os = "windows")]
pub async fn export_owned_config(app: tauri::AppHandle) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_dialog::DialogExt;
        let root = payload()?;
        let data = cli_output(&root, &["config", "export"], Duration::from_secs(15), false)?;
        let bundle: serde_json::Value = serde_json::from_str(&data).map_err(|_| "구성 백업 응답을 확인할 수 없습니다.")?;
        if bundle["containsSecrets"] != false { return Err("자격 증명 제외 여부를 확인할 수 없습니다.".into()); }
        let selected = app.dialog().file().add_filter("JSON", &["json"])
            .set_file_name("c2c-config.json").blocking_save_file();
        let Some(selected) = selected else { return Ok(false); };
        let path = selected.into_path().map_err(|_| "백업 저장 위치를 확인할 수 없습니다.")?;
        let serial = CONFIG_IMPORT_SERIAL.fetch_add(1, Ordering::Relaxed);
        let temporary = path.with_extension(format!("c2c-{}-{serial}.tmp", std::process::id()));
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&temporary)
            .map_err(|_| "백업 파일을 만들 수 없습니다.")?;
        let written = file.write_all(data.as_bytes()).and_then(|_| file.sync_all());
        drop(file);
        if written.and_then(|_| fs::rename(&temporary, &path)).is_err() {
            let _ = fs::remove_file(&temporary);
            return Err("백업 파일을 저장할 수 없습니다.".into());
        }
        Ok(true)
    }).await.map_err(|_| "구성 백업 작업이 중단됐습니다.".to_string())?
}

#[tauri::command]
#[cfg(not(target_os = "windows"))]
pub async fn export_owned_config() -> Result<bool, String> {
    Err("Windows Tauri 앱에서만 구성 백업을 지원합니다.".into())
}

#[tauri::command]
#[cfg(target_os = "windows")]
pub async fn preview_owned_config_import(app: tauri::AppHandle) -> Result<Option<ConfigImportPreview>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_dialog::DialogExt;
        let root = payload()?;
        let selected = app.dialog().file().add_filter("JSON", &["json"]).blocking_pick_file();
        let Some(selected) = selected else { return Ok(None); };
        let path = selected.into_path().map_err(|_| "백업 파일을 확인할 수 없습니다.")?;
        let file = fs::File::open(path).map_err(|_| "백업 파일을 열 수 없습니다.")?;
        if !file.metadata().is_ok_and(|meta| meta.is_file()) { return Err("일반 JSON 파일을 선택하세요.".into()); }
        let mut bytes = Vec::new();
        file.take((MAX_OUTPUT + 1) as u64).read_to_end(&mut bytes)
            .map_err(|_| "백업 파일을 읽을 수 없습니다.")?;
        if bytes.len() > MAX_OUTPUT { return Err("백업 파일은 최대 128KB까지 가져올 수 있습니다.".into()); }
        let input = String::from_utf8(bytes).map_err(|_| "UTF-8 JSON 백업 파일을 선택하세요.")?;
        let input = input.trim_start_matches('\u{feff}').to_owned();
        let output = cli_output_with_stdin(&root, &["config", "import", "--stdin", "--preview"],
            Duration::from_secs(15), false, Some(&input))?;
        let value: serde_json::Value = serde_json::from_str(&output).map_err(|_| "가져오기 미리보기를 읽지 못했습니다.")?;
        let revision = value["revision"].as_str().filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or("미리보기 버전을 확인할 수 없습니다.")?.to_owned();
        let changes = serde_json::from_value(value["changes"].clone()).map_err(|_| "변경 항목을 읽지 못했습니다.")?;
        let serial = CONFIG_IMPORT_SERIAL.fetch_add(1, Ordering::Relaxed);
        *CONFIG_IMPORT.lock().map_err(|_| "가져오기 확인을 시작할 수 없습니다.")? =
            Some(PendingConfigImport { serial, revision, input });
        Ok(Some(ConfigImportPreview { serial, changes }))
    }).await.map_err(|_| "구성 미리보기 작업이 중단됐습니다.".to_string())?
}

#[tauri::command]
#[cfg(not(target_os = "windows"))]
pub async fn preview_owned_config_import() -> Result<Option<ConfigImportPreview>, String> {
    Err("Windows Tauri 앱에서만 구성 가져오기를 지원합니다.".into())
}

#[tauri::command]
pub async fn apply_owned_config_import(serial: u64) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = payload()?;
        let _guard = MUTATION_LOCK.get_or_init(|| Mutex::new(())).lock()
            .map_err(|_| "구성 변경을 시작할 수 없습니다.")?;
        if record_if_any(&root)?.is_some() { return Err("MCP를 중지한 다음 구성을 가져오세요.".into()); }
        let pending = {
            let mut choice = CONFIG_IMPORT.lock().map_err(|_| "가져오기 미리보기를 확인하지 못했습니다.")?;
            if choice.as_ref().map_or(true, |choice| choice.serial != serial) {
                return Err("파일을 다시 선택하고 변경 항목을 확인하세요.".into());
            }
            choice.take().ok_or("가져오기 미리보기가 없습니다.")?
        };
        cli_output_with_stdin(&root, &["config", "import", "--stdin", "--expect", &pending.revision],
            Duration::from_secs(20), false, Some(&pending.input))?;
        Ok(())
    }).await.map_err(|_| "구성 가져오기 작업이 중단됐습니다.".to_string())?
}

#[tauri::command]
pub fn cancel_owned_config_import(serial: u64) -> Result<(), String> {
    let mut pending = CONFIG_IMPORT.lock().map_err(|_| "가져오기 선택을 취소하지 못했습니다.")?;
    if pending.as_ref().is_some_and(|choice| choice.serial == serial) { *pending = None; }
    Ok(())
}

/// Only callers with a fixed native command whitelist may invoke this bridge.
/// Uses the same verified bundle, isolated HOME and serialized mutation lock.
/// The caller must never pass untrusted argv without validation.
pub(crate) fn parity_cli(args: &[String], mutating: bool, needs_owned_runtime: bool,
                         output_is_text: bool, allow_nonzero: bool) -> Result<String, String> {
    CI_CLI_HANDLER_MS.with(|value| value.set(None));
    CI_BUNDLE_VERIFY_MS.with(|value| value.set(None));
    CI_CHILD_PROCESS_MS.with(|value| value.set(None));
    let root = payload()?;
    if args.first().map(String::as_str) == Some("repository") &&
        args.get(1).map(String::as_str) == Some("discover") && !root.workspace.is_dir() {
        return Ok(r#"{"projects":[]}"#.into());
    }
    // The read-only CLI is authoritative for its own state and errors.
    // Avoid GUI-only workspace creation, PID/Health checks and extra CLI
    // config calls before forwarding simple status/catalog/log requests.
    let _guard = if mutating {
        let lock = MUTATION_LOCK.get_or_init(|| Mutex::new(()));
        Some(lock.lock().map_err(|_| "CLI 제어 잠금에 실패했습니다.")?)
    } else { None };
    if mutating {
        ensure_workspace(&root)?;
        let owned_record = record_if_any(&root)?;
        if needs_owned_runtime && owned_record.is_none() {
            return Err("Tauri 전용 MCP가 실행 중이 아닙니다. 재로드는 실행 중인 전용 서버에만 허용됩니다.".into());
        }
        if port_occupied(configured_port(&root)?) && owned_record.is_none() {
            return Err("전용 포트를 외부 프로세스가 사용 중입니다. CLI 설정 변경을 거부합니다.".into());
        }
    }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    // Windows project scans may take longer than a basic status/list
    // request. Give acknowledged reload (and profile/repository mutations
    // which auto-reload) enough time without relaxing process ownership.
    let timeout = if args.first().is_some_and(|verb|
        verb == "reload" || verb == "profile" || verb == "repository")
        { 65 } else if output_is_text { 35 } else { 25 };
    let text = cli_output(&root, &refs, Duration::from_secs(timeout), allow_nonzero)?;
    if output_is_text {
        Ok(text)
    } else {
        let _: serde_json::Value = serde_json::from_str(&text)
            .map_err(|_| "CLI가 유효한 JSON 응답을 반환하지 않았습니다.".to_string())?;
        Ok(text)
    }
}

/// One CLI-owned query replaces two serial bundle verifications and Node
/// launches for the project/profile overview. No native config parsing.
pub(crate) fn read_combined_catalog() -> Result<serde_json::Value, String> {
    let root = payload()?;
    cli_command(&root, &["catalog", "list", "--instance", INSTANCE], Duration::from_secs(20))
}

// The CLI does not expose a global mutable "profile use" command.
 // Only the canonical, instance-scoped repository selection is writable.
 fn valid_repository_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    (1..=64).contains(&bytes.len())
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes.iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(b))
        && !value.contains("..")
 }

fn selected_repository(root: &Payload) -> Result<Option<String>, String> {
    let config = cli_command(root, &["config", "show", "--instance", INSTANCE], Duration::from_secs(12))?;
    let selected = config["persisted"]["repository"].as_str().map(str::to_owned);
    if selected.as_ref().is_some_and(|id| !valid_repository_id(id)) {
        return Err("Tauri 전용 프로젝트 선택 정보가 유효하지 않습니다.".into());
    }
    Ok(selected)
}

fn registered_repository_path(root: &Payload, id: &str) -> Result<PathBuf, String> {
    if !valid_repository_id(id) {
        return Err("프로젝트 ID 형식이 유효하지 않습니다.".into());
    }
    let catalog = cli_command(root, &["repository", "list"], Duration::from_secs(12))?;
    let repositories = catalog["repositories"].as_array()
        .filter(|items| items.len() <= 128)
        .ok_or("Tauri 프로젝트 목록의 형식 또는 크기가 올바르지 않습니다.")?;
    let entry = repositories.iter().find(|item| item["id"] == id)
        .ok_or("선택한 프로젝트가 Tauri 전용 목록에 없습니다.")?;
    if entry["available"] != true {
        return Err("선택한 프로젝트의 디렉터리를 찾을 수 없습니다.".into());
    }
    let path = entry["root"].as_str().ok_or("프로젝트 경로를 읽을 수 없습니다.")?;
    let root = PathBuf::from(path);
    if !root.is_absolute() || !root.is_dir() {
        return Err("등록된 프로젝트 디렉터리가 유효하지 않습니다.".into());
    }
    fs::canonicalize(root).map_err(|_| "프로젝트 경로를 확인하지 못했습니다.".into())
}

pub(crate) async fn release_owned_project_lock(id: String) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = payload()?;
        let _guard = MUTATION_LOCK.get_or_init(|| Mutex::new(())).lock()
            .map_err(|_| "잠금 해제를 시작할 수 없습니다.")?;
        let project = registered_repository_path(&root, &id)?;
        let path = node_entrypoint(&project);
        let path = path.to_str().ok_or("프로젝트 경로를 확인할 수 없습니다.")?;
        cli_command(&root, &["lock", "release", path, "--force"], Duration::from_secs(15))
    }).await.map_err(|_| "프로젝트 잠금 해제에 실패했습니다.".to_string())?
}

fn selected_workspace(root: &Payload) -> Result<Option<(String, PathBuf)>, String> {
    selected_repository(root)?
        .map(|id| registered_repository_path(root, &id).map(|path| (id, path)))
        .transpose()
}

/// F5-C2 only: the native picker holds the folder; the WebView can supply
/// a bounded project id/name but NEVER a path or a CLI command.
pub(crate) fn verify_preview_bundle() -> Result<(), String> {
    payload().map(|_| ())
}

#[tauri::command]
pub async fn register_owned_discovered_repository(id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if !valid_repository_id(&id) { return Err("프로젝트 ID가 올바르지 않습니다.".into()); }
        let root = payload()?;
        let found = cli_command(&root,
            &["repository", "discover", "--instance", INSTANCE, "--workspace", "."],
            Duration::from_secs(15))?;
        let mut matches = found["projects"].as_array().ok_or("발견한 프로젝트를 읽지 못했습니다.")?
            .iter().filter(|project| project["projectId"] == id);
        let project = matches.next().ok_or("발견 목록이 바뀌었습니다. 다시 검색하세요.")?;
        if matches.next().is_some() { return Err("ID가 중복됩니다. 프로젝트 추가에서 폴더를 선택하세요.".into()); }
        let folder = project["root"].as_str().ok_or("프로젝트 경로를 확인하지 못했습니다.")?;
        let workspace = fs::canonicalize(&root.workspace).map_err(|_| "작업공간을 확인하지 못했습니다.")?;
        let folder = fs::canonicalize(folder).map_err(|_| "프로젝트 폴더를 확인하지 못했습니다.")?;
        if !folder.starts_with(&workspace) { return Err("작업공간 밖의 프로젝트입니다.".into()); }
        let name = project["name"].as_str().ok_or("프로젝트 이름을 확인하지 못했습니다.")?;
        register_picked_repository(&folder, &id, name)
    }).await.map_err(|_| "발견한 프로젝트 등록에 실패했습니다.".to_string())?
}

pub(crate) fn register_picked_repository(folder: &Path, id: &str, name: &str) -> Result<(), String> {
    if !valid_repository_id(id) {
        return Err("프로젝트 ID는 영문 소문자·숫자로 시작하며 64자 이하여야 합니다.".into());
    }
    if name.is_empty() || name.len() > 160 || name.starts_with('-')
        || name.chars().any(char::is_control) {
        return Err("프로젝트 표시 이름의 형식이 올바르지 않습니다.".into());
    }

    let root = payload()?;
    let lock = MUTATION_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = lock.lock().map_err(|_| "프로젝트 등록 잠금을 얻지 못했습니다.")?;
    ensure_workspace(&root)?;
    // The canonical CLI 'repository add' can live-reload its own catalogs;
    // forbid running/stale owned runtime records so registration is inert.
    if record_if_any(&root)?.is_some() || port_occupied(configured_port(&root)?) {
        return Err("전용 서버가 실행 중이거나 인스턴스 기록이 있습니다. 정상 종료 후 다시 시도하세요.".into());
    }

    let canonical = fs::canonicalize(folder)
        .map_err(|_| "선택한 프로젝트 폴더를 확인할 수 없습니다.".to_string())?;
    if !canonical.is_dir() {
        return Err("선택한 경로가 디렉터리가 아닙니다.".into());
    }
    // Match the canonical Node CLI's inspectProjectRoot project-marker policy.
    // A random document/download directory is not a runnable C2C project.
    const PROJECT_MARKERS: &[&str] = &[
        ".git", "package.json", "pubspec.yaml", "go.mod",
        "Cargo.toml", "requirements.txt", ".chatgpt2codex",
    ];
    if !PROJECT_MARKERS.iter().any(|marker| canonical.join(marker).exists()) {
        return Err("개발 프로젝트로 인식되지 않는 폴더입니다. .git, package.json, requirements.txt 등 프로젝트 식별 파일이 있는 폴더를 선택하세요.".into());
    }
    let full_path = canonical.to_str().ok_or("프로젝트 경로의 문자를 인식하지 못했습니다.")?;

    let existing = cli_command(&root, &["repository", "list"], Duration::from_secs(12))?;
    let items = existing["repositories"].as_array()
        .filter(|items| items.len() < 128)
        .ok_or("Tauri 전용 프로젝트 목록이 유효하지 않거나 가득 찼습니다.")?;
    for item in items {
        if item["id"] == id {
            return Err("같은 ID의 Tauri 전용 프로젝트가 이미 등록돼 있습니다.".into());
        }
        if let Some(path) = item["root"].as_str() {
            if fs::canonicalize(path).ok().as_ref() == Some(&canonical) {
                return Err("해당 폴더는 Tauri 전용 프로젝트로 이미 등록돼 있습니다.".into());
            }
        }
    }

    // No shell, no legacy executable, no default/home namespace, no tunnel.
    let registered = cli_command(
        &root, &["repository", "add", full_path, "--id", id, "--name", name],
        Duration::from_secs(20)
    )?;
    if registered["added"] != true || registered["id"] != id
        || registered["name"] != name {
        return Err("CLI가 프로젝트 등록을 확인하지 못했습니다. 목록을 새로 확인하세요.".into());
    }
    let after = cli_command(&root, &["repository", "list"], Duration::from_secs(12))?;
    let confirmed = after["repositories"].as_array()
        .and_then(|items| items.iter().find(|item| item["id"] == id));
    let Some(confirmed) = confirmed else {
        return Err("등록 후 목록에서 프로젝트를 확인하지 못했습니다.".into());
    };
    let observed = confirmed["root"].as_str()
        .and_then(|value| fs::canonicalize(value).ok());
    if observed.as_ref() != Some(&canonical) || confirmed["available"] != true {
        return Err("등록 경로 또는 디렉터리 상태가 일치하지 않습니다.".into());
    }
    Ok(())
}

// F5-C3: removing a repository means only unregistering its ID from the
// isolated Tauri CLI catalog. It must never touch the physical project folder.
fn validate_unregistration(
    id: &str,
    repositories: &[serde_json::Value],
) -> Result<(), String> {
    if !valid_repository_id(id) {
        return Err("프로젝트 ID가 올바르지 않습니다.".into());
    }
    if repositories.len() > 128 {
        return Err("프로젝트 목록이 허용 범위를 초과해 제거하지 않습니다.".into());
    }
    if repositories.iter().filter(|item| item["id"] == id).count() != 1 {
        return Err("제거하려는 프로젝트가 목록에 정확히 한 번 등록된 상태가 아닙니다. 목록을 새로 확인하세요.".into());
    }
    Ok(())
}

fn unregister_repository(root: &Payload, id: &str) -> Result<(), String> {
    if !valid_repository_id(id) {
        return Err("프로젝트 ID가 올바르지 않습니다.".into());
    }
    let lock = MUTATION_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = lock.lock().map_err(|_| "프로젝트 제거 잠금을 얻지 못했습니다.")?;
    ensure_workspace(root)?;
    // Even a stale runtime record must block deletion. We never stop or
    // restart a process, and never touch default:7979 or its config files.
    if record_if_any(root)?.is_some() || port_occupied(configured_port(root)?) {
        return Err("서버 포트가 사용 중이거나 인스턴스 기록이 남아 있습니다. 정상 종료한 뒤 목록 제거를 진행하세요.".into());
    }
    let catalog = cli_command(root, &["repository", "list"], Duration::from_secs(12))?;
    let repositories = catalog["repositories"].as_array()
        .ok_or("Tauri 전용 프로젝트 목록을 읽지 못했습니다.")?;
    validate_unregistration(id, repositories)?;
    // Only the fixed CLI 'repository remove <id>' verb is allowed. No shell,
    // filesystem deletion, arbitrary path, credential, or tunnel operation.
    let result = cli_command(root, &["repository", "remove", id], Duration::from_secs(20))?;
    if result["removed"] != true || result["id"] != id {
        return Err("CLI가 프로젝트 등록 해제를 확인하지 못했습니다. 목록을 다시 확인하세요.".into());
    }
    let afterward = cli_command(root, &["repository", "list"], Duration::from_secs(12))?;
    let remaining = afterward["repositories"].as_array()
        .ok_or("제거 후 프로젝트 목록 형식을 확인하지 못했습니다.")?;
    if remaining.iter().any(|item| item["id"] == id) {
        return Err("등록 해제 후에도 프로젝트가 목록에 남아 있습니다. 목록을 새로 확인하세요.".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn unregister_owned_repository(id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = payload()?;
        unregister_repository(&root, &id)
    }).await.map_err(|_| "프로젝트 등록 해제 작업이 중단됐습니다.".to_string())?
}

#[cfg(test)]
mod f5c3_unregistration_tests {
    use super::*;
    #[test]
    fn named_tunnel_settings_require_a_dns_hostname_and_token() {
        assert!(valid_named_hostname("mcp.example.com"));
        assert!(valid_tunnel_token("abcdefghijk-uvwxyz0123456789"));
        for hostname in ["127.0.0.1", "localhost", "app.internal", "foo.trycloudflare.com",
            "https://mcp.example.com", "mcp.example.com:443", "mcp.example.com/path", "-mcp.example.com"] {
            assert!(!valid_named_hostname(hostname), "{hostname}");
        }
        assert!(!valid_tunnel_token("token with spaces"));
    }

    #[test]
    fn rejects_invalid_missing_and_ambiguous_project_ids() {
        let entries = vec![serde_json::json!({"id":"first","available":true}),
                           serde_json::json!({"id":"gone","available":false})];
        assert!(validate_unregistration("first", &entries).is_ok());
        assert!(validate_unregistration("../other", &entries).is_err());
        assert!(validate_unregistration("not-here", &entries).is_err());
        assert!(validate_unregistration("first", &[entries[0].clone(), entries[0].clone()]).is_err());
        assert!(validate_unregistration("gone", &entries).is_ok());
        assert!(validate_unregistration("first", &vec![entries[0].clone(); 129]).is_err());
    }
}

fn ensure_workspace(root: &Payload) -> Result<(), String> {
    if SHARED_CLI { return Ok(()); }
    fs::create_dir_all(&root.home).map_err(|_| "격리된 CLI 저장 공간을 만들지 못했습니다.")?;
    fs::create_dir_all(root.home.join(".config")).map_err(|_| "격리 설정 디렉터리를 만들지 못했습니다.")?;
    fs::create_dir_all(&root.workspace).map_err(|_| "격리 작업 공간을 만들지 못했습니다.")?;
    let marker = root.workspace.join("package.json");
    if !marker.exists() {
        fs::write(marker, "{\"name\":\"c2c-tauri-preview\",\"private\":true}\n")
            .map_err(|_| "격리 작업 공간을 초기화하지 못했습니다.")?;
    }
    Ok(())
}

fn owner_configured(root: &Payload) -> Result<bool, String> {
    let value = cli_command(root, &["owner-token", "--status"], Duration::from_secs(10))?;
    value["configured"].as_bool().ok_or("토큰 설정 상태를 읽지 못했습니다.".into())
}

fn port_occupied(port: u16) -> bool {
    TcpStream::connect_timeout(
        &SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port),
        Duration::from_millis(250),
    ).is_ok()
}


// The credential store retains only a hash; the old token cannot be copied.
// Rotation is allowed only with no Tauri-owned runtime record or live port,
// because the CLI also clears previously issued OAuth clients/tokens.
fn rotation_preflight(record_exists: bool, port_busy: bool) -> Result<(), &'static str> {
    if record_exists || port_busy {
        Err("Owner Token 재발급 전 Tauri 전용 MCP를 정상 중지하세요. 실행 중이거나 인스턴스 기록이 남아 있습니다.")
    } else {
        Ok(())
    }
}

#[derive(serde::Deserialize)]
struct NamedTunnelConfig {
    hostname: String,
    token: String,
}

fn named_tunnel_path(root: &Payload) -> PathBuf {
    root.home.join(".config").join("named-tunnel.dpapi")
}

fn valid_named_hostname(host: &str) -> bool {
    let labels: Vec<_> = host.split('.').collect();
    host.len() <= 253 && labels.len() >= 2 &&
        labels.last().is_some_and(|label| label.bytes().any(|byte| byte.is_ascii_lowercase())) &&
        !["local", "localhost", "internal", "test", "invalid"].iter().any(|suffix| labels.last() == Some(suffix)) &&
        host != "trycloudflare.com" && !host.ends_with(".trycloudflare.com") &&
        labels.iter().all(|label| !label.is_empty() && label.len() <= 63 &&
            !label.starts_with('-') && !label.ends_with('-') &&
            label.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-'))
}

fn valid_tunnel_token(token: &str) -> bool {
    (20..=4096).contains(&token.len()) && token.bytes().all(|byte|
        byte.is_ascii_alphanumeric() || b"-_+/=.".contains(&byte))
}

fn named_tunnel(root: &Payload) -> Result<Option<NamedTunnelConfig>, String> {
    let bytes = match fs::read(named_tunnel_path(root)) {
        Ok(bytes) if bytes.len() <= 8192 => bytes,
        Ok(_) => return Err("저장된 고정 도메인 설정이 올바르지 않습니다.".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("고정 도메인 설정을 읽지 못했습니다.".into()),
    };
    let decoded = crate::migration_backup::dpapi::decrypt(&bytes)?;
    let config: NamedTunnelConfig = serde_json::from_slice(&decoded)
        .map_err(|_| "저장된 고정 도메인 설정이 올바르지 않습니다.")?;
    if !valid_named_hostname(&config.hostname) || !valid_tunnel_token(&config.token) {
        return Err("저장된 고정 도메인 설정이 올바르지 않습니다.".into());
    }
    Ok(Some(config))
}

fn configured_named_hostname(root: &Payload) -> Result<Option<String>, String> {
    let file = config_home(root).join("chatgpt2codex").join("config.json");
    match fs::read(file) {
        Ok(bytes) => {
            let config: serde_json::Value = serde_json::from_slice(&bytes)
                .map_err(|_| "공통 서버 설정의 형식이 올바르지 않습니다.")?;
            let scope = &config["instances"][INSTANCE];
            let defaults = &config["defaults"];
            let mode = scope.get("publicAddressMode").or_else(|| defaults.get("publicAddressMode"));
            if mode.and_then(|value| value.as_str()) == Some("quick") { return Ok(None); }
            if let Some(hostname) = scope.get("publicHostname").or_else(|| defaults.get("publicHostname")) {
                let host = hostname.as_str().unwrap_or("").trim().to_ascii_lowercase();
                if !valid_named_hostname(&host) { return Err("저장된 고정 도메인이 올바르지 않습니다.".into()); }
                return Ok(Some(host));
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err("공통 서버 설정을 읽지 못했습니다.".into()),
    }
    if SHARED_CLI { return Ok(None); }
    Ok(named_tunnel(root)?.map(|config| config.hostname))
}

#[tauri::command]
pub async fn inspect_owned_named_tunnel() -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let root = payload()?;
        let value = cli_command(&root, &["public", "config", "show", "--instance", INSTANCE], Duration::from_secs(15))?;
        Ok(value["hostname"].as_str().map(str::to_owned))
    }).await.map_err(|_| "고정 도메인 설정을 확인하지 못했습니다.".to_string())?
}

#[tauri::command]
pub async fn set_owned_named_tunnel(hostname: Option<String>, token: Option<String>) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let lock = MUTATION_LOCK.get_or_init(|| Mutex::new(()));
        let _guard = lock.lock().map_err(|_| "서버 설정을 변경할 수 없습니다.")?;
        let root = payload()?;
        if record_if_any(&root)?.is_some() {
            return Err("MCP를 중지한 후 공개 주소를 변경하세요.".into());
        }
        let Some(hostname) = hostname else {
            cli_command(&root, &["public", "config", "quick", "--instance", INSTANCE], Duration::from_secs(15))?;
            return Ok(None);
        };
        let hostname = hostname.trim().to_ascii_lowercase();
        let token = token.as_deref().unwrap_or("").trim();
        if !valid_named_hostname(&hostname) || !valid_tunnel_token(token) {
            return Err("Cloudflare 호스트 이름과 터널 토큰을 확인하세요.".into());
        }
        let output = cli_output_with_stdin(&root,
            &["public", "config", "named", &hostname, "--stdin", "--instance", INSTANCE],
            Duration::from_secs(15), false, Some(token))?;
        let value: serde_json::Value = serde_json::from_str(&output)
            .map_err(|_| "CLI 공개 주소 설정 응답을 읽지 못했습니다.")?;
        if value["hostname"] != hostname { return Err("고정 도메인 저장을 확인하지 못했습니다.".into()); }
        Ok(Some(hostname))
    }).await.map_err(|_| "고정 도메인 설정을 변경하지 못했습니다.".to_string())?
}

pub(crate) fn owned_named_connector(connector: &str) -> bool {
    payload().ok().and_then(|root| configured_named_hostname(&root).ok().flatten())
        .is_some_and(|host| connector == format!("https://{host}/mcp"))
}

fn status(root: &Payload) -> Result<ManagedResult, String> {
    let ready = owner_configured(root)?;
    let state = cli_command(root, &["status", "--instance", INSTANCE], Duration::from_secs(10))?;
    let running = state["alive"] == true && state["healthy"] == true;
    let tunnel_running = running && state["tunnelAlive"] == true
        && state["tunnelMode"] == "cloudflare";
    let connector = if tunnel_running {
        state["publicUrl"].as_str()
            .map(|origin| format!("{origin}/mcp"))
            .filter(|url| crate::public_health::quick_tunnel_health_url(url).is_some() ||
                configured_named_hostname(root).ok().flatten().is_some_and(|host| url == &format!("https://{host}/mcp")))
    } else { None };
    let mut result = response(true, ready, running, if tunnel_running {
        "MCP와 Cloudflare 터널이 실행 중입니다. 공개 HTTPS Health는 별도로 확인해야 합니다."
    } else if running {
        "로컬 MCP 서버가 정상 동작하고 있습니다."
    } else if !ready {
        "MCP를 사용하려면 먼저 Owner Token을 설정하세요."
    } else {
        "MCP 서버가 중지돼 있습니다."
    });
    result.configured_port = configured_port(root)?;
    result.port = if state["alive"] == true {
        state["port"].as_u64().and_then(|n| u16::try_from(n).ok()).unwrap_or(result.configured_port)
    } else { result.configured_port };
    result.tunnel_capable = root.cloudflared.is_some();
    result.token_copy_available = ready && crate::owner_token_vault::available(&root.home);
    result.tunnel_running = tunnel_running;
    result.public_connector = connector;
    Ok(result)
}

/// Read-only and instance-owned: never use the installed WinForms health
/// probe for the Tauri public Quick Tunnel. No arbitrary WebView URL accepted.
pub(crate) fn owned_public_connector() -> Result<Option<String>, String> {
    let root = payload()?;
    let result = status(&root)?;
    if result.running && result.tunnel_running {
        Ok(result.public_connector)
    } else {
        Ok(None)
    }
}

pub(crate) fn owned_quick_tunnel_health() -> Result<serde_json::Value, String> {
    let root = payload()?;
    let mut args = vec!["health", "--instance", INSTANCE, "--quick-tunnel-check"];
    let named = configured_named_hostname(&root)?;
    if let Some(host) = named.as_deref() { args.extend(["--named-health-host", host]); }
    let raw = cli_output(&root, &args, Duration::from_secs(15), true)?;
    serde_json::from_str(&raw).map_err(|_| "CLI 공개 상태 응답을 읽지 못했습니다.".into())
}

fn start_owned_at_port(root: &Payload, port: u16, public_start: bool) -> Result<(), String> {
    if port_occupied(port) {
        return Err(format!("포트 {port}이(가) 이미 사용 중입니다. 다른 프로세스는 종료하지 않습니다."));
    }
    if public_start && root.cloudflared.is_none() {
        return Err("검증된 Cloudflare Quick Tunnel 번들이 없습니다.".into());
    }
    let tunnel_mode = if public_start { "cloudflare" } else { "none" };
    let port_text = port.to_string();
    let mut args = vec!["start", "--instance", INSTANCE,
        "--host", "127.0.0.1", "--port", port_text.as_str(), "--tunnel", tunnel_mode];
    if !SHARED_CLI {
        args.extend(["--workspace", root.workspace.to_str().ok_or("유효하지 않은 경로입니다.")?]);
    }
    if public_start && !SHARED_CLI {
        // Only the isolated preview may defer the CLI's blocking public HTTPS
        // retry loop. The GUI checks HTTPS separately with its pinned native
        // Quick Tunnel probe; never represent an unverified URL as healthy.
        args.push("--defer-public-health");
    }
    let started = cli_command(root, &args,
        Duration::from_secs(if public_start { 100 } else { 35 }))?;
    if started["started"] != true || started["healthy"] != true ||
        started["port"].as_u64() != Some(u64::from(port)) {
        return Err("CLI의 시작 및 Health 확인에 실패했습니다.".into());
    }
    if record_if_any(root)?.as_ref()
        .and_then(|r| r["port"].as_u64()) != Some(u64::from(port)) {
        return Err("시작됐지만 요청한 포트의 인스턴스 소유권 기록을 확인하지 못했습니다.".into());
    }
    Ok(())
}

fn configure_owned_port(next: u16) -> Result<ManagedResult, String> {
    if next == 0 { return Err("포트는 1~65535 사이의 정수여야 합니다.".into()); }
    let root = payload()?;
    ensure_workspace(&root)?;
    let lock = MUTATION_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = lock.lock().map_err(|_| "서버 포트 변경 잠금을 획득하지 못했습니다.")?;
    if configured_port(&root)? != next {
        persist_port(&root, next)?;
    }
    status(&root)
}

#[tauri::command]
pub async fn set_owned_port(port: u16) -> Result<ManagedResult, String> {
    tauri::async_runtime::spawn_blocking(move || configure_owned_port(port))
        .await.map_err(|_| "포트 변경 작업을 완료하지 못했습니다.".to_string())?
}

fn operate(root: Payload, action: &str) -> Result<ManagedResult, String> {
    // Status is read-only and must be as cheap as the same canonical CLI
    // command in a terminal. No workspace setup or mutation lock is needed.
    if action == "status" { return status(&root); }
    ensure_workspace(&root)?;
    let lock = MUTATION_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = lock.lock().map_err(|_| "CLI 제어 잠금에 실패했습니다.")?;
    match action {
        "prepare" => {
            if owner_configured(&root)? {
                return Err("전용 Owner Token이 이미 설정됐습니다. 토큰을 임의로 재발급하지 않습니다.".into());
            }
            let result = cli_command(&root, &["owner-token", "--generate"], Duration::from_secs(10))?;
            let token = result["ownerToken"].as_str()
                .ok_or("CLI가 새 토큰을 반환하지 않았습니다.")?;
            let mut value = response(true, true, false,
                "전용 Owner Token을 생성했습니다. 한 번만 보여주므로 안전하게 보관하세요.");
            value.port = configured_port(&root)?;
            value.configured_port = value.port;
            // The canonical CLI persists only SHA-256; the optional DPAPI vault
            // allows safe later copying without reissuing a token.
            value.token_copy_available = crate::owner_token_vault::store(&root.home, token).is_ok();
            if !value.token_copy_available {
                value.details.push_str(" Windows 암호화 보관에 실패했으므로 이번 일회성 토큰을 반드시 복사해 보관하세요.");
            }
            value.one_time_owner_token = Some(token.to_string());
            value.tunnel_capable = root.cloudflared.is_some();
            Ok(value)
        }
        "rotate-token" => {
            if !owner_configured(&root)? {
                return Err("기존 Owner Token이 없습니다. 전용 인스턴스 준비를 사용하세요.".into());
            }
            rotation_preflight(record_if_any(&root)?.is_some(), port_occupied(configured_port(&root)?))?;
            // Only the isolated preview HOME. The CLI never returns the
            // previous token; --rotate stores the new hash and invalidates
            // previously approved OAuth clients. No process is restarted.
            let result = cli_command(&root, &["owner-token", "--rotate"], Duration::from_secs(15))?;
            let token = result["ownerToken"].as_str()
                .filter(|token| token.len() >= 20 && token.bytes().all(|b|
                    b.is_ascii_alphanumeric() || b == b'-' || b == b'_'))
                .ok_or("재발급 응답에 새 토큰이 없어 복구할 수 없습니다. 재발급 상태를 확인하세요.")?;
            if result["configured"] != true || result["rotated"] != true || !owner_configured(&root)? {
                return Err("새 Owner Token 설정을 검증하지 못했습니다. 연결을 재설정하기 전에 상태를 확인하세요.".into());
            }
            let mut value = response(true, true, false,
                "Tauri 전용 Owner Token을 재발급했습니다. 기존 OAuth 승인은 무효화됐으며 ChatGPT를 다시 연결해야 합니다.");
            value.port = configured_port(&root)?;
            value.configured_port = value.port;
            // The canonical CLI persists only SHA-256; the optional DPAPI vault
            // allows safe later copying without reissuing a token.
            value.token_copy_available = crate::owner_token_vault::store(&root.home, token).is_ok();
            if !value.token_copy_available {
                value.details.push_str(" Windows 암호화 보관에 실패했으므로 이번 일회성 토큰을 반드시 복사해 보관하세요.");
            }
            value.one_time_owner_token = Some(token.to_string());
            value.tunnel_capable = root.cloudflared.is_some();
            Ok(value)
        }
        "public-on" | "public-off" => {
            if action == "public-on" && root.cloudflared.is_none() {
                return Err("검증된 Cloudflare 터널 실행 파일이 없습니다.".into());
            }
            let record = record_if_any(&root)?.ok_or("실행 중인 MCP를 찾을 수 없습니다.")?;
            let enable = action == "public-on";
            let args = ["public", if enable { "on" } else { "off" }, "--instance", INSTANCE];
            let result = cli_command(&root, &args, Duration::from_secs(85))?;
            if result["pid"] != record["pid"] || result["publicUrl"].is_string() != enable {
                return Err("CLI에서 외부 공개 변경을 확인하지 못했습니다.".into());
            }
            status(&root)
        }
        "start" | "start-public" | "stop" | "restart" => {
            let ready = owner_configured(&root)?;
            if !ready { return Err("먼저 전용 인스턴스 준비를 완료하세요.".into()); }
            let record = record_if_any(&root)?;
            if action == "start-public" && root.cloudflared.is_none() {
                return Err("검증된 Cloudflare Quick Tunnel 번들이 없습니다.".into());
            }
            if (action == "start" || action == "start-public") && record.is_some() {
                let value = status(&root)?;
                if value.running && action == "start-public" && !value.tunnel_running {
                    return Err("로컬 전용 MCP가 이미 실행 중입니다. 안전하게 중지한 후 공개 연결을 시작하세요.".into());
                }
                if value.running { return Ok(value); }
                return Err("기존 인스턴스 기록이 있습니다. 수동으로 상태를 확인하세요.".into());
            }
            if action != "start" && action != "start-public" && record.is_none() {
                return if action == "stop" {
                    status(&root)
                } else {
                    Err("재시작할 전용 인스턴스가 없습니다.".into())
                };
            }
            let next_port = if action == "stop" { None } else { Some(configured_port(&root)?) };
            if let Some(port) = next_port.filter(|_| action == "restart") {
                let active_port = record.as_ref().and_then(|value| value["port"].as_u64());
                if active_port != Some(u64::from(port)) && port_occupied(port) {
                    return Err(format!("다음 포트 {port}이(가) 이미 사용 중입니다. 기존 MCP는 계속 실행됩니다."));
                }
            }
            if action == "stop" || action == "restart" {
                // Actual PID is independently verified by the audited CLI
                // Windows CIM commandline+creation-time ownership guard.
                let stopped = cli_command(
                    &root, &["stop", "--instance", INSTANCE], Duration::from_secs(30)
                )?;
                if stopped["stopped"] != true {
                    return Err("CLI가 인스턴스 중지를 확인하지 못했습니다.".into());
                }
            }
            if let Some(port) = next_port {
                let was_public = action == "restart" && record.as_ref().is_some_and(|v|
                    v["tunnelMode"] == "cloudflare");
                start_owned_at_port(&root, port,
                    action == "start-public" || was_public)?;
            }
            status(&root)
        }
        _ => Err("허용되지 않은 CLI 명령입니다.".into()),
    }
}

/// Opt-in update/complete-exit action. Does not exit the UI on failure.
/// The CLI owns PID identity verification, termination, and runtime cleanup.
/// The bridge must not repeat those checks with a separate UI-owned loop.
fn cli_stop_allows_exit(result: &serde_json::Value) -> bool {
    result["instance"] == INSTANCE &&
        (result["stopped"] == true ||
         (result["stopped"] == false && result["reason"] == "not-running"))
}

pub(crate) fn stop_owned_for_complete_exit() -> Result<(), String> {
    if SHARED_CLI {
        let record = instance_record_path(&runtime_home()?);
        if matches!(fs::symlink_metadata(record), Err(error) if error.kind() == std::io::ErrorKind::NotFound) {
            return Ok(());
        }
    }
    let root = payload()?;
    let lock = MUTATION_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = lock.lock().map_err(|_| "CLI 제어 잠금에 실패했습니다.")?;
    if SHARED_CLI { record_if_any(&root)?; }
    let result = cli_command(
        &root, &["stop", "--instance", INSTANCE], Duration::from_secs(30)
    )?;
    if !cli_stop_allows_exit(&result) {
        return Err("전용 MCP 중지가 확인되지 않았습니다. 앱은 종료하지 않습니다.".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn manage_owned_cli(action: String) -> Result<ManagedResult, String> {
    if !matches!(action.as_str(), "status" | "prepare" | "rotate-token" | "start" | "start-public" | "public-on" | "public-off" | "stop" | "restart") {
        return Err("허용되지 않은 CLI 작업입니다.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let started = Instant::now();
        let log_action = matches!(action.as_str(), "start-public" | "public-on" | "public-off" | "stop" | "restart");
        if log_action {
            crate::public_health::log_public_diagnostic(&action, "requested", started);
        }
        let (result, outcome) = match payload() {
            Ok(root) => {
                let result = operate(root, &action);
                let outcome = match &result {
                    Ok(_) => "ok",
                    Err(message) if message.starts_with("Cloudflare가 공개 주소 발급을 제한했습니다.") => "http_429",
                    Err(_) => "operation_failed",
                };
                (result, outcome)
            }
            Err(error) => (Err(error), "bundle_check_failed"),
        };
        if log_action {
            crate::public_health::log_public_diagnostic(&action, outcome, started);
        }
        result
    })
    .await
    .map_err(|_| "CLI 수명주기 작업이 실패했습니다.".to_owned())?
}

/// Native clipboard copy; the DPAPI-protected token never reaches the WebView.
#[tauri::command]
pub async fn copy_owned_owner_token(window: tauri::WebviewWindow) -> Result<(), String> {
    // OpenClipboard(NULL) followed by EmptyClipboard breaks SetClipboardData.
    // Use this authenticated Tauri window as the native clipboard owner.
    #[cfg(windows)]
    let owner_window = window.hwnd()
        .map_err(|_| "Tauri 창 핸들을 확인하지 못했습니다.".to_string())?.0 as usize;
    #[cfg(not(windows))]
    let owner_window = { let _ = window; 0usize };
    tauri::async_runtime::spawn_blocking(move || {
        let root = payload()?;
        let lock = MUTATION_LOCK.get_or_init(|| Mutex::new(()));
        let _guard = lock.lock().map_err(|_| "Owner Token 제어 잠금을 획득하지 못했습니다.")?;
        crate::owner_token_vault::copy_to_clipboard(&root.home, owner_window)
    }).await.map_err(|_| "토큰 복사 작업이 실패했습니다.".to_owned())?
}

/// Import requires an exact candidate matching this Tauri-only owner's hash.
#[tauri::command]
pub async fn register_owned_owner_token(candidate: String) -> Result<bool, String> {
    if candidate.len() > 160 { return Err("Owner Token 길이가 올바르지 않습니다.".into()); }
    tauri::async_runtime::spawn_blocking(move || {
        let root = payload()?;
        let lock = MUTATION_LOCK.get_or_init(|| Mutex::new(()));
        let _guard = lock.lock().map_err(|_| "Owner Token 제어 잠금을 획득하지 못했습니다.")?;
        crate::owner_token_vault::store(&root.home, &candidate)?;
        Ok(true)
    }).await.map_err(|_| "토큰 암호화 등록 작업이 실패했습니다.".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diagnostics_never_echo_arguments_or_stderr() {
        let diagnostic = CliDiagnostic::new(&["owner-token", "--set-stdin", "private-token"]);
        let report = diagnostic.summary();
        assert!(report.contains("command=owner-token"));
        assert!(!report.contains("private-token"));
        assert_eq!(stderr_category(b"Error: EISDIR: illegal operation on a directory, lstat 'C:\\private'"), "node-eisdir-lstat");
        assert_eq!(stderr_category(b"token=private C:\\private EISDIR"), "unclassified");
        assert_eq!(stderr_category(b""), "empty");
        assert_eq!(CliDiagnostic::new(&["private-token"]).command, "other");
    }

    #[cfg(windows)]
    #[test]
    fn node_entrypoint_preserves_windows_drive_and_unc_paths() {
        for (input, expected) in [
            (r"\\?\C:\preview\cli.js", r"C:\preview\cli.js"),
            (r"\\?\UNC\server\share\cli.js", r"\\server\share\cli.js"),
            (r"C:\한글 preview\cli.js", r"C:\한글 preview\cli.js"),
        ] {
            assert_eq!(node_entrypoint(Path::new(input)), PathBuf::from(expected));
        }
    }

    // Explicit, read-only probe through the same verified bundle and status
    // implementation as manage_owned_cli. Never prepares or starts an instance.
    #[cfg(windows)]
    #[test]
    #[ignore = "requires the local development bundle and explicit isolated appdata"]
    fn development_bundle_status_path() {
        let local = std::env::var_os("C2C_TEST_LOCALAPPDATA")
            .expect("set C2C_TEST_LOCALAPPDATA to the preview appdata parent");
        let directory = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/debug");
        let root = payload_for(&directory, &PathBuf::from(local)).unwrap();
        assert!(owner_configured(&root).is_ok(), "owner status failed");
        assert!(status(&root).is_ok(), "managed status failed");
    }

    #[cfg(all(windows, feature = "shared-cli"))]
    #[test]
    #[ignore = "requires a disposable Windows CLI installation fixture"]
    fn shared_windows_cli_lifecycle() {
        let fixture = PathBuf::from(std::env::var_os("C2C_TEST_SHARED_ROOT").expect("fixture root"));
        let fixture = fixture.canonicalize().unwrap();
        let local = PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap());
        let home = runtime_home().unwrap();
        assert_eq!(local.canonicalize().unwrap(), fixture.join("local"));
        assert_eq!(home.canonicalize().unwrap(), fixture.join("home"));
        assert_eq!(config_home(&shared_payload().unwrap()).canonicalize().unwrap(), fixture.join("config"));

        let root = shared_payload().unwrap();
        assert_eq!(status(&root).unwrap().instance, "default");
        assert!(!status(&root).unwrap().running);
        assert!(!owner_configured(&root).unwrap());
        cli_command(&root, &["owner-token", "--generate"], Duration::from_secs(15)).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        persist_port(&root, port).unwrap();
        assert_eq!(configured_port(&root).unwrap(), port);

        // Simulate a terminal invocation of the installed CLI with its
        // implicit instance. The GUI must see, then stop, that same process.
        let terminal = cli_command(&root, &["start", "--tunnel", "none"], Duration::from_secs(40)).unwrap();
        assert_eq!(terminal["started"], true);
        let observed = status(&root).unwrap();
        let stopped = operate(shared_payload().unwrap(), "stop");
        assert!(observed.running);
        assert_eq!(observed.port, port);
        assert!(!stopped.unwrap().running);

        let started = operate(shared_payload().unwrap(), "start").unwrap();
        let terminal = cli_command(&root, &["status"], Duration::from_secs(15)).unwrap();
        let stopped = cli_command(&root, &["stop"], Duration::from_secs(35));
        assert!(started.running);
        let default = terminal.as_array().unwrap().iter().find(|row| row["name"] == "default").unwrap();
        assert_eq!(default["alive"], true);
        assert_eq!(default["port"].as_u64(), Some(u64::from(port)));
        assert_eq!(stopped.unwrap()["stopped"], true);
    }

    #[test]
    fn matches_only_the_exact_release_version_and_protocol() {
        let version = env!("C2C_CLI_VERSION");
        assert!(validate_shared_cli_version(&serde_json::json!({"protocol": 1, "version": version})).is_ok());
        assert!(validate_shared_cli_version(&serde_json::json!({"protocol": 1, "version": "0.0.0"})).is_err());
        assert!(validate_shared_cli_version(&serde_json::json!({"protocol": 1})).is_err());
        assert!(validate_shared_cli_version(&serde_json::json!({"protocol": 2, "version": version})).is_err());
    }

    #[test]
    fn cli_perf_extractor_never_captures_stderr_secrets() {
        assert_eq!(parse_cli_perf_line("[c2c perf] status: 14ms\n"), Some(14));
        assert_eq!(parse_cli_perf_line("token=private\n[c2c perf] repository list: 51ms\n"), Some(51));
        assert_eq!(parse_cli_perf_line("secret=100ms\n"), None);
        assert_eq!(parse_cli_perf_line("[c2c perf] status: bogusms"), None);
        assert_eq!(parse_cli_perf_line("[c2c perf] status: -1ms"), None);
    }

    #[test]
    #[cfg(not(feature = "shared-cli"))]
    fn saved_port_defaults_to_7979_and_rejects_invalid_config() {
        let base = std::env::temp_dir().join(format!(
            "c2c-owned-port-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        let root = Payload {
            node: base.join("node.exe"), cli: base.join("cli.js"),
            home: base.join("home"), workspace: base.join("workspace"), cloudflared: None,
        };
        fs::create_dir_all(root.home.join(".config")).unwrap();
        assert_eq!(configured_port(&root).unwrap(), 7979);
        fs::write(port_file(&root), "18181").unwrap();
        assert_eq!(configured_port(&root).unwrap(), 18181);
        assert!(persist_port(&root, 0).is_err());
        fs::write(port_file(&root), "65536").unwrap();
        assert!(configured_port(&root).is_err());
        fs::write(port_file(&root), "abc").unwrap();
        assert!(configured_port(&root).is_err());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn complete_exit_requires_canonical_cli_stop_result() {
        assert!(cli_stop_allows_exit(&serde_json::json!({
            "stopped": true, "instance": INSTANCE
        })));
        assert!(cli_stop_allows_exit(&serde_json::json!({
            "stopped": false, "instance": INSTANCE, "reason": "not-running"
        })));
        assert!(!cli_stop_allows_exit(&serde_json::json!({
            "stopped": false, "instance": INSTANCE, "reason": "stale-server-live-tunnel"
        })));
        assert!(!cli_stop_allows_exit(&serde_json::json!({
            "stopped": true, "instance": "foreign"
        })));
    }

    #[test]
    fn token_rotation_requires_a_fully_stopped_owned_instance() {
        assert!(rotation_preflight(false, false).is_ok());
        assert!(rotation_preflight(true, false).is_err());
        assert!(rotation_preflight(false, true).is_err());
        assert!(rotation_preflight(true, true).is_err());
    }

    #[test]
    #[cfg(not(feature = "shared-cli"))]
    fn owned_quick_tunnel_requires_exact_origin_log_path_and_binary() {
        let temp = std::env::temp_dir().join(format!("c2c-owned-quick-fixture-{}", std::process::id()));
        let workspace = temp.join("workspace");
        let cli = temp.join("c2c-runtime").join("dist").join("cli.js");
        let node = temp.join("c2c-runtime").join("bin").join("node.exe");
        let cloudflared = temp.join("c2c-runtime").join("bin").join("cloudflared.exe");
        let logs = temp.join("isolated-home").join(".local").join("share")
            .join("chatgpt2codex").join("logs");
        let tunnel_log = logs.join(format!("{INSTANCE}.cloudflared.log"));
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(cli.parent().unwrap()).unwrap();
        fs::create_dir_all(node.parent().unwrap()).unwrap();
        fs::create_dir_all(&logs).unwrap();
        for file in [&cli, &node, &cloudflared, &tunnel_log] {
            fs::write(file, b"fixture").unwrap();
        }
        let root = Payload {
            node, cli: cli.clone(), home: temp.join("isolated-home"),
            workspace: workspace.clone(), cloudflared: Some(cloudflared),
        };
        let mut record = serde_json::json!({
            "entrypoint": cli.to_string_lossy().to_string(),
            "workspace": workspace.to_string_lossy().to_string(),
            "name": INSTANCE, "port": DEFAULT_PORT, "host": "127.0.0.1",
            "tunnelMode": "cloudflare", "tunnelPid": 123456,
            "publicUrl": "https://safety-test.trycloudflare.com",
            "tunnelLogPath": tunnel_log.to_string_lossy().to_string()
        });
        assert!(expected_record(&root, &record));
        fs::create_dir_all(root.home.join(".config")).unwrap();
        fs::write(port_file(&root), "18181").unwrap();
        assert_eq!(configured_port(&root).unwrap(), 18181);
        assert!(expected_record(&root, &record));
        record["publicUrl"] = serde_json::json!("https://localhost");
        assert!(!expected_record(&root, &record));
        record["publicUrl"] = serde_json::json!("https://safety-test.trycloudflare.com");
        record["tunnelLogPath"] = serde_json::json!("C:\\Users\\other\\cloudflared.log");
        assert!(!expected_record(&root, &record));
        record["tunnelLogPath"] = serde_json::json!(tunnel_log.to_string_lossy().to_string());
        let mut unsigned = root;
        unsigned.cloudflared = None;
        assert!(!expected_record(&unsigned, &record));
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn never_claim_foreign_pid_record_belongs_to_tauri() {
        let root = Payload {
            node: PathBuf::from(r"C:\preview\c2c-runtime\bin\node.exe"),
            cli: PathBuf::from(r"C:\preview\c2c-runtime\dist\cli.js"),
            home: PathBuf::from(r"C:\Users\test\AppData\Local\ChatGPTToCodex-Tauri-Preview\isolated-home"),
            workspace: PathBuf::from(r"C:\Users\test\AppData\Local\ChatGPTToCodex-Tauri-Preview\workspace"),
            cloudflared: None,
        };
        let other = serde_json::json!({
            "name":"default","port":7979,"host":"127.0.0.1",
            "entrypoint": r"C:\legacy\dist\cli.js","workspace":r"C:\Users\test\c2c-win-smoke",
            "tunnelMode":"cloudflare","tunnelPid":123,"publicUrl":"https://old.trycloudflare.com"
        });
        assert!(!expected_record(&root, &other));
    }

    #[test]
    fn default_port_is_7979_without_claiming_unknown_processes() {
        assert_eq!(DEFAULT_PORT, 7979);
        assert_eq!(INSTANCE, if SHARED_CLI { "default" } else { "tauri-preview-v1" });
    }

    #[test]
    fn strict_repository_ids_reject_paths_and_option_injection() {
        assert!(valid_repository_id("project-a"));
        for id in ["", "../legacy", "..", "--instance", "Project", "a b", "한글", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"] {
            assert!(!valid_repository_id(id), "{id}");
        }
    }

    #[test]
    fn verified_quick_tunnel_manifest_rejects_tamper_and_accepts_old_no_tunnel() {
        let dir = std::env::temp_dir().join(format!("c2c-f5d1-manifest-{}", std::process::id()));
        let bundle = dir.join("c2c-runtime");
        let bin = bundle.join("bin");
        let dist = bundle.join("dist");
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(&dist).unwrap();
        let node = bin.join("node.exe");
        let cli = dist.join("cli.js");
        let tunnel = bin.join("cloudflared.exe");
        fs::write(&node, b"test-node").unwrap();
        fs::write(&cli, b"test-cli").unwrap();
        fs::write(&tunnel, b"test-tunnel").unwrap();
        let manifest_path = bundle.join("manifest.json");
        let base = serde_json::json!({
            "version": 1, "kind": MANIFEST_KIND,
            "instance": PREVIEW_INSTANCE, "tunnel": "quick-ready",
            "nodeSha256": sha256_file(&node).unwrap(),
            "cliSha256": sha256_file(&cli).unwrap(),
            "cloudflaredSha256": sha256_file(&tunnel).unwrap()
        });
        fs::write(&manifest_path, base.to_string()).unwrap();
        assert!(verify_manifest(&dir).unwrap().2.is_some());
        fs::write(&tunnel, b"tampered").unwrap();
        assert!(verify_manifest(&dir).is_err());
        let mut broken = base.clone();
        broken.as_object_mut().unwrap().remove("cloudflaredSha256");
        fs::write(&manifest_path, broken.to_string()).unwrap();
        assert!(verify_manifest(&dir).is_err());
        let mut legacy = broken;
        legacy["tunnel"] = serde_json::json!("none");
        fs::write(&manifest_path, legacy.to_string()).unwrap();
        assert!(verify_manifest(&dir).unwrap().2.is_none());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn verified_bundle_cache_reuses_read_locked_files_and_denies_tamper() {
        let dir = std::env::temp_dir().join(format!(
            "c2c-locked-bundle-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
                .unwrap().as_nanos()
        ));
        let runtime = dir.join("c2c-runtime");
        fs::create_dir_all(runtime.join("bin")).unwrap();
        fs::create_dir_all(runtime.join("dist")).unwrap();
        let node = runtime.join("bin").join("node.exe");
        let cli = runtime.join("dist").join("cli.js");
        let manifest = runtime.join("manifest.json");
        fs::write(&node, b"test-node").unwrap();
        fs::write(&cli, b"test-cli").unwrap();
        fs::write(&manifest, serde_json::json!({
            "version": 1, "kind": MANIFEST_KIND, "instance": PREVIEW_INSTANCE,
            "tunnel": "none", "nodeSha256": sha256_file(&node).unwrap(),
            "cliSha256": sha256_file(&cli).unwrap()
        }).to_string()).unwrap();
        let cache = Mutex::new(None);
        // Startup prewarm and the first GUI command may arrive concurrently.
        // All callers must share one verified, write-denying cache.
        let parallel = std::thread::scope(|scope| {
            let workers = (0..4).map(|_| scope.spawn(|| {
                verified_manifest_cached_with(&dir, &cache)
            })).collect::<Vec<_>>();
            workers.into_iter().map(|worker| worker.join().unwrap().unwrap())
                .collect::<Vec<_>>()
        });
        let initial = parallel[0].clone();
        assert!(parallel.iter().all(|value| value == &initial));
        let second = verified_manifest_cached_with(&dir, &cache).unwrap();
        assert_eq!(initial, second);
        for target in [&node, &cli, &manifest] {
            assert!(fs::write(target, b"tampered").is_err(),
                "a verified executable/manifest must not be writable while cached");
            assert!(fs::remove_file(target).is_err(),
                "a verified executable/manifest must not be replaceable while cached");
        }
        drop(cache);
        fs::write(&node, b"tampered").unwrap();
        assert!(verify_manifest(&dir).is_err());
        // A rejected startup prewarm must not poison the cache. After the
        // operator restores a valid bundle, a later request can verify it.
        let retry_cache = Mutex::new(None);
        assert!(verified_manifest_cached_with(&dir, &retry_cache).is_err());
        fs::write(&node, b"test-node").unwrap();
        assert!(verified_manifest_cached_with(&dir, &retry_cache).is_ok());
        drop(retry_cache);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn missing_bundled_runtime_is_fail_closed() {
        let root = std::env::temp_dir().join("c2c-no-such-bundle-directory");
        assert!(verify_manifest(&root).is_err());
    }
}

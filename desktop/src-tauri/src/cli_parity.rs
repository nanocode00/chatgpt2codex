//! F5-E: Explicit, bounded Tauri -> canonical CLI 1:1 operations.
//! No arbitrary command strings, PATH executables, shell, credential output,
//! or user-selectable HOME/instance. The build selects its CLI context.
//! Advanced destructive CLI commands deliberately remain CLI-only. Bounded job status transitions are separately validated.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Component, Path};
use std::time::Instant;

use crate::managed_cli::{self, INSTANCE};
const MAX_FIELD: usize = 512;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliParityRequest {
    operation: String,
    alias: Option<String>,
    target: Option<String>,
    value: Option<String>,
    key: Option<String>,
    compose_file: Option<String>,
    project_name: Option<String>,
    services: Option<String>,
    control_services: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliParityResponse {
    operation: String,
    command: String,
    json: Option<Value>,
    text: Option<String>,
    note: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    bridge_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cli_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bundle_verify_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    child_process_ms: Option<f64>,
}

struct CommandPlan {
    args: Vec<String>,
    mutating: bool,
    require_record: bool,
    text: bool,
    allow_nonzero: bool,
}

fn field<'a>(value: &'a Option<String>, name: &str) -> Result<&'a str, String> {
    let v = value.as_deref().ok_or_else(|| format!("{name}을(를) 입력하세요."))?;
    if v.is_empty() || v.len() > MAX_FIELD || v.chars().any(char::is_control) {
        return Err(format!("{name}의 길이 또는 문자 형식이 올바르지 않습니다."));
    }
    Ok(v)
}

fn alias(value: &Option<String>) -> Result<&str, String> {
    let v = field(value, "프로필 별칭")?;
    if v.len() > 64 || !v.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        || v.starts_with('-') || v.contains("..") {
        return Err("프로필 별칭은 영문·숫자·._-만 허용합니다 (1~64자).".into());
    }
    Ok(v)
}

fn simple_identifier<'a>(value: &'a Option<String>, name: &str) -> Result<&'a str, String> {
    let v = field(value, name)?;
    if v.len() > 80 || !v.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        || v.starts_with('-') || v.contains("..") {
        return Err(format!("{name}은 영문·숫자·._-만 허용합니다."));
    }
    Ok(v)
}

fn compose_file(value: &Option<String>) -> Result<&str, String> {
    let v = field(value, "Compose 파일")?;
    let p = Path::new(v);
    if p.is_absolute() || v.contains(':') || !p.components().all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
        || !(v.ends_with(".yaml") || v.ends_with(".yml")) {
        return Err("Compose 파일은 상위 경로(..) 없이 .yml/.yaml로 끝나는 상대 경로여야 합니다.".into());
    }
    Ok(v)
}

fn csv_identifiers(value: &Option<String>, name: &str, optional: bool) -> Result<String, String> {
    if optional && value.as_deref().unwrap_or("").trim().is_empty() {
        return Ok(String::new());
    }
    let v = field(value, name)?;
    let parts = v.split(',').map(str::trim).collect::<Vec<_>>();
    if parts.is_empty() || parts.len() > 16 || parts.iter().any(|s|
        s.is_empty() || s.len() > 80 || !s.bytes().all(|b|
            b.is_ascii_alphanumeric() || b'_' == b || b'-' == b
        )
    ) {
        return Err(format!("{name}은 쉼표로 구분한 서비스 이름 1~16개여야 합니다."));
    }
    Ok(parts.join(","))
}

fn target<'a>(value: &'a Option<String>) -> Result<&'a str, String> {
    let v = field(value, "조회 대상 ID")?;
    if v.len() > 128 || !v.bytes().all(|b|
        b.is_ascii_alphanumeric() || b"._:-".contains(&b)
    ) || v.starts_with('-') || v.contains("..") {
        return Err("조회 대상 ID에는 영문·숫자·._:-만 허용합니다 (1~128자).".into());
    }
    Ok(v)
}

fn job_id(value: &Option<String>) -> Result<&str, String> {
    let id = field(value, "작업 ID")?;
    if id.len() > 128 || !id.starts_with("loop-")
        || !id.bytes().skip(5).all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        || id.len() <= 5 || id.contains("..") {
        return Err("작업 ID는 유효한 loop-... 형식이어야 하며 프로젝트 ID는 사용할 수 없습니다.".into());
    }
    Ok(id)
}

fn plan(r: &CliParityRequest) -> Result<CommandPlan, String> {
    let mut args: Vec<String> = vec![];
    let mut mutating = false;
    let mut require_record = false;
    let mut text = false;
    let mut allow_nonzero = false;
    match r.operation.as_str() {
        "profile-list" => args.extend(["profile", "list"].map(str::to_string)),
        "profile-import-env" => {
            args.extend(["profile", "import-env"].map(str::to_string));
            mutating = true;
        }
        "profile-show" | "profile-test" => {
            args.push("profile".into());
            args.push(if r.operation == "profile-show" { "show" } else { "test" }.into());
            args.push(alias(&r.alias)?.into());
        }
        "profile-add-python" => {
            let executable = field(&r.value, "Python 실행 파일 경로")?;
            let path = Path::new(executable);
            if !path.is_absolute() || !path.is_file()
                || !path.file_name().is_some_and(|s| s.to_string_lossy().eq_ignore_ascii_case("python.exe")) {
                return Err("실제로 존재하는 절대 경로의 python.exe 파일만 등록할 수 있습니다.".into());
            }
            args.extend(["profile".into(), "add".into(), alias(&r.alias)?.into(),
                "--python".into(), executable.into()]);
            mutating = true;
        }
        "profile-add-docker" => {
            let services = csv_identifiers(&r.services, "서비스", false)?;
            let control = csv_identifiers(&r.control_services, "제어 서비스", true)?;
            args.extend(["profile".into(), "add".into(), alias(&r.alias)?.into(),
                "--compose-file".into(), compose_file(&r.compose_file)?.into(),
                "--project-name".into(), simple_identifier(&r.project_name, "프로젝트 이름")?.into(),
                "--services".into(), services]);
            if !control.is_empty() { args.extend(["--control-services".into(), control]); }
            mutating = true;
        }
        "profile-remove-python" | "profile-remove-docker" | "profile-remove-all" => {
            args.extend(["profile".into(), "remove".into(), alias(&r.alias)?.into()]);
            match r.operation.as_str() {
                "profile-remove-python" => args.push("--python".into()),
                "profile-remove-docker" => args.push("--docker".into()),
                _ => (),
            }
            mutating = true;
        }
        "config-show" | "config-export" => {
            args.push("config".into());
            args.push(if r.operation == "config-show" { "show" } else { "export" }.into());
            if r.operation == "config-show" {
                args.extend(["--instance".into(), INSTANCE.into()]);
            }
        }
        "config-set" | "config-unset" => {
            // The preview's host/port/tunnel/workspace are pinned by its
            // audited launcher. Do not offer a generic config editor that can
            // move this server or activate a named/tunnel-token mode.
            let key = field(&r.key, "설정 키")?;
            if !matches!(key, "host" | "tunnel") {
                return Err("서버 포트는 설정 화면에서 변경하세요. 고급 CLI에서는 host와 tunnel만 지원합니다.".into());
            }
            args.extend(["config".into(), if r.operation == "config-set" { "set" } else { "unset" }.into(), key.into()]);
            if r.operation == "config-set" {
                let v = field(&r.value, "설정 값")?;
                let valid = matches!((key, v),
                    ("host", "127.0.0.1") |
                    ("tunnel", "none") | ("tunnel", "cloudflare"));
                if !valid {
                    return Err("앱의 MCP 호스트는 고정되어 있습니다. 터널은 none 또는 cloudflare로 설정할 수 있습니다.".into());
                }
                args.push(v.into());
            }
            args.extend(["--instance".into(), INSTANCE.into()]);
            mutating = true;
        }
        "reload" => {
            args.extend(["reload".into(), "--instance".into(), INSTANCE.into()]);
            require_record = true;
            mutating = true;
        }
        "status" | "health" => {
            args.extend([r.operation.clone(), "--instance".into(), INSTANCE.into()]);
            allow_nonzero = r.operation == "health"; // CLI returns JSON + exit 1 when offline
        }
        "repository-show" => {
            args.extend(["repository".into(), "show".into(), target(&r.target)?.into()]);
        }
        "repository-list" => args.extend(["repository".into(), "list".into()]),
        "repository-discover" => args.extend(["repository", "discover", "--instance", INSTANCE, "--workspace", "."].map(str::to_string)),
        "repository-default-set" | "repository-default-clear" => {
            let selection = if r.operation == "repository-default-set" { target(&r.target)? } else { "--clear" };
            args.extend(["repository", "use", selection, "--instance", INSTANCE].map(str::to_string));
            mutating = true;
        }
        "secret-list" => {
            // Names only. No secret fetch/read command exists in the CLI.
            args.extend(["secret".into(), "list".into()]);
        }
        "lock-list" => args.extend(["lock".into(), "list".into()]),
        "job-record" => {
            let result = r.value.as_deref().unwrap_or("").trim();
            if result.is_empty() || result.starts_with("--") || result.encode_utf16().count() > 1000 ||
                result.chars().any(|ch| ch.is_control() && !matches!(ch, '\n' | '\r' | '\t')) {
                return Err("진행 결과를 1~1000자로 입력하세요.".into());
            }
            args.extend(["job", "record", job_id(&r.target)?, "--instance", INSTANCE, "--result", result].map(str::to_string));
            mutating = true;
        }
        "job-next" => {
            args.extend(["job", "next", job_id(&r.target)?, "--instance", INSTANCE].map(str::to_string));
            if let Some(value) = &r.value {
                if value.len() > 12_000 { return Err("후속 단계가 너무 깁니다.".into()); }
                let steps: Vec<String> = serde_json::from_str(value)
                    .map_err(|_| "후속 단계 형식이 올바르지 않습니다.".to_string())?;
                if steps.len() > 8 || steps.iter().any(|step|
                    step.trim().is_empty() || step.trim().encode_utf16().count() > 300 ||
                    step.chars().any(char::is_control)) {
                    return Err("후속 단계는 300자 이내로 최대 8개까지 입력하세요.".into());
                }
                args.extend(["--steps-json".into(), serde_json::to_string(&steps).map_err(|e| e.to_string())?]);
                mutating = true;
            }
        }
        "job-create" => {
            let goal = r.value.as_deref().unwrap_or("").trim();
            if goal.is_empty() || goal.encode_utf16().count() > 512 || goal.starts_with("--") ||
                goal.chars().any(char::is_control) {
                return Err("작업 목표를 한 줄로 1~512자 입력하세요.".into());
            }
            args.extend(["job", "create", "--instance", INSTANCE, "--goal", goal].map(str::to_string));
            if r.target.is_some() {
                args.extend(["--project".into(), target(&r.target)?.into()]);
            }
            let turns = field(&r.key, "최대 진행 횟수")?;
            if !turns.parse::<u8>().is_ok_and(|n| (1..=50).contains(&n)) {
                return Err("최대 진행 횟수는 1~50이어야 합니다.".into());
            }
            args.extend(["--max-turns".into(), turns.into()]);
            mutating = true;
        }
        "job-list" => args.extend(["job", "list", "--instance", INSTANCE].map(str::to_string)),
        "job-status" | "job-logs" | "job-pause" | "job-resume" | "job-block" | "job-complete" | "job-cancel" => {
            let action = match r.operation.as_str() {
                "job-status" => "status",
                "job-logs" => "logs",
                "job-resume" => "resume",
                "job-pause" => "pause",
                "job-block" => "block",
                "job-complete" => "complete",
                _ => "cancel",
            };
            args.extend(["job", action, job_id(&r.target)?, "--instance", INSTANCE].map(str::to_string));
            if action == "logs" {
                let limit = r.key.as_deref().unwrap_or("10");
                if !limit.parse::<u8>().is_ok_and(|n| (1..=50).contains(&n)) {
                    return Err("기록 조회 개수는 1~50이어야 합니다.".into());
                }
                args.extend(["--limit".into(), limit.into()]);
            }
            if action == "block" {
                let reason = field(&r.value, "차단 사유")?;
                if reason.trim().is_empty() || reason.starts_with("--") { return Err("차단 사유를 입력하세요.".into()); }
                args.extend(["--reason".into(), reason.into()]);
            }
            if matches!(action, "pause" | "resume" | "block" | "complete" | "cancel") {
                // Only modifies the durable state. Does not launch/kill agents.
                mutating = true;
            }
        }
        "control-list" => args.extend(["control".into(), "list".into()]),
        "control-auto-status" => args.extend(["control".into(), "auto".into(), "status".into()]),
        "doctor" => {
            args.extend(["doctor".into(), "--workspace".into(), ".".into()]);
            text = true;
        }
        "logs-server" | "logs-tunnel" => {
            args.extend(["logs".into(), "--instance".into(), INSTANCE.into(), "--component".into(),
                if r.operation == "logs-server" { "server" } else { "tunnel" }.into(),
                "--lines".into(), "80".into()]);
            text = true;
        }
        _ => return Err("허용되지 않은 CLI 명령입니다. 비밀정보·잠금·제어 고위험 명령은 여기서 실행하지 않습니다.".into()),
    }
    Ok(CommandPlan { args, mutating, require_record, text, allow_nonzero })
}

fn redacted_text(raw: &str) -> String {
    const SENSITIVE: [&str; 13] = [
        "owner token", "owner_token", "authorization", "bearer ",
        "password", "secret", "api_key", "apikey", "cookie:",
        "tunnel_token", "access_token", "client_secret", "private_key",
    ];
    let tail = raw.lines().rev().take(80).collect::<Vec<_>>();
    let clean = tail.into_iter().rev().map(|line| {
        let lowered = line.to_ascii_lowercase();
        if SENSITIVE.iter().any(|needle| lowered.contains(needle)) {
            "[민감 정보가 포함될 수 있는 행 숨김]".to_string()
        } else {
            line.chars().take(512).collect::<String>()
        }
    }).collect::<Vec<_>>().join("\n");
    clean.chars().rev().take(16_384).collect::<String>().chars().rev().collect()
}

// Keep structured CLI metadata bounded when showing it in the local WebView.
// Some job/control records may carry user-provided text in nested fields.
fn redact_json(value: Value, depth: usize) -> Value {
    if depth > 12 { return Value::String("[중첩 깊이 제한]".into()); }
    match value {
        Value::Object(map) => Value::Object(map.into_iter().map(|(key, child)| {
            let lowered = key.to_ascii_lowercase();
            let redact = ["authorization", "password", "bearer", "api_key",
                "client_secret", "private_key", "accesstoken", "access_token",
                "ownertoken", "owner_token", "tunnel_token"]
                .iter().any(|part| lowered.contains(part));
            (key, if redact { Value::String("[민감 값 숨김]".into()) }
                else { redact_json(child, depth + 1) })
        }).collect()),
        Value::Array(values) => Value::Array(values.into_iter().take(128)
            .map(|v| redact_json(v, depth + 1)).collect()),
        Value::String(text) => {
            let lowered = text.to_ascii_lowercase();
            if ["bearer ", "owner_token=", "authorization:", "client_secret="]
                .iter().any(|needle| lowered.contains(needle)) {
                Value::String("[민감 값 숨김]".into())
            } else {
                Value::String(text.chars().take(2048).collect())
            }
        }
        other => other,
    }
}

fn execute(request: CliParityRequest) -> Result<CliParityResponse, String> {
    let started = Instant::now();
    let p = plan(&request)?;
    let raw = managed_cli::parity_cli(&p.args, p.mutating, p.require_record, p.text, p.allow_nonzero)?;
    let cli_ms = managed_cli::take_ci_cli_handler_ms();
    let (bundle_verify_ms, child_process_ms) = managed_cli::take_ci_execution_stages_ms();
    let (json, text) = if p.text {
        (None, Some(redacted_text(&raw)))
    } else {
        let value: Value = serde_json::from_str(&raw)
            .map_err(|_| "전용 CLI가 유효한 JSON을 반환하지 않았습니다.".to_string())?;
        (Some(redact_json(value, 0)), None)
    };
    let args_preview = p.args.iter().map(|a| {
        if a.contains('\\') || a.contains('/') || a.len() > 80 { "[경로/긴 값]".to_string() }
        else { a.clone() }
    }).collect::<Vec<_>>().join(" ");
    Ok(CliParityResponse {
        operation: request.operation, command: format!("c2c {args_preview}"), json, text,
        note: format!("C2C CLI 호출 · 브리지 포함 {}ms · {}",
            started.elapsed().as_millis(), if managed_cli::SHARED_CLI { "설치된 CLI" } else { "앱 전용 HOME" }),
        bridge_ms: Some(started.elapsed().as_secs_f64() * 1000.0),
        cli_ms,
        bundle_verify_ms,
        child_process_ms,
    })
}

#[tauri::command]
pub async fn run_owned_cli_parity(request: CliParityRequest) -> Result<CliParityResponse, String> {
    tauri::async_runtime::spawn_blocking(move || execute(request))
        .await.map_err(|_| "Tauri CLI 작업이 실패했습니다.".to_string())?
}

// A direct command editor can only select existing, audited native operations.
// It never forwards raw arguments to a shell or a generic Node CLI executor.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliConsoleCheck {
    pub command: String,
    pub operation: String,
    pub mutating: bool,
    pub note: String,
}

enum ConsoleAction {
    Parity(CliParityRequest),
    Managed(&'static str),
    RepositoryPicker,
    ConfigImportPicker,
    LockRelease(String),
    Secret { name: String, set: bool },
    RepositoryRemove(String),
    Help,
}

fn console_request(operation: &str) -> CliParityRequest {
    CliParityRequest {
        operation: operation.into(), alias: None, target: None, value: None,
        key: None, compose_file: None, project_name: None, services: None,
        control_services: None,
    }
}

const CONSOLE_HELP: &str = r#"지원 명령:
c2c status | health | doctor | ps
c2c start | start --tunnel cloudflare | stop | restart | reload
c2c public on | public off
c2c logs --component server|tunnel
c2c repository list | repository discover | repository show <project-id>
c2c repository use <project-id> | repository use --clear
c2c repository add (폴더 선택) | repository remove <project-id>
c2c profile list | profile show|test <alias>
c2c profile add <alias> --python "C:\path\to\python.exe"
c2c profile add <alias> --compose-file <path> --project-name <name> --services <a,b> [--control-services <a,b>]
c2c profile remove <alias> [--python|--docker]
c2c profile import-env (앱의 runtime.env)
c2c job list | job status|pause|resume|complete|cancel <loop-id>
c2c job logs <loop-id> [--limit 1-50]
c2c job create --goal "목표" [--project ID] [--max-turns 12]
c2c job block <loop-id> --reason "사유" | job record <loop-id> --result "결과"
c2c job next <loop-id> [--steps-json '["단계"]']
c2c config show|export | config import --stdin (JSON 파일 선택)
c2c config set <host|tunnel> <value> | config unset <host|tunnel>
c2c secret list | lock list | control list | control auto status
c2c secret set <name> --stdin | secret remove <name>
c2c lock release <등록된 프로젝트 ID> --force
c2c help

콘솔은 이 앱의 MCP 서버를 사용합니다. 포트는 설정에서 변경합니다.
그 외 위험 명령과 임의 셸 명령은 실행하지 않습니다."#;

// Quoted values are literal arguments to an allowlisted command.
fn literal_console_words(input: &str, windows_paths: bool) -> Result<Vec<String>, String> {
    if input.len() > 12_000 || input.chars().any(char::is_control) {
        return Err("명령은 한 줄로 입력하세요.".into());
    }
    let mut words = Vec::new();
    let mut word = String::new();
    let mut quote = None;
    for ch in input.chars() {
        if let Some(delimiter) = quote {
            if ch == delimiter { quote = None; } else { word.push(ch); }
        } else if matches!(ch, '\'' | '"') {
            quote = Some(ch);
        } else if ch.is_whitespace() {
            if !word.is_empty() { words.push(std::mem::take(&mut word)); }
        } else if matches!(ch, ';' | '|' | '&' | '>' | '<' | '`' | '$') || (ch == '\\' && !windows_paths) {
            return Err("셸 연산자를 사용할 수 없습니다.".into());
        } else {
            word.push(ch);
        }
    }
    if quote.is_some() { return Err("닫는 따옴표를 입력하세요.".into()); }
    if !word.is_empty() { words.push(word); }
    Ok(words)
}

fn remove_owned_instance_flag(words: &mut Vec<&str>) -> Result<(), String> {
    if let Some(index) = words.iter().position(|arg| *arg == "--instance") {
        if words.get(index + 1) != Some(&INSTANCE)
            || words.iter().filter(|arg| **arg == "--instance").count() != 1 {
            return Err("이 콘솔은 앱의 MCP 서버만 사용합니다. --instance를 빼고 실행하세요.".into());
        }
        words.drain(index..index + 2);
    }
    Ok(())
}

fn parse_job_console(input: &str) -> Result<ConsoleAction, String> {
    let words = literal_console_words(input, false)?;
    let mut words: Vec<&str> = words.iter().map(String::as_str).collect();
    remove_owned_instance_flag(&mut words)?;
    let request = match words.as_slice() {
        ["job", "list"] => console_request("job-list"),
        ["job", "create", options @ ..] => {
            let mut request = console_request("job-create");
            let mut key = None;
            let mut pairs = options.chunks_exact(2);
            for pair in &mut pairs {
                match pair {
                    ["--goal", value] if request.value.is_none() => request.value = Some((*value).into()),
                    ["--project", value] if request.target.is_none() => request.target = Some((*value).into()),
                    ["--max-turns", value] if key.is_none() => key = Some((*value).to_string()),
                    _ => return Err("작업 생성 옵션이 올바르지 않습니다.".into()),
                }
            }
            if !pairs.remainder().is_empty() { return Err("옵션 값을 입력하세요.".into()); }
            request.key = Some(key.unwrap_or_else(|| "12".into()));
            request
        }
        ["job", action @ ("status" | "logs" | "pause" | "resume" | "complete" | "cancel" | "next"), id] => {
            let mut request = console_request(&format!("job-{action}"));
            request.target = Some((*id).into());
            request
        }
        ["job", action, id, flag, value] if matches!((*action, *flag),
            ("block", "--reason") | ("record", "--result") | ("next", "--steps-json") | ("logs", "--limit")) => {
            let mut request = console_request(&format!("job-{action}"));
            request.target = Some((*id).into());
            if *action == "logs" { request.key = Some((*value).into()); }
            else { request.value = Some((*value).into()); }
            request
        }
        _ => return Err("지원하는 작업 명령은 c2c help에서 확인하세요.".into()),
    };
    plan(&request)?;
    Ok(ConsoleAction::Parity(request))
}

fn parse_profile_mutation(input: &str) -> Result<ConsoleAction, String> {
    let words = literal_console_words(input, true)?;
    let mut words: Vec<&str> = words.iter().map(String::as_str).collect();
    remove_owned_instance_flag(&mut words)?;
    let request = match words.as_slice() {
        ["profile", "add", name, "--python", executable] => {
            let mut request = console_request("profile-add-python");
            request.alias = Some((*name).into());
            request.value = Some((*executable).into());
            request
        }
        ["profile", "add", name, options @ ..] => {
            let mut request = console_request("profile-add-docker");
            request.alias = Some((*name).into());
            let mut pairs = options.chunks_exact(2);
            for pair in &mut pairs {
                let field = match pair[0] {
                    "--compose-file" => &mut request.compose_file,
                    "--project-name" => &mut request.project_name,
                    "--services" => &mut request.services,
                    "--control-services" => &mut request.control_services,
                    _ => return Err("지원하지 않는 Docker 프로필 옵션입니다.".into()),
                };
                if field.is_some() { return Err("프로필 옵션을 한 번만 입력하세요.".into()); }
                *field = Some(pair[1].into());
            }
            if !pairs.remainder().is_empty() { return Err("프로필 옵션 값을 입력하세요.".into()); }
            request
        }
        ["profile", "remove", name, kind @ ..] => {
            let mut request = console_request(match *kind {
                [] | ["--python", "--docker"] | ["--docker", "--python"] => "profile-remove-all",
                ["--python"] => "profile-remove-python",
                ["--docker"] => "profile-remove-docker",
                _ => return Err("제거할 종류는 --python 또는 --docker로 지정하세요.".into()),
            });
            request.alias = Some((*name).into());
            request
        }
        _ => return Err("프로필 등록·제거 문법은 c2c help에서 확인하세요.".into()),
    };
    plan(&request)?;
    Ok(ConsoleAction::Parity(request))
}

fn parse_console_line(line: &str) -> Result<ConsoleAction, String> {
    let input = line.trim();
    if input.is_empty() { return Err("명령을 입력하세요. 예: c2c status".into()); }
    let job_input = input.strip_prefix("c2c ").unwrap_or(input).trim_start();
    if job_input.starts_with("job ") {
        return parse_job_console(job_input);
    }
    if line.len() > 512 || line.chars().any(|c| c.is_control()) {
        return Err("CLI 명령은 한 줄, 최대 512바이트여야 합니다.".into());
    }
    let mut prefix = job_input.split_whitespace();
    if prefix.next() == Some("profile") && matches!(prefix.next(), Some("add" | "remove")) {
        return parse_profile_mutation(job_input);
    }
    // No shell grammar (pipes, redirections, substitutions, chaining).
    if input.chars().any(|c| matches!(c, ';' | '|' | '&' | '>' | '<' | '`' | '$' | '\\' | '\"' | '\'')) {
        return Err("셸 연산자, 따옴표 및 이스케이프는 지원하지 않습니다. C2C 명령만 입력하세요.".into());
    }
    let mut words: Vec<&str> = input.split_whitespace().collect();
    if words.first() == Some(&"c2c") { words.remove(0); }
    // The UI always targets its own exact instance. Explicit mentions of any
    // different instance are rejected instead of silently retargeting.
    remove_owned_instance_flag(&mut words)?;
    if words.is_empty() { return Err("명령 동사가 없습니다. c2c help를 입력하세요.".into()); }
    if matches!(words.as_slice(), ["help"] | ["--help"]) { return Ok(ConsoleAction::Help); }
    let request = match words.as_slice() {
        ["start"] => return Ok(ConsoleAction::Managed("start")),
        ["start", "--tunnel", "cloudflare"] => return Ok(ConsoleAction::Managed("start-public")),
        ["public", "on"] => return Ok(ConsoleAction::Managed("public-on")),
        ["public", "off"] => return Ok(ConsoleAction::Managed("public-off")),
        ["stop"] => return Ok(ConsoleAction::Managed("stop")),
        ["restart"] => return Ok(ConsoleAction::Managed("restart")),
        ["status"] | ["ps"] => console_request("status"),
        ["health"] => console_request("health"),
        ["doctor"] => console_request("doctor"),
        ["reload"] => console_request("reload"),
        ["logs", "--component", "server"] | ["logs", "--component", "server", "--lines", "80"] =>
            console_request("logs-server"),
        ["logs", "--component", "tunnel"] | ["logs", "--component", "tunnel", "--lines", "80"] =>
            console_request("logs-tunnel"),
        ["repository", "list"] => console_request("repository-list"),
        ["repository", "add"] => return Ok(ConsoleAction::RepositoryPicker),
        ["repository", "remove", id] => {
            let id = Some((*id).to_owned());
            return Ok(ConsoleAction::RepositoryRemove(target(&id)?.to_owned()));
        }
        ["repository", "discover"] => console_request("repository-discover"),
        ["repository", "use", "--clear"] => console_request("repository-default-clear"),
        ["repository", "use", id] => {
            let mut request = console_request("repository-default-set");
            request.target = Some((*id).into());
            request
        }
        ["repository", "show", _] => {
            let mut r = console_request("repository-show");
            r.target = Some(words[2].into()); r
        }
        ["profile", "list"] => console_request("profile-list"),
        ["profile", "import-env"] => console_request("profile-import-env"),
        ["profile", "show" | "test", _] => {
            let mut r = console_request(if words[1] == "show" { "profile-show" } else { "profile-test" });
            r.alias = Some(words[2].into()); r
        }
        ["config", "show"] => console_request("config-show"),
        ["config", "import"] | ["config", "import", "--stdin"] => return Ok(ConsoleAction::ConfigImportPicker),
        ["config", "export"] => console_request("config-export"),
        ["config", "set", _, _] => {
            let mut r = console_request("config-set");
            r.key = Some(words[2].into()); r.value = Some(words[3].into()); r
        }
        ["config", "unset", _] => {
            let mut r = console_request("config-unset"); r.key = Some(words[2].into()); r
        }
        ["secret", "list"] => console_request("secret-list"),
        ["secret", "set", name, "--stdin"] | ["secret", "remove", name] => {
            let name = name.to_ascii_lowercase();
            if name == "cloudflare-token" || name.starts_with("cloudflare-token.") {
                return Err("Cloudflare 토큰은 연결 화면의 공개 주소 설정에서 관리하세요.".into());
            }
            let bytes = name.as_bytes();
            if !(1..=64).contains(&bytes.len()) || !bytes[0].is_ascii_alphanumeric() ||
                !bytes.iter().all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(b)) {
                return Err("비밀정보 이름은 영문·숫자·._-만 사용할 수 있습니다.".into());
            }
            return Ok(ConsoleAction::Secret { name, set: words[1] == "set" });
        }
        ["lock", "list"] => console_request("lock-list"),
        ["lock", "release", id, "--force"] => {
            let id = Some((*id).to_owned());
            return Ok(ConsoleAction::LockRelease(target(&id)?.to_owned()));
        }
        ["control", "list"] => console_request("control-list"),
        ["control", "auto", "status"] => console_request("control-auto-status"),
        _ => return Err("지원하지 않는 명령 또는 인자입니다. c2c help에서 사용 가능한 문법을 확인하세요.".into()),
    };
    // Require the exact same native field validation as the button-driven UI.
    plan(&request)?;
    Ok(ConsoleAction::Parity(request))
}

fn check_console_action(action: &ConsoleAction) -> Result<CliConsoleCheck, String> {
    match action {
        ConsoleAction::Help => Ok(CliConsoleCheck {
            command: "c2c help".into(), operation: "help".into(),
            mutating: false, note: "지원 명령 목록 표시".into(),
        }),
        ConsoleAction::RepositoryPicker => Ok(CliConsoleCheck {
            command: "c2c repository add".into(), operation: "repository-add-picker".into(),
            mutating: true, note: "폴더 선택 후 프로젝트 화면에서 등록 확인".into(),
        }),
        ConsoleAction::ConfigImportPicker => Ok(CliConsoleCheck {
            command: "c2c config import --stdin".into(), operation: "config-import-picker".into(),
            mutating: true, note: "JSON 파일 선택 후 변경 항목 확인".into(),
        }),
        ConsoleAction::LockRelease(id) => Ok(CliConsoleCheck {
            command: format!("c2c lock release {id} --force"), operation: "lock-release".into(),
            mutating: true, note: "등록된 프로젝트의 잠금을 강제로 해제합니다.".into(),
        }),
        ConsoleAction::Secret { name, set } => Ok(CliConsoleCheck {
            command: if *set { format!("c2c secret set {name} --stdin") } else { format!("c2c secret remove {name}") },
            operation: if *set { "secret-set" } else { "secret-remove" }.into(),
            mutating: true, note: "앱의 런타임 비밀정보 변경".into(),
        }),
        ConsoleAction::RepositoryRemove(id) => Ok(CliConsoleCheck {
            command: format!("c2c repository remove {id}"), operation: "repository-remove".into(),
            mutating: true, note: "등록만 해제하며 프로젝트 파일은 보존합니다.".into(),
        }),
        ConsoleAction::Managed(action) => Ok(CliConsoleCheck {
            command: if *action == "start-public" { "c2c start --tunnel cloudflare" } else {
                match *action { "start" => "c2c start", "stop" => "c2c stop", "public-on" => "c2c public on", "public-off" => "c2c public off", _ => "c2c restart" }
            }.into(),
            operation: (*action).into(), mutating: true,
            note: "실행 전 확인 필요 · 서버 상태 변경".into(),
        }),
        ConsoleAction::Parity(request) => {
            let command = plan(request)?;
            Ok(CliConsoleCheck {
                command: format!("c2c {}", command.args.join(" ")),
                operation: request.operation.clone(), mutating: command.mutating,
                note: if command.mutating { "실행 전 확인 필요 · 설정 또는 상태 변경" }
                    else { "읽기 전용 명령" }.into(),
            })
        }
    }
}

#[tauri::command]
pub fn check_owned_cli_console(input: String) -> Result<CliConsoleCheck, String> {
    check_console_action(&parse_console_line(&input)?)
}

#[tauri::command]
pub async fn run_owned_cli_console(input: String, confirmed: bool, secret: Option<String>) -> Result<CliParityResponse, String> {
    let action = parse_console_line(&input)?;
    let check = check_console_action(&action)?;
    if check.mutating && !confirmed {
        return Err("서버·설정 변경 명령은 실행 전 확인이 필요합니다.".into());
    }
    if secret.is_some() != matches!(&action, ConsoleAction::Secret { set: true, .. }) {
        return Err("비밀정보 값은 입력 창에서만 전달할 수 있습니다.".into());
    }
    match action {
        ConsoleAction::Help => Ok(CliParityResponse {
            operation: "help".into(), command: check.command,
            json: None, text: Some(CONSOLE_HELP.into()),
            note: "로컬 문법 안내 · CLI 프로세스 실행 없음".into(),
            bridge_ms: None, cli_ms: None, bundle_verify_ms: None, child_process_ms: None,
        }),
        ConsoleAction::RepositoryPicker => Err("프로젝트 폴더 선택은 앱 화면에서 진행하세요.".into()),
        ConsoleAction::ConfigImportPicker => Err("구성 가져오기는 앱에서 JSON 파일을 선택해 진행하세요.".into()),
        ConsoleAction::LockRelease(id) => {
            let json = managed_cli::release_owned_project_lock(id).await?;
            Ok(CliParityResponse {
                operation: check.operation, command: check.command, json: Some(redact_json(json, 0)),
                text: None, note: check.note, bridge_ms: None, cli_ms: None,
                bundle_verify_ms: None, child_process_ms: None,
            })
        }
        ConsoleAction::Secret { name, .. } => {
            let json = managed_cli::change_owned_runtime_secret(name, secret).await?;
            Ok(CliParityResponse {
                operation: check.operation, command: check.command, json: Some(json),
                text: None, note: check.note, bridge_ms: None, cli_ms: None,
                bundle_verify_ms: None, child_process_ms: None,
            })
        }
        ConsoleAction::RepositoryRemove(id) => {
            managed_cli::unregister_owned_repository(id.clone()).await?;
            Ok(CliParityResponse {
                operation: check.operation, command: check.command,
                json: Some(serde_json::json!({ "id": id, "removed": true })), text: None,
                note: check.note, bridge_ms: None, cli_ms: None, bundle_verify_ms: None, child_process_ms: None,
            })
        }
        ConsoleAction::Managed(action) => {
            // Keep all start/stop/restart ownership checks on the existing
            // dedicated management path. Never forward raw argv.
            let result = managed_cli::manage_owned_cli(action.into()).await?;
            let json = serde_json::to_value(result)
                .map_err(|_| "서버 상태를 출력할 수 없습니다.".to_string())?;
            Ok(CliParityResponse {
                operation: check.operation, command: check.command,
                json: Some(redact_json(json, 0)), text: None,
                note: "소유권 검사된 Tauri MCP 관리 작업".into(),
                bridge_ms: None, cli_ms: None, bundle_verify_ms: None, child_process_ms: None,
            })
        }
        ConsoleAction::Parity(request) =>
            tauri::async_runtime::spawn_blocking(move || execute(request))
                .await.map_err(|_| "CLI 콘솔 실행을 완료하지 못했습니다.".to_string())?,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn console_catalog_mutations_use_the_picker_or_a_confirmed_fixed_command() {
        let check = |input| check_console_action(&parse_console_line(input).unwrap()).unwrap();
        let picker = check("c2c repository add");
        assert_eq!(picker.operation, "repository-add-picker");
        assert!(parse_console_line(r#"c2c repository add "C:\arbitrary folder""#).is_err());
        let remove = check("c2c repository remove sample");
        assert_eq!(remove.operation, "repository-remove");
        assert!(remove.mutating);
        let docker = check("c2c profile add sample --services app,db --project-name demo --compose-file compose.yaml");
        assert_eq!(docker.operation, "profile-add-docker");
        assert!(docker.mutating);
        assert!(parse_console_line("profile add sample --compose-file compose.yaml --compose-file another.yaml").is_err());
        assert_eq!(check("c2c profile remove sample --docker").operation, "profile-remove-docker");
        assert_eq!(check("c2c profile remove sample").operation, "profile-remove-all");
        assert!(parse_console_line("c2c profile remove sample --docker --instance another").is_err());
        assert_eq!(check("c2c config import --stdin").operation, "config-import-picker");
        assert!(check("c2c profile import-env").mutating);
        assert!(check("c2c lock release sample --force").mutating);
        assert!(parse_console_line("c2c lock release sample").is_err());
        assert!(check("c2c secret set example --stdin").mutating);
        assert!(check("c2c secret remove example").mutating);
        assert!(parse_console_line("c2c secret set example plaintext").is_err());
        assert!(parse_console_line("c2c secret set cloudflare-token --stdin").is_err());
    }

    #[test]
    fn cli_console_accepts_known_syntax_and_preserves_owned_instance() {
        let status = format!("status --instance {INSTANCE}");
        let logs = format!("c2c logs --instance {INSTANCE} --component tunnel --lines 80");
        for (input, operation, mutating) in [
            ("c2c status", "status", false),
            (status.as_str(), "status", false),
            ("c2c ps", "status", false),
            ("c2c repository list", "repository-list", false),
            ("c2c repository show demo", "repository-show", false),
            ("c2c profile show local", "profile-show", false),
            ("c2c job logs loop-safe.1 --limit 10", "job-logs", false),
            ("c2c logs --component server", "logs-server", false),
            (logs.as_str(), "logs-tunnel", false),
            ("c2c control auto status", "control-auto-status", false),
            ("c2c reload", "reload", true),
            ("c2c config set tunnel none", "config-set", true),
            (r#"c2c job create --goal "확인 작업""#, "job-create", true),
            (r#"c2c job record loop-safe.1 --result "결과 확인""#, "job-record", true),
            (r#"c2c job next loop-safe.1 --steps-json '["검증"]'"#, "job-next", true),
            (r#"c2c job block loop-safe.1 --reason "입력 필요""#, "job-block", true),
            ("c2c job pause loop-safe.1", "job-pause", true),
            ("c2c job complete loop-safe.1", "job-complete", true),
            ("c2c job cancel loop-safe.1", "job-cancel", true),
            ("c2c start", "start", true),
            ("c2c start --tunnel cloudflare", "start-public", true),
            ("c2c stop", "stop", true),
            ("c2c restart", "restart", true),
            ("c2c help", "help", false),
        ] {
            let checked = check_owned_cli_console(input.into()).unwrap();
            assert_eq!(checked.operation, operation, "{input}");
            assert_eq!(checked.mutating, mutating, "{input}");
            assert!(checked.command.starts_with("c2c "));
        }
    }

    #[test]
    fn cli_console_rejects_shell_syntax_foreign_instances_and_high_risk_commands() {
        for input in [
            "", "c2c", "ls", "dir", "c2c status && whoami",
            "c2c status | powershell", "c2c status > output.txt",
            "c2c status; c2c stop", "c2c status\necho hello",
            "c2c status --instance foreign",
            "c2c status --instance tauri-preview-v1 --instance tauri-preview-v1",
            "c2c serve --http", "c2c init",
            "c2c config set port 31337", "c2c secret set token value",
            "c2c control kill 123", "c2c lock release 123",
            "c2c job resume project-id", "c2c job logs loop-abc --limit 9999",
            "c2c logs --component server --lines 1000000",
            "c2c repository show ../../secret",
            "c2c profile show --help",
        ] {
            assert!(check_owned_cli_console(input.into()).is_err(), "input: {input}");
        }
    }

    fn request(operation: &str) -> CliParityRequest {
        CliParityRequest {
            operation: operation.into(), alias: None, target: None, value: None, key: None,
            compose_file: None, project_name: None, services: None, control_services: None,
        }
    }

    #[test]
    fn command_catalog_has_fixed_instance_and_no_arbitrary_commands() {
        for command in ["profile-list", "config-show", "config-export", "doctor", "status",
                        "health", "logs-server", "logs-tunnel"] {
            let p = plan(&request(command)).unwrap();
            assert!(!p.mutating);
        }
        assert!(plan(&request("secret-set")).is_err());
        assert!(plan(&request("serve")).is_err());
        let imported = plan(&request("profile-import-env")).unwrap();
        assert!(imported.mutating);
        assert_eq!(imported.args, ["profile", "import-env"]);
        assert!(plan(&request("profile-add-both")).is_err());
        for operation in ["secret-list", "lock-list", "job-list",
                          "control-list", "control-auto-status"] {
            let p = plan(&request(operation)).unwrap();
            assert!(!p.mutating && !p.require_record);
        }
        for operation in ["secret-set", "lock-release",
                          "control-approve", "control-kill"] {
            assert!(plan(&request(operation)).is_err());
        }
        let mut job = request("job-status");
        assert!(plan(&job).is_err());
        job.target = Some("loop-abc123".into());
        assert_eq!(plan(&job).unwrap().args[2], "loop-abc123");
        job.target = Some("project-id".into());
        assert!(plan(&job).is_err());
        job.target = Some("loop-abc_123".into());
        assert!(plan(&job).is_err());
        job.target = Some("loop-../path".into());
        assert!(plan(&job).is_err());
        for (name, verb) in [("job-resume", "resume"), ("job-cancel", "cancel")] {
            let mut request = request(name);
            assert!(plan(&request).is_err());
            request.target = Some("loop-safe.1".into());
            let p = plan(&request).unwrap();
            assert_eq!(p.args.iter().map(String::as_str).collect::<Vec<_>>(), vec!["job", verb, "loop-safe.1", "--instance", INSTANCE]);
            assert!(p.mutating && !p.require_record);
        }
        assert!(plan(&request("config-import")).is_err());
        let p = plan(&request("reload")).unwrap();
        assert!(p.mutating && p.require_record && p.args.contains(&INSTANCE.to_string()));
        assert!(plan(&request("profile-show")).is_err());
    }

    #[test]
    fn preview_config_cannot_override_security_boundary() {
        let mut r = request("config-set");
        for key in ["workspace", "repository", "public-hostname", "tunnel-name"] {
            r.key = Some(key.into());
            r.value = Some("x".into());
            assert!(plan(&r).is_err());
        }
        r.key = Some("port".into());
        r.value = Some("7979".into());
        assert!(plan(&r).is_err());
        r.value = Some("18797".into());
        assert!(plan(&r).is_err());
        r.key = Some("tunnel".into());
        r.value = Some("evil".into());
        assert!(plan(&r).is_err());
    }

    #[test]
    fn docker_profile_arguments_are_validated() {
        let mut r = request("profile-add-docker");
        r.alias = Some("my-app".into());
        r.compose_file = Some("docker-compose.yaml".into());
        r.project_name = Some("dev".into());
        r.services = Some("api,db".into());
        assert!(plan(&r).is_ok());
        r.compose_file = Some("../compose.yaml".into());
        assert!(plan(&r).is_err());
        r.compose_file = Some("docker-compose.yaml".into());
        r.services = Some("api;bad".into());
        assert!(plan(&r).is_err());
        r.services = Some("api".into());
        r.alias = Some("--help".into());
        assert!(plan(&r).is_err());
    }

    #[test]
    fn read_only_json_hides_secret_bearing_metadata() {
        let parsed = serde_json::json!({
            "name": "task",
            "access_token": "private",
            "metadata": { "ownerToken": "really-private" },
            "records": [{"message":"Bearer secret-value"}]
        });
        let output = redact_json(parsed, 0).to_string();
        assert!(!output.contains("really-private"));
        assert!(!output.contains("secret-value"));
        assert!(!output.contains("private"));
        assert!(output.contains("task"));
    }

    #[test]
    fn log_text_redacts_sensitive_lines() {
        let sample = "ready\nAuthorization: Bearer token\nowner_token=token\nlistening\n";
        let rendered = redacted_text(sample);
        assert!(rendered.contains("ready"));
        assert!(rendered.contains("listening"));
        assert!(!rendered.contains("Bearer token"));
        assert!(!rendered.contains("owner_token=token"));
    }
}

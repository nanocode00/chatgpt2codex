//! Tauri window and tray lifecycle. Minimize keeps the taskbar button;
//! closing the window hides to tray; explicit Quit stops the owned MCP.
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, TrayIconBuilder, TrayIconEvent},
    App, AppHandle, Emitter, Manager, State, WindowEvent,
};
use std::sync::{atomic::{AtomicBool, Ordering}, Mutex};

const MAIN_WINDOW: &str = "main";
const MENU_SHOW: &str = "app-show";
const MENU_TOGGLE: &str = "mcp-toggle";
const MENU_RESTART: &str = "mcp-restart";
const MENU_QUIT: &str = "app-quit";
const QUIT_LABEL: &str = "서버와 앱 종료";
static TRAY_QUIT_PENDING: AtomicBool = AtomicBool::new(false);

pub(crate) struct TrayMcpMenu {
    toggle: MenuItem<tauri::Wry>,
    restart: MenuItem<tauri::Wry>,
    action: Mutex<Option<&'static str>>,
}

#[tauri::command]
pub(crate) fn update_tray_mcp_menu(
    menu: State<'_, TrayMcpMenu>, running: bool, can_start: bool, busy: bool, public_start: bool,
) -> Result<(), String> {
    let (label, action) = if running {
        ("MCP 중지", "stop")
    } else if public_start {
        ("MCP 시작 (외부 공개)", "start-public")
    } else {
        ("MCP 시작", "start")
    };
    let enabled = !busy && (running || can_start);
    *menu.action.lock().map_err(|_| "트레이 상태를 갱신할 수 없습니다.")? = enabled.then_some(action);
    menu.toggle.set_text(label).map_err(|err| err.to_string())?;
    menu.toggle.set_enabled(enabled).map_err(|err| err.to_string())?;
    menu.restart.set_enabled(!busy && running).map_err(|err| err.to_string())
}

pub(crate) fn restore_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub(crate) fn hide_main(app: &AppHandle) -> Result<(), String> {
    let window = app.get_webview_window(MAIN_WINDOW)
        .ok_or_else(|| "Tauri 프리뷰 창을 찾을 수 없습니다.".to_string())?;
    window.hide().map_err(|_| "프리뷰 창을 트레이로 숨기지 못했습니다.".to_string())
}

pub(crate) fn setup(app: &mut App) -> Result<(), Box<dyn std::error::Error>> {
    let show = MenuItem::with_id(app, MENU_SHOW, "창 열기", true, None::<&str>)?;
    let toggle = MenuItem::with_id(app, MENU_TOGGLE, "MCP 시작", false, None::<&str>)?;
    let restart = MenuItem::with_id(app, MENU_RESTART, "MCP 재시작", false, None::<&str>)?;
    let quit = MenuItem::with_id(app, MENU_QUIT, QUIT_LABEL, true, None::<&str>)?;
    let quit_for_event = quit.clone();
    let before_mcp = PredefinedMenuItem::separator(app)?;
    let before_quit = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&show, &before_mcp, &toggle, &restart, &before_quit, &quit])?;
    app.manage(TrayMcpMenu { toggle, restart, action: Mutex::new(None) });
    let icon = app.default_window_icon().cloned()
        .ok_or_else(|| std::io::Error::other("missing Tauri preview tray icon"))?;

    TrayIconBuilder::new()
        .icon(icon)
        .tooltip("ChatGPT To Codex")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            MENU_SHOW => restore_main(app),
            MENU_TOGGLE | MENU_RESTART => {
                if TRAY_QUIT_PENDING.load(Ordering::Acquire) { return; }
                let state = app.state::<TrayMcpMenu>();
                let action = state.action.lock().ok().and_then(|action| *action);
                let action = if event.id().as_ref() == MENU_RESTART {
                    (action == Some("stop")).then_some("restart")
                } else { action };
                if let Some(action) = action {
                    let _ = app.emit("c2c:tray-mcp-action", action);
                }
            }
            MENU_QUIT => {
                // Do not schedule the destructive CLI stop twice if the user
                // clicks Quit repeatedly while the Windows process is busy.
                if TRAY_QUIT_PENDING.compare_exchange(
                    false, true, Ordering::AcqRel, Ordering::Acquire
                ).is_err() { return; }
                let _ = quit_for_event.set_enabled(false);
                let _ = quit_for_event.set_text("종료 중...");
                // Keep a hidden window hidden while the owned runtime is checked.
                let _ = app.emit("c2c:tray-exit-started", ());
                let handle = app.clone();
                let quit_item = quit_for_event.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(error) = crate::cli_operations::close_preview_with_owned_mcp(handle.clone()).await {
                        TRAY_QUIT_PENDING.store(false, Ordering::Release);
                        let _ = quit_item.set_text(QUIT_LABEL);
                        let _ = quit_item.set_enabled(true);
                        restore_main(&handle);
                        let _ = handle.emit("c2c:tray-exit-error", error);
                    }
                });
            }
            _ => (),
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::DoubleClick { button: MouseButton::Left, .. } = event {
                restore_main(tray.app_handle());
            }
        })
        .build(app)?;

    Ok(())
}

pub(crate) fn on_window_event(window: &tauri::Window, event: &WindowEvent) {
    if window.label() != MAIN_WINDOW {
        return;
    }
    match event {
        // X always hides to tray. Even if hiding fails, never exit without
        // an explicit request to stop the owned MCP.
        WindowEvent::CloseRequested { api, .. } => {
            let _ = window.hide();
            api.prevent_close();
        }
        _ => (),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_action_ids_are_distinct_from_runtime_management() {
        assert_ne!(MENU_SHOW, MENU_QUIT);
        assert!(!MENU_SHOW.contains("stop"));
        assert!(!MENU_QUIT.contains("server"));
        assert_eq!(MAIN_WINDOW, "main");
    }
}

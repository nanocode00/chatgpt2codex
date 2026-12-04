import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("Tauri Settings screen isolation and user intent", () => {
  const app = readFileSync("desktop/src/App.tsx", "utf8");
  const screen = readFileSync("desktop/src/SettingsScreen.tsx", "utf8");
  const css = readFileSync("desktop/src/settings-screen.css", "utf8");

  it("routes Settings through a standalone screen without restoring disabled WinForms controls", () => {
    expect(app).toContain('screen === "settings" && <SettingsScreen');
    expect(app).not.toContain("<LegacySettingsControls");
    expect(screen).toContain("Windows 자동 시작");
    expect(screen).toContain("상태 확인");
    expect(screen).toContain("창 및 종료");
    expect(css).toContain("grid-template-columns:repeat(2,minmax(0,1fr))");
    expect(css).toMatch(/@container settings[^\n]+\.settings-grid\{grid-template-columns:minmax\(0,1fr\)/);
  });

  it("saves the port for the next startup while keeping the live endpoint", () => {
    const native = readFileSync("desktop/src-tauri/src/managed_cli.rs", "utf8");
    const runtime = readFileSync("desktop/src/runtime.ts", "utf8");
    const connections = readFileSync("desktop/src/ConnectionsSecurityScreen.tsx", "utf8");
    expect(connections).toContain("MCP 수신 포트");
    expect(connections).toContain("포트 저장");
    expect(connections).toContain("현재 포트 {port} · 다음 시작 포트 {configuredPort}");
    expect(screen).not.toContain("MCP 수신 포트");
    expect(app).toContain("await setOwnedPort(next)");
    expect(app).not.toContain('localStorage.setItem("c2c.desktop.health-port"');
    expect(runtime).toContain('invoke<ManagedResult>("set_owned_port", { port })');
    expect(native).toContain("const DEFAULT_PORT: u16 = 7979;");
    expect(native).toContain("fn configure_owned_port(next: u16)");
    const save = native.slice(native.indexOf("fn configure_owned_port(next: u16)"), native.indexOf("pub async fn set_owned_port"));
    expect(save).toContain("persist_port(&root, next)");
    expect(save).not.toContain("start_owned_at_port");
    expect(save).not.toContain('["stop"');
    expect(screen).not.toContain("setPreviewAutostart(");
  });

  it("keeps only hide and complete exit; tray quit stops the owned MCP", () => {
    const tray = readFileSync("desktop/src-tauri/src/tray_lifecycle.rs", "utf8");
    expect(screen).toContain("const canExit = native && !exitBusy && !ownedBusy");
    expect(screen).toContain("disabled={!canExit}");
    expect(screen).toContain("onClick={onExitAll}");
    expect(screen).not.toContain("onExitApp");
    expect(app).toContain("await closePreviewWithOwnedMcp()");
    expect(app).not.toContain("closePreviewWindow");
    expect(tray).toContain('MENU_SHOW, "창 열기"');
    expect(tray).toContain("MENU_SHOW => restore_main(app)");
    expect(tray).toContain('QUIT_LABEL: &str = "서버와 앱 종료"');
    const mcpMenu = tray.slice(tray.indexOf("MENU_TOGGLE | MENU_RESTART =>"), tray.indexOf("MENU_QUIT =>"));
    expect(mcpMenu).toContain('app.emit("c2c:tray-mcp-action", action)');
    expect(mcpMenu).not.toContain("restore_main");
    expect(tray).toContain("close_preview_with_owned_mcp(handle.clone())");
    expect(tray).not.toContain("WindowEvent::Resized(");
    expect(tray).toContain("WindowEvent::CloseRequested { api, .. }");
    expect(screen).not.toContain("WinForms");
  });

  it("keeps the Settings page concise and shows successful port changes in a toast", () => {
    expect(screen).not.toContain("settingsNotice");
    expect(screen).not.toContain('className="form-ok"');
    expect(screen).not.toContain("settings-bottom-note");
    expect(screen).not.toContain("조회 결과:");
    expect(screen).not.toContain("APP PREFERENCES");
    expect(screen).toContain("설치형 앱에서만 변경할 수 있습니다.");
    expect(app).not.toContain("setSettingsNotice");
    expect(app).toContain("포트 저장 완료");
  });

  it("does not expose obsolete WinForms migration, backups, or cutover test controls", () => {
    const handler = readFileSync("desktop/src-tauri/src/lib.rs", "utf8");
    expect(screen).not.toContain("legacyTools");
    expect(screen).not.toContain("MigrationPreflight");
    expect(screen).not.toContain("전환 준비 도구");
    expect(app).not.toContain("MigrationPreflight");
    expect(app).not.toContain("inspectLegacyMigration");
    expect(app).not.toContain("rehearseCredentialRestore");
    expect(handler).not.toContain("migration::inspect_legacy_migration");
    expect(handler).not.toContain("migration_backup::create_credential_backup");
    expect(handler).not.toContain("cutover_readiness::inspect_cutover_readiness");
    expect(existsSync("desktop/src/MigrationPreflight.tsx")).toBe(false);
    expect(existsSync("desktop/src/LegacyControls.tsx")).toBe(false);
  });

  it("disables unsupported or conflicting Tauri startup edits", () => {
    expect(screen).toContain("!!previewStartup.conflict || startupBusy");
    expect(screen).toContain('role="switch" aria-label="Tauri 로그인 자동 시작"');
    expect(app).toContain("setStartupBusy(true)");
    expect(app).toContain("setPreviewStartup(await inspectPreviewAutostart())");
  });
});

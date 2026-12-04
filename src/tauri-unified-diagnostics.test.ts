import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { displayCliText, parseHealth, parseLocks, parseRuntimeStatus } from "../desktop/src/diagnostics-model";

describe("Tauri isolated diagnostics data models", () => {
  it("distinguishes stopped, healthy and malformed status without guessing", () => {
    expect(parseRuntimeStatus({ name: "tauri-preview-v1", alive: false, healthy: false })).toEqual({
      name: "tauri-preview-v1", alive: false, healthy: false, tunnelAlive: null, pid: null
    });
    expect(parseRuntimeStatus({ name: "tauri-preview-v1", alive: true, healthy: true,
      tunnelAlive: true, pid: 12345 })?.pid).toBe(12345);
    expect(parseRuntimeStatus({ alive: "true", healthy: true })).toBeNull();
    expect(parseRuntimeStatus(null)).toBeNull();
  });

  it("does not confuse local Health and external tunnel Health", () => {
    expect(parseHealth({ alive: true, healthy: true, tunnelAlive: false, publicHealthy: false })).toEqual({
      alive: true, healthy: true, tunnelAlive: false, publicHealthy: false
    });
    expect(parseHealth({ alive: false, healthy: false })).toMatchObject({
      alive: false, healthy: false, tunnelAlive: null, publicHealthy: null
    });
    expect(parseHealth({ healthy: true })).toBeNull();
  });

  it("parses only bounded lock list records, never returns token or secret properties", () => {
    const parsed = parseLocks({
      stateDir: "C:/private", locks: [{
        projectRoot: "C:/Projects/Sample",
        writer: { mode: "write", owner: "another-agent", pid: 17, token: "secret-token" },
        readers: [{ mode: "read", owner: "reader", pid: 21, token: "another-secret" }]
      }]
    });
    expect(parsed).toEqual([{ projectRoot: "C:/Projects/Sample",
      writer: { mode: "write", owner: "another-agent", pid: 17 },
      readers: [{ mode: "read", owner: "reader", pid: 21 }] }]);
    expect(JSON.stringify(parsed)).not.toContain("secret");
    expect(parseLocks({ locks: [] })).toEqual([]);
    expect(parseLocks({ locks: [{ projectRoot: "C:/A", readers: "broken", writer: null }] })).toBeNull();
    expect(parseLocks({ locks: new Array(129).fill(null) })).toBeNull();
  });

  it("bounds CLI text and preserves the actual default endpoint", () => {
    expect(displayCliText("node: v24\nhttp default endpoint: http://127.0.0.1:7979/mcp\nripgrep: found"))
      .toBe("node: v24\nhttp default endpoint: http://127.0.0.1:7979/mcp\nripgrep: found");
    expect(displayCliText("x".repeat(50000)).length).toBeLessThanOrEqual(512);
    expect(displayCliText(null)).toBe("");
  });

  it("switches the old default CLI diagnostics to the Tauri-only screen", () => {
    const app = readFileSync("desktop/src/App.tsx", "utf8");
    const screen = readFileSync("desktop/src/DiagnosticsScreen.tsx", "utf8");
    expect(app).toContain('screen === "diagnostics" && <DiagnosticsScreen');
    expect(app).toContain('DiagnosticsScreen ref={diagnosticsScreenRef}');
    expect(app).toContain('diagnosticsScreenRef.current?.refresh()');
    expect(app).not.toContain("LegacyDiagnosticsControls");
    expect(app).not.toContain('inspectPublicTunnel("default")');
    expect(app).not.toContain("inspectInstalledCliLogs(");
    expect(screen).toContain('runOwnedCliParity({ operation: "status" })');
    expect(screen).toContain('runOwnedCliParity({ operation: "health" })');
    expect(screen).toContain('runOwnedCliParity({ operation: "doctor" })');
    expect(screen).not.toContain('runOwnedCliParity({ operation: "lock-list" })');
    expect(screen).not.toContain('runOwnedCliParity({ operation: "reload" })');
    expect(screen).not.toContain('onRefreshPublic');
    expect(screen).not.toContain('runOwnedCliParity({ operation: "lock-release" })');
  });

  it("keeps reload in the connection dialog and scopes lock results to the selected project", () => {
    const screen = readFileSync("desktop/src/DiagnosticsScreen.tsx", "utf8");
    const connections = readFileSync("desktop/src/ConnectionsSecurityScreen.tsx", "utf8");
    const projects = readFileSync("desktop/src/ProjectsScreen.tsx", "utf8");
    expect(connections).toContain('!owned?.running || runtimeBusy || !reloadDialog.current?.open');
    expect(connections).toContain('<dialog ref={reloadDialog}');
    expect(connections).toContain('runOwnedCliParity({ operation: "reload" })');
    expect(connections).toContain('json.reloaded !== true');
    expect(projects).toContain('runOwnedCliParity({ operation: "lock-list" })');
    expect(projects).toContain('normalize(entry.projectRoot) === normalize(projectRoot)');
    expect(screen).toContain("readOwnedPublicDiagnostics()");
  });

  it("uses responsive neutral layout, output bounds and safe lock overflow", () => {
    const css = readFileSync("desktop/src/diagnostics.css", "utf8");
    expect(css).toMatch(/\.diag-grid\{[^}]*grid-template-columns:minmax\(0,1fr\)/);
    expect(css).toContain("scrollbar-color:light-dark(#858d99, #626262) light-dark(#edf0f3, #292929)");
    expect(css).toContain("max-height:350px");
    const screen = readFileSync("desktop/src/DiagnosticsScreen.tsx", "utf8");
    expect(screen).toContain('className="diag-facts"');
    expect(screen).not.toContain("<details");
    expect(screen).toContain("displayCliText");
    expect(screen).toContain('aria-pressed={logTab === "server"}');
  });
});

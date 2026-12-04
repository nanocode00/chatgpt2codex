import appLogo from "./app-logo.svg";
import {
  Activity, ChevronRight,
  FileText, FolderCode, Layers, LayoutDashboard, PlugZap,
  Play, RefreshCcw, RotateCw, Settings2, Square, TerminalSquare
} from "lucide-react";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { readThemePreference, saveThemePreference } from "./theme";
import { listen } from "@tauri-apps/api/event";
import { manageOwnedCli, setOwnedPort, copyOwnedOwnerToken, registerOwnedOwnerToken, inspectOwnedPublicTunnelHealth, inspectOwnedCatalog, unregisterOwnedRepository, pickOwnedRepositoryFolder, registerOwnedPickedRepository, cancelOwnedPickedRepository, closePreviewWithOwnedMcp, hidePreviewWindow, isNativeApp, inspectPreviewAutostart, setPreviewAutostart, type PreviewStartupInspection, type ManagedAction, type ManagedResult, type CatalogInspection, type PickedRepositoryFolder, type PublicTunnelHealth } from "./runtime";
import { SettingsScreen } from "./SettingsScreen";
import { previewOwnedConfigImport, updateTrayMcpMenu, type ConfigImportPreview } from "./runtime";
import { DiagnosticsScreen } from "./DiagnosticsScreen";
import { ConnectionsSecurityScreen } from "./ConnectionsSecurityScreen";
import { OwnerTokenRotationDialog } from "./OwnerTokenRotationDialog";
import { CliConsole } from "./CliConsole";
import { Dashboard } from "./Dashboard";
import { ProjectsScreen } from "./ProjectsScreen";
import { ProfilesScreen } from "./ProfilesScreen";
import { JobsScreen } from "./JobsScreen";
import type { ScreenRefreshHandle } from "./screen-refresh";
import { Toast, type AppToast } from "./Toast";
import { DEFAULT_REFRESH_SECONDS, REFRESH_INTERVALS, startAction, storedPublicPreference } from "./dashboard-state";
import { DEFAULT_HEALTH_PORT, parseUiPort, storedAutoRefresh } from "./ui-preferences";

type Screen = "overview" | "projects" | "profiles" | "connections" | "jobs" | "cli" | "diagnostics" | "settings";

/** Rust/Tauri invoke rejects with a plain string, not necessarily an Error. */
function nativeFailureMessage(error: unknown, fallback: string): string {
  const message = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  return message.trim() ? message.slice(0, 480) : fallback;
}

function loadPort(): number {
  return DEFAULT_HEALTH_PORT;
}
function loadAutoRefresh(): boolean {
  try { return storedAutoRefresh(localStorage.getItem("c2c.desktop.autorefresh")); }
  catch { return true; }
}
function loadRefreshSeconds(): number {
  try {
    const value = Number(localStorage.getItem("c2c.desktop.refresh-seconds"));
    return REFRESH_INTERVALS.find(seconds => seconds === value) ?? DEFAULT_REFRESH_SECONDS;
  } catch { return DEFAULT_REFRESH_SECONDS; }
}

function loadPublicPreference(): boolean {
  try { return storedPublicPreference(localStorage.getItem("c2c.desktop.public-preferred")); }
  catch { return false; }
}
const NAV: { name: Screen; label: string; icon: typeof LayoutDashboard }[] = [
  { name: "overview", label: "대시보드", icon: LayoutDashboard },
  { name: "connections", label: "연결", icon: PlugZap },
  { name: "projects", label: "프로젝트", icon: FolderCode },
  { name: "profiles", label: "실행 환경", icon: Layers },
  { name: "jobs", label: "작업", icon: FileText },
  { name: "cli", label: "CLI", icon: TerminalSquare },
  { name: "diagnostics", label: "진단·로그", icon: Activity },
  { name: "settings", label: "설정", icon: Settings2 }
];

function App() {
  const native = isNativeApp();
  const [theme, setTheme] = useState(readThemePreference);
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
    saveThemePreference(theme);
    if (native) {
      void getCurrentWindow().setTheme(theme === "system" ? null : theme)
        .catch(error => console.warn("Could not update the window theme", error));
    }
  }, [native, theme]);
  const [screen, setScreen] = useState<Screen>("overview");
  const [refreshBusy, setRefreshBusy] = useState(false);
  const [screenWaiting, setScreenWaiting] = useState<Partial<Record<Screen, boolean>>>({});
  const [port, setPort] = useState(loadPort);
  const [autoRefresh, setAutoRefresh] = useState(loadAutoRefresh);
  const [refreshSeconds, setRefreshSeconds] = useState(loadRefreshSeconds);
  const [publicPreferred, setPublicPreferred] = useState(loadPublicPreference);
  const [toast, setToast] = useState<AppToast | null>(null);
  const [exitError, setExitError] = useState("");
  const [exitBusy, setExitBusy] = useState(false);
  const [trayError, setTrayError] = useState("");
  const [owned, setOwned] = useState<ManagedResult | null>(null);
  const [ownedBusy, setOwnedBusy] = useState(false);
  const [ownedError, setOwnedError] = useState("");
  const [ownedToken, setOwnedToken] = useState<string | null>(null);
  const [rotationDialogOpen, setRotationDialogOpen] = useState(false);
  const [ownedPublicHealth, setOwnedPublicHealth] = useState<PublicTunnelHealth | null>(null);
  const [ownedPublicChecking, setOwnedPublicChecking] = useState(false);
  const [catalog, setCatalog] = useState<CatalogInspection | null>(null);
  const [consoleBackupPreview, setConsoleBackupPreview] = useState<ConfigImportPreview | null>(null);
  const [catalogBusy, setCatalogBusy] = useState(false);
  const [catalogError, setCatalogError] = useState("");
  const [pickedFolder, setPickedFolder] = useState<PickedRepositoryFolder | null>(null);
  const [folderName, setFolderName] = useState("");
  const [folderId, setFolderId] = useState("");
  const [folderBusy, setFolderBusy] = useState(false);
  const [folderError, setFolderError] = useState("");
  const [folderNotice, setFolderNotice] = useState("");
  const [unregisterTarget, setUnregisterTarget] = useState<string | null>(null);
  const [unregisterTyped, setUnregisterTyped] = useState("");
  const [unregisterBusy, setUnregisterBusy] = useState(false);
  const [unregisterError, setUnregisterError] = useState("");
  const [unregisterNotice, setUnregisterNotice] = useState("");
  const [portBusy, setPortBusy] = useState(false);
  const [previewStartup, setPreviewStartup] = useState<PreviewStartupInspection | null>(null);
  const [startupBusy, setStartupBusy] = useState(false);
  const [startupError, setStartupError] = useState("");
  const publicProbeRequest = useRef<Promise<PublicTunnelHealth> | null>(null);
  const toastId = useRef(0);
  const statusRequest = useRef<Promise<void> | null>(null);
  const statusGeneration = useRef(0);
  const catalogRequest = useRef<Promise<void> | null>(null);
  const catalogLastRead = useRef(0);
  const refreshing = useRef(false);
  const dashboardRef = useRef<ScreenRefreshHandle | null>(null);
  const jobsScreenRef = useRef<ScreenRefreshHandle | null>(null);
  const diagnosticsScreenRef = useRef<ScreenRefreshHandle | null>(null);
  const cliScreenRef = useRef<ScreenRefreshHandle | null>(null);
  const pageScrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const page = pageScrollRef.current;
    if (!page) return;

    const scrollRegions = ".projects-entries, .profiles-items, .jobs-items, .jobs-logs pre, " +
      ".cli-terminal-transcript, .diag-output, .legacy-log-viewer pre, textarea";
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const motions = new Map<Element, { from: number; to: number; started: number }>();
    let frame = 0;
    let activeRegion: Element | undefined;

    function stopMotion() {
      cancelAnimationFrame(frame);
      frame = 0;
      motions.clear();
      activeRegion = undefined;
    }

    function animateScroll(now: number) {
      frame = 0;
      for (const [region, motion] of motions) {
        if (!region.isConnected) {
          motions.delete(region);
          continue;
        }
        const progress = Math.min(1, Math.max(0, (now - motion.started) / 90));
        const eased = 1 - (1 - progress) ** 3;
        region.scrollTop = motion.from + (motion.to - motion.from) * eased;
        if (progress === 1) motions.delete(region);
      }
      if (motions.size > 0) frame = requestAnimationFrame(animateScroll);
    }

    function queueScroll(region: Element, delta: number) {
      const from = region.scrollTop;
      const limit = Math.max(0, region.scrollHeight - region.clientHeight);
      const planned = motions.get(region)?.to ?? from;
      const start = Math.max(0, Math.min(limit, planned));
      const to = Math.max(0, Math.min(limit, start + delta));
      if (to === start) return delta;

      if (reducedMotion.matches) {
        motions.delete(region);
        region.scrollTop = to;
      } else {
        motions.set(region, { from, to, started: performance.now() });
        if (!frame) frame = requestAnimationFrame(animateScroll);
      }
      return delta - (to - start);
    }

    function scrollRegion(target: Element) {
      const region = target.closest(scrollRegions);
      return region && page?.contains(region) && region.scrollHeight > region.clientHeight ? region : page;
    }

    function scrollUnderPointer(event: WheelEvent) {
      const { deltaY, deltaX, deltaMode } = event;
      if (!page || !event.cancelable || event.defaultPrevented ||
        event.ctrlKey || event.shiftKey || Math.abs(deltaY) <= Math.abs(deltaX) ||
        !(event.target instanceof Element) || event.target.closest("dialog")) return;

      const underPointer = document.elementFromPoint(event.clientX, event.clientY);
      if (!underPointer || !page.contains(underPointer) || underPointer.closest("dialog")) return;
      const region = scrollRegion(underPointer);
      if (!region) return;
      // Route both page and list wheel input here so a native page scroll
      // cannot remain latched while the pointer moves into a list.
      event.preventDefault();
      const unit = deltaMode === WheelEvent.DOM_DELTA_PAGE ? region.clientHeight :
        deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
      if (activeRegion !== region) {
        stopMotion();
        activeRegion = region;
      }
      const remainder = queueScroll(region, deltaY * unit);
      if (region !== page && remainder !== 0) queueScroll(page, remainder);
    }

    page.addEventListener("wheel", scrollUnderPointer, { passive: false });
    page.addEventListener("pointerdown", stopMotion);
    page.addEventListener("keydown", stopMotion);
    return () => {
      stopMotion();
      page.removeEventListener("wheel", scrollUnderPointer);
      page.removeEventListener("pointerdown", stopMotion);
      page.removeEventListener("keydown", stopMotion);
    };
  }, [screen]);
  const reportScreenWaiting = useCallback((name: Screen, waiting: boolean) => {
    setScreenWaiting(previous => previous[name] === waiting ? previous : { ...previous, [name]: waiting });
  }, []);
  const screenWaitingHandlers = useMemo(() => ({
    projects: (waiting: boolean) => reportScreenWaiting("projects", waiting),
    profiles: (waiting: boolean) => reportScreenWaiting("profiles", waiting),
    connections: (waiting: boolean) => reportScreenWaiting("connections", waiting),
    jobs: (waiting: boolean) => reportScreenWaiting("jobs", waiting),
    cli: (waiting: boolean) => reportScreenWaiting("cli", waiting),
    diagnostics: (waiting: boolean) => reportScreenWaiting("diagnostics", waiting)
  }), [reportScreenWaiting]);
  const uiWaiting = refreshBusy || ownedBusy || catalogBusy || exitBusy || portBusy ||
    folderBusy || unregisterBusy || startupBusy || ownedPublicChecking || screenWaiting[screen] === true;
  const serverStatus = !native ? "웹 미리보기" : ownedBusy ? "서버 확인 중" :
    !owned?.available ? "서버 상태 미확인" : owned.running ? "서버 켜짐" : "서버 꺼짐";
  const notify = useCallback((message: string, tone: "info" | "error" = "info") => {
    setToast({ id: ++toastId.current, message, tone });
  }, []);
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 3600);
    return () => window.clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    if (!native) return;
    let active = true;
    const unlisteners: Array<() => void> = [];
    void listen("c2c:tray-exit-started", () => {
      setScreen("settings");
      setExitError("");
      setExitBusy(true);
    }).then(dispose => {
      if (active) unlisteners.push(dispose); else dispose();
    }).catch(() => {});
    void listen<string>("c2c:tray-exit-error", event => {
      setExitBusy(false);
      setExitError(event.payload);
      notify(event.payload, "error");
    }).then(dispose => {
      if (active) unlisteners.push(dispose); else dispose();
    }).catch(() => {});
    return () => { active = false; unlisteners.forEach(dispose => dispose()); };
  }, [native, notify]);

  useEffect(() => {
    if (!native) return;
    void inspectPreviewAutostart().then(setPreviewStartup).catch(() => {
      setStartupError("자동 시작 등록 상태를 확인할 수 없습니다.");
    });
  }, [native]);
  const togglePreviewStartup = async (enable: boolean) => {
    if (!previewStartup?.supported || startupBusy) return;
    setStartupError("");
    setStartupBusy(true);
    try {
      setPreviewStartup(await setPreviewAutostart(enable));
    } catch (error) {
      setStartupError(error instanceof Error ? error.message : String(error));
      try { setPreviewStartup(await inspectPreviewAutostart()); } catch { /* preserve error */ }
    } finally {
      setStartupBusy(false);
    }
  };
  const refreshPreviewStartup = async () => {
    if (!native || startupBusy) return;
    setStartupBusy(true);
    setStartupError("");
    try {
      setPreviewStartup(await inspectPreviewAutostart());
    } catch (error) {
      setStartupError(nativeFailureMessage(error, "자동 시작 상태 조회에 실패했습니다."));
    } finally {
      setStartupBusy(false);
    }
  };


  const runOwnedAction = useCallback(async (action: ManagedAction, confirmedRotation = false, publicStartFromTray = false) => {
    if (((action === "start-public" && !publicStartFromTray) || action === "public-on") && !window.confirm(
      "MCP를 Cloudflare 터널로 외부에 공개할까요?\n\n임시 주소는 재시작 때 변경될 수 있으며, 연결에는 OAuth 인증 승인이 필요합니다."
    )) return;
    if (action === "rotate-token") {
      if (!confirmedRotation) {
        setOwnedError("");
        setRotationDialogOpen(true);
        return;
      }
      // Only the app's typed-acknowledgement dialog passes confirmedRotation.
      // Native Rust independently enforces fully stopped instance ownership.
      setOwnedToken(null);
      setOwnedPublicHealth(null);
    }
    // A delayed status result must never overwrite a newer start/stop/port
    // mutation. It remains a view of the canonical CLI response only.
    const generation = action === "status" ? statusGeneration.current : ++statusGeneration.current;
    if (action !== "status") setOwnedBusy(true);
    setOwnedError("");
    try {
      const next = await manageOwnedCli(action);
      if (action === "status" && generation !== statusGeneration.current) return;
      setOwnedPublicHealth(previous =>
        previous?.endpoint && previous.endpoint === next.publicConnector ? previous : null);
      if (next.oneTimeOwnerToken) {
        setOwnedToken(next.oneTimeOwnerToken);
        setOwned({ ...next, oneTimeOwnerToken: undefined });
      } else {
        setOwned(next);
      }
      setPort(next.port);
      if (action === "rotate-token") setRotationDialogOpen(false);
      if (action !== "status") {
        const labels: Record<ManagedAction, string> = {
          status: "상태 조회", prepare: "MCP 준비", "rotate-token": "토큰 재발급",
          start: "MCP 시작", "start-public": "MCP 시작",
          "public-on": "외부 공개 시작", "public-off": "외부 공개 중지",
          stop: "MCP 중지", restart: "MCP 재시작"
        };
        notify(labels[action] + " 완료" + ((action === "start-public" || action === "public-on") ? " · 외부 HTTPS 확인 중" : ""));
      }
    } catch (error) {
      if (action === "status" && generation !== statusGeneration.current) return;
      const message = nativeFailureMessage(error, "전용 CLI 작업에 실패했습니다.");
      setOwnedError(message);
      if (action !== "status") notify(message, "error");
    } finally {
      if (action !== "status") setOwnedBusy(false);
    }
  }, [notify]);

  const trayActionPending = useRef(false);
  const handleTrayMcpAction = useEffectEvent(async (action: "start" | "start-public" | "stop" | "restart") => {
    if (uiWaiting || trayActionPending.current) return;
    if (action === "start" || action === "start-public") {
      if (owned?.running || !owned?.ready ||
        action !== startAction(publicPreferred) || (action === "start-public" && !owned.tunnelCapable)) return;
    } else if (!owned?.running) return;

    trayActionPending.current = true;
    try {
      // The tray labels a public start explicitly, so that menu selection is consent.
      await runOwnedAction(action, false, action === "start-public");
    } finally {
      trayActionPending.current = false;
    }
  });

  useEffect(() => {
    if (!native) return;
    let active = true;
    let dispose: (() => void) | undefined;
    void listen<"start" | "start-public" | "stop" | "restart">("c2c:tray-mcp-action", event => {
      if (active) void handleTrayMcpAction(event.payload);
    }).then(unlisten => {
      if (active) dispose = unlisten; else unlisten();
    }).catch(() => {});
    return () => { active = false; dispose?.(); };
  }, [native]);

  useEffect(() => {
    if (!native) return;
    const canStart = owned?.ready === true && (!publicPreferred || owned.tunnelCapable);
    void updateTrayMcpMenu(owned?.running === true, canStart, uiWaiting, publicPreferred).catch(() => {});
  }, [native, owned, uiWaiting, publicPreferred]);

  const refreshOwnedStatus = useCallback(async () => {
    if (statusRequest.current) return statusRequest.current;
    const task = runOwnedAction("status");
    statusRequest.current = task;
    try { await task; } finally { statusRequest.current = null; }
  }, [runOwnedAction]);

  const refreshCatalog = useCallback(async (force = true) => {
    if (!force && catalogLastRead.current && Date.now() - catalogLastRead.current < 3000) return;
    if (catalogRequest.current) return catalogRequest.current;
    const task = (async () => {
    setCatalogBusy(true);
    setCatalogError("");
    try {
      const updated = await inspectOwnedCatalog();
      setCatalog(updated);
      if (updated.available) catalogLastRead.current = Date.now();
    } catch (error) {
      setCatalog(null);
      setCatalogError(error instanceof Error ? error.message : "프로젝트/프로필 조회에 실패했습니다.");
    } finally {
      setCatalogBusy(false);
    }
    })();
    catalogRequest.current = task;
    try { await task; } finally { catalogRequest.current = null; }
  }, []);

  useEffect(() => {
    if (screen === "overview" || screen === "connections" || screen === "settings") {
      void refreshOwnedStatus();
    }
    if (screen === "overview" || screen === "projects" || screen === "profiles") {
      void refreshCatalog(false);
    }
  }, [screen, refreshOwnedStatus, refreshCatalog]);

  async function browseOwnedFolder() {
    if (owned?.running || ownedBusy || folderBusy || unregisterBusy || unregisterTarget !== null) return;
    setFolderBusy(true);
    setFolderError("");
    setFolderNotice("");
    try {
      const picked = await pickOwnedRepositoryFolder();
      setPickedFolder(picked);
      setFolderName(picked?.suggestedName ?? "");
      setFolderId(picked?.suggestedId ?? "");
    } catch (error) {
      setPickedFolder(null);
      setFolderError(nativeFailureMessage(error, "폴더 선택에 실패했습니다."));
    } finally {
      setFolderBusy(false);
    }
  }

  async function discardOwnedFolder() {
    const choice = pickedFolder;
    setPickedFolder(null);
    setFolderError("");
    if (!choice) return;
    try {
      await cancelOwnedPickedRepository(choice.serial);
    } catch (error) {
      setFolderError(nativeFailureMessage(error, "선택 취소에 실패했습니다."));
    }
  }

  async function registerOwnedFolder() {
    const choice = pickedFolder;
    const name = folderName.trim();
    const id = folderId.trim();
    if (!choice || !catalog?.available || owned?.running || ownedBusy || folderBusy ||
        unregisterBusy || unregisterTarget !== null) return;
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id) || id.includes("..")) {
      setFolderError("프로젝트 ID는 영문 소문자·숫자로 시작하며 최대 64자여야 합니다.");
      return;
    }
    if (!name || name.length > 160 || name.startsWith("-")) {
      setFolderError("프로젝트 이름은 1~160자이며 '-'로 시작할 수 없습니다.");
      return;
    }
    if (!window.confirm(
      `다음 폴더를 프로젝트로 등록할까요?\n\n경로: ${choice.path}\n이름: ${name}\nID: ${id}\n\n등록만 진행하며 MCP 서버는 시작하지 않습니다.`
    )) return;
    setFolderBusy(true);
    setFolderError("");
    setFolderNotice("");
    try {
      await registerOwnedPickedRepository(choice.serial, id, name);
      setPickedFolder(null);
      await refreshCatalog();
      setFolderNotice(`"${name}"(${id}) 프로젝트를 Tauri 전용 목록에 등록했습니다. 이제 ChatGPT에서 projectId로 사용할 수 있습니다.`);
      notify(`프로젝트 "${name}" 등록 완료`);
    } catch (error) {
      setFolderError(nativeFailureMessage(error, "프로젝트 등록에 실패했습니다."));
      await refreshCatalog();
    } finally {
      setFolderBusy(false);
    }
  }

  function requestUnregister(id: string) {
    if (unregisterBusy || folderBusy || ownedBusy || catalogBusy || owned?.running ||
        !catalog?.available || !catalog.projects.some(item => item.id === id)) return;
    setUnregisterTarget(id);
    setUnregisterTyped("");
    setUnregisterError("");
    setUnregisterNotice("");
  }

  function cancelUnregister() {
    if (unregisterBusy) return;
    setUnregisterTarget(null);
    setUnregisterTyped("");
    setUnregisterError("");
  }

  async function confirmUnregister() {
    const id = unregisterTarget;
    if (!id || unregisterTyped !== id || unregisterBusy || folderBusy ||
        catalogBusy || ownedBusy || owned?.running || !catalog?.available ||
        !catalog.projects.some(item => item.id === id)) return;
    setUnregisterBusy(true);
    setUnregisterError("");
    setUnregisterNotice("");
    try {
      await unregisterOwnedRepository(id);
      setUnregisterTarget(null);
      setUnregisterTyped("");
      await refreshCatalog();
      setUnregisterNotice(`"${id}"의 Tauri 전용 등록을 해제했습니다. 실제 프로젝트 폴더와 파일은 삭제하지 않았습니다.`);
      notify(`프로젝트 "${id}" 등록 해제 완료 · 실제 폴더는 유지됩니다.`);
    } catch (error) {
      setUnregisterError(nativeFailureMessage(error, "프로젝트 등록 해제에 실패했습니다."));
      await refreshCatalog();
    } finally {
      setUnregisterBusy(false);
    }
  }

  const checkOwnedPublicHealth = useCallback((): Promise<PublicTunnelHealth> => {
    // A manual refresh joins the in-flight 30s/focus public HTTPS probe,
    // so the topbar cannot stop spinning while that native check is pending.
    if (publicProbeRequest.current) return publicProbeRequest.current;
    const request = (async () => {
      setOwnedPublicChecking(true);
      try {
        const result = await inspectOwnedPublicTunnelHealth();
        setOwnedPublicHealth(result);
        return result;
      } catch (error) {
        const result: PublicTunnelHealth = { state: "unavailable", endpoint: null,
          details: nativeFailureMessage(error, "Tauri 전용 외부 연결 확인에 실패했습니다.") };
        setOwnedPublicHealth(result);
        return result;
      } finally {
        setOwnedPublicChecking(false);
      }
    })();
    publicProbeRequest.current = request;
    void request.finally(() => {
      if (publicProbeRequest.current === request) publicProbeRequest.current = null;
    });
    return request;
  }, []);

  useEffect(() => {
    if (!native || !owned?.running || !owned.tunnelRunning || !owned.publicConnector) {
      setOwnedPublicHealth(null);
      return;
    }
    void checkOwnedPublicHealth();
    const onResume = () => { void checkOwnedPublicHealth(); };
    window.addEventListener("focus", onResume);
    window.addEventListener("online", onResume);
    return () => {
      window.removeEventListener("focus", onResume);
      window.removeEventListener("online", onResume);
    };
  }, [native, owned?.running, owned?.tunnelRunning, owned?.publicConnector, checkOwnedPublicHealth]);

  useEffect(() => {
    if (!autoRefresh || !native) return;
    const timer = window.setInterval(() => {
      void refreshOwnedStatus();
      if (owned?.running && owned.tunnelRunning && owned.publicConnector) {
        void checkOwnedPublicHealth();
      }
    }, refreshSeconds * 1000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, native, refreshSeconds, refreshOwnedStatus, checkOwnedPublicHealth,
    owned?.running, owned?.tunnelRunning, owned?.publicConnector]);

  function changeRefreshSeconds(seconds: number) {
    setRefreshSeconds(seconds);
    try { localStorage.setItem("c2c.desktop.refresh-seconds", String(seconds)); } catch { /* session only */ }
  }

  function togglePublicPreference(enable: boolean) {
    if (owned?.running) {
      if (!ownedBusy) void runOwnedAction(enable ? "public-on" : "public-off");
      return;
    }
    if (!native || !owned?.available || !owned.tunnelCapable || ownedBusy) return;
    try {
      localStorage.setItem("c2c.desktop.public-preferred", String(enable));
      setPublicPreferred(enable);
      notify(enable ? "외부 공개를 다음 MCP 시작에 적용하도록 저장했습니다." : "다음 MCP 시작은 로컬 전용으로 설정했습니다.");
    } catch {
      notify("외부 공개 설정을 저장하지 못했습니다. 변경사항은 적용되지 않았습니다.", "error");
    }
  }

  async function copyOwnedConnector() {
    if (!owned?.tunnelRunning || !owned.publicConnector) return;
    try {
      await navigator.clipboard.writeText(owned.publicConnector);
        notify("공개 MCP 주소를 복사했습니다. 연결은 OAuth 인증 후 확인하세요.");
    } catch {
      notify("공개 주소를 복사하지 못했습니다. 직접 선택해 복사하세요.", "error");
    }
  }

  async function copyOwnedToken() {
    if (!ownedToken) return;
    try {
      await navigator.clipboard.writeText(ownedToken);
      setOwnedToken(null);
      notify("새 Owner Token을 복사하고 앱의 일회성 값을 지웠습니다.");
    } catch {
      const message = "클립보드 복사에 실패했습니다. 일회성 토큰은 지워지지 않았습니다.";
      setOwnedError(message);
      notify(message, "error");
    }
  }

  async function exitPreview() {
    if (exitBusy || ownedBusy) return;
    if (!window.confirm(
      "MCP 서버와 Quick Tunnel을 중지하고 앱을 완전히 종료할까요?\n\n현재 ChatGPT 연결이 끊어집니다. 서버 중지에 실패하면 앱은 종료되지 않습니다."
    )) return;
    setExitBusy(true);
    setExitError("");
    try {
      await closePreviewWithOwnedMcp();
    } catch (error) {
      setExitError(nativeFailureMessage(error, "MCP 종료에 실패했습니다. 앱을 유지하고 상태를 확인하세요."));
    } finally {
      setExitBusy(false);
    }
  }

  async function hideToTray() {
    setTrayError("");
    try {
      await hidePreviewWindow();
    } catch (error) {
      setTrayError(error instanceof Error ? error.message : String(error));
    }
  }

  /** Shared manual refresh coordinator: exactly the current screen's scope.
   * It does not execute mutating CLI commands or reinterpret CLI status. */
  async function refreshVisibleScreen() {
    if (refreshing.current || ownedBusy || catalogBusy || exitBusy || portBusy ||
        folderBusy || unregisterBusy) return;
    refreshing.current = true;
    setRefreshBusy(true);
    try {
      switch (screen) {
        case "overview":
          await Promise.all([
            refreshOwnedStatus(), refreshCatalog(), dashboardRef.current?.refresh(),
            owned?.tunnelRunning ? checkOwnedPublicHealth() : Promise.resolve()
          ]);
          break;
        case "projects":
        case "profiles":
          await refreshCatalog();
          break;
        case "connections":
          await refreshOwnedStatus();
          if (owned?.tunnelRunning) await checkOwnedPublicHealth();
          break;
        case "diagnostics":
          await Promise.all([
            diagnosticsScreenRef.current?.refresh(),
            owned?.tunnelRunning ? checkOwnedPublicHealth() : Promise.resolve()
          ]);
          break;
        case "jobs":
          await jobsScreenRef.current?.refresh();
          break;
        case "cli":
          await cliScreenRef.current?.refresh();
          break;
        case "settings":
          await Promise.all([refreshOwnedStatus(), refreshPreviewStartup()]);
          break;
      }
    } finally {
      refreshing.current = false;
      setRefreshBusy(false);
    }
  }

  async function savePort(value: string) {
    if (!native || portBusy || ownedBusy) throw new Error("지금은 포트를 변경할 수 없습니다.");
    const next = parseUiPort(value);
    if (next === null) throw new Error("포트는 1부터 65535까지의 정수여야 합니다.");
    if (next === (owned?.configuredPort ?? port)) return;
    ++statusGeneration.current;
    setPortBusy(true);
    setOwnedBusy(true);
    try {
      const result = await setOwnedPort(next);
      setOwned(result);
      setPort(result.port);
      notify(`포트 저장 완료 · ${result.configuredPort ?? next} · 다음 시작부터 적용`);
    } catch (error) {
      try {
        const current = await manageOwnedCli("status");
        setOwned(current);
        setPort(current.port);
      } catch { /* Preserve the native error. */ }
      throw new Error(nativeFailureMessage(error, "MCP 서버 포트 변경에 실패했습니다."));
    } finally {
      setPortBusy(false);
      setOwnedBusy(false);
    }
  }

  function toggleAutoRefresh(next: boolean) {
    try {
      localStorage.setItem("c2c.desktop.autorefresh", String(next));
    } catch {
      notify("자동 확인 설정을 저장하지 못했습니다.", "error");
      return;
    }
    setAutoRefresh(next);
  }

  return (
    <div className="shell">
      <aside className="sidebar">
        <button type="button" className="brand" onClick={() => setScreen("overview")}
          aria-label="ChatGPT To Codex 대시보드로 이동">
          <img className="brand-mark" src={appLogo} alt=""/><strong>ChatGPT To Codex</strong>
        </button>
        <nav aria-label="메뉴">
          {NAV.map(item => {
            const Icon = item.icon;
            return <button key={item.name} type="button" className={"nav-item " + (screen === item.name ? "active" : "")} aria-current={screen === item.name ? "page" : undefined} onClick={() => setScreen(item.name)}><Icon size={18} strokeWidth={1.8} /><span>{item.label}</span>{screen === item.name && <ChevronRight size={14} className="nav-tail" />}</button>;
          })}
        </nav>
      </aside>

      <main className="workspace">
        <header className="topbar">
          <div className="topbar-quick-actions" role="group" aria-label="MCP 빠른 실행">
            <button type="button" className="secondary-btn primary"
              disabled={!native || uiWaiting || (!owned?.running && (!owned?.ready || (publicPreferred && !owned.tunnelCapable)))}
              onClick={() => { void runOwnedAction(owned?.running ? "stop" : startAction(publicPreferred)); }}>
              {owned?.running ? <Square size={15}/> : <Play size={15}/>}
              {owned?.running ? "MCP 중지" : "MCP 시작"}
            </button>
            <button type="button" className="secondary-btn"
              disabled={!native || uiWaiting || !owned?.running}
              onClick={() => { void runOwnedAction("restart"); }}>
              <RotateCw size={15}/> 재시작
            </button>
          </div>
          <div className="header-actions">
            <span className="host-indicator" role="status" aria-live="polite"><span className={"host-dot " + (owned?.running && !ownedBusy && native ? "connected" : "")} />{serverStatus}</span>
            <button className={"icon-btn " + (uiWaiting ? "spin-icon" : "")} type="button"
              onClick={() => { void refreshVisibleScreen(); }} aria-label="현재 화면 새로고침"
              title={uiWaiting ? "작업 처리 중" : "현재 화면 새로고침"} aria-busy={uiWaiting} disabled={uiWaiting}><RefreshCcw size={17}/></button>
          </div>
        </header>

        <div className={screen === "cli" ? "page-scroll page-scroll-cli" : "page-scroll"} ref={pageScrollRef}>
        <div className="page-content">
        {screen === "overview" && <Dashboard ref={dashboardRef}
          native={native}
          owned={owned} ownedBusy={ownedBusy} ownedError={ownedError}
          ownedPublicHealth={ownedPublicHealth} ownedPublicChecking={ownedPublicChecking}
          publicPreferred={publicPreferred}
          catalog={catalog} catalogBusy={catalogBusy} catalogError={catalogError}
          onOwnedAction={action => { void runOwnedAction(action); }}
          onNavigate={setScreen}
        />}

        {screen === "projects" && <ProjectsScreen onBusyChange={screenWaitingHandlers.projects}
          catalog={catalog} catalogBusy={catalogBusy} catalogError={catalogError}
          ownedRunning={owned?.running === true} ownedBusy={ownedBusy}
          pickedFolder={pickedFolder} folderBusy={folderBusy}
          folderName={folderName} folderId={folderId} folderError={folderError}
          unregisterTarget={unregisterTarget} unregisterTyped={unregisterTyped}
          unregisterBusy={unregisterBusy} unregisterError={unregisterError}
          onBrowse={() => { void browseOwnedFolder(); }}
          onCancelBrowse={() => { void discardOwnedFolder(); }}
          onFolderName={setFolderName} onFolderId={setFolderId}
          onRegister={() => { void registerOwnedFolder(); }}
          onRequestUnregister={requestUnregister} onCancelUnregister={cancelUnregister}
          onUnregisterTyped={setUnregisterTyped}
          onConfirmUnregister={() => { void confirmUnregister(); }}
          onNotify={notify}
          onManageRuntime={() => setScreen("connections")}
          onRefreshCatalog={refreshCatalog}
        />}

        {screen === "profiles" && <ProfilesScreen onBusyChange={screenWaitingHandlers.profiles}
          catalog={catalog} catalogBusy={catalogBusy} catalogError={catalogError}
          onRefresh={refreshCatalog} onNotify={notify}
        />}

        {screen === "jobs" && <JobsScreen ref={jobsScreenRef} onNotify={notify} onBusyChange={screenWaitingHandlers.jobs}
        />}

        {screen === "cli" && <>
          <header className="screen-heading"><div><h1>CLI</h1></div></header>
          <CliConsole ref={cliScreenRef} onNotify={notify} onBusyChange={screenWaitingHandlers.cli} onPickRepository={async () => {
            if (owned?.running || ownedBusy || folderBusy || unregisterBusy || unregisterTarget !== null || pickedFolder) {
              notify("프로젝트 화면에서 진행 중인 작업을 마치고 MCP를 중지한 뒤 등록하세요.", "error");
              return;
            }
            setScreen("projects");
            await browseOwnedFolder();
          }} onPickConfigImport={async () => {
            if (owned?.running || ownedBusy) {
              notify("MCP를 중지한 뒤 구성을 가져오세요.", "error");
              return;
            }
            try {
              const preview = await previewOwnedConfigImport();
              if (preview) {
                setConsoleBackupPreview(preview);
                setScreen("settings");
              }
            } catch (error) {
              notify(nativeFailureMessage(error, "구성 미리보기를 열지 못했습니다."), "error");
            }
          }} onRuntimeChanged={() => {
            void refreshOwnedStatus();
            void refreshCatalog();
          }}/>
        </>}

        {screen === "connections" && <ConnectionsSecurityScreen onBusyChange={screenWaitingHandlers.connections}
          native={native} owned={owned} ownedBusy={ownedBusy} ownedError={ownedError}
          port={port} portBusy={portBusy} onSavePort={savePort}
          ownerTokenPending={!!ownedToken}
          tokenCopyAvailable={owned?.tokenCopyAvailable === true} publicPreferred={publicPreferred}
          autoRefresh={autoRefresh} publicHealth={ownedPublicHealth} publicChecking={ownedPublicChecking}
          onManagedAction={action => { void runOwnedAction(action); }}
          onTogglePublic={togglePublicPreference}
          onCopyPublic={() => { void copyOwnedConnector(); }}
          onCopyToken={() => { void copyOwnedToken(); }}
          onCopyStoredToken={async () => { await copyOwnedOwnerToken(); setOwnedToken(null); }}
          onRegisterToken={async (candidate) => {
            await registerOwnedOwnerToken(candidate);
            await runOwnedAction("status");
          }}
          onNotify={notify}
          onDiagnostics={() => setScreen("diagnostics")}
        />}

        {screen === "diagnostics" && <DiagnosticsScreen ref={diagnosticsScreenRef} onBusyChange={screenWaitingHandlers.diagnostics}
          native={native} owned={owned} ownedBusy={ownedBusy} ownedError={ownedError}
        />}

        {screen === "settings" && <SettingsScreen
          consoleBackupPreview={consoleBackupPreview}
          onConsoleBackupPreviewOpened={() => setConsoleBackupPreview(null)}
          running={owned?.running === true}
          onConfigImported={async () => { await Promise.all([refreshCatalog(), refreshOwnedStatus()]); }}
          onNotify={notify}
          theme={theme}
          onThemeChange={setTheme}
          native={native}
          autoRefresh={autoRefresh} onAutoRefresh={toggleAutoRefresh}
          refreshSeconds={refreshSeconds} onRefreshSeconds={changeRefreshSeconds}
          previewStartup={previewStartup} startupBusy={startupBusy} startupError={startupError}
          onToggleStartup={enable => { void togglePreviewStartup(enable); }}
          exitBusy={exitBusy} ownedBusy={ownedBusy} exitError={exitError} trayError={trayError}
          onHide={() => { void hideToTray(); }}
          onExitAll={() => { void exitPreview(); }}
        />}

        </div>
        </div>
      </main>
      {rotationDialogOpen && <OwnerTokenRotationDialog
        busy={ownedBusy} ready={owned?.ready === true} running={owned?.running === true}
        error={ownedError}
        onCancel={() => { if (!ownedBusy) setRotationDialogOpen(false); }}
        onConfirm={() => { void runOwnedAction("rotate-token", true); }}
      />}
      {exitBusy && <div className="exit-progress-backdrop" role="status" aria-live="polite"
        aria-label="C2C 종료 진행 중">
        <div className="exit-progress-dialog">
          <span className="exit-progress-spinner" aria-hidden="true"/>
          <strong>MCP 서버와 터널을 종료하는 중...</strong>
          <p>안전하게 종료하고 있어요. 완료되면 앱이 닫힙니다.</p>
        </div>
      </div>}
      <Toast toast={toast}/>
    </div>
  );
}
export default App;

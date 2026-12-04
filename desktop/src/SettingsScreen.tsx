import { HelpTooltip } from "./HelpTooltip";
import { SettingsBackup } from "./SettingsBackup";
import type { ConfigImportPreview } from "./runtime";
import {
  Activity, HardDrive, Palette, Power, Square
} from "lucide-react";
import type { PreviewStartupInspection } from "./runtime";
import { REFRESH_INTERVALS } from "./dashboard-state";
import type { ThemePreference } from "./theme";
import "./settings-screen.css";

interface SettingsScreenProps {
  theme: ThemePreference;
  onThemeChange: (theme: ThemePreference) => void;
  native: boolean;
  autoRefresh: boolean;
  refreshSeconds: number;
  onRefreshSeconds: (seconds: number) => void;
  onAutoRefresh: (enabled: boolean) => void;
  previewStartup: PreviewStartupInspection | null;
  startupBusy: boolean;
  startupError: string;
  onToggleStartup: (enabled: boolean) => void;
  exitBusy: boolean;
  ownedBusy: boolean;
  exitError: string;
  trayError: string;
  onHide: () => void;
  onExitAll: () => void;
  running: boolean;
  onConfigImported: () => Promise<void>;
  onNotify: (message: string) => void;
  consoleBackupPreview: ConfigImportPreview | null;
  onConsoleBackupPreviewOpened: () => void;
}

export function SettingsScreen({
  theme, onThemeChange,
  native, autoRefresh,
  onAutoRefresh, refreshSeconds, onRefreshSeconds, previewStartup,
  startupBusy, startupError, onToggleStartup,
  exitBusy, ownedBusy, exitError, trayError, onHide, onExitAll, running, onConfigImported, onNotify,
  consoleBackupPreview, onConsoleBackupPreviewOpened
}: SettingsScreenProps) {
  const canExit = native && !exitBusy && !ownedBusy;

  return <div className="settings-screen">
    <header className="settings-heading screen-heading">
      <div><h1>설정</h1></div>
    </header>

    <div className="settings-grid">
      <section className="panel settings-card settings-wide" aria-labelledby="settings-theme">
        <div className="settings-card-heading">
          <span className="icon-tile"><Palette size={18}/></span>
          <h2 id="settings-theme">테마</h2>
        </div>
        <div className="settings-option">
          <label htmlFor="settings-theme-preference"><strong>앱 테마</strong></label>
          <select id="settings-theme-preference" className="settings-refresh-select" value={theme}
            onChange={event => onThemeChange(event.target.value as ThemePreference)}>
            <option value="system">시스템</option>
            <option value="light">라이트</option>
            <option value="dark">다크</option>
          </select>
        </div>
      </section>

      <section className="panel settings-card" aria-labelledby="settings-startup">
        <div className="settings-card-heading">
          <span className="icon-tile"><Power size={18}/></span>
          <h2 id="settings-startup">Windows 자동 시작</h2>
        </div>
        <div className="settings-option">
          <div><strong>로그인 시 실행</strong>
            {(!native || (previewStartup && !previewStartup.supported && !previewStartup.conflict)) &&
              <p>설치형 앱에서만 변경할 수 있습니다.</p>}</div>
          <button type="button" className={"switch " + (previewStartup?.enabled ? "enabled" : "")}
            role="switch" aria-label="Tauri 로그인 자동 시작"
            aria-checked={previewStartup?.enabled ?? false}
            disabled={!native || !previewStartup?.supported || !!previewStartup.conflict || startupBusy}
            onClick={() => onToggleStartup(!previewStartup?.enabled)}><span /></button>
        </div>
        {previewStartup?.conflict && <p className="settings-warning" role="alert">자동 시작 등록 충돌로 변경할 수 없습니다.</p>}
        {startupError && <p className="form-error" role="alert">{startupError}</p>}
      </section>

      <section className="panel settings-card" aria-labelledby="settings-monitor">
        <div className="settings-card-heading">
          <span className="icon-tile"><Activity size={18}/></span>
          <h2 id="settings-monitor">상태 확인</h2>
        </div>
        <div className="settings-option">
          <div><strong>자동 상태 확인</strong><p>로컬 MCP · 공개 HTTPS</p></div>
          <button type="button" className={"switch " + (autoRefresh ? "enabled" : "")}
            role="switch" aria-label="자동 상태 확인" aria-checked={autoRefresh}
            onClick={() => onAutoRefresh(!autoRefresh)}><span /></button>
        </div>
        <div className="settings-option">
          <label htmlFor="settings-refresh-interval"><strong>새로고침 간격</strong></label>
          <select id="settings-refresh-interval" className="settings-refresh-select" value={refreshSeconds}
            disabled={!autoRefresh} onChange={event => onRefreshSeconds(Number(event.target.value))}>
            {REFRESH_INTERVALS.map(seconds => <option key={seconds} value={seconds}>{seconds}초</option>)}
          </select>
        </div>
      </section>

      <section className="panel settings-card settings-wide" aria-labelledby="settings-lifecycle">
        <div className="settings-card-heading">
          <span className="icon-tile"><HardDrive size={18}/></span>
          <h2 id="settings-lifecycle">창 및 종료</h2>
        </div>
        <div className="settings-exit-grid">
          <button type="button" className="secondary-btn settings-exit-action" disabled={!canExit}
            onClick={onExitAll}><Power size={14}/> 서버와 앱 종료</button>
          <button type="button" className="secondary-btn" disabled={!native || exitBusy}
            onClick={onHide}><Square size={14}/> 트레이로 숨기기</button>
          <HelpTooltip topic="트레이로 숨기기">창을 숨겨도 MCP 서버는 계속 실행됩니다.</HelpTooltip>
        </div>
        {trayError && <p className="form-error" role="alert">{trayError}</p>}
        {exitError && <p className="form-error" role="alert">{exitError}</p>}
      </section>
      <SettingsBackup native={native} running={running} runtimeBusy={ownedBusy} onImported={onConfigImported} onNotify={onNotify}
        consolePreview={consoleBackupPreview} onConsolePreviewOpened={onConsoleBackupPreviewOpened}/>
    </div>
  </div>;
}

import { Download, HardDrive, Upload } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { applyOwnedConfigImport, cancelOwnedConfigImport, exportOwnedConfig, previewOwnedConfigImport, type ConfigImportPreview } from "./runtime";

const labels = { setting: "설정", python: "Python 프로필", docker: "Docker 프로필", repository: "프로젝트" };

export function SettingsBackup({ native, running, runtimeBusy, onImported, onNotify, consolePreview, onConsolePreviewOpened }: {
  native: boolean;
  running: boolean;
  runtimeBusy: boolean;
  onImported: () => Promise<void>;
  onNotify: (message: string) => void;
  consolePreview: ConfigImportPreview | null;
  onConsolePreviewOpened: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const selected = useRef<number | null>(null);
  const [preview, setPreview] = useState<ConfigImportPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => () => {
    if (selected.current !== null) void cancelOwnedConfigImport(selected.current).catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!consolePreview) return;
    const timer = window.setTimeout(() => {
      if (!dialog.current || dialog.current.open) return;
      selected.current = consolePreview.serial;
      setPreview(consolePreview);
      dialog.current.showModal();
      onConsolePreviewOpened();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [consolePreview, onConsolePreviewOpened]);

  function close() {
    const serial = selected.current;
    selected.current = null;
    setPreview(null);
    setError("");
    if (serial !== null) void cancelOwnedConfigImport(serial).catch(() => undefined);
  }

  async function choose(importing: boolean) {
    setBusy(true);
    setError("");
    try {
      if (importing) {
        const next = await previewOwnedConfigImport();
        if (next) {
          selected.current = next.serial;
          setPreview(next);
          dialog.current?.showModal();
        }
      } else if (await exportOwnedConfig()) {
        onNotify("구성 백업을 저장했습니다.");
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  async function apply() {
    if (!preview || running || runtimeBusy || busy) return;
    setBusy(true);
    setError("");
    try {
      await applyOwnedConfigImport(preview.serial);
      selected.current = null;
      dialog.current?.close();
      await onImported();
      onNotify("구성을 가져왔습니다.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  return <section className="panel settings-card settings-wide" aria-labelledby="settings-config-backup">
    <div className="settings-card-heading">
      <span className="icon-tile"><HardDrive size={18}/></span>
      <h2 id="settings-config-backup">구성 백업</h2>
    </div>
    <div className="settings-option">
      <p>{running ? "MCP를 중지한 뒤 구성을 가져올 수 있습니다." : "프로젝트, 실행 환경, 설정을 백업합니다. 토큰은 제외됩니다."}</p>
      <div className="settings-backup-actions">
        <button type="button" className="secondary-btn" disabled={!native || busy || runtimeBusy}
          onClick={() => { void choose(false); }}><Download size={15}/> 내보내기</button>
        <button type="button" className="secondary-btn" disabled={!native || busy || runtimeBusy || running}
          onClick={() => { void choose(true); }}><Upload size={15}/> 가져오기</button>
      </div>
    </div>
    {error && !preview && <p className="form-error" role="alert">{error}</p>}
    <dialog ref={dialog} className="settings-backup-dialog" aria-labelledby="settings-import-title"
      onClose={close} onCancel={event => { if (busy) event.preventDefault(); }}>
      <h2 id="settings-import-title">구성 가져오기</h2>
      {preview && (preview.changes.length > 0 ? <ul aria-label="변경 항목">
        {preview.changes.map(change => <li key={`${change.group}:${change.name}`}>
          <span>{labels[change.group]} · {change.name}</span>
          <strong>{change.action === "add" ? "추가" : "덮어쓰기"}</strong>
        </li>)}
      </ul> : <p>추가하거나 덮어쓸 항목이 없습니다.</p>)}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="settings-backup-actions">
        <button type="button" className="secondary-btn" autoFocus disabled={busy}
          onClick={() => dialog.current?.close()}>{preview?.changes.length ? "취소" : "닫기"}</button>
        {Boolean(preview?.changes.length) && <button type="button" className="secondary-btn primary"
          disabled={busy || runtimeBusy || running} onClick={() => { void apply(); }}>{busy ? "적용 중…" : "적용"}</button>}
      </div>
    </dialog>
  </section>;
}

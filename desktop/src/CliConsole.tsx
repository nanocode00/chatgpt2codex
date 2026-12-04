import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { ClipboardCopy, Play, RefreshCcw, TerminalSquare, XCircle } from "lucide-react";
import {
  checkOwnedCliConsole, isNativeApp, runOwnedCliConsole,
  type CliConsoleCheck, type OwnedCliParityResponse
} from "./runtime";
import type { ScreenRefreshHandle } from "./screen-refresh";
import { useScreenBusy } from "./use-screen-busy";
import "./cli-console.css";

const EXAMPLES = [
  { label: "상태 조회", command: "c2c status" },
  { label: "Health", command: "c2c health" },
  { label: "서버 로그", command: "c2c logs --component server" },
  { label: "터널 로그", command: "c2c logs --component tunnel" },
  { label: "프로젝트 목록", command: "c2c repository list" },
  { label: "프로필 목록", command: "c2c profile list" },
  { label: "설정 조회", command: "c2c config show" }
];

interface HistoryEntry {
  id: number;
  input: string;
  at: string;
  elapsedMs: number;
  result: OwnedCliParityResponse | null;
  error: string | null;
}

interface PendingCommand {
  command: string;
  checked: CliConsoleCheck;
}

// In-memory only: preserve console history when navigating between screens,
// but never write commands or potentially sensitive output to disk.
let sessionHistory: HistoryEntry[] = [];
let sessionSequence = 0;
let sessionDraft = "c2c status";
let lastReadOnlyCommand = "c2c status";

function errorText(error: unknown) {
  return (typeof error === "string" ? error : error instanceof Error ? error.message : "CLI 실행에 실패했습니다.").slice(0, 500);
}

function outputText(entry: HistoryEntry): string {
  if (entry.error) return entry.error;
  if (!entry.result) return "출력이 없습니다.";
  return entry.result.text ?? JSON.stringify(entry.result.json, null, 2) ?? "출력이 없습니다.";
}

export const CliConsole = forwardRef<ScreenRefreshHandle, {
  onBusyChange?: (waiting: boolean) => void;
  onNotify?: (message: string, tone?: "info" | "error") => void;
  onRuntimeChanged?: () => void;
  onPickRepository: () => Promise<void>;
  onPickConfigImport: () => Promise<void>;
}>(function CliConsole({ onNotify, onRuntimeChanged, onBusyChange, onPickRepository, onPickConfigImport }, ref) {
  const native = isNativeApp();
  const [input, setInput] = useState(sessionDraft);
  const [validationError, setValidationError] = useState("");
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [pending, setPending] = useState<PendingCommand | null>(null);
  const secretInput = useRef<HTMLInputElement>(null);
  const [secretReady, setSecretReady] = useState(false);
  useScreenBusy(onBusyChange, busy || checking);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const [history, setHistory] = useState<HistoryEntry[]>(() => sessionHistory);
  const inputRef = useRef<HTMLInputElement>(null);
  const historyCursor = useRef(-1);
  const historyDraft = useRef(sessionDraft);
  const runningSince = useRef(0);
  const activeExecution = useRef<Promise<void> | null>(null);
  const updateInput = (command: string, browsingHistory = false) => {
    if (!browsingHistory) {
      historyCursor.current = -1;
      historyDraft.current = command;
    }
    sessionDraft = command;
    setInput(command);
  };

  useEffect(() => {
    if (!busy) return;
    const ticker = window.setInterval(() => {
      setElapsedMs(Math.round(performance.now() - runningSince.current));
    }, 100);
    return () => window.clearInterval(ticker);
  }, [busy]);

  useEffect(() => {
    if (!pending) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setPending(null);
      }
    };
    window.addEventListener("keydown", onEscape);
    return () => window.removeEventListener("keydown", onEscape);
  }, [pending]);

  useEffect(() => {
    const current = input.trim();
    setValidationError("");
    if (!current || !native) {
      setChecking(false);
      return;
    }
    let active = true;
    setChecking(true);
    const timer = window.setTimeout(() => {
      void checkOwnedCliConsole(current).then(() => {
        if (!active) return;
        setValidationError("");
      }).catch(error => {
        if (!active) return;
        setValidationError(errorText(error));
      }).finally(() => { if (active) setChecking(false); });
    }, 240);
    return () => { active = false; window.clearTimeout(timer); };
  }, [input, native]);

  useImperativeHandle(ref, () => ({ refresh: async () => {
    if (!native || pending) return;
    // Never replay a mutation. If another command is in flight, wait for it
    // before validating and refreshing the last known read-only command.
    if (activeExecution.current) await activeExecution.current;
    try {
      const command = lastReadOnlyCommand;
      const checked = await checkOwnedCliConsole(command);
      if (!checked.mutating) await runChecked(command, checked);
    } catch (error) {
      onNotify?.(errorText(error), "error");
    }
  } }));

  async function execute() {
    if (!native || busy || pending || !input.trim()) return;
    const command = input.trim();
    let checked: CliConsoleCheck;
    try {
      checked = await checkOwnedCliConsole(command);
      setValidationError("");
    } catch (error) {
      setValidationError(errorText(error));
      return;
    }
    if (checked.operation === "repository-add-picker") {
      await onPickRepository();
      return;
    }
    if (checked.operation === "config-import-picker") {
      setBusy(true);
      runningSince.current = performance.now();
      setElapsedMs(0);
      try { await onPickConfigImport(); }
      finally { setBusy(false); }
      return;
    }
    if (checked.mutating) {
      setSecretReady(false);
      setPending({ command, checked });
      return;
    }
    await runChecked(command, checked);
  }

  async function runChecked(command: string, checked: CliConsoleCheck, secret?: string) {
    if (activeExecution.current) return activeExecution.current;
    const request = (async () => {
      setBusy(true);
      setElapsedMs(0);
      const started = performance.now();
      runningSince.current = started;
      let result: OwnedCliParityResponse | null = null;
      let error: string | null = null;
      try {
        result = await runOwnedCliConsole(command, checked.mutating, secret);
        if (!checked.mutating) lastReadOnlyCommand = command;
        if (checked.mutating) onRuntimeChanged?.();
      } catch (reason) {
        error = errorText(reason);
        onNotify?.(error, "error");
      } finally {
        const id = ++sessionSequence;
        const entry: HistoryEntry = {
          id, input: command, at: new Date().toLocaleTimeString("ko-KR", { hour12: false }),
          elapsedMs: Math.round(performance.now() - started), result, error
        };
        setHistory(previous => {
          const next = [entry, ...previous].slice(0, 25);
          sessionHistory = next;
          return next;
        });
        setBusy(false);
      }
    })();
    activeExecution.current = request;
    try { await request; }
    finally {
      if (activeExecution.current === request) activeExecution.current = null;
    }
  }

  function navigateHistory(direction: "up" | "down") {
    if (history.length === 0 || busy || pending) return;
    if (direction === "up") {
      if (historyCursor.current === -1) historyDraft.current = input;
      historyCursor.current = Math.min(historyCursor.current + 1, history.length - 1);
    } else {
      if (historyCursor.current === -1) return;
      historyCursor.current -= 1;
    }
    const command = historyCursor.current === -1
      ? historyDraft.current
      : history[historyCursor.current].input;
    updateInput(command, true);
  }

  function pickCommand(command: string) {
    updateInput(command);
    inputRef.current?.focus();
  }

  async function copyOutput(entry: HistoryEntry) {
    try {
      await navigator.clipboard.writeText(outputText(entry));
      onNotify?.("실행 결과를 복사했습니다.");
    } catch {
      onNotify?.("결과 복사에 실패했습니다.", "error");
    }
  }

  useEffect(() => {
    const transcript = transcriptRef.current;
    if (transcript) transcript.scrollTop = transcript.scrollHeight;
  }, [history, busy]);

  return <div className="cli-console">
    <section className="panel cli-terminal" aria-labelledby="cli-terminal-title">
      <header className="cli-terminal-heading">
        <TerminalSquare size={17}/><h2 id="cli-terminal-title">C2C 콘솔</h2>
      </header>
      <div className="cli-terminal-transcript" ref={transcriptRef} role="log" aria-label="CLI 실행 기록" tabIndex={0}>
        {history.length === 0 && <p className="cli-terminal-hint">지원 명령은 <code>c2c help</code>로 확인하세요.</p>}
        {[...history].reverse().map(entry => <article key={entry.id} className="cli-terminal-entry">
          <div className="cli-terminal-entry-head">
            <code><span aria-hidden="true">&gt; </span>{entry.input}</code>
            <span className={entry.error ? "cli-console-invalid" : "cli-console-valid"}>
              {entry.error ? "실패" : "완료"} · {entry.elapsedMs.toLocaleString()}ms
            </span>
            <button type="button" className="cli-terminal-copy" aria-label="실행 결과 복사"
              onClick={() => { void copyOutput(entry); }}><ClipboardCopy size={14}/></button>
          </div>
          <pre aria-label="CLI 출력">{outputText(entry)}</pre>
        </article>)}
        {busy && <p className="cli-console-running"><RefreshCcw size={14}/> 실행 중 · {(elapsedMs / 1000).toFixed(1)}초</p>}
      </div>
      <div className="cli-terminal-command">
        <span aria-hidden="true">&gt;</span>
        <input id="cli-command-input" aria-label="CLI 명령" ref={inputRef} value={input} maxLength={12000}
          autoComplete="off" spellCheck={false} placeholder="c2c status"
          disabled={busy || pending !== null}
          onChange={event => updateInput(event.target.value)}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault(); void execute();
            } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
              event.preventDefault(); navigateHistory(event.key === "ArrowUp" ? "up" : "down");
            }
          }}/>
        <button type="button" className="secondary-btn primary cli-console-run"
          disabled={!native || busy || pending !== null || !input.trim()} onClick={() => { void execute(); }}>
          <Play size={14}/> 실행
        </button>
      </div>
      {(!native || validationError) && <p className="cli-terminal-error cli-console-invalid" role="status">
        <XCircle size={14}/>{!native ? "Windows 앱에서만 실행할 수 있습니다." : validationError}
      </p>}
    </section>
    <section className="panel cli-console-examples" aria-label="빠른 입력">
      <strong>빠른 입력</strong>
      <div>{EXAMPLES.map(example => <button key={example.command} className="cli-console-example"
        type="button" disabled={busy || pending !== null} title={example.command}
        onClick={() => pickCommand(example.command)}>{example.label}</button>)}</div>
    </section>
    {pending && <div className="cli-console-confirm-backdrop">
      <div className="cli-console-confirm" role="dialog" aria-modal="true"
        aria-labelledby="cli-console-confirm-title" aria-describedby="cli-console-confirm-description">
        <h2 id="cli-console-confirm-title">CLI 명령 실행 확인</h2>
        <p id="cli-console-confirm-description">{pending.checked.operation === "repository-remove"
          ? "이 프로젝트의 등록을 해제합니다. 프로젝트 파일은 보존됩니다."
          : pending.checked.operation === "lock-release"
            ? "잠금을 강제로 해제하면 이 프로젝트에서 진행 중인 작업에 영향을 줄 수 있습니다."
          : pending.checked.operation.startsWith("profile-remove-")
            ? "아래 명령에 표시된 실행 환경 프로필을 제거합니다."
            : "이 명령은 서버 또는 저장된 상태를 변경할 수 있습니다."}</p>
        <code>{pending.command}</code>
        {pending.checked.operation === "secret-set" && <label className="cli-console-secret">
          비밀정보 값
          <input ref={secretInput} type="password" autoComplete="off" maxLength={4096}
            onChange={event => setSecretReady(Boolean(event.target.value.trim()))}/>
        </label>}
        <div className="cli-console-confirm-actions">
          <button type="button" className="secondary-btn" autoFocus
            onClick={() => setPending(null)}>취소</button>
          <button type="button" className="secondary-btn primary cli-console-run"
            disabled={pending.checked.operation === "secret-set" && !secretReady}
            onClick={() => {
              const action = pending;
              const secret = secretInput.current?.value;
              if (secretInput.current) secretInput.current.value = "";
              setPending(null);
              void runChecked(action.command, action.checked, secret);
            }}>실행 확인</button>
        </div>
      </div>
    </div>}
  </div>;
});

import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import {
  Activity, AlertTriangle, ClipboardList,
  Cloud, FileText, HeartPulse,
  TerminalSquare
} from "lucide-react";
import { readOwnedPublicDiagnostics, runOwnedCliParity, type ManagedResult, type OwnedCliParityOperation } from "./runtime";
import { displayCliText, parseHealth, parseRuntimeStatus,
  type HealthDiagnostic, type RuntimeDiagnostic } from "./diagnostics-model";
import type { ScreenRefreshHandle } from "./screen-refresh";
import { useScreenBusy } from "./use-screen-busy";
import "./diagnostics.css";

interface DiagnosticsScreenProps {
  onBusyChange?: (waiting: boolean) => void;
  native: boolean;
  owned: ManagedResult | null;
  ownedBusy: boolean;
  ownedError: string;
}

function failure(error: unknown): string {
  return (typeof error === "string" ? error : error instanceof Error ? error.message : "진단 작업에 실패했습니다.")
    .slice(0, 340);
}
const labelTime = () => new Intl.DateTimeFormat("ko-KR", {
  hour: "2-digit", minute: "2-digit", second: "2-digit"
}).format(new Date());

export const DiagnosticsScreen = forwardRef<ScreenRefreshHandle, DiagnosticsScreenProps>(function DiagnosticsScreen({
  native, owned, ownedBusy, ownedError, onBusyChange
}, ref) {
  const [runtime, setRuntime] = useState<RuntimeDiagnostic | null>(null);
  const [health, setHealth] = useState<HealthDiagnostic | null>(null);
  const [checkedAt, setCheckedAt] = useState("");
  const [snapshotError, setSnapshotError] = useState("");
  const [busy, setBusy] = useState<"overview" | "doctor" | "logs" | null>(null);
  const [doctor, setDoctor] = useState<string | null>(null);
  const [doctorError, setDoctorError] = useState("");
  const [logTab, setLogTab] = useState<"server" | "tunnel" | "public" | null>(null);
  const [logText, setLogText] = useState<string | null>(null);
  const [logError, setLogError] = useState("");
  const overviewRequest = useRef<Promise<void> | null>(null);
  const mounted = useRef(false);

  // This screen is mounted only while selected. Never apply results after
  // leaving the screen; two refresh requests share the same CLI snapshot.
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const refreshOverview = useCallback((): Promise<void> => {
    if (!native) return Promise.resolve();
    if (overviewRequest.current) return overviewRequest.current;
    const request = (async () => {
      setBusy("overview");
      try {
        const result = await Promise.allSettled([
          runOwnedCliParity({ operation: "status" }),
          runOwnedCliParity({ operation: "health" })
        ]);
        if (!mounted.current) return;
        const [s, h] = result;
        const rs = s.status === "fulfilled" ? parseRuntimeStatus(s.value.json) : null;
        const rh = h.status === "fulfilled" ? parseHealth(h.value.json) : null;
        setRuntime(rs); setHealth(rh); setCheckedAt(labelTime());
        setSnapshotError([
          s.status === "rejected" ? "상태: " + failure(s.reason) : !rs ? "상태: 응답 형식 확인 필요" : "",
          h.status === "rejected" ? "Health: " + failure(h.reason) : !rh ? "Health: 응답 형식 확인 필요" : ""
        ].filter(Boolean).join(" · ").slice(0, 650));
      } finally { if (mounted.current) setBusy(null); }
    })();
    overviewRequest.current = request;
    void request.finally(() => {
      if (overviewRequest.current === request) overviewRequest.current = null;
    });
    return request;
  }, [native]);

  useImperativeHandle(ref, () => ({ refresh: refreshOverview }), [refreshOverview]);
  useEffect(() => { void refreshOverview(); }, [refreshOverview]);

  async function checkDoctor() {
    if (busy || !native) return;
    setBusy("doctor"); setDoctorError(""); setDoctor(null);
    try {
      const r = await runOwnedCliParity({ operation: "doctor" });
      setDoctor(displayCliText(r.text));
    } catch (e) { setDoctorError(failure(e)); }
    finally { setBusy(null); }
  }
  async function getLogs(which: "server" | "tunnel" | "public") {
    if (busy || !native) return;
    setLogTab(which); setBusy("logs"); setLogError(""); setLogText(null);
    const op: OwnedCliParityOperation = which === "server" ? "logs-server" : "logs-tunnel";
    try {
      if (which === "public") {
        const raw = await readOwnedPublicDiagnostics();
        setLogText(raw.split("\n").filter(Boolean).map(line => line.replace(/^unix_ms=(\d+)/,
          (_, timestamp: string) => new Date(Number(timestamp)).toLocaleString("ko-KR"))).join("\n"));
      } else {
        const r = await runOwnedCliParity({ operation: op });
        setLogText(displayCliText(r.text));
      }
    } catch (e) { setLogError(failure(e)); }
    finally { setBusy(null); }
  }
  const isBusy = busy !== null || ownedBusy;
  useScreenBusy(onBusyChange, isBusy);

  return <div className="diag-root">
    <header className="diag-heading screen-heading">
      <div>
        <h1>진단·로그</h1>
      </div>
    </header>

    {(snapshotError || ownedError) && <div className="diag-error" role="alert">
      <AlertTriangle size={18}/>
      <div><strong>일부 상태를 확인하지 못했습니다.</strong>
        <p>{snapshotError || ownedError}</p>
        {ownedError && snapshotError && <p>{ownedError.slice(0, 340)}</p>}
      </div>
    </div>}

    <div className="diag-grid">
      <section className="diag-panel" aria-labelledby="diag-doctor">
        <div className="diag-panel-heading"><div><ClipboardList size={19}/><h2 id="diag-doctor">환경 진단</h2></div>
          </div>
        <div className="diag-actions">
          <button type="button" className="diag-button primary" disabled={!native || isBusy}
            onClick={() => { void checkDoctor(); }}>
            <HeartPulse size={16}/> 진단 실행
          </button>
        </div>
        {doctorError && <p className="diag-inline-error" role="alert">{doctorError}</p>}
        {(doctor !== null || busy === "doctor") && <div className="diag-output">
          <pre>{doctor ?? "진단 중…"}</pre>
        </div>}
      </section>

      <section className="diag-panel" aria-labelledby="diag-logs">
        <div className="diag-panel-heading">
          <div><TerminalSquare size={19}/><h2 id="diag-logs">실행 로그</h2></div>
          <span className="diag-pill">{checkedAt ? "마지막 확인 " + checkedAt : "미확인"}</span>
        </div>
        <div className="diag-facts">
          <div><span>서버 PID</span><strong>{runtime?.pid ?? "미확인"}</strong></div>
          <div><span>서버 프로세스</span><strong>{runtime ? runtime.alive ? "실행 중" : "중지" : "미확인"}</strong></div>
          <div><span>터널 프로세스</span><strong>{health?.tunnelAlive === true ? "실행 중" : health?.tunnelAlive === false ? "중지" : "미확인"}</strong></div>
        </div>
        <div className="diag-tabrow" role="group" aria-label="로그 선택">
          <button type="button" className={logTab === "server" ? "selected" : ""}
            aria-pressed={logTab === "server"} disabled={!native || isBusy}
            onClick={() => { void getLogs("server"); }}><FileText size={16}/> 서버 로그</button>
          <button type="button" className={logTab === "tunnel" ? "selected" : ""}
            aria-pressed={logTab === "tunnel"} disabled={!native || isBusy}
            onClick={() => { void getLogs("tunnel"); }}><Cloud size={16}/> 터널 로그</button>
          <button type="button" className={logTab === "public" ? "selected" : ""}
            aria-pressed={logTab === "public"} disabled={!native || isBusy}
            onClick={() => { void getLogs("public"); }}><Activity size={16}/> 공개 연결</button>
        </div>
        {logError && <p className="diag-inline-error" role="alert">{logError}</p>}
        {logText && <span className="diag-pill">{logTab === "public" ? "공개 연결 확인 기록" :
          (logTab === "server" ? owned?.running : owned?.tunnelRunning) ? "실행 중 · 최근 로그" : "이전 실행 로그"}</span>}
        {logTab !== null && !logError && <div className="diag-output diag-log-output">
          <pre>{busy === "logs" ? "로그 읽는 중…" : logText || "출력할 로그가 없습니다."}</pre>
        </div>}
      </section>
    </div>
  </div>;
});

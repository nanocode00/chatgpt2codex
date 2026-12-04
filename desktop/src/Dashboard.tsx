import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { ArrowRight, CircleAlert, Cloud, FileText, FolderCode, Layers, Play, Square, TerminalSquare } from "lucide-react";
import { runOwnedCliParity, type CatalogInspection, type ManagedAction, type ManagedResult, type PublicTunnelHealth } from "./runtime";
import { publicView, runtimeView, startAction } from "./dashboard-state";
import { parseJobList, type JobListItem } from "./job-list";
import { isJobState, jobStatusText } from "./job-model";
import type { ScreenRefreshHandle } from "./screen-refresh";
import "./dashboard.css";

type Destination = "projects" | "profiles" | "connections" | "diagnostics" | "jobs";

interface DashboardProps {
  native: boolean;
  owned: ManagedResult | null;
  ownedBusy: boolean;
  ownedError: string;
  ownedPublicHealth: PublicTunnelHealth | null;
  ownedPublicChecking: boolean;
  publicPreferred: boolean;
  catalog: CatalogInspection | null;
  catalogBusy: boolean;
  catalogError: string;
  onOwnedAction: (action: ManagedAction) => void;
  onNavigate: (to: Destination) => void;
}

const runtimeLabels = {
  unsupported: "Windows 앱에서 확인",
  checking: "상태 확인 중",
  unavailable: "상태 확인 필요",
  setup: "초기 설정 필요",
  stopped: "중지됨",
  online: "실행 중"
};

const tunnelLabels = {
  inactive: "공개 꺼짐",
  unchecked: "확인 중",
  online: "HTTPS 정상",
  offline: "연결 실패",
  unavailable: "확인 불가"
};

export const Dashboard = forwardRef<ScreenRefreshHandle, DashboardProps>(function Dashboard({
  native, owned, ownedBusy, ownedError, ownedPublicHealth, ownedPublicChecking,
  publicPreferred, catalog, catalogBusy, catalogError, onOwnedAction, onNavigate
}, ref) {
  const [jobs, setJobs] = useState<JobListItem[] | null>(null);
  const [jobsError, setJobsError] = useState(false);
  const request = useRef<Promise<void> | null>(null);
  const refresh = useCallback((): Promise<void> => {
    if (!native) return Promise.resolve();
    if (request.current) return request.current;
    const task = (async () => {
      try {
        const result = await runOwnedCliParity({ operation: "job-list" });
        const list = parseJobList(result.json);
        if (!list) throw new Error("Invalid job list");
        // The CLI returns jobs ordered by most recent update.
        setJobs(list.slice(0, 3));
        setJobsError(false);
      } catch {
        setJobsError(true);
      }
    })();
    request.current = task;
    void task.finally(() => { if (request.current === task) request.current = null; });
    return task;
  }, [native]);
  useEffect(() => { void refresh(); }, [refresh]);
  useImperativeHandle(ref, () => ({ refresh }), [refresh]);

  const runtimeState = runtimeView(native, owned);
  const running = runtimeState === "online";
  const publicState = publicView(owned, ownedPublicHealth);
  const publicLabel = !owned || !owned.available ? "—" : owned.tunnelRunning && ownedPublicChecking
    ? "확인 중" : !running && publicPreferred ? "다음 시작 시 공개" : tunnelLabels[publicState];
  const issue = ownedError || (runtimeState === "unavailable" ? "MCP 서버 상태를 확인할 수 없습니다." : "");
  const catalogStatus = catalogBusy ? "확인 중" : catalogError ? "조회 실패" : "—";
  const cards = [
    { title: "외부 연결", icon: Cloud, value: publicLabel, destination: "connections" },
    { title: "프로젝트", icon: FolderCode, value: catalog?.available ? catalog.projects.length + "개" : catalogStatus, destination: "projects" },
    { title: "실행 환경", icon: Layers, value: catalog?.available
      ? catalog.profiles.reduce((count, profile) => count + Number(profile.python) + Number(profile.docker), 0) + "개" : catalogStatus,
      destination: "profiles" },
  ] as const;

  return <div className="dashboard-root">
    <header className="screen-heading"><h1>대시보드</h1></header>
    <section className="dash-runtime" aria-labelledby="dash-runtime-title">
      <div className="dash-runtime-head">
        <span className="dash-runtime-icon"><TerminalSquare size={22}/></span>
        <div className="dash-runtime-name">
          <h2 id="dash-runtime-title">MCP 서버</h2>
          <span className={"dash-state dash-state-" + runtimeState} role="status">
            <span className="dash-led"/>{ownedBusy ? "처리 중" : runtimeLabels[runtimeState]}
          </span>
        </div>
        {runtimeState === "setup" && <button type="button" className="dash-primary"
          onClick={() => onNavigate("connections")}>연결 설정 <ArrowRight size={15}/></button>}
        {(runtimeState === "stopped" || running) && <button type="button" className="dash-primary"
          disabled={ownedBusy || (!running && publicPreferred && !owned?.tunnelCapable)}
          onClick={() => onOwnedAction(running ? "stop" : startAction(publicPreferred))}>
          {running ? <Square size={15}/> : <Play size={15}/>} {running ? "중지" : "시작"}
        </button>}
      </div>
      {issue && <div className="dash-error" role="alert">
        <CircleAlert size={17}/><span>{issue}</span>
        <button type="button" className="dash-card-button" onClick={() => onNavigate("diagnostics")}>진단·로그 <ArrowRight size={14}/></button>
      </div>}
    </section>

    <div className="dash-status-grid">
      {cards.map(({ title, icon: Icon, value, destination }) => <button key={destination}
        type="button" className="dash-summary" onClick={() => onNavigate(destination)}>
        <span className="dash-summary-heading"><Icon size={17}/>{title}<ArrowRight size={15}/></span>
        <strong className="dash-summary-value">{value}</strong>
      </button>)}
    </div>

    <section className="dash-panel" aria-labelledby="dash-jobs-title">
      <div className="dash-jobs-head">
        <h2 id="dash-jobs-title">최근 작업</h2>
        <button type="button" className="dash-card-button" onClick={() => onNavigate("jobs")}>작업 모두 보기 <ArrowRight size={15}/></button>
      </div>
      {jobsError && <p className="dash-jobs-empty" role="status">작업 목록을 확인하지 못했습니다.</p>}
      {!jobsError && !jobs?.length && <p className="dash-jobs-empty">
        {!native ? "Windows 앱에서 확인할 수 있습니다." : jobs ? "아직 작업이 없습니다." : "작업 확인 중…"}
      </p>}
      {!!jobs?.length && <ul className="dash-job-list">
        {jobs.map(job => <li key={job.id}>
          <FileText size={16}/><strong>{job.goalPreview || job.id}</strong>
          <span>{isJobState(job.status) ? jobStatusText(job.status) : "상태 미확인"}</span>
        </li>)}
      </ul>}
    </section>
  </div>;
});

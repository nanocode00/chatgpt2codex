import { HelpTooltip } from "./HelpTooltip";
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import {
  Activity, AlertCircle, Ban, CheckCircle2, ChevronRight, CirclePause,
  ClipboardCopy, Clock3, FileText, History, Layers, LoaderCircle,
  Play, Plus, Search, X
} from "lucide-react";
import { isNativeApp, runOwnedCliParity } from "./runtime";
import {
  filterJobs, JOB_CONTROLS, jobStatusText, parseJobDetail, parseJobList, parseJobLogs,
  permittedJobAction, safeTurnPreview, type JobControl, type JobDetail, type JobFilter, type JobLogs
} from "./job-model";
import type { JobListItem } from "./job-list";
import type { ScreenRefreshHandle } from "./screen-refresh";
import { useScreenBusy } from "./use-screen-busy";
import "./jobs.css";

interface JobsScreenProps {
  onBusyChange?: (waiting: boolean) => void;
  onNotify: (message: string, tone?: "info" | "error") => void;
}
function errorText(error: unknown): string {
  return (typeof error === "string" ? error : error instanceof Error ? error.message : "작업 조회에 실패했습니다.").slice(0, 460);
}
function timeText(value: string | null): string {
  if (!value) return "정보 없음";
  const instant = new Date(value);
  return Number.isNaN(instant.getTime()) ? "정보 없음" : instant.toLocaleString("ko-KR");
}
const filterItems: { id: JobFilter; label: string; symbol: "layers" | "active" | "attention" | "history" }[] = [
  { id: "all", label: "전체 작업", symbol: "layers" },
  { id: "active", label: "활성", symbol: "active" },
  { id: "attention", label: "일시 중단·차단", symbol: "attention" },
  { id: "history", label: "완료·취소", symbol: "history" }
];
export const JobsScreen = forwardRef<ScreenRefreshHandle, JobsScreenProps>(function JobsScreen({ onNotify, onBusyChange }, ref) {
  const native = isNativeApp();
  const recordDialog = useRef<HTMLDialogElement>(null);
  const [recordDraft, setRecordDraft] = useState<{ id: string; text: string } | null>(null);
  const [recordError, setRecordError] = useState("");
  const nextDialog = useRef<HTMLDialogElement>(null);
  const [nextDraft, setNextDraft] = useState<{ id: string; text: string } | null>(null);
  const [nextError, setNextError] = useState("");
  const createDialog = useRef<HTMLDialogElement>(null);
  const [createError, setCreateError] = useState("");
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [confirmation, setConfirmation] = useState<{ id: string; title: string; action: "complete" | "cancel" } | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (confirmation && dialog && !dialog.open) dialog.showModal();
    if (!confirmation && dialog?.open) dialog.close();
  }, [confirmation]);

  const [blockDraft, setBlockDraft] = useState<{ id: string; reason: string } | null>(null);
  const [items, setItems] = useState<JobListItem[] | null>(null);
  const [listBusy, setListBusy] = useState(false);
  const listRequest = useRef<Promise<void> | null>(null);
  const [listError, setListError] = useState("");
  const [filter, setFilter] = useState<JobFilter>("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loadedDetails, setDetails] = useState<JobDetail | null>(null);
  const [detailsBusy, setDetailsBusy] = useState(false);
  const [detailsError, setDetailsError] = useState("");
  const [loadedLogs, setLogs] = useState<JobLogs | null>(null);
  const [logsBusy, setLogsBusy] = useState(false);
  const [logsError, setLogsError] = useState("");
  const [actionBusy, setActionBusy] = useState(false);
  const [revision, setRevision] = useState(0);

  const filtered = useMemo(() => filterJobs(items ?? [], filter, query), [items, filter, query]);
  const selected = filtered.find(item => item.id === selectedId) ?? filtered[0] ?? null;
  const details = loadedDetails?.id === selected?.id ? loadedDetails : null;
  const logs = loadedLogs?.job.id === selected?.id ? loadedLogs : null;
  const count = items?.length ?? 0;
  const activeCount = items?.filter(item => item.status === "active").length ?? 0;
  const attentionCount = items?.filter(item => item.status === "paused" || item.status === "blocked").length ?? 0;
  const historyCount = items?.filter(item => item.status === "completed" || item.status === "canceled").length ?? 0;
  const counts: Record<string, number> = { all: count, active: activeCount, attention: attentionCount, history: historyCount };
  const busy = listBusy || detailsBusy || logsBusy || actionBusy;
  useScreenBusy(onBusyChange, busy);

  const reloadList = useCallback((quiet = false): Promise<void> => {
    if (!native) return Promise.resolve();
    // Manual refresh joins an in-flight focus/periodic request rather than
    // returning immediately and dismissing the topbar spinner prematurely.
    if (listRequest.current) return listRequest.current;
    const request = (async () => {
      setListBusy(true);
      try {
        const response = await runOwnedCliParity({ operation: "job-list" });
        const parsed = parseJobList(response.json);
        if (!parsed) throw new Error("작업 목록의 응답 형식이 올바르지 않습니다.");
        setItems(parsed);
        setListError("");
      } catch (err) {
        const message = errorText(err);
        setListError(message);
        if (!quiet) onNotify(message, "error");
      } finally {
        setListBusy(false);
      }
    })();
    listRequest.current = request;
    void request.finally(() => {
      if (listRequest.current === request) listRequest.current = null;
    });
    return request;
  }, [native, onNotify]);

  useImperativeHandle(ref, () => ({ refresh: () => reloadList(true) }), [reloadList]);

  useEffect(() => {
    void reloadList(true);
    if (!native) return;
    const interval = window.setInterval(() => { void reloadList(true); }, 45_000);
    const onFocus = () => { void reloadList(true); };
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", onFocus);
    };
  }, [native, reloadList]);

  useEffect(() => {
    if (!native || !selected) {
      setDetails(null);
      setDetailsError("");
      setLogs(null);
      setLogsError("");
      setDetailsBusy(false);
      return;
    }
    let active = true;
    setLogsError("");
    setDetailsError("");
    setDetailsBusy(true);
    void runOwnedCliParity({ operation: "job-status", target: selected.id })
      .then(response => {
        if (!active) return;
        const parsed = parseJobDetail(response.json, selected.id);
        if (!parsed) throw new Error("작업 상세 정보가 유효하지 않습니다.");
        setDetails(parsed);
      })
      .catch(err => { if (active) setDetailsError(errorText(err)); })
      .finally(() => { if (active) setDetailsBusy(false); });
    return () => { active = false; };
  }, [native, selected?.id, selected?.status, revision]);

  async function showLogs() {
    if (!native || busy || !selected || !details) return;
    setLogsBusy(true);
    setLogsError("");
    try {
      const response = await runOwnedCliParity({ operation: "job-logs", target: selected.id });
      const parsed = parseJobLogs(response.json, selected.id);
      if (!parsed) throw new Error("작업 로그 응답이 올바르지 않습니다.");
      setLogs(parsed);
      onNotify("작업 기록을 최근 10개까지 조회했습니다.");
    } catch (err) {
      setLogsError(errorText(err));
    } finally { setLogsBusy(false); }
  }

  async function transition(action: JobControl, reason?: string) {
    if (!native || busy || !selected || !details || details.id !== selected.id ||
        !(details.availableActions?.includes(action) ?? permittedJobAction(details.status, action))) return;
    const label = { pause: "일시 중단", resume: "활성", block: "차단", complete: "완료", cancel: "취소" }[action];
    setActionBusy(true);
    try {
      const response = await runOwnedCliParity({
        operation: `job-${action}`,
        target: selected.id,
        ...(reason ? { value: reason } : {})
      });
      const result = response.json as Record<string, unknown> | null;
      const expected = ({ pause: "paused", resume: "active", block: "blocked", complete: "completed", cancel: "canceled" } as const)[action];
      if (!result || result.id !== selected.id || result.status !== expected) {
        throw new Error("CLI의 작업 상태 변경 결과가 예상과 다릅니다. 상태를 다시 조회하세요.");
      }
      await listRequest.current;
      const changedJob = { ...selected, status: expected };
      // Keep the changed job selected even if it leaves the current status filter.
      setSelectedId(selected.id);
      if (!filterJobs([changedJob], filter, query).length) setFilter("all");
      const returnedActions = result.availableActions;
      const availableActions = Array.isArray(returnedActions)
        ? JOB_CONTROLS.filter(action => returnedActions.includes(action))
        : undefined;
      setDetails({ ...details, status: expected, availableActions,
        statusReason: typeof result.statusReason === "string" ? result.statusReason : undefined });
      setItems(previous => previous?.map(item => item.id === selected.id ? changedJob : item) ?? null);
      setRevision(value => value + 1);
      await reloadList(true);
      setBlockDraft(null);
      onNotify(`${label} 상태로 변경했습니다.`);
    } catch (err) {
      const message = errorText(err);
      setDetailsError(message);
      onNotify(message, "error");
      await reloadList(true);
      setRevision(value => value + 1);
    } finally { setActionBusy(false); }
  }

  async function recordProgress(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!native || busy || !selected || details?.status !== "active" || recordDraft?.id !== selected.id) return;
    const result = recordDraft.text.trim();
    if (!result) return;
    setActionBusy(true);
    setRecordError("");
    try {
      const response = await runOwnedCliParity({ operation: "job-record", target: selected.id, value: result });
      const detail = parseJobDetail(response.json, selected.id);
      if (!detail) throw new Error("저장된 진행 결과를 확인하지 못했습니다.");
      await listRequest.current;
      const changedJob = { ...selected, status: detail.status };
      setSelectedId(selected.id);
      if (!filterJobs([changedJob], filter, query).length) setFilter("all");
      setDetails(detail);
      setItems(previous => previous?.map(item => item.id === selected.id ? changedJob : item) ?? null);
      if (logs) {
        try {
          const latest = await runOwnedCliParity({ operation: "job-logs", target: selected.id });
          const refreshed = parseJobLogs(latest.json, selected.id);
          if (refreshed) setLogs(refreshed);
        } catch (error) { setLogsError(errorText(error)); }
      }
      recordDialog.current?.close();
      setRecordDraft(null);
      onNotify("진행 결과를 기록했습니다.");
      await reloadList(true);
    } catch (error) {
      setRecordError(errorText(error));
    } finally {
      setActionBusy(false);
    }
  }

  async function saveNextSteps(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!native || busy || !nextDraft || nextDraft.id !== selected?.id) return;
    const steps = nextDraft.text.split(/\r?\n/).map(step => step.trim()).filter(Boolean);
    if (steps.length > 8 || steps.some(step => step.length > 300)) {
      setNextError("한 줄에 300자 이내로 최대 8개까지 입력하세요.");
      return;
    }
    setNextError("");
    setActionBusy(true);
    try {
      const { json } = await runOwnedCliParity({
        operation: "job-next", target: nextDraft.id, value: JSON.stringify(steps),
      });
      const result = json as { id?: unknown; manualNextActions?: unknown; updatedAt?: unknown } | null;
      const saved = result?.manualNextActions;
      if (result?.id !== nextDraft.id || !Array.isArray(saved) || !saved.every(step => typeof step === "string")) {
        throw new Error("저장한 후속 단계를 확인하지 못했습니다.");
      }
      const updatedAt = result.updatedAt;
      setDetails(previous => previous?.id === nextDraft.id ? {
        ...previous, manualNextActions: saved, updatedAt: typeof updatedAt === "string" ? updatedAt : previous.updatedAt,
      } : previous);
      nextDialog.current?.close();
      setNextDraft(null);
      onNotify("후속 단계를 저장했습니다.");
    } catch (error) {
      setNextError(errorText(error));
    } finally {
      setActionBusy(false);
    }
  }

  async function createJob(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!native || busy) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const goal = String(fields.get("goal") ?? "").trim();
    const project = String(fields.get("project") ?? "").trim();
    const turns = String(fields.get("turns") ?? "");
    if (!goal) { setCreateError("작업 목표를 입력하세요."); return; }
    setCreateError("");
    setActionBusy(true);
    try {
      const response = await runOwnedCliParity({
        operation: "job-create", value: goal, key: turns, ...(project ? { target: project } : {}),
      });
      const result = response.json as { id?: unknown } | null;
      const id = typeof result?.id === "string" ? result.id : "";
      const detail = parseJobDetail(result, id);
      if (!detail || detail.status !== "active" || detail.turnCount !== 0) {
        throw new Error("생성된 작업 정보를 확인하지 못했습니다.");
      }
      await listRequest.current;
      setItems(previous => [{
        id: detail.id, status: detail.status,
        ...(detail.goalPreview ? { goalPreview: detail.goalPreview } : {}),
        ...(detail.projectId ? { projectId: detail.projectId } : {}),
      }, ...(previous ?? []).filter(item => item.id !== detail.id)]);
      setDetails(detail);
      setFilter("all");
      setQuery("");
      setSelectedId(detail.id);
      form.reset();
      createDialog.current?.close();
      onNotify("작업을 추가했습니다.");
      await reloadList(true);
    } catch (error) {
      setCreateError(errorText(error));
    } finally {
      setActionBusy(false);
    }
  }

  async function copyId() {
    if (!selected) return;
    try {
      await navigator.clipboard.writeText(selected.id);
      onNotify("작업 ID를 복사했습니다.");
    } catch { onNotify("작업 ID 복사에 실패했습니다.", "error"); }
  }

  return <div className="jobs-root">
    <header className="jobs-heading screen-heading">
      <div>
        <h1>작업</h1>
      </div>
      <button type="button" className="jobs-button primary" disabled={!native || busy}
        onClick={() => { setCreateError(""); createDialog.current?.showModal(); }}><Plus size={16}/> 작업 추가</button>
    </header>

    <section className="jobs-stats" aria-label="작업 상태 필터">
      {filterItems.map(item => <button type="button" key={item.id}
        aria-pressed={filter === item.id} className={filter === item.id ? "active" : ""}
        onClick={() => { setFilter(item.id); setQuery(""); }}
        disabled={actionBusy || logsBusy}>
        {item.symbol === "layers" ? <Layers size={17}/> : item.symbol === "active" ?
          <Activity size={17}/> : item.symbol === "attention" ? <CirclePause size={17}/> : <History size={17}/>}
        <strong>{items ? counts[item.id] : "—"}</strong><span>{item.label}</span>
      </button>)}
    </section>

    {!native && <div className="jobs-notice"><AlertCircle size={16}/> 작업 조회는 Windows Tauri 앱에서 지원합니다.</div>}
    {listError && <div className="jobs-error" role="alert"><AlertCircle size={16}/>
      <span>목록 확인 실패: {listError}{items && " · 이전 목록이 표시될 수 있습니다."}</span>
    </div>}
    <div className="jobs-layout">
      <section className="jobs-list-panel" aria-labelledby="jobs-list-heading">
        <div className="jobs-panel-heading">
          <div><h2 id="jobs-list-heading">작업 목록</h2></div>
          <span className="jobs-count">{filtered.length} / {filter === "all" ? count : counts[filter]}</span>
        </div>
        <div className="jobs-search">
          <Search size={16}/>
          <input aria-label="작업 ID 또는 프로젝트 ID 검색" placeholder="작업 ID · 프로젝트 ID 검색"
            value={query} onChange={event => setQuery(event.target.value)}/>
          {query && <button type="button" onClick={() => setQuery("")} aria-label="검색 지우기"><X size={15}/></button>}
        </div>
        <div className="jobs-items" role="region" aria-label="작업 목록 스크롤 영역" tabIndex={0}>
          {items === null ? <div className="jobs-empty">
            {listBusy ? <LoaderCircle size={25} className="jobs-spin"/> : <AlertCircle size={25}/>}
            <strong>{listBusy ? "작업을 찾는 중..." : "작업 목록을 읽지 못했습니다."}</strong>
          </div> : filtered.length === 0 ? <div className="jobs-empty">
            <Layers size={28}/>
            <strong>{count === 0 ? "저장된 작업이 없습니다." : "일치하는 작업이 없습니다."}</strong>
            <span>{count === 0 ? "작업이 생성되면 이 화면에 나타납니다." : "다른 검색어 또는 필터를 선택하세요."}</span>
          </div> : filtered.map(job => <button type="button" key={job.id}
            className={"jobs-entry " + (selected?.id === job.id ? "selected" : "")}
            aria-pressed={selected?.id === job.id} disabled={actionBusy || logsBusy}
            onClick={() => { setSelectedId(job.id); setLogs(null); }}>
            <span className="jobs-entry-icon"><FileText size={18}/></span>
            <span className="jobs-entry-text">
              <strong>{job.goalPreview || job.id}</strong>
              <small>{job.projectId ?? "프로젝트 없음"}</small>
            </span>
            <span className={"jobs-state jobs-state-" + job.status}>{jobStatusText(job.status)}</span>
            <ChevronRight size={15}/>
          </button>)}
        </div>
      </section>

      <section className="jobs-detail-panel" aria-labelledby="jobs-detail-heading">
        <div className="jobs-panel-heading">
          <div><h2 id="jobs-detail-heading">작업 상세</h2></div>

        </div>
        {!selected ? <div className="jobs-empty jobs-inspector-empty">
          <FileText size={28}/>
          <strong>확인할 작업을 선택하세요.</strong>
        </div> : <>
          <div className="jobs-detail-title">
            <span className="jobs-detail-icon"><FileText size={20}/></span>
            <div><h3>{details?.goalPreview || selected.goalPreview || "목표 없음"}</h3>
              <span className={"jobs-state jobs-state-" + (details?.status ?? selected.status)}>
                {jobStatusText(details?.status ?? selected.status)}
              </span></div>
          </div>
          <div className="jobs-detail-actions" role="group" aria-label="작업 기록 및 후속 단계">
            <button type="button" className="jobs-button secondary"
              disabled={busy || !native || !details} onClick={() => { void showLogs(); }}>
              <FileText size={15}/>{logsBusy ? "조회 중" : "기록 조회"}
            </button>
            <button type="button" className="jobs-button secondary" disabled={busy || !details} onClick={() => {
              if (!details) return;
              setNextError("");
              setNextDraft({ id: selected.id, text: (details.manualNextActions ?? []).join("\n") });
              nextDialog.current?.showModal();
            }}>후속 단계 편집</button>
            <button type="button" className="jobs-button secondary" disabled={busy || details?.status !== "active"}
              onClick={() => {
                setRecordError("");
                setRecordDraft({ id: selected.id, text: "" });
                recordDialog.current?.showModal();
              }}>진행 결과 기록</button>
          </div>
          {detailsBusy && !details && <p className="jobs-muted"><LoaderCircle size={14} className="jobs-spin"/> 상세 조회 중...</p>}
          {detailsError && <div className="jobs-error" role="alert"><AlertCircle size={15}/>{detailsError}</div>}
          <div className="jobs-info">
            <div className="jobs-field">
              <span>작업 ID</span><div className="jobs-copy-field">
                <code>{selected.id}</code><button type="button" title="작업 ID 복사" aria-label="작업 ID 복사"
                  onClick={() => { void copyId(); }}><ClipboardCopy size={15}/></button>
              </div>
            </div>
            <div className="jobs-field"><span>프로젝트</span><strong>{details?.projectId ?? selected.projectId ?? "정보 없음"}</strong></div>
            <div className="jobs-info-grid">
              <div><Clock3 size={15}/><span>갱신</span><strong>{timeText(details?.updatedAt ?? null)}</strong></div>
              <div><Activity size={15}/><span>진행 횟수</span>
                <strong>{details ? details.turnCount + (details.maxTurns !== null ? " / " + details.maxTurns : "") : "—"}</strong>
              </div>
            </div>
            {details && (details.manualNextActions?.length || details.nextActions.length) ? <div className="jobs-field">
              <span>후속 단계</span>
              {!!details.manualNextActions?.length && <ul className="jobs-actions-list">
                {details.manualNextActions.map((step, index) => <li key={index}>{step}</li>)}
              </ul>}
              {!!details.nextActions.length && <details className="jobs-generated-next">
                <summary>MCP 제안</summary>
                <ul className="jobs-actions-list">{details.nextActions.map((step, index) => <li key={index}>{step}</li>)}</ul>
              </details>}
            </div> : null}
          </div>
          {details?.statusReason && <div className="jobs-info"><div className="jobs-field">
            <span>상태 변경 사유</span><p>{details.statusReason}</p>
          </div></div>}
          {details && <div className="jobs-transitions">
            <div className="jobs-transition-heading">
              <strong>상태 변경</strong>
              <HelpTooltip topic="상태 변경">저장된 작업 상태만 바뀝니다. 에이전트를 실행하거나 중지하지 않습니다.</HelpTooltip>
            </div>
            <div className="jobs-transition-grid">
              {([
                details.status === "paused" || details.status === "blocked"
                  ? { action: "resume" as const, label: "재개", icon: Play }
                  : { action: "pause" as const, label: "일시 중단", icon: CirclePause },
                { action: "block", label: "차단", icon: AlertCircle },
                { action: "complete", label: "완료", icon: CheckCircle2 },
                { action: "cancel", label: "취소", icon: Ban },
              ] as const).map(({ action, label, icon: Icon }) =>
                <button key={action} type="button" className={"jobs-button " + (action === "cancel" ? "danger" : "secondary")}
                  disabled={busy || !(details.availableActions?.includes(action) ?? permittedJobAction(details.status, action))}
                  onClick={() => {
                    if (action === "block") setBlockDraft({ id: selected.id, reason: "" });
                    else if (action === "complete" || action === "cancel") {
                      setConfirmation({ id: selected.id, title: details.goalPreview || selected.goalPreview || selected.id, action });
                    } else void transition(action);
                  }}><Icon size={15}/> {label}</button>
              )}
            </div>
            {blockDraft?.id === selected.id && (details.availableActions?.includes("block") ?? details.status === "active") &&
              <form className="jobs-block-reason" onSubmit={event => {
                event.preventDefault();
                const reason = blockDraft.reason.trim();
                if (reason && !reason.startsWith("--")) void transition("block", reason);
              }}>
                <label htmlFor="jobs-block-reason">차단 사유</label>
                <input id="jobs-block-reason" value={blockDraft.reason} maxLength={160} required
                  onChange={event => setBlockDraft({ id: selected.id, reason: event.target.value })}/>
                <button type="submit" className="jobs-button primary" disabled={busy || !blockDraft.reason.trim() || blockDraft.reason.trim().startsWith("--")}>차단 기록</button>
                <button type="button" className="jobs-button secondary" onClick={() => setBlockDraft(null)}>닫기</button>
              </form>}
          </div>}
          {logsError && <div className="jobs-error" role="alert"><AlertCircle size={15}/>{logsError}</div>}
          {logs && <section className="jobs-logs" aria-label="최근 작업 기록">
            <div className="jobs-logs-title"><FileText size={16}/><strong>최근 작업 기록</strong>
              <span>{logs.turns.length}개</span></div>
            {logs.turns.length === 0 && <p>저장된 진행 기록이 없습니다.</p>}
            {logs.turns.map((turn,i)=><details key={i}>
              <summary>진행 기록 {i + 1}</summary>
              <pre>{safeTurnPreview(turn)}</pre>
            </details>)}
            {logs.lastResult && <details><summary>마지막 결과 미리보기</summary>
              <pre>{safeTurnPreview(logs.lastResult)}</pre>
            </details>}
          </section>}
        </>}
      </section>
    </div>
    <dialog ref={recordDialog} className="jobs-confirm-dialog" aria-labelledby="jobs-record-title"
      onCancel={event => { if (actionBusy) event.preventDefault(); }}>
      <h2 id="jobs-record-title">진행 결과 기록</h2>
      <form className="jobs-create-form" onSubmit={event => { void recordProgress(event); }}>
        <label>진행 결과<textarea rows={5} required maxLength={1000} autoFocus disabled={actionBusy}
          value={recordDraft?.text ?? ""} onChange={event => {
            if (recordDraft) setRecordDraft({ ...recordDraft, text: event.target.value });
            setRecordError("");
          }}/></label>
        <p>저장하면 진행 횟수가 1회 늘어납니다. 한도에 도달하면 일시 중단됩니다.</p>
        {recordError && <p className="jobs-error" role="alert">{recordError}</p>}
        <div className="jobs-confirm-actions">
          <button type="button" className="jobs-button secondary" disabled={actionBusy}
            onClick={() => recordDialog.current?.close()}>취소</button>
          <button type="submit" className="jobs-button primary" disabled={busy || !recordDraft?.text.trim()}>저장</button>
        </div>
      </form>
    </dialog>
    <dialog ref={nextDialog} className="jobs-confirm-dialog" aria-labelledby="jobs-next-title"
      onCancel={event => { if (actionBusy) event.preventDefault(); }}>
      <h2 id="jobs-next-title">후속 단계 편집</h2>
      <form className="jobs-create-form" onSubmit={event => { void saveNextSteps(event); }}>
        <label>한 줄에 한 단계
          <textarea rows={6} autoFocus disabled={actionBusy} value={nextDraft?.text ?? ""}
            onChange={event => {
              if (nextDraft) setNextDraft({ ...nextDraft, text: event.target.value });
              setNextError("");
            }}/>
        </label>
        {nextError && <p className="jobs-error" role="alert">{nextError}</p>}
        <div className="jobs-confirm-actions">
          <button type="button" className="jobs-button secondary" disabled={actionBusy}
            onClick={() => nextDialog.current?.close()}>취소</button>
          <button type="submit" className="jobs-button primary" disabled={busy}>저장</button>
        </div>
      </form>
    </dialog>
    <dialog ref={createDialog} className="jobs-confirm-dialog" aria-labelledby="jobs-create-title"
      onCancel={event => { if (actionBusy) event.preventDefault(); }}>
      <h2 id="jobs-create-title">작업 추가</h2>
      <form className="jobs-create-form" onSubmit={event => { void createJob(event); }}>
        <label>작업 목표<input name="goal" required maxLength={512} autoFocus disabled={actionBusy}/></label>
        <label>프로젝트 ID (선택)<input name="project" maxLength={64} disabled={actionBusy}/></label>
        <label>최대 진행 횟수<input name="turns" type="number" min="1" max="50" defaultValue="12" required disabled={actionBusy}/></label>
        {createError && <p className="jobs-error" role="alert">{createError}</p>}
        <div className="jobs-confirm-actions">
          <button type="button" className="jobs-button secondary" disabled={actionBusy}
            onClick={() => createDialog.current?.close()}>취소</button>
          <button type="submit" className="jobs-button primary" disabled={busy}>{actionBusy ? "추가 중…" : "추가"}</button>
        </div>
      </form>
    </dialog>
    <dialog ref={dialogRef} className="jobs-confirm-dialog" aria-labelledby="jobs-confirm-title"
      aria-describedby="jobs-confirm-description" onCancel={event => { event.preventDefault(); setConfirmation(null); }}>
      {confirmation && <>
        <h2 id="jobs-confirm-title">작업을 {confirmation.action === "complete" ? "완료" : "취소"}할까요?</h2>
        <p id="jobs-confirm-description">‘{confirmation.title}’의 기록은 보존됩니다. 같은 작업은 다시 이어갈 수 없습니다.</p>
        <div className="jobs-confirm-actions">
          <button type="button" autoFocus className="jobs-button secondary" onClick={() => setConfirmation(null)}>돌아가기</button>
          <button type="button" disabled={busy || selected?.id !== confirmation.id}
            className={"jobs-button " + (confirmation.action === "cancel" ? "danger" : "secondary")}
            onClick={() => {
              if (selected?.id !== confirmation.id) return;
              setConfirmation(null);
              void transition(confirmation.action);
            }}>{confirmation.action === "complete" ? "완료 처리" : "작업 취소"}</button>
        </div>
      </>}
    </dialog>
  </div>;
});

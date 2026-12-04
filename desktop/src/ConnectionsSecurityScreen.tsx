import { HelpTooltip } from "./HelpTooltip";
import { useEffect, useRef, useState } from "react";
import {
  Activity, ArrowRight, CheckCircle2, ChevronDown, ClipboardCopy, Globe2,
  KeyRound, LockKeyhole, Play, RotateCw,
  Square, TerminalSquare, TriangleAlert
} from "lucide-react";
import { publicView, runtimeView, startAction } from "./dashboard-state";
import { inspectOwnedNamedTunnel, runOwnedCliParity, setOwnedNamedTunnel, type ManagedAction, type ManagedResult, type PublicTunnelHealth } from "./runtime";
import { useScreenBusy } from "./use-screen-busy";
import "./connections.css";

interface ConnectionsSecurityProps {
  onBusyChange?: (waiting: boolean) => void;
  native: boolean;
  port: number;
  portBusy: boolean;
  onSavePort: (value: string) => Promise<void>;
  owned: ManagedResult | null;
  ownedBusy: boolean;
  ownedError: string;
  ownerTokenPending: boolean;
  tokenCopyAvailable: boolean;
  publicPreferred: boolean;
  autoRefresh: boolean;
  publicHealth: PublicTunnelHealth | null;
  publicChecking: boolean;
  onManagedAction: (action: ManagedAction) => void;
  onTogglePublic: (enable: boolean) => void;
  onCopyPublic: () => void;
  onCopyToken: () => void;
  onCopyStoredToken: () => Promise<void>;
  onRegisterToken: (candidate: string) => Promise<void>;
  onNotify: (message: string, tone?: "info" | "error") => void;
  onDiagnostics: () => void;
}

/** Inspect only the dedicated Tauri-managed instance, never the legacy/default probe. */
export function ConnectionsSecurityScreen({
  onBusyChange,
  native, port, portBusy, onSavePort, owned, ownedBusy, ownedError, ownerTokenPending, tokenCopyAvailable,
  publicPreferred, autoRefresh, publicHealth, publicChecking,
  onManagedAction, onTogglePublic, onCopyPublic, onCopyToken,
  onCopyStoredToken, onRegisterToken, onNotify, onDiagnostics
}: ConnectionsSecurityProps) {
  const state = runtimeView(native, owned);
  const running = state === "online";
  const available = native && owned?.available === true;
  const ready = available && owned?.ready === true;
  const reloadDialog = useRef<HTMLDialogElement>(null);
  const [reloadBusy, setReloadBusy] = useState(false);
  const [reloadError, setReloadError] = useState("");
  const runtimeBusy = ownedBusy || reloadBusy;
  const exposed = running && owned?.tunnelRunning === true && !!owned.publicConnector;
  const publicState = publicView(owned, publicHealth);
  const canToggle = available && !runtimeBusy && (exposed || owned?.tunnelCapable === true);
  const nextPublic = !running && publicPreferred;
  const [knownToken, setKnownToken] = useState("");
  const [tokenImportOpen, setTokenImportOpen] = useState(false);
  const [tokenBusy, setTokenBusy] = useState(false);
  useScreenBusy(onBusyChange, tokenBusy || runtimeBusy || publicChecking);
  const [tokenError, setTokenError] = useState("");
  const endpoint = "http://127.0.0.1:" + port + "/mcp";
  const configuredPort = owned?.configuredPort ?? port;

  async function reloadServerSettings() {
    if (!native || !owned?.running || runtimeBusy || !reloadDialog.current?.open) return;
    setReloadBusy(true);
    setReloadError("");
    try {
      const { json } = await runOwnedCliParity({ operation: "reload" });
      if (!json || typeof json !== "object" || !("reloaded" in json) || json.reloaded !== true) {
        throw new Error("서버에서 설정을 다시 읽었다는 응답을 받지 못했습니다.");
      }
      reloadDialog.current?.close();
      onNotify("서버 설정을 다시 읽었습니다.");
    } catch (error) {
      setReloadError(String(error instanceof Error ? error.message : error).slice(0, 340));
    } finally {
      setReloadBusy(false);
    }
  }

  const domainDialog = useRef<HTMLDialogElement>(null);
  const [namedHost, setNamedHost] = useState<string | null>(null);
  const [domainMode, setDomainMode] = useState<"quick" | "named">("quick");
  const [domainDraft, setDomainDraft] = useState("");
  const [domainToken, setDomainToken] = useState("");
  const [domainBusy, setDomainBusy] = useState(false);
  const [domainError, setDomainError] = useState("");
  useEffect(() => {
    if (!native) return;
    let active = true;
    void inspectOwnedNamedTunnel().then(host => {
      if (active) setNamedHost(host);
    }).catch(error => {
      if (active) setDomainError(typeof error === "string" ? error : "공개 주소 설정을 불러오지 못했습니다.");
    });
    return () => { active = false; };
  }, [native]);

  function closeDomain() {
    setDomainToken("");
    domainDialog.current?.close();
  }

  async function saveDomain(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (domainBusy || runtimeBusy || running) return;
    setDomainBusy(true);
    setDomainError("");
    try {
      const host = await setOwnedNamedTunnel(domainMode === "named" ? domainDraft.trim() : null,
        domainMode === "named" ? domainToken.trim() : null);
      setNamedHost(host);
      closeDomain();
      onNotify("공개 주소 설정을 저장했습니다.");
    } catch (error) {
      setDomainError(typeof error === "string" ? error : "공개 주소 설정을 저장하지 못했습니다.");
    } finally {
      setDomainBusy(false);
    }
  }

  const portDialog = useRef<HTMLDialogElement>(null);
  const [portDraft, setPortDraft] = useState("");
  const [portError, setPortError] = useState("");

  async function applyPort(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (portBusy || ownedBusy) return;
    setPortError("");
    try {
      await onSavePort(portDraft);
      portDialog.current?.close();
    } catch (error) {
      setPortError(error instanceof Error ? error.message : "포트를 변경하지 못했습니다.");
    }
  }
  const publicValue = exposed ? owned?.publicConnector ?? "" : "";
  const publicStatus =
    exposed ? publicChecking || publicState === "unchecked" ? "외부 HTTPS 확인 중" :
      publicState === "online" ? "외부 HTTPS 응답 정상" :
      publicState === "offline" ? "외부 HTTPS 연결 실패" : "외부 상태 확인 불가" :
      nextPublic ? "다음 시작 시 공개 예정" : "외부 공개 꺼짐";
  const localStatus = state === "online" ? "로컬 MCP 실행 중" :
    state === "stopped" ? "로컬 MCP 중지됨" :
    state === "setup" ? "초기 설정 필요" :
    state === "checking" ? "상태 확인 중" : "연결 상태 확인 필요";

  async function copyLocal() {
    try {
      await navigator.clipboard.writeText(endpoint);
      onNotify("Tauri 전용 로컬 MCP 주소를 복사했습니다.");
    } catch {
      onNotify("주소 복사에 실패했습니다. 입력 영역에서 직접 선택해 복사하세요.", "error");
    }
  }

  async function saveKnownToken(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (tokenBusy || runtimeBusy) return;
    setTokenBusy(true); setTokenError("");
    try {
      await onRegisterToken(knownToken);
      setKnownToken("");
      setTokenImportOpen(false);
      onNotify("현재 Tauri Owner Token을 Windows 사용자 전용 암호화 보관소에 등록했습니다.");
    } catch (error) {
      setTokenError(typeof error === "string" ? error.slice(0, 220) :
        error instanceof Error ? error.message.slice(0, 220) : "Owner Token 등록에 실패했습니다.");
    } finally {
      setTokenBusy(false);
    }
  }

  function requestPublicToggle() {
    if (!canToggle) return;
    onTogglePublic(running ? !exposed : !publicPreferred);
  }

  return <div className="connections-root">
    <header className="connections-heading screen-heading">
      <div>
        <h1>연결</h1>
      </div>
    </header>

    {ownedError && <div className="connections-error" role="alert">
      <TriangleAlert size={17}/><span>{ownedError}</span>
    </div>}

    <div className="connections-grid">
      <section className="connections-card" aria-labelledby="connections-local-heading">
        <div className="connections-card-heading">
          <div><TerminalSquare size={19}/><h2 id="connections-local-heading">로컬 MCP</h2></div>
          <span className="connections-pill">{localStatus}</span>
        </div>
        <label className="connections-field-label" htmlFor="connections-local-url">로컬 MCP URL</label>
        <div className="connections-copy">
          <input id="connections-local-url" readOnly value={endpoint}/>
          <button type="button" aria-label="로컬 MCP URL 복사"
            onClick={() => { void copyLocal(); }}><ClipboardCopy size={16}/></button>
        </div>
        {running && configuredPort !== port && <p className="connections-caution" role="status">
          현재 포트 {port} · 다음 시작 포트 {configuredPort}
        </p>}
        <div className="connections-actions connections-lifecycle-actions" aria-label="MCP 실행 제어">
          {running ? (
            <button type="button" className="connections-button primary"
              disabled={runtimeBusy} onClick={() => onManagedAction("stop")}>
              <Square size={16}/> MCP 중지
            </button>
          ) : (
            <button type="button" className="connections-button primary"
              disabled={!ready || runtimeBusy || (publicPreferred && !owned?.tunnelCapable)}
              onClick={() => onManagedAction(startAction(publicPreferred))}>
              <Play size={16}/> MCP 시작
            </button>
          )}
          <button type="button" className="connections-button secondary"
            disabled={!running || runtimeBusy} onClick={() => onManagedAction("restart")}>
            <RotateCw size={16}/> 재시작
          </button>
          <button type="button" className="connections-button secondary" disabled={!running || !native || runtimeBusy}
            onClick={() => { setReloadError(""); reloadDialog.current?.showModal(); }}>
            설정 다시 읽기
          </button>
          <button type="button" className="connections-button secondary"
            disabled={!available || runtimeBusy}
            onClick={() => {
              setPortDraft(String(configuredPort));
              setPortError("");
              portDialog.current?.showModal();
            }}>포트 변경</button>
        </div>
      </section>

      <section className="connections-card connections-external" aria-labelledby="connections-external-heading">
        <div className="connections-card-heading">
          <div><Globe2 size={19}/><h2 id="connections-external-heading">외부 연결</h2></div>
          <span className="connections-pill">{publicStatus}</span>
        </div>
        <div className="connections-domain-row">
          <span>공개 주소 · {namedHost || "임시 주소"}</span>
          <button type="button" className="connections-button secondary" disabled={!available || runtimeBusy || running || domainBusy}
            onClick={() => {
              setDomainMode(namedHost ? "named" : "quick");
              setDomainDraft(namedHost ?? "");
              setDomainToken("");
              setDomainError("");
              domainDialog.current?.showModal();
            }}>공개 주소 설정</button>
        </div>
        <div className="connections-toggle-row">
          <div className="connections-label-help"><strong>외부 공개</strong>
            {running && owned?.tunnelCapable && <HelpTooltip topic="외부 공개">로컬 MCP를 유지한 채 외부 연결만 켜거나 끕니다.</HelpTooltip>}
          </div>
          <button type="button" role="switch"
            aria-label="Cloudflare 외부 공개 설정"
            aria-checked={running ? exposed : publicPreferred}
            className={"connections-switch " + ((running ? exposed : publicPreferred) ? "enabled" : "")}
            disabled={!canToggle} onClick={requestPublicToggle}
          ><span/></button>
        </div>
        {owned?.tunnelCapable === false && <p className="connections-caution">Cloudflare 터널을 사용할 수 없습니다.</p>}
        <div className="connections-label-help">
          <label className="connections-field-label" htmlFor="connections-public-url">ChatGPT용 공개 MCP URL</label>
          {exposed && !namedHost && <HelpTooltip topic="공개 MCP URL">재시작하면 공개 주소가 바뀔 수 있습니다.</HelpTooltip>}
        </div>
        <div className="connections-copy">
          <input id="connections-public-url" readOnly value={publicValue}
            placeholder={running ? "공개 터널이 실행 중이지 않습니다." : "MCP 시작 후 공개 주소가 표시됩니다."}/>
          <button type="button" aria-label="공개 MCP URL 복사" disabled={!exposed}
            onClick={onCopyPublic}><ClipboardCopy size={16}/></button>
        </div>
        {exposed && !publicChecking && publicState === "offline" && publicHealth?.details &&
          <p className="connections-caution" role="status">{publicHealth.details} {autoRefresh ? "잠시 후 자동으로 다시 확인합니다." : "새로고침으로 다시 확인할 수 있습니다."}</p>}
      </section>

      <section className="connections-card connections-security" aria-labelledby="connections-token-heading">
        <div className="connections-card-heading">
          <div><LockKeyhole size={19}/><h2 id="connections-token-heading">인증</h2></div>
          <span className="connections-pill">{ready ? "토큰 설정됨" : "토큰 설정 필요"}</span>
        </div>
        {ownerTokenPending && <div className="connections-token-once">
          <strong>새 Owner Token이 발급됐습니다.</strong>
          <p>지금 토큰을 복사해 보관하세요.</p>
          {!tokenCopyAvailable && <button type="button" className="connections-button primary"
            disabled={runtimeBusy} onClick={onCopyToken}>
            <ClipboardCopy size={16}/> 일회성 토큰 복사 후 지우기
          </button>}
        </div>}
        <div className="connections-actions connections-token-actions" aria-label="Owner Token 관리">
          {ready && tokenCopyAvailable && <button type="button" className="connections-button primary"
            disabled={!ready || runtimeBusy || tokenBusy || !tokenCopyAvailable}
            onClick={() => { void onCopyStoredToken().then(() =>
              onNotify("Owner Token을 클립보드에 복사했습니다. 민감정보가 남지 않도록 사용 후 클립보드를 정리하세요.")
            ).catch((error: unknown) => onNotify(typeof error === "string" ? error :
              error instanceof Error ? error.message : "Owner Token 복사에 실패했습니다.", "error")); }}>
            <ClipboardCopy size={16}/> 토큰 복사
          </button>}
          {!ready && <button type="button" className="connections-button secondary"
            disabled={!available || ready || runtimeBusy || tokenBusy}
            onClick={() => onManagedAction("prepare")}>
            <KeyRound size={16}/> 토큰 초기 설정
          </button>}
          {ready && !ownerTokenPending && <button type="button" className="connections-button secondary"
            disabled={!ready || runtimeBusy || running || ownerTokenPending || tokenBusy}
            onClick={() => onManagedAction("rotate-token")}>
            <KeyRound size={16}/> 토큰 재발급
          </button>}
        </div>
        {ready && !tokenCopyAvailable && !ownerTokenPending && <div className="connections-token-restore">
          <p>보관한 토큰을 등록하거나 재발급하세요.</p>
          <button type="button" className="connections-button secondary"
            disabled={runtimeBusy || tokenBusy}
            onClick={() => { setTokenImportOpen(v => !v); setKnownToken(""); setTokenError(""); }}>
            {tokenImportOpen ? "기존 토큰 등록 취소" : "보관 중인 토큰 등록"}
          </button>
          {tokenImportOpen && <form className="connections-token-import" onSubmit={event => { void saveKnownToken(event); }}>
            <label htmlFor="connections-token-candidate">현재 Tauri Owner Token</label>
            <input id="connections-token-candidate" type="password" value={knownToken}
              spellCheck={false} autoComplete="off" maxLength={160}
              disabled={tokenBusy || runtimeBusy}
              onChange={event => setKnownToken(event.target.value)}
              placeholder="보관 중인 현재 Owner Token 입력"/>
            <button type="submit" className="connections-button primary"
              disabled={tokenBusy || runtimeBusy || knownToken.length < 20}>검증 후 암호화 저장</button>
            {tokenError && <p className="connections-inline-error" role="alert">{tokenError}</p>}
          </form>}
        </div>}
      </section>


      <details className="connections-card connections-guide">
        <summary><CheckCircle2 size={19}/> ChatGPT 연결 방법 <ChevronDown size={16}/></summary>
        <ol className="connections-steps">
          <li><strong>전용 MCP 준비</strong><span>Owner Token을 설정하고 안전하게 보관합니다.</span></li>
          <li><strong>외부 공개 설정</strong><span>MCP를 중지한 상태에서 외부 공개를 켜고 시작합니다.</span></li>
          <li><strong>공개 URL 등록</strong><span>위 공개 MCP URL을 복사해 ChatGPT의 연결 설정에 등록합니다.</span></li>
          <li><strong>OAuth 연결 승인</strong><span>인증 승인 후 ChatGPT에서 <code>workspace_list_projects</code> 같은 읽기 도구 호출을 확인합니다.</span></li>
        </ol>
        <div className="connections-actions">
          <button type="button" className="connections-button secondary" onClick={onDiagnostics}>
            <Activity size={16}/> 진단·로그 <ArrowRight size={15}/>
          </button>
        </div>
      </details>
    </div>
    <dialog ref={reloadDialog} className="connections-dialog connections-port-dialog"
      aria-labelledby="connections-reload-title" aria-describedby="connections-reload-description"
      onCancel={event => { if (reloadBusy) event.preventDefault(); }}>
      <h2 id="connections-reload-title">서버 설정 다시 읽기</h2>
      <p id="connections-reload-description" className="connections-dialog-intro">
        프로젝트와 Python·Docker 설정을 다시 읽습니다. 실행 중인 작업과 연결은 계속 유지됩니다.
      </p>
      {reloadError && <p className="connections-inline-error" role="alert">{reloadError}</p>}
      <div className="connections-dialog-actions">
        <button type="button" className="connections-button secondary" autoFocus disabled={reloadBusy}
          onClick={() => reloadDialog.current?.close()}>취소</button>
        <button type="button" className="connections-button primary" disabled={!running || runtimeBusy}
          onClick={() => { void reloadServerSettings(); }}>{reloadBusy ? "다시 읽는 중…" : "다시 읽기"}</button>
      </div>
    </dialog>
    <dialog ref={domainDialog} className="connections-dialog connections-port-dialog"
      aria-labelledby="connections-domain-title" onCancel={event => {
        event.preventDefault();
        if (!domainBusy) closeDomain();
      }}>
      <h2 id="connections-domain-title">공개 주소 설정</h2>
      <form onSubmit={event => { void saveDomain(event); }}>
        <fieldset className="connections-domain-mode" disabled={domainBusy}>
          <legend>주소 유형</legend>
          <div>
            {(["quick", "named"] as const).map(mode => <label key={mode}>
              <input type="radio" name="connections-domain-mode" value={mode} checked={domainMode === mode}
                onChange={() => {
                  setDomainMode(mode);
                  setDomainToken("");
                }}/>
              <span>{mode === "quick" ? "임시 주소" : "고정 도메인"}</span>
            </label>)}
          </div>
        </fieldset>
        {domainMode === "named" && <>
          <label htmlFor="connections-domain-host">Cloudflare 호스트 이름</label>
          <input id="connections-domain-host" placeholder="mcp.example.com" autoComplete="off" spellCheck={false}
            value={domainDraft} maxLength={253} required disabled={domainBusy} onChange={event => setDomainDraft(event.target.value)}/>
          <label htmlFor="connections-domain-token">터널 토큰</label>
          <input id="connections-domain-token" type="password" autoComplete="new-password" spellCheck={false}
            value={domainToken} maxLength={4096} required disabled={domainBusy} onChange={event => setDomainToken(event.target.value)}/>
          <p className="connections-dialog-intro">Cloudflare의 터널 서비스 주소를 <code>http://127.0.0.1:{port}</code>로 설정하세요.</p>
        </>}
        {domainError && <p className="connections-dialog-error" role="alert">{domainError}</p>}
        <div className="connections-dialog-actions">
          <button type="button" className="connections-button secondary" disabled={domainBusy} onClick={closeDomain}>취소</button>
          <button type="submit" className="connections-button primary" disabled={domainBusy || running || runtimeBusy}>
            {domainBusy ? "저장 중…" : "저장"}
          </button>
        </div>
      </form>
    </dialog>
    <dialog ref={portDialog} className="connections-dialog connections-port-dialog"
      aria-labelledby="connections-port-title" onCancel={event => { if (portBusy) event.preventDefault(); }}>
      <h2 id="connections-port-title">MCP 포트 변경</h2>
      <form onSubmit={event => { void applyPort(event); }}>
        <label htmlFor="connections-port">MCP 수신 포트</label>
        <input id="connections-port" type="number" inputMode="numeric" min="1" max="65535"
          autoFocus required value={portDraft} disabled={portBusy} onChange={event => {
            setPortDraft(event.target.value);
            setPortError("");
          }}/>
        <p className="connections-dialog-intro">저장한 포트는 다음 시작부터 적용됩니다.{running && " 바로 적용하려면 서버를 재시작하세요."}</p>
        {portError && <p className="connections-dialog-error" role="alert">{portError}</p>}
        <div className="connections-dialog-actions">
          <button type="button" className="connections-button secondary" disabled={portBusy}
            onClick={() => portDialog.current?.close()}>취소</button>
          <button type="submit" className="connections-button primary" disabled={portBusy || runtimeBusy || Number(portDraft) === configuredPort}>
            {portBusy ? "저장 중…" : "포트 저장"}
          </button>
        </div>
      </form>
    </dialog>
  </div>;
}

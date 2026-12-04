import { HelpTooltip } from "./HelpTooltip";
import { useEffect, useMemo, useState, useRef, type ReactNode } from "react";
import {
  Activity, AlertCircle, Box, CheckCircle2, ChevronRight, CircleHelp, Code2,
  Layers, LoaderCircle, Plus, Search,
  Terminal, Trash2, X
} from "lucide-react";
import {
  isNativeApp, runOwnedCliParity, pickPythonExecutable, type CatalogInspection,
  type OwnedCliParityOperation
} from "./runtime";
import {
  filterAfterProfileAdd, filterProfileEntries, parseProfileDetails, parseProfileTest, validateDraft,
  type ProfileDetails, type ProfileTestResult, type ProfileEntry, type ProfileKind, type ProfileFilter
} from "./profile-model";
import { useScreenBusy } from "./use-screen-busy";
import "./profiles.css";

type Kind = ProfileKind;
type ProfileForm = {
  alias: string;
  pythonPath: string;
  composeFile: string;
  projectName: string;
  services: string;
  controlServices: string;
};
const EMPTY_FORM: ProfileForm = {
  alias: "", pythonPath: "", composeFile: "compose.yaml",
  projectName: "", services: "", controlServices: ""
};

interface ProfilesScreenProps {
  onBusyChange?: (waiting: boolean) => void;
  catalog: CatalogInspection | null;
  catalogBusy: boolean;
  catalogError: string;
  onRefresh: () => Promise<void>;
  onNotify: (message: string, tone?: "info" | "error") => void;
}

function failure(error: unknown): string {
  const message = typeof error === "string" ? error :
    error instanceof Error ? error.message : "프로필 작업에 실패했습니다.";
  return message.slice(0, 420);
}

function ProfileModal({ children, titleId, busy, onClose, compact = false }: {
  children: ReactNode; titleId: string; busy: boolean; onClose: () => void; compact?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const previous = document.activeElement;
    ref.current?.showModal();
    return () => {
      ref.current?.close();
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);
  return <dialog ref={ref} className={"profiles-modal" + (compact ? " compact" : "")}
    aria-labelledby={titleId} onCancel={event => {
      event.preventDefault();
      if (!busy) onClose();
    }}>{children}</dialog>;
}

export function ProfilesScreen({
  onBusyChange,
  catalog, catalogBusy, catalogError, onRefresh, onNotify
}: ProfilesScreenProps) {
  const native = isNativeApp();
  const [filter, setFilter] = useState<ProfileFilter>("all");
  const [query, setQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [details, setDetails] = useState<ProfileDetails | null>(null);
  const [detailsBusy, setDetailsBusy] = useState(false);
  const [detailsError, setDetailsError] = useState("");
  const [testResult, setTestResult] = useState<ProfileTestResult | null>(null);
  const [testBusy, setTestBusy] = useState(false);
  const [editorKind, setEditorKind] = useState<Kind | null>(null);
  const [editingExisting, setEditingExisting] = useState(false);
  const [form, setForm] = useState<ProfileForm>({ ...EMPTY_FORM });
  const [deleteTarget, setDeleteTarget] = useState<ProfileEntry | null>(null);
  const [picking, setPicking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [operationError, setOperationError] = useState("");
  const [revision, setRevision] = useState(0);

  const profiles = catalog?.available ? catalog.profiles : [];
  const countPython = profiles.filter(profile => profile.python).length;
  const countDocker = profiles.filter(profile => profile.docker).length;
  // Even in "All", matching aliases in Python and Docker remain distinct entries.
  const filtered = useMemo(() => filterProfileEntries(profiles, filter, query), [catalog, filter, query]);
  const selected = filtered.find(item => item.kind + ":" + item.alias === selectedKey) ?? filtered[0] ?? null;
  const selectedKind: Kind = selected?.kind ?? (filter === "docker" ? "docker" : "python");
  const total = countPython + countDocker;
  const visibleCount = filter === "all" ? total : filter === "python" ? countPython : countDocker;
  const listName = filter === "all" ? "전체" : filter === "python" ? "Python" : "Docker";
  const available = native && catalog?.available === true;
  const busy = picking || saving || catalogBusy || detailsBusy || testBusy;
  useScreenBusy(onBusyChange, busy);

  useEffect(() => {
    if (!native || !catalog?.available || !selected) {
      setDetails(null);
      setDetailsError("");
      setDetailsBusy(false);
      setTestResult(null);
      return;
    }
    let active = true;
    setDetails(null);
    setTestResult(null);
    setDetailsError("");
    setDetailsBusy(true);
    void runOwnedCliParity({ operation: "profile-show", alias: selected.alias })
      .then(response => {
        if (!active) return;
        const parsed = parseProfileDetails(response.json, selected.alias);
        if (!parsed || (selected.kind === "python" ? !parsed.python : !parsed.docker)) {
          throw new Error("선택한 실행 환경의 상세 정보를 확인할 수 없습니다.");
        }
        setDetails(parsed);
      })
      .catch(error => { if (active) setDetailsError(failure(error)); })
      .finally(() => { if (active) setDetailsBusy(false); });
    return () => { active = false; };
  }, [native, catalog, selected?.alias, selected?.kind, revision]);

  function switchFilter(next: ProfileFilter) {
    if (next === filter) return;
    setFilter(next);
    setQuery("");
    setEditorKind(null);
    setEditingExisting(false);
    setOperationError("");
    setTestResult(null);
  }

  function chooseProfile(entry: ProfileEntry) {
    setSelectedKey(entry.kind + ":" + entry.alias);
    setEditorKind(null);
    setEditingExisting(false);
    setOperationError("");
    setTestResult(null);
  }

  function beginEditor(kind: Kind, existing = false) {
    if (existing && (!selected || selected.kind !== kind || !details)) return;
    setEditorKind(kind);
    setEditingExisting(existing);
    setOperationError("");
    if (existing && selected && details) {
      setForm({
        alias: selected.alias,
        pythonPath: kind === "python" ? details.python ?? "" : "",
        composeFile: kind === "docker" ? details.docker?.composeFile ?? "compose.yaml" : "compose.yaml",
        projectName: kind === "docker" ? details.docker?.projectName ?? "" : "",
        services: kind === "docker" ? details.docker?.services.join(", ") ?? "" : "",
        controlServices: kind === "docker" ? details.docker?.controlServices.join(", ") ?? "" : ""
      });
    } else {
      setForm({ ...EMPTY_FORM });
    }
  }

  function setField<K extends keyof ProfileForm>(field: K, value: ProfileForm[K]) {
    setForm(previous => ({ ...previous, [field]: value }));
    setOperationError("");
  }

  async function refresh() {
    try { await onRefresh(); }
    catch (error) { onNotify(failure(error), "error"); }
  }

  async function save() {
    if (!available || busy || !editorKind) return;
    const alias = form.alias.trim().toLowerCase();
    const values = {
      ...form, pythonPath: form.pythonPath.trim(), composeFile: form.composeFile.trim(),
      projectName: form.projectName.trim(), services: form.services.trim(),
      controlServices: form.controlServices.trim()
    };
    const issue = validateDraft(editorKind, alias, values);
    if (issue) { setOperationError(issue); return; }
    const name = editorKind === "python" ? "Python" : "Docker";
    const replaces = profiles.some(profile => profile.alias === alias && profile[editorKind]);
    if (replaces && !editingExisting) {
      setOperationError("같은 이름의 " + name + " 프로필이 있습니다. 다른 이름을 입력하거나 기존 프로필을 수정하세요.");
      return;
    }
    setSaving(true);
    setOperationError("");
    try {
      const operation: OwnedCliParityOperation = editorKind === "python" ?
        "profile-add-python" : "profile-add-docker";
      await runOwnedCliParity({
        operation, alias,
        ...(editorKind === "python" ? { value: values.pythonPath } : {
          composeFile: values.composeFile,
          projectName: values.projectName,
          services: values.services,
          controlServices: values.controlServices
        })
      });
      setSelectedKey(editorKind + ":" + alias);
      // Change the list filter only after the profile has been saved.
      setFilter(filterAfterProfileAdd(filter, editorKind));
      setQuery("");
      setEditorKind(null);
      setEditingExisting(false);
      setRevision(previous => previous + 1);
      onNotify(name + " 프로필 '" + alias + "' 등록 완료");
      await onRefresh();
    } catch (error) {
      const message = failure(error);
      setOperationError(message);
      onNotify(message, "error");
      // A write may succeed before live reload fails: refresh even after an error.
      await refresh();
    } finally { setSaving(false); }
  }

  async function inspect() {
    if (!available || busy || !selected) return;
    setTestBusy(true);
    setTestResult(null);
    setOperationError("");
    try {
      const response = await runOwnedCliParity({ operation: "profile-test", alias: selected.alias });
      const parsed = parseProfileTest(response.json, selected.alias);
      if (!parsed || (selected.kind === "python" ? !parsed.python?.configured : !parsed.docker?.configured)) {
        throw new Error("선택한 실행 환경의 검사 결과가 올바르지 않습니다.");
      }
      setTestResult(parsed);
      onNotify(selected.kind === "python" ? "Python 실행 파일 검사 완료" : "Docker 설정 확인 완료");
    } catch (error) {
      const message = failure(error);
      setOperationError(message);
      onNotify(message, "error");
    } finally { setTestBusy(false); }
  }

  async function remove() {
    if (!available || busy || !deleteTarget) return;
    const kind = deleteTarget.kind;
    const alias = deleteTarget.alias;
    const name = kind === "python" ? "Python" : "Docker";
    setSaving(true);
    setOperationError("");
    try {
      await runOwnedCliParity({
        operation: kind === "python" ? "profile-remove-python" : "profile-remove-docker",
        alias
      });
      setEditorKind(null);
      setEditingExisting(false);
      setDeleteTarget(null);
      setTestResult(null);
      setSelectedKey(null);
      setRevision(previous => previous + 1);
      onNotify(name + " 프로필 '" + alias + "' 등록 해제 완료 · 파일은 유지됩니다.");
      await onRefresh();
    } catch (error) {
      const message = failure(error);
      setOperationError(message);
      onNotify(message, "error");
      await refresh();
    } finally { setSaving(false); }
  }

  const kindName = selectedKind === "python" ? "Python" : "Docker";

  return <div className="profiles-root">
    <header className="profiles-heading screen-heading">
      <div>
        <h1>실행 환경</h1>
        <p>Python·Docker 프로필을 개별적으로 관리합니다.</p>
      </div>
      <div className="profiles-header-actions">
        <button type="button" className="profiles-button primary"
          disabled={!available || saving || testBusy}
          onClick={() => beginEditor("python")}><Plus size={16}/> Python 추가</button>
        <button type="button" className="profiles-button primary"
          disabled={!available || saving || testBusy}
          onClick={() => beginEditor("docker")}><Plus size={16}/> Docker 추가</button>
      </div>
    </header>

    <div id="profiles-kind-content" className="profiles-content">
      <section className="profiles-stats" role="group" aria-label="프로필 목록 필터">
        <button type="button" className={filter === "all" ? "active" : ""}
          aria-pressed={filter === "all"} disabled={saving || testBusy}
          onClick={() => switchFilter("all")}>
          <Layers size={16}/><strong>{available ? total : "—"}</strong><span>전체</span>
        </button>
        <button type="button" className={filter === "python" ? "active" : ""}
          aria-pressed={filter === "python"} disabled={saving || testBusy}
          onClick={() => switchFilter("python")}>
          <Code2 size={16}/><strong>{available ? countPython : "—"}</strong><span>Python</span>
        </button>
        <button type="button" className={filter === "docker" ? "active" : ""}
          aria-pressed={filter === "docker"} disabled={saving || testBusy}
          onClick={() => switchFilter("docker")}>
          <Box size={16}/><strong>{available ? countDocker : "—"}</strong><span>Docker</span>
        </button>
      </section>

      {catalogError && <div className="profiles-error" role="alert"><AlertCircle size={16}/>{catalogError}</div>}
      {catalog && !catalog.available && <div className="profiles-note" role="status">
        <CircleHelp size={16}/> Tauri 전용 CLI의 실행 환경 목록을 읽을 수 없습니다. 런타임 상태를 확인하세요.
      </div>}

      {editorKind !== null && <ProfileModal titleId="profiles-editor-title" busy={saving || picking} onClose={() => setEditorKind(null)}>
        <div className="profiles-panel-heading">
          <div>

            <h2 id="profiles-editor-title">{editorKind === "python" ? "Python" : "Docker"} {editingExisting ? "프로필 수정" : "프로필 추가"}</h2>
          </div>
          <button type="button" className="profiles-icon-button" disabled={saving || picking}
            onClick={() => setEditorKind(null)} aria-label="편집 닫기"><X size={17}/></button>
        </div>
        <form className="profiles-form" onSubmit={event => { event.preventDefault(); void save(); }}>
          {editingExisting ? <div className="profiles-editing-name"><strong>{form.alias}</strong>
            <HelpTooltip topic="프로필 이름">이름을 바꾸려면 새 프로필을 추가하세요.</HelpTooltip></div> : <label>프로필 이름
            <input value={form.alias} maxLength={64} spellCheck={false} autoComplete="off"
              disabled={saving || picking} autoFocus onChange={event => setField("alias", event.target.value)} placeholder="예: local-dev"/>
          </label>}
          {editorKind === "python" ? <>
            <label>Python 실행 파일
              <span className="profiles-path-input"><input autoFocus={editingExisting} value={form.pythonPath} disabled={saving || picking} maxLength={512} spellCheck={false}
                onChange={event => setField("pythonPath", event.target.value)}
                placeholder={"C:\\Users\\me\\miniconda3\\envs\\dev\\python.exe"}/>
              <button type="button" className="profiles-button secondary" disabled={saving || picking} onClick={async () => {
                setPicking(true);
                try {
                  const path = await pickPythonExecutable();
                  if (path) setField("pythonPath", path);
                } catch (error) { setOperationError(failure(error)); }
                finally { setPicking(false); }
              }}>{picking ? "선택 중…" : "파일 선택"}</button></span>
            </label>

          </> : <>
            <label>Compose 파일
              <input value={form.composeFile} disabled={saving || picking} maxLength={512} spellCheck={false}
                onChange={event => setField("composeFile", event.target.value)} placeholder="compose.yaml"/>
              <span className="profiles-hint">프로젝트 폴더 기준 상대 경로</span>
            </label>
            <div className="profiles-form-grid">
              <label>Compose 프로젝트 이름
                <input value={form.projectName} disabled={saving || picking} maxLength={80} spellCheck={false}
                  onChange={event => setField("projectName", event.target.value)} placeholder="my-app"/>
              </label>
              <label>서비스
                <input value={form.services} disabled={saving || picking} maxLength={512} spellCheck={false}
                  onChange={event => setField("services", event.target.value)} placeholder="api, db"/>
              </label>
            </div>
            <div className="profiles-form-field"><span className="profiles-label-help"><label htmlFor="profiles-control-services">제어 서비스 (선택)</label><HelpTooltip topic="제어 서비스">시작·중지·재시작을 허용할 서비스입니다. 위 서비스 중에서 쉼표로 구분해 입력하세요.</HelpTooltip></span>
              <input id="profiles-control-services" value={form.controlServices} disabled={saving || picking} maxLength={512} spellCheck={false}
                onChange={event => setField("controlServices", event.target.value)} placeholder="api"/>
            </div>

          </>}
          {operationError && <div className="profiles-error" role="alert"><AlertCircle size={15}/>{operationError}</div>}
          <div className="profiles-form-actions">
            <button type="button" className="profiles-button secondary" disabled={saving || picking}
              onClick={() => { setEditorKind(null); setOperationError(""); }}>취소</button>
            <button type="submit" className="profiles-button primary" disabled={!available || saving || picking}>
              {saving && <LoaderCircle size={15} className="profiles-spinning"/>}
              {editingExisting ? "저장" : "추가"}
            </button>
            {editorKind === "docker" && <HelpTooltip topic={editingExisting ? "설정 저장" : "Docker 추가"}>설정만 저장하며, 컨테이너를 실행하지 않습니다.</HelpTooltip>}
          </div>
        </form>
      </ProfileModal>}

      <div className="profiles-layout">
        <section className="profiles-list-panel" aria-labelledby="profiles-list-heading">
          <div className="profiles-panel-heading">
            <div><h2 id="profiles-list-heading">{listName} 프로필 목록</h2></div>
            <span className="profiles-count">{filtered.length} / {visibleCount}</span>
          </div>
          <div className="profiles-search">
            <Search size={16}/>
            <input aria-label={listName + " 프로필 별칭 검색"} value={query}
              placeholder={listName + " 별칭 검색"} disabled={saving || testBusy}
              onChange={event => setQuery(event.target.value)}/>
            {query && <button type="button" aria-label="검색 지우기"
              onClick={() => setQuery("")}><X size={15}/></button>}
          </div>
          <div className="profiles-items" role="region" aria-label={listName + " 프로필 목록 스크롤 영역"} tabIndex={0}>
            {filtered.length === 0 && <div className="profiles-empty">
              <Layers size={25}/>
              <strong>{visibleCount ? "검색 결과가 없습니다." : listName + " 프로필이 없습니다."}</strong>
              <span>Python 추가 또는 Docker 추가 버튼으로 새 프로필을 등록할 수 있습니다.</span>
            </div>}
            {filtered.map(profile => <button type="button" key={profile.kind + ":" + profile.alias}
              className={"profiles-item " + (selected?.kind === profile.kind && selected?.alias === profile.alias ? "selected" : "")}
              aria-pressed={selected?.kind === profile.kind && selected?.alias === profile.alias}
              disabled={saving || testBusy} onClick={() => chooseProfile(profile)}>
              <span className="profiles-item-icon">
                {profile.kind === "python" ? <Terminal size={17}/> : <Box size={17}/>}
              </span>
              <span className="profiles-item-name"><strong>{profile.alias}</strong>
                <small>{profile.kind === "python" ? "Python" : "Docker"} 실행 환경</small>
              </span>
              <ChevronRight size={15}/>
            </button>)}
          </div>
        </section>

        <section className="profiles-detail-panel" aria-labelledby="profiles-detail-title">
          <div className="profiles-panel-heading">
            <div><h2 id="profiles-detail-title">{kindName} 상세</h2></div>
            {selected && <div className="profiles-inspect-actions">
              <button type="button" className="profiles-button secondary"
              disabled={!available || busy} onClick={() => { void inspect(); }}>
              <Activity size={15}/>{testBusy ? "검사 중..." :
                selectedKind === "python" ? "실행 파일 검사" : "설정 확인"}</button>
              {selectedKind === "docker" && <HelpTooltip topic="설정 확인">데몬·컨테이너 실행 여부는 확인하지 않습니다.</HelpTooltip>}
              </div>}
          </div>
          {!selected ? <div className="profiles-empty profiles-inspector-empty">
            <Layers size={27}/><strong>조회할 {kindName} 프로필을 선택하세요.</strong>
            <span>왼쪽 목록에서 선택하거나 새 프로필을 등록하세요.</span>
          </div> : <>
            <div className="profiles-selected">
              <div className="profiles-selected-icon">
                {selectedKind === "python" ? <Code2 size={20}/> : <Box size={20}/>}
              </div>
              <div><h3>{selected.alias}</h3><p>{kindName} 프로필</p></div>
            </div>
            {detailsBusy && <p className="profiles-hint profiles-loading">
              <LoaderCircle size={14} className="profiles-spinning"/> 등록 정보를 확인하는 중입니다.
            </p>}
            {detailsError && <div className="profiles-error" role="alert">
              <AlertCircle size={15}/>{detailsError}
            </div>}

            <div className="profiles-main-runtime">
              <div className="profiles-kind-panel profiles-kind-focused">
                {selectedKind === "python" ? <>
                  <div className="profiles-kind-title">
                    <Code2 size={18}/><strong>Python 실행 환경</strong><span>등록됨</span>
                  </div>
                  <div className="profiles-detail-field">
                    <p className="profiles-field-label">실행 파일</p>
                    <code className="profiles-path">{details?.python ?? (detailsBusy ? "조회 중..." : "상세 확인 필요")}</code>
                  </div>

                </> : <>
                  <div className="profiles-kind-title">
                    <Box size={18}/><strong>Docker Compose 실행 환경</strong><span>등록됨</span>
                  </div>
                  <div className="profiles-detail-field">
                    <p className="profiles-field-label">Compose 파일</p>
                    <code className="profiles-path">{details?.docker?.composeFile ??
                      (detailsBusy ? "조회 중..." : "상세 확인 필요")}</code>
                  </div>
                  <div className="profiles-docker-fields">
                    <div><span>Compose 프로젝트</span><strong>{details?.docker?.projectName ?? "정보 없음"}</strong></div>
                    <div><span>서비스</span><strong>{details?.docker?.services.join(", ") || "정보 없음"}</strong></div>
                    <div><span>제어 서비스</span><strong>{details?.docker?.controlServices.join(", ") || "지정되지 않음"}</strong></div>
                  </div>

                </>}
                <div className="profiles-card-actions">
                  <button type="button" className="profiles-button secondary"
                    disabled={!available || busy || !details} onClick={() => beginEditor(selectedKind, true)}>
                    프로필 수정
                  </button>
                  <button type="button" className="profiles-button danger"
                    disabled={!available || busy} onClick={() => { setOperationError(""); setDeleteTarget(selected); }}>
                    <Trash2 size={14}/> 프로필 삭제
                  </button>
                </div>
              </div>
            </div>

            {testResult && <div className="profiles-test-result" role="status">
              <div><CheckCircle2 size={16}/><strong>{kindName} 검사 결과</strong></div>
              {selectedKind === "python" ? <p>
                {testResult.python?.available === true ? "실행 파일 확인됨" :
                  testResult.python?.available === false ? "실행 파일 확인 실패" : "실행 파일 상태 미확인"}
                {testResult.python?.version ? " · " + testResult.python.version : ""}
              </p> : <p>
                {testResult.docker?.valid === true ? "설정 형식 확인됨 (데몬·컨테이너 미검사)" :
                  "설정 검증 필요"}
              </p>}
            </div>}
            {operationError && editorKind === null && <div className="profiles-error" role="alert">
              <AlertCircle size={15}/>{operationError}
            </div>}
          </>}
        </section>
      </div>
    </div>
    {deleteTarget && <ProfileModal titleId="profiles-delete-title" busy={saving} compact onClose={() => setDeleteTarget(null)}>
      <div className="profiles-panel-heading"><h2 id="profiles-delete-title">‘{deleteTarget.alias}’ 프로필을 삭제할까요?</h2></div>
      <div className="profiles-form">
        <p className="profiles-hint">{deleteTarget.kind === "python" ? "Python" : "Docker"} 프로필 등록이 해제됩니다. 실제 파일은 유지됩니다.</p>
        {operationError && <div className="profiles-error" role="alert">{operationError}</div>}
        <div className="profiles-form-actions">
          <button type="button" autoFocus className="profiles-button secondary" disabled={saving || picking} onClick={() => setDeleteTarget(null)}>취소</button>
          <button type="button" className="profiles-button danger" disabled={busy} onClick={() => { void remove(); }}>{saving ? "삭제 중…" : "삭제"}</button>
        </div>
      </div>
    </ProfileModal>}
  </div>;
}

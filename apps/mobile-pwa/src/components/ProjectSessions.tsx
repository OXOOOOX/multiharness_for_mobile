import { useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  ChevronRight,
  FileDiff,
  Folder,
  FolderGit2,
  FolderPlus,
  GitBranch,
  GitFork,
  Laptop,
  ListFilter,
  LoaderCircle,
  MessagesSquare,
  Plus,
  RefreshCw,
  Search,
  Send,
  Settings2,
  Sliders,
  Terminal,
  X,
} from 'lucide-react';
import {
  directoryKey,
  HARNESS_LABELS,
  type AntigravityBinding,
  type AntigravityThreadState,
  type AssistantKind,
  type CreateSessionInput,
  type OrcaStatusResponse,
  type PatchTransferRecord,
  type ProjectBot,
  type ProjectGroup,
  type SavedSuggestion,
  type SessionSummary,
} from '@multiharness/protocol';
import {
  antigravitySurfaceLabel,
  here,
  leaf,
  projectRows,
  type Checkout,
  type Project,
  type ProjectRow,
  type ProjectRowType,
  type Source,
} from '../lib/projects';
import { errorMessage, useDiscovered, useProjectIndex } from '../lib/useProjectIndex';
import { AgentIcon } from './AgentIcon';
import { assistantNames } from './AssistantView';
import { boundTarget, NativeDraft, type NativeLink, type NativeProps } from './NativeSessions';
import { NativeDetail, Ownership, type NativeTarget } from './NativeDetail';
import { CliDraft } from './SessionsView';
import {
  BranchDialog,
  isTreeWriteBlocked,
  PatchTransferDialog,
  ProjectEditor,
  SourcesSettingsDialog,
  worktreeManagerLabel,
  type GitView,
} from './ProjectDialogs';
import { BotPanel } from './BotPanel';
import { ProjectSuggestions } from './ProjectSuggestions';
import './projects.css';

type Props = NativeProps & {
  rail: HTMLDivElement | null;
  hostId: string;
  hubHostId: string;
  hubBaseUrl: string;
  bots: ProjectBot[];
  initialBotId?: string;
  groups: ProjectGroup[];
  saved: SavedSuggestion[];
  initial?: NativeLink;
  children: ReactNode;
  error: string | null;
  orcaStatus?: OrcaStatusResponse | null;
  antigravityBindings?: AntigravityBinding[];
  antigravityThreads?: AntigravityThreadState[];
  patchTransfers?: PatchTransferRecord[];
  features?: Record<string, boolean>;
  onOrcaUpdated?: (status: OrcaStatusResponse) => void;
  onAntigravityStateUpdated?: (bindings: AntigravityBinding[], threads: AntigravityThreadState[]) => void;
  onPatchTransferUpdated?: (record: PatchTransferRecord) => void;
  onFeaturesUpdated?: (features: Record<string, boolean>) => void;
  onSelect: (id: string | null) => void;
  onNavigate: () => void;
  onCreateSession: (input: CreateSessionInput) => Promise<SessionSummary>;
  onAssist: (goal: string, cwd: string) => void;
};

const statuses = {
  idle: '就绪',
  running: '执行中',
  awaiting_approval: '待审批',
  awaiting_input: '等待输入',
  completed: '已完成',
  failed: '失败',
  aborted: '已中止',
};
const time = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const titleOf = (r: ProjectRow) => r.title.trim() || '未命名会话';
const labelOf = (harness: ProjectRow['harness']) =>
  harness === 'simulator' || harness === 'harness_remote' ? HARNESS_LABELS[harness] : assistantNames[harness];
const treeName = (tree: Checkout) => tree.branch || tree.tree?.commit.slice(0, 8) || leaf(tree.cwd);
const sourceName = (s: Source) => s.remoteAgentId || labelOf(s.harness);

function selectedIn(p: Project, key: string) {
  return p.key === key || p.checkouts.some(c => c.dirs.some(d => directoryKey(d) === key));
}

export function ProjectSessions(props: Props) {
  const {
    api,
    groups,
    sessions,
    hosts,
    connected,
    onSelect,
    onSession,
    initial,
    hubHostId,
    orcaStatus = null,
    antigravityBindings = [],
    antigravityThreads = [],
    patchTransfers = [],
    features = {},
  } = props;
  const [revision, setRevision] = useState(0);
  const { projects, hints, checking } = useProjectIndex(
    api,
    hosts,
    sessions,
    groups,
    connected,
    revision,
    props.bots.flatMap(b => b.members),
  );
  const device = (id: string) => hosts.find(h => h.hostId === id);
  const hostName = (id: string) => device(id)?.name || id;
  const remember = 'multiharness.project.' + JSON.stringify([props.hubBaseUrl, hubHostId]);
  const [picked, setPicked] = useState(() => {
    if (initial?.session) return directoryKey(initial.session);
    const bot = props.bots.find(b => b.id === props.initialBotId);
    if (bot) return directoryKey(bot.members[0]);
    if (props.hostId !== 'all') return '';
    try { return localStorage.getItem(remember) ?? ''; } catch { return ''; }
  });
  const [workspace, setWorkspace] = useState('');
  const [hostFilter, setHostFilter] = useState(props.hostId);
  const [search, setSearch] = useState('');
  const [projectSearch, setProjectSearch] = useState('');
  const [filter, setFilter] = useState<'全部' | ProjectRowType>('全部');
  const [status, setStatus] = useState('all');
  const [native, setNative] = useState<NativeTarget | undefined>(() =>
    initial?.session ? boundTarget(initial.session) : undefined,
  );
  const [draft, setDraft] = useState<'handoff' | 'native' | 'cli' | ''>(initial && !initial.session ? 'handoff' : '');
  const [editor, setEditor] = useState<{ project?: Project }>();
  const [git, setGit] = useState<{ tree: Checkout; view: GitView }>();
  const [patchCheckout, setPatchCheckout] = useState<Checkout | undefined>();
  const [showSourcesDialog, setShowSourcesDialog] = useState(false);
  const [selectedOrcaRow, setSelectedOrcaRow] = useState<ProjectRow | null>(null);
  const [opening, setOpening] = useState('');
  const [error, setError] = useState('');
  const [recent, setRecent] = useState<ProjectRow[]>([]);
  const [activeRow, setActiveRow] = useState('');

  const project = projects.find(p => selectedIn(p, picked)) ??
    projects.find(p => p.members.some(m => m.hostId === (hostFilter === 'all' ? hubHostId : hostFilter))) ?? projects[0];
  const projectBots = project ? props.bots.filter(b => b.members.some(m => selectedIn(project, directoryKey(m)))) : [];
  const available = project?.checkouts.filter(w => hostFilter === 'all' || w.hostId === hostFilter) ?? [];
  const selected = available.find(c => c.key === workspace);
  const trees = selected ? [selected] : available;
  const target = selected || trees.find(t => device(t.hostId)?.online) || trees[0];
  const discovery = useDiscovered(api, hosts, trees, connected, revision, project?.key);
  const rows = projectRows(trees, sessions, discovery.entries, {
    antigravityThreads,
    orcaStatus,
  });
  const loading = discovery.pending || checking || hints.pending;
  const online = target && connected && device(target.hostId)?.online;
  const details = !!(native || props.children || selectedOrcaRow);
  const clear = () => {
    setError('');
    setNative(undefined);
    setSelectedOrcaRow(null);
    onSelect(null);
    setDraft('');
    setActiveRow('');
  };
  const choose = (key: string, tree = '') => {
    clear();
    setPicked(key);
    setWorkspace(tree);
    setSearch('');
    setFilter('全部');
    setStatus('all');
    setHostFilter('all');
    props.onNavigate();
    try { localStorage.setItem(remember, key); } catch { /* memory only */ }
  };
  const openSession = (s: SessionSummary) => {
    clear();
    onSession(s);
    setPicked(directoryKey(s));
    if (hostFilter !== 'all' && hostFilter !== s.hostId) setHostFilter('all');
    if (s.worktreePath) {
      setWorkspace(directoryKey(here(s, s.worktreePath)));
      setRevision(r => r + 1);
    }
    if (s.native) setNative(boundTarget(s));
    else onSelect(s.sessionId);
  };
  const open = async (row: ProjectRow) => {
    if (opening) return;
    setError('');
    try {
      if (row.type === 'Orca') {
        clear();
        setSelectedOrcaRow(row);
      } else if (row.type === 'Antigravity' && row.antigravityThread) {
        clear();
        setNative({
          ...here(row),
          title: row.title,
          harness: 'gemini',
          externalSessionId: row.antigravityThread.conversationId,
          accountScope: row.antigravityThread.accountScope,
          sourceKind: row.antigravityThread.surface,
          antigravityThread: row.antigravityThread,
        });
      } else if (row.session) {
        openSession(row.session);
      } else if (row.type === '网关') {
        setOpening(row.key);
        const result = await api.bridgeSessions({
          ...here(row),
          remoteAgentId: row.remoteAgentId!,
          externalSessionId: row.externalSessionId,
          action: 'open',
        });
        const s = result.session;
        if (!s || s.harness !== 'harness_remote' || s.remoteAgentId !== row.remoteAgentId ||
          s.hostId !== row.hostId || s.externalSessionId !== row.externalSessionId) {
          throw new Error('网关会话身份不匹配。');
        }
        openSession(s);
      } else {
        clear();
        setNative({
          ...here(row),
          title: row.title,
          harness: row.harness as AssistantKind,
          externalSessionId: row.externalSessionId,
          accountScope: row.accountScope,
          sourceKind: row.sourceKind,
        });
      }
      setRecent(prev => [row, ...prev.filter(r => r.key !== row.key)].slice(0, 8));
      setActiveRow(row.key);
    } catch (e) { setError(errorMessage(e)); }
    finally { setOpening(''); }
  };

  const agentName = (r: ProjectRow) => {
    if (r.type === 'Orca') return 'orca';
    if (r.type === 'Antigravity') return r.surface || 'antigravity';
    return device(r.hostId)?.harnessRemoteAgents?.find(a => a.id === r.remoteAgentId)?.label
      || r.remoteAgentId || labelOf(r.harness);
  };

  const matches = rows.filter(r =>
    (filter === '全部' || r.type === filter) &&
    (status === 'all' || (status === 'discovered' ? !r.session && !r.orcaObservation : r.session?.status === status)) &&
    [
      r.title,
      r.cwd,
      r.remoteAgentId,
      agentName(r),
      r.harness,
      r.accountScope,
      r.session?.model,
      r.checkout.branch,
      hostName(r.hostId),
    ]
      .join(' ')
      .toLowerCase()
      .includes(search.trim().toLowerCase()),
  );

  const visibleProjects = projects.filter(p => [p.name, ...p.members.map(m => m.cwd)].join(' ').toLowerCase()
    .includes(projectSearch.trim().toLowerCase()));
  const inactiveGemini = hosts.filter(h => h.online && trees.some(t => t.hostId === h.hostId)
    && h.harnesses.some(a => a.kind === 'gemini' && a.acp && !a.available));
  const problems = [...hints.visible, ...discovery.visible].filter(p => p.error);
  const branchDialog = (tree: Checkout, view: GitView) => setGit({ tree, view });
  const addProject = () => { props.onNavigate(); setEditor({}); };
  const hasDevice = hosts.some(h => h.mode !== 'hub-only');

  const filterChoices: Array<'全部' | ProjectRowType> = ['全部', '原生', 'CLI', '网关', 'Antigravity', 'Orca'];

  const sidebar = (
    <section className="rail-group project-rail">
      <h2>项目 <span>{projects.length}</span>
        <button aria-label="添加项目" title="添加项目" disabled={!hasDevice} onClick={addProject}><Plus size={17} /></button>
      </h2>
      {projects.length > 6 && <input className="input" placeholder="查找项目" value={projectSearch}
        onChange={e => setProjectSearch(e.target.value)} />}
      {visibleProjects.map(p => <button className="rail-project" key={p.key} aria-current={p.key === project?.key ? 'true' : undefined}
        title={p.members.map(m => hostName(m.hostId) + ' · ' + m.cwd).join('\n')} onClick={() => choose(p.key)}>
        {p.checkouts.some(c => c.repo) ? <FolderGit2 size={18} /> : <Folder size={18} />}
        <span><strong>{p.name}</strong><small>{[...new Set(p.members.map(m => hostName(m.hostId)))].join(' · ')}</small></span>
        {p.checkouts.length > 1 && <small>{p.checkouts.length}</small>}
      </button>)}
      {hints.visible.map((p, i) => p.nextCursor && <button key={i} disabled={p.pending} onClick={() => hints.loadMore(p)}>
        更多 {sourceName(p.source)} 项目</button>)}
    </section>
  );

  return (
    <>
      {props.rail && createPortal(sidebar, props.rail)}
      <header className="pane-title project-header">
        <h1 title={project?.name}>{project?.name || '直接会话'}</h1>
        {!details && !draft && (
          <>
            <button
              className="icon-button"
              aria-label="来源与功能开关"
              title="来源与功能开关"
              onClick={() => setShowSourcesDialog(true)}
            >
              <Sliders size={17} />
            </button>
            <button className="icon-button" disabled={!project} aria-label="项目设置" title="项目设置" onClick={() => setEditor({ project })}>
              <Settings2 size={18} />
            </button>
            <button
              className="btn"
              aria-label="立即扫描"
              title={discovery.lastScanAt ? `最近扫描: ${new Date(discovery.lastScanAt).toLocaleTimeString('zh-CN')}` : '立即扫描所有可用来源'}
              disabled={!connected}
              onClick={() => { setRevision(n => n + 1); discovery.scanNow(); }}
            >
              <RefreshCw className={loading ? 'spin' : ''} size={15} />
              <span>立即扫描</span>
            </button>
            {project ? (
              <>
                <button className="btn" disabled={!online} onClick={() => setDraft('cli')}><Terminal size={16} />CLI</button>
                <button className="btn primary" disabled={!online} onClick={() => setDraft('native')}><Plus size={16} />原生会话</button>
              </>
            ) : (
              <button className="btn" disabled={!hasDevice} onClick={addProject}><FolderPlus size={16} />添加项目</button>
            )}
          </>
        )}
      </header>

      {!!recent.length && !draft && (
        <div className="recent-tabs">
          <button aria-pressed={!details} onClick={clear}><MessagesSquare size={15} />会话列表</button>
          {recent.filter(r => project?.checkouts.some(t => t.key === r.checkout.key)).map(r => (
            <div key={r.key}>
              <button aria-pressed={details && activeRow === r.key} onClick={() => void open(rows.find(i => i.key === r.key) || r)}>
                <AgentIcon harness={agentName(r)} size={15} /><span>{titleOf(r)}</span>
              </button>
              <button aria-label={'关闭标签 ' + titleOf(r)} onClick={() => {
                if (activeRow === r.key) clear();
                setRecent(prev => prev.filter(item => item.key !== r.key));
              }}><X size={13} /></button>
            </div>
          ))}
        </div>
      )}

      {(props.error || error) && <p role="alert" className="error-banner">{error || props.error}</p>}

      {native ? (
        <NativeDetail
          key={JSON.stringify(native)}
          {...props}
          target={native}
          onBack={clear}
          onAntigravityUpdated={(threads) => props.onAntigravityStateUpdated?.(antigravityBindings, threads)}
        />
      ) : selectedOrcaRow?.orcaObservation ? (
        <div className="page-scroll">
          <div className="card" style={{ maxWidth: 680 }}>
            <div className="card-header">
              <div className="row-gap">
                <AgentIcon harness="orca" size={22} />
                <span className="title-sm">{selectedOrcaRow.orcaObservation.displayName}</span>
                <span className="badge accent">Orca 只读观测</span>
                {selectedOrcaRow.stale && <span className="badge warn">已过期</span>}
              </div>
              <button className="btn" type="button" onClick={clear}>返回列表</button>
            </div>
            <dl className="properties">
              <dt>Agent 类型</dt><dd>{selectedOrcaRow.orcaObservation.agentType}</dd>
              <dt>运行状态</dt><dd>{selectedOrcaRow.orcaObservation.status}</dd>
              <dt>Orca 会话 ID</dt><dd className="mono">{selectedOrcaRow.orcaObservation.orcaSessionId}</dd>
              <dt>工作目录</dt><dd className="mono">{selectedOrcaRow.cwd}</dd>
              <dt>观察时间</dt><dd>{new Date(selectedOrcaRow.orcaObservation.observedAt).toLocaleString('zh-CN')}</dd>
            </dl>
            <p className="muted" style={{ marginBottom: 0 }}>
              根据安全白名单，Orca 通道仅展示元数据与状态，不包含正文或终端控制权限；请直接在 Orca 客户端内操作。
            </p>
          </div>
        </div>
      ) : props.children ? (
        <div className="page-scroll">{props.children}</div>
      ) : draft === 'native' || draft === 'handoff' ? (
        <NativeDraft
          {...props}
          initial={draft === 'handoff' ? initial : undefined}
          directory={draft === 'handoff' ? undefined : target}
          members={project?.members ?? []}
          onBack={clear}
          onOpen={openSession}
        />
      ) : !project ? (
        <div className="native-empty"><Folder size={28} /><h3>等待执行设备接入</h3></div>
      ) : (
        <div className="project-layout">
          <section className="project-main">
            <div className="project-tools">
              <label className="project-search">
                <Search size={16} />
                <input
                  type="search"
                  value={search}
                  aria-label="搜索会话"
                  placeholder="搜索会话、Agent、账号或分支"
                  onChange={e => setSearch(e.target.value)}
                />
              </label>
              <select
                className="select"
                value={hostFilter}
                aria-label="筛选设备"
                onChange={e => { setWorkspace(''); setHostFilter(e.target.value); }}
              >
                <option value="all">全部设备</option>
                {hosts.filter(h => project.members.some(m => m.hostId === h.hostId)).map(h => (
                  <option key={h.hostId} value={h.hostId}>{h.name}</option>
                ))}
              </select>
            </div>

            <div className="source-choices">
              {filterChoices.map(label => {
                const count = label === '全部' ? rows.length : rows.filter(r => r.type === label).length;
                if (count === 0 && (label === 'Antigravity' || label === 'Orca') && filter !== label) return null;
                return (
                  <button key={label} aria-pressed={label === filter} onClick={() => setFilter(label)}>
                    {label}<span>{count}</span>
                  </button>
                );
              })}
              <label>
                <ListFilter size={15} />
                <select value={status} aria-label="会话状态" onChange={e => setStatus(e.target.value)}>
                  <option value="all">全部状态</option>
                  <option value="discovered">已发现</option>
                  {Object.entries(statuses).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                </select>
              </label>
            </div>

            <div className="session-rows">
              {matches.map(r => {
                const s = r.session;
                const host = device(r.hostId);
                const model = s?.model ?? host?.harnesses.find(h => h.kind === r.harness)?.defaultModel;
                const ag = r.antigravityThread;
                return (
                  <button key={r.key} className="project-row" disabled={!!opening} onClick={() => void open(r)}>
                    <AgentIcon harness={agentName(r)} size={26} model={model} />
                    <span className="pr-content">
                      <strong title={r.title}>{titleOf(r)}</strong>
                      <span title={r.cwd}>
                        {agentName(r)} · {r.type}
                        {r.surface && ` (${antigravitySurfaceLabel(r.surface)})`}
                        {r.isImportCopy && ' · 导入副本'}
                        {r.accountScope && r.accountScope !== 'default' ? ` · ${r.accountScope}` : ''}
                        {' · '}{hostName(r.hostId)}
                        {r.checkout.branch && <><GitBranch size={13} />{r.checkout.branch}</>}
                        {s?.taskId && ' · 协作'}{s?.role && ' · ' + s.role}
                      </span>
                    </span>
                    <span className="pr-info">
                      {opening === r.key ? <LoaderCircle className="spin" size={17} /> :
                        !host?.online || !connected || r.stale ? <span className="badge warn">{r.stale && host?.online && connected ? '已过期' : '离线'}</span> :
                        r.type === 'Antigravity' ? (
                          <span className={'badge ' + (ag?.authorizedRead ? 'accent' : '')}>
                            {ag?.authorizedRead ? '只读已授权' : '索引 · 待授权'}
                          </span>
                        ) : r.type === 'Orca' ? (
                          <span className="badge accent">Orca · {r.orcaObservation?.status}</span>
                        ) : r.type === '原生' && (!s || !['running', 'failed', 'awaiting_approval', 'awaiting_input'].includes(s.status))
                          ? <Ownership session={s} /> : s ? <span className={'badge ' + s.status}>{statuses[s.status]}</span> :
                            <span className="badge">打开并关联</span>}
                      {r.updatedAt && Number.isFinite(Date.parse(r.updatedAt)) && (
                        <time dateTime={r.updatedAt}>{time.format(new Date(r.updatedAt))}</time>
                      )}
                    </span>
                    <ChevronRight size={16} />
                  </button>
                );
              })}

              {!matches.length && (
                <div className="project-empty">
                  {loading ? <LoaderCircle size={26} className="spin" /> : <MessagesSquare size={32} />}
                  <h3>{loading ? '正在发现会话…' : rows.length ? '没有匹配的会话' : online ? '这里还没有会话' : '设备离线'}</h3>
                  <p>{loading ? '读取项目中的会话列表' : rows.length ? '尝试其他名称或筛选条件。' : online ?
                    '新建原生会话，或通过 CLI 派发任务。' : '设备重新连接后自动探测会话。'}</p>
                </div>
              )}

              {discovery.visible.map((p, i) => p.nextCursor && (
                <button key={i} className="session-link" disabled={p.pending} onClick={() => discovery.loadMore(p)}>
                  加载更多 · {hostName(p.source.hostId)} · {sourceName(p.source)}
                </button>
              ))}
              {inactiveGemini.map(h => (
                <p className="source-errors" key={h.hostId}>
                  {h.name} · Gemini CLI 未就绪，登录后可发现会话。
                </p>
              ))}
              {!!problems.length && (
                <details className="source-errors">
                  <summary>部分来源暂时不可用 · {problems.length}</summary>
                  {problems.map((p, i) => (
                    <p key={i}>
                      {hostName(p.source.hostId)} · {sourceName(p.source)} · {p.error}
                      {p.lastSuccessAt && `（上次成功 ${time.format(new Date(p.lastSuccessAt))}）`}
                    </p>
                  ))}
                </details>
              )}
            </div>
          </section>

          <aside className="project-inspector">
            <div className="card-header">
              <h3><GitFork size={16} />工作区 <small>{available.length}</small></h3>
              {available.length > 1 && <button className="tip-action" disabled={!selected} onClick={() => setWorkspace('')}>查看全部</button>}
            </div>

            {available.map(w => {
              const managerLabel = worktreeManagerLabel(w.tree?.manager);
              const blocked = isTreeWriteBlocked(w.tree);
              return (
                <div key={w.key} className={'worktree' + (target === w ? ' targeted' : '')}>
                  <button
                    className="worktree-head"
                    title={w.cwd}
                    aria-pressed={!!selected && selected.key === w.key}
                    onClick={() => setWorkspace(w.key === workspace ? '' : w.key)}
                  >
                    <span>
                      {w.tree ? <GitBranch size={16} /> : <Folder size={16} />}
                      <strong>{treeName(w)}</strong>
                      {w.tree && w.cwd === w.repo?.root && <small>主目录</small>}
                      {managerLabel && <span className={'badge ' + (w.tree?.manager === 'orca' ? 'accent' : '')}>{managerLabel}</span>}
                      {w.tree?.externalBusy && (
                        <span className="badge danger" title={w.tree.busyReason || '外部进程忙碌中'}>
                          <AlertTriangle size={11} />忙碌
                        </span>
                      )}
                      {w.tree?.dirty && <span className="dot warn" title="有未提交改动" aria-label="有未提交改动" />}
                    </span>
                    <span><Laptop size={14} />{hostName(w.hostId)} · {device(w.hostId)?.online ? w.tree ? w.tree.commit.slice(0, 7) : '目录' : '离线'}</span>
                    <span className="worktree-cwd"><bdi dir="ltr">{w.cwd}</bdi></span>
                  </button>
                  {w.tree && (
                    <div className="tree-actions">
                      <button
                        disabled={!connected || !device(w.hostId)?.online || blocked}
                        title={blocked ? '该工作区由外部/Orca 占用或管理，请仅查看差异' : undefined}
                        onClick={() => branchDialog(w, 'create')}
                      >
                        <GitBranch size={14} />分支管理
                      </button>
                      <button
                        disabled={!connected || !device(w.hostId)?.online}
                        onClick={() => branchDialog(w, 'diff')}
                      >
                        <FileDiff size={14} />查看差异
                      </button>
                      <button
                        disabled={!connected || !device(w.hostId)?.online}
                        onClick={() => setPatchCheckout(w)}
                      >
                        <Send size={14} />同步改动
                      </button>
                    </div>
                  )}
                  {w.tree?.externalBusy && (
                    <small className="job-error" style={{ display: 'block', padding: '4px 12px 8px' }}>
                      {w.tree.busyReason || '外部会话正在运行，已禁用冲突切换/移除。'}
                    </small>
                  )}
                  {w.error && <small className="job-error">{w.error}</small>}
                </div>
              );
            })}

            {target?.tree && (
              <button
                type="button"
                className="btn"
                style={{ width: '100%', marginBottom: 10 }}
                disabled={!connected || !device(target.hostId)?.online}
                onClick={() => setPatchCheckout(target)}
              >
                <Send size={14} />同步选定改动到执行机
              </button>
            )}

            {available.length > 1 && <p className="target-note">新会话默认使用高亮目录。点击工作区可单独查看。</p>}
            {target && (
              <BotPanel
                key={project.key}
                bots={projectBots}
                initialId={props.initialBotId}
                api={api}
                project={project}
                target={target}
                rows={rows}
                connected={connected}
                hub={device(hubHostId)}
                hubBaseUrl={props.hubBaseUrl}
                hosts={hosts}
                saved={props.saved}
                open={r => void open(r)}
                assist={props.onAssist}
                diff={tree => branchDialog(tree, 'diff')}
              />
            )}
            {target && (
              <ProjectSuggestions
                botTips={projectBots.flatMap(b => b.tips)}
                key={project.key + ':' + (selected?.key || hostFilter)}
                api={api}
                project={project}
                trees={trees}
                target={target}
                rows={rows}
                hub={device(hubHostId)}
                hubBaseUrl={props.hubBaseUrl}
                hosts={hosts}
                saved={props.saved}
                open={r => void open(r)}
                assist={props.onAssist}
                diff={tree => branchDialog(tree, 'diff')}
              />
            )}
          </aside>
        </div>
      )}

      {draft === 'cli' && (
        <CliDraft
          hosts={hosts}
          directory={target}
          members={project?.members ?? []}
          onClose={clear}
          onOpen={openSession}
          onCreateSession={props.onCreateSession}
        />
      )}
      {editor && (
        <ProjectEditor
          api={api}
          hosts={hosts}
          project={editor.project}
          close={() => setEditor(undefined)}
          saved={g => { setEditor(undefined); choose(g?.id || ''); setRevision(r => r + 1); }}
        />
      )}
      {git && (
        <BranchDialog
          api={api}
          checkout={git.tree}
          host={hostName(git.tree.hostId)}
          initial={git.view}
          close={() => setGit(undefined)}
          done={info => {
            setGit(undefined);
            choose(directoryKey(here(git.tree, info.root)), directoryKey(here(git.tree, info.cwd)));
            setRevision(r => r + 1);
          }}
        />
      )}
      {patchCheckout && (
        <PatchTransferDialog
          api={api}
          sourceCheckout={patchCheckout}
          hosts={hosts}
          projectCheckouts={available}
          transfers={patchTransfers}
          onTransferUpdated={(record) => props.onPatchTransferUpdated?.(record)}
          close={() => setPatchCheckout(undefined)}
        />
      )}
      {showSourcesDialog && (
        <SourcesSettingsDialog
          api={api}
          hosts={hosts}
          project={project}
          orcaStatus={orcaStatus}
          antigravityBindings={antigravityBindings}
          antigravityThreads={antigravityThreads}
          features={features}
          onOrcaUpdated={(st) => props.onOrcaUpdated?.(st)}
          onAntigravityUpdated={(b, t) => props.onAntigravityStateUpdated?.(b, t)}
          onFeaturesUpdated={(next) => props.onFeaturesUpdated?.(next)}
          close={() => setShowSourcesDialog(false)}
        />
      )}
    </>
  );
}

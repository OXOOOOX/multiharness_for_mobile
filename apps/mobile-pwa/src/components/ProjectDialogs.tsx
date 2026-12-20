import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  MAX_ARTIFACTS_PER_MESSAGE,
  MAX_ARTIFACT_BYTES,
  type AntigravityBinding,
  type AntigravityThreadState,
  type HostInfo,
  type OrcaBinding,
  type OrcaHostCandidate,
  type OrcaProjectCandidate,
  type OrcaStatusResponse,
  type OrcaWorktreeCandidate,
  type PatchFileEntry,
  type PatchPreviewResponse,
  type PatchSelectionItem,
  type PatchTransferRecord,
  type ProjectDirectory,
  type ProjectGroup,
  type ProjectRequest,
  type ProjectResponse,
  type ProjectWorktree,
} from '@multiharness/protocol';
import {
  AlertTriangle,
  Check,
  FolderPlus,
  GitBranch,
  GitCompareArrows,
  GitFork,
  LoaderCircle,
  Minus,
  RefreshCw,
  Send,
  ShieldCheck,
  Sliders,
  Trash2,
  X,
} from 'lucide-react';
import { newRequestId, type MultiHarnessApi } from '../lib/api';
import { antigravitySurfaceLabel, here, leaf, type Checkout, type Project } from '../lib/projects';
import { errorMessage } from '../lib/useProjectIndex';

function Dialog({ title, children, close, busy, wide }: {
  title: string; children: ReactNode; close: () => void; busy: boolean; wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog className={'modal-sheet project-dialog' + (wide ? ' wide' : '')} ref={ref} aria-label={title}
      onCancel={e => { e.preventDefault(); if (!busy) close(); }}>
      <div className="card-header">
        <h2>{title}</h2>
        <button className="icon-button" aria-label="关闭" disabled={busy} onClick={close}><X size={18} /></button>
      </div>
      {children}
    </dialog>
  );
}

export function worktreeManagerLabel(manager?: ProjectWorktree['manager']): string {
  switch (manager) {
    case 'hub':
      return 'Hub';
    case 'orca':
      return 'Orca';
    case 'external':
    case 'unknown':
      return '外部';
    default:
      return '';
  }
}

export function isTreeWriteBlocked(tree?: ProjectWorktree): boolean {
  return Boolean(tree && (tree.manager === 'orca' || tree.externalBusy));
}

export function ProjectEditor({ api, project, hosts, close, saved }: {
  api: MultiHarnessApi; project?: Project; hosts: HostInfo[]; close: () => void;
  saved: (group?: ProjectGroup) => void;
}) {
  const devices = hosts.filter(h => h.mode !== 'hub-only');
  const [members, setMembers] = useState<ProjectDirectory[]>(project?.group?.members || project?.members ||
    [{ hostId: devices[0]?.hostId || '', cwd: '' }]);
  const [name, setName] = useState(project?.name || '');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [forget, setForget] = useState(false);
  const group = project?.group;
  const update = (index: number, next: ProjectDirectory) => setMembers(members.map((m, i) => i === index ? next : m));
  const submit = async () => {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      if (forget && group) {
        await api.editProjectGroup({ action: 'forget', id: group.id, revision: group.revision });
        saved();
        return;
      }
      const checked: ProjectDirectory[] = [];
      for (const member of members) {
        const device = devices.find(h => h.hostId === member.hostId);
        const cwd = member.cwd.trim();
        const info = device?.online ? await api.project({ ...member, cwd, action: 'inspect' }) : undefined;
        // Keep subdirectories as discovery scopes. A linked checkout itself is
        // anchored at its primary repo so removing it won't break the group.
        checked.push(here(member, info && cwd === info.cwd ? info.root : cwd));
      }
      const result = await api.editProjectGroup({
        action: 'save',
        name: name.trim() || leaf(checked[0].cwd),
        members: checked,
        id: group?.id,
        revision: group?.revision,
      });
      saved(result.saved);
    } catch (e) { setError(errorMessage(e)); }
    finally { setPending(false); }
  };
  return (
    <Dialog title={project ? '项目设置' : '添加项目'} close={close} busy={pending}>
      <form onSubmit={e => { e.preventDefault(); void submit(); }}>
        {forget ? <p>解除「{project?.name}」的目录关联？原有文件、分支和会话都会保留，自动发现的目录会单独列出。</p> :
          <fieldset disabled={pending}>
            <label className="field">项目名称
              <input autoFocus className="input" maxLength={100} placeholder={leaf(members[0].cwd) || '默认使用目录名'}
                value={name} onChange={e => setName(e.target.value)} />
            </label>
            <p className="muted">关联不同电脑或仓库上的目录。Git 目录会归入所属仓库，文件和分支仍由各设备独立管理。</p>
            {members.map((m, i) => <div className="project-member" key={i}>
              <select className="select" aria-label={'设备 ' + (i + 1)} value={m.hostId} onChange={e => {
                const h = devices.find(d => d.hostId === e.target.value);
                update(i, { hostId: e.target.value, cwd: h?.nativeCwd || '' });
              }}>
                {devices.map(h => <option value={h.hostId} key={h.hostId}>{h.name}{h.online ? '' : ' · 离线'}</option>)}
              </select>
              <input className="input" aria-label={'目录 ' + (i + 1)} required placeholder="项目绝对路径" value={m.cwd}
                onChange={e => update(i, here(m, e.target.value))} />
              {members.length > 1 && <button type="button" className="icon-button" aria-label={'移除目录 ' + (i + 1)}
                onClick={() => setMembers(members.filter((_, n) => n !== i))}><Minus size={16} /></button>}
            </div>)}
            <button type="button" className="session-link" disabled={members.length >= 32} onClick={() => {
              const next = devices.find(h => !members.some(m => m.hostId === h.hostId));
              setMembers([...members, { hostId: (next ?? devices[0]).hostId, cwd: next?.nativeCwd ?? '' }]);
            }}><FolderPlus size={16} />关联目录</button>
          </fieldset>}
        {error && <p className="error-banner" role="alert">{error}</p>}
        <div className="project-actions">
          {group && !forget && <button className="btn" type="button" disabled={pending}
            onClick={() => setForget(true)}>解除关联</button>}
          <button className="btn" type="button" disabled={pending} onClick={close}>取消</button>
          <button className={'btn ' + (forget ? 'danger' : 'primary')} type="submit" disabled={pending}>
            {pending ? '处理中…' : forget ? '确认解除' : '保存项目'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export type GitView = 'create' | 'switch' | 'diff' | 'remove';
const labels = { create: '新建工作区', switch: '切换分支', diff: '查看差异', remove: '移除工作区' };

export function BranchDialog({ api, checkout, host, initial, close, done }: {
  api: MultiHarnessApi; checkout: Checkout; host: string; initial: GitView; close: () => void;
  done: (info: ProjectResponse) => void;
}) {
  const repo = checkout.repo!;
  const tree = checkout.tree!;
  const treeProtected = isTreeWriteBlocked(tree);
  const [view, setView] = useState<GitView>(treeProtected && initial !== 'diff' ? 'diff' : initial);
  const free = repo.branches.filter(b => !b.remote && !b.worktreePath);
  const [branch, setBranch] = useState('');
  const [local, setLocal] = useState(free[0]?.name || '');
  const [base, setBase] = useState('HEAD');
  const [existing, setExisting] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<ProjectResponse>();
  const id = tree.branch || tree.commit.slice(0, 8);
  const request = async (input: Pick<ProjectRequest, 'action' | 'branch' | 'base' | 'existing' | 'worktreePath'>) => {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      const result = await api.project({ ...here(checkout), ...input });
      if (input.action === 'diff') setPreview(result);
      else done(result);
    } catch (e) { setError(errorMessage(e)); }
    finally { setPending(false); }
  };
  useEffect(() => {
    if (view === 'diff') void request({ action: 'diff', base });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, base]);

  const disabled = pending ||
    (view !== 'diff' && treeProtected) ||
    (view === 'switch' && (!local || tree.dirty)) ||
    (view === 'remove' && (!tree.managed || tree.dirty || tree.locked)) ||
    (view === 'create' && !(existing ? local : branch.trim()));

  const managerLabel = worktreeManagerLabel(tree.manager);

  const pick = <label className="field">可用本地分支
    <select className="select" value={local} onChange={e => setLocal(e.target.value)}>
      {!free.length && <option value="">暂无空闲分支</option>}
      {free.map(b => <option key={b.name} value={b.name}>{b.name} · {b.commit.slice(0, 7)}</option>)}
    </select>
  </label>;
  const baseline = <label className="field">{view === 'diff' ? '对比基准' : '基于'}
    <select className="select" value={base} onChange={e => { setPreview(undefined); setBase(e.target.value); }}>
      <option value="HEAD">HEAD · {id} 当前提交</option>
      {repo.branches.map(b => <option key={String(b.remote) + b.name} value={b.name}>{b.name} · {b.remote ? '远程跟踪' : '本地'} · {b.commit.slice(0, 7)}</option>)}
    </select>
  </label>;
  return (
    <Dialog title={view === 'diff' ? '工作区差异' : '分支管理'} close={close} busy={pending} wide={view === 'diff'}>
      <h3 className="row-gap">
        <GitBranch size={17} />{id} <span className="badge">{host}</span>
        {managerLabel && <span className={'badge ' + (tree.manager === 'orca' ? 'accent' : '')}>管理方: {managerLabel}</span>}
        {tree.dirty && <span className="badge warn">有改动</span>}
        {tree.externalBusy && <span className="badge danger">外部忙碌中</span>}
      </h3>
      <p className="muted mono git-path">{tree.path}</p>
      {treeProtected && (
        <p className="error-banner" role="note">
          {tree.manager === 'orca'
            ? '该工作树由 Orca 管理，禁止在平台切换分支、移除或原地修改，请仅查看差异或选择独立工作区。'
            : `外部进程正在占用该工作区${tree.busyReason ? `（${tree.busyReason}）` : ''}，已禁止冲突写操作。`}
        </p>
      )}
      <fieldset disabled={pending}>
        <div className="session-tabs git-tabs">
          {(['create', 'switch', 'diff', ...(tree.managed ? ['remove'] : [])] as GitView[]).map(mode => (
            <button
              key={mode}
              disabled={mode !== 'diff' && treeProtected}
              aria-pressed={mode === view}
              onClick={() => { setError(''); setView(mode); }}
            >
              {labels[mode]}
            </button>
          ))}
        </div>
        {view === 'create' && <>
          <label className="field">分支类型
            <select className="select" value={existing ? 'existing' : 'new'} onChange={e => setExisting(e.target.value === 'existing')}>
              <option value="new">创建新分支</option><option value="existing">已有本地分支</option>
            </select>
          </label>
          {existing ? pick : <>
            <label className="field">新分支名称<input className="input" placeholder="feature/search" autoFocus
              value={branch} onChange={e => setBranch(e.target.value)} /></label>
            {baseline}
          </>}
          <p className="muted">创建独立 Git 工作树，保留当前目录。未提交的修改会留在原工作区。</p>
        </>}
        {view === 'switch' && <>
          {pick}
          <p className={tree.dirty ? 'error-banner' : 'muted'}>{tree.dirty
            ? '当前工作区有未提交改动，请先处理，或新建独立工作区。'
            : '会切换此目录中的文件。之后在这个目录继续会话时，Agent 将使用新分支。'}</p>
        </>}
        {view === 'remove' && <p className={disabled && !pending ? 'error-banner' : 'muted'}>
          {tree.dirty || tree.locked ? '有改动或已锁定，无法移除。' :
            '将删除上方工作区目录，保留分支和会话历史。原会话继续执行前需要恢复该目录。'}
        </p>}
        {view === 'diff' && <>
          {baseline}
          <p className="muted">显示已跟踪文件相对{base === 'HEAD' ? '当前提交' : '共同祖先'}的改动，包含暂存区和工作区。</p>
          {preview?.truncated && <p className="badge warn">差异较大，仅显示前 192 KiB</p>}
          <pre className="project-diff">{pending ? '正在读取…' : preview?.diff
            ? preview.diff.split('\n').map((line, i) => <span key={i} className={
              line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : line.startsWith('@@') ? 'hunk' : ''
            }>{line || ' '}</span>) : '没有已跟踪文件的差异'}</pre>
        </>}
      </fieldset>
      {error && <p role="alert" className="error-banner">{error}</p>}
      <div className="project-actions">
        <button className="btn" disabled={pending} onClick={close}>{view === 'diff' ? '关闭' : '取消'}</button>
        {view === 'create' && <button className="btn primary" disabled={disabled}
          onClick={() => void request({ action: view, branch: existing ? local : branch.trim(), base, existing })}>
          <GitFork size={15} />{existing ? '创建工作区' : '创建分支和工作区'}</button>}
        {view === 'switch' && <button className="btn primary" disabled={disabled}
          onClick={() => void request({ action: view, branch: local })}><GitCompareArrows size={15} />确认切换</button>}
        {view === 'remove' && <button className="btn danger" disabled={disabled}
          onClick={() => void request({ action: view, worktreePath: checkout.cwd })}><Trash2 size={15} />确认移除</button>}
      </div>
    </Dialog>
  );
}

const patchKindLabels: Record<PatchFileEntry['kind'], string> = {
  commit: '提交差异',
  staged: '已暂存',
  unstaged: '未暂存',
  untracked: '未跟踪',
};

const transferStatusLabels: Record<PatchTransferRecord['status'], string> = {
  awaiting_approval: '待审批',
  denied: '已拒绝',
  applying: '应用中',
  applied: '已应用到独立工作树',
  conflict: '补丁冲突',
  drifted: '基线漂移',
  rejected: '已拒收',
  failed: '应用失败',
  cleaned: '已清理工作树',
};

export function PatchTransferDialog({
  api,
  sourceCheckout,
  hosts,
  projectCheckouts,
  transfers,
  onTransferUpdated,
  close,
}: {
  api: MultiHarnessApi;
  sourceCheckout: Checkout;
  hosts: HostInfo[];
  projectCheckouts: Checkout[];
  transfers: PatchTransferRecord[];
  onTransferUpdated: (record: PatchTransferRecord) => void;
  close: () => void;
}) {
  const candidates = useMemo(() => {
    const others = projectCheckouts.filter((c) => c.key !== sourceCheckout.key);
    return others.length > 0 ? others : projectCheckouts;
  }, [projectCheckouts, sourceCheckout.key]);

  const onlineDevices = hosts.filter((h) => h.mode !== 'hub-only');
  const defaultTarget = candidates[0] ?? sourceCheckout;
  const [targetHostId, setTargetHostId] = useState(defaultTarget.hostId);
  const [targetCwd, setTargetCwd] = useState(defaultTarget.cwd);
  const [includeUntrackedText, setIncludeUntrackedText] = useState('');
  const [preview, setPreview] = useState<PatchPreviewResponse | null>(null);
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set());
  const [selectedHunks, setSelectedHunks] = useState<Record<string, Set<string>>>({});
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [cleaningId, setCleaningId] = useState('');
  const [error, setError] = useState('');
  const [submittedRecord, setSubmittedRecord] = useState<PatchTransferRecord | null>(null);

  const loadPreview = async () => {
    if (!targetHostId || !targetCwd.trim() || loadingPreview) return;
    setLoadingPreview(true);
    setError('');
    try {
      const untracked = includeUntrackedText
        .split(/[,\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await api.previewPatchTransfer({
        sourceHostId: sourceCheckout.hostId,
        sourceCwd: sourceCheckout.cwd,
        targetHostId,
        targetCwd: targetCwd.trim(),
        includeUntracked: untracked.length ? untracked : undefined,
      });
      setPreview(res);
      const initialFiles = new Set<string>();
      const initialHunks: Record<string, Set<string>> = {};
      for (const f of res.files) {
        if (!f.blocked && f.selected) {
          initialFiles.add(f.path);
          if (f.hunks?.length) {
            initialHunks[f.path] = new Set(f.hunks.map((h) => h.hunkId));
          }
        }
      }
      setSelectedFiles(initialFiles);
      setSelectedHunks(initialHunks);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoadingPreview(false);
    }
  };

  useEffect(() => {
    void loadPreview();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceCheckout.hostId, sourceCheckout.cwd, targetHostId, targetCwd]);

  const toggleFile = (entry: PatchFileEntry) => {
    if (entry.blocked) return;
    setSelectedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(entry.path)) {
        next.delete(entry.path);
      } else {
        next.add(entry.path);
        if (entry.hunks?.length && !selectedHunks[entry.path]?.size) {
          setSelectedHunks((hPrev) => ({
            ...hPrev,
            [entry.path]: new Set(entry.hunks!.map((h) => h.hunkId)),
          }));
        }
      }
      return next;
    });
  };

  const toggleHunk = (filePath: string, hunkId: string) => {
    setSelectedHunks((prev) => {
      const current = new Set(prev[filePath] ?? []);
      if (current.has(hunkId)) current.delete(hunkId);
      else current.add(hunkId);
      setSelectedFiles((fPrev) => {
        const nextFiles = new Set(fPrev);
        if (current.size > 0) nextFiles.add(filePath);
        else nextFiles.delete(filePath);
        return nextFiles;
      });
      return { ...prev, [filePath]: current };
    });
  };

  const chosenEntries = (preview?.files ?? []).filter((f) => selectedFiles.has(f.path));
  const oversizedFiles = chosenEntries.filter((f) => f.sizeBytes > MAX_ARTIFACT_BYTES);
  const tooManyFiles = chosenEntries.length > MAX_ARTIFACTS_PER_MESSAGE;
  const canConfirm = Boolean(
    preview?.canApply &&
      chosenEntries.length > 0 &&
      !oversizedFiles.length &&
      !tooManyFiles &&
      !submitting,
  );

  const handleConfirm = async () => {
    if (!preview || !canConfirm) return;
    setSubmitting(true);
    setError('');
    try {
      const selected: PatchSelectionItem[] = chosenEntries.map((f) => {
        const hunks = selectedHunks[f.path];
        if (f.hunks?.length && hunks && hunks.size < f.hunks.length) {
          return { path: f.path, hunkIds: [...hunks] };
        }
        return { path: f.path };
      });
      const untracked = chosenEntries.filter((f) => f.kind === 'untracked').map((f) => f.path);
      const record = await api.requestPatchTransfer({
        requestId: newRequestId(),
        sourceHostId: preview.sourceHostId,
        sourceCwd: preview.sourceCwd,
        targetHostId: preview.targetHostId,
        targetCwd: preview.targetCwd,
        baseCommit: preview.baseCommit,
        sourceHead: preview.sourceHead,
        selected,
        includeUntracked: untracked.length ? untracked : undefined,
      });
      setSubmittedRecord(record);
      onTransferUpdated(record);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCleanup = async (transferId: string) => {
    if (cleaningId) return;
    setCleaningId(transferId);
    setError('');
    try {
      const updated = await api.cleanupPatchTransfer(transferId);
      onTransferUpdated(updated);
      if (submittedRecord?.transferId === updated.transferId) {
        setSubmittedRecord(updated);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setCleaningId('');
    }
  };

  const relatedTransfers = transfers.filter(
    (t) =>
      (t.sourceHostId === sourceCheckout.hostId && t.sourceCwd === sourceCheckout.cwd) ||
      (t.targetHostId === targetHostId && t.targetCwd === targetCwd),
  );

  return (
    <Dialog title="同步选定改动到执行机" close={close} busy={submitting || Boolean(cleaningId)} wide>
      <div className="grid-2" style={{ marginBottom: 12 }}>
        <div className="card" style={{ padding: 10 }}>
          <div className="muted">源工作区</div>
          <div style={{ fontWeight: 600 }}>
            {hosts.find((h) => h.hostId === sourceCheckout.hostId)?.name || sourceCheckout.hostId}
          </div>
          <div className="mono muted">{sourceCheckout.cwd}</div>
        </div>
        <div className="card" style={{ padding: 10 }}>
          <div className="field" style={{ marginBottom: 6 }}>
            <label>目标执行机</label>
            <select
              className="select"
              value={targetHostId}
              onChange={(e) => {
                const nextHost = e.target.value;
                setTargetHostId(nextHost);
                const match = projectCheckouts.find((c) => c.hostId === nextHost);
                if (match) setTargetCwd(match.cwd);
              }}
            >
              {onlineDevices.map((h) => (
                <option key={h.hostId} value={h.hostId}>
                  {h.name} ({h.hostId}){h.online ? '' : ' · 离线'}
                </option>
              ))}
            </select>
          </div>
          <div className="field" style={{ marginBottom: 0 }}>
            <label>目标项目目录</label>
            <input
              className="input mono"
              value={targetCwd}
              onChange={(e) => setTargetCwd(e.target.value)}
            />
          </div>
        </div>
      </div>

      <div className="row-gap" style={{ marginBottom: 10 }}>
        <input
          className="input mono"
          style={{ flex: 1 }}
          placeholder="可选：显式包含未跟踪文件相对路径（逗号分隔）"
          value={includeUntrackedText}
          onChange={(e) => setIncludeUntrackedText(e.target.value)}
        />
        <button className="btn" type="button" disabled={loadingPreview} onClick={() => void loadPreview()}>
          <RefreshCw size={14} className={loadingPreview ? 'spin' : ''} />
          <span>重新预览</span>
        </button>
      </div>

      {error && <p className="error-banner" role="alert">{error}</p>}

      {preview && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div className="row-gap muted" style={{ fontSize: 12 }}>
            <span>可验证基线: <code className="mono">{preview.baseCommit.slice(0, 8)}</code></span>
            <span>源 HEAD: <code className="mono">{preview.sourceHead.slice(0, 8)}</code></span>
            <span>目标 HEAD: <code className="mono">{preview.targetHead.slice(0, 8)}</code></span>
            {preview.excludedCount > 0 && <span className="badge warn">已过滤 {preview.excludedCount} 个敏感/忽略文件</span>}
            {preview.truncated && <span className="badge danger">存在截断内容，已禁止盲目应用</span>}
          </div>

          {preview.warnings.map((w, idx) => (
            <div key={idx} className="badge warn" style={{ padding: '6px 10px' }}>
              <AlertTriangle size={13} />{w}
            </div>
          ))}

          {(tooManyFiles || oversizedFiles.length > 0) && (
            <p className="error-banner" role="alert">
              超出轻量补丁交付限制（单文件 ≤ 1 MiB，单次 ≤ {MAX_ARTIFACTS_PER_MESSAGE} 个文件），请取消部分选择以缩小范围：
              {tooManyFiles && ` 当前已选 ${chosenEntries.length} 个文件。`}
              {oversizedFiles.length > 0 && ` 超限文件：${oversizedFiles.map((f) => f.path).join('、')}。`}
            </p>
          )}

          <div style={{ maxHeight: '34dvh', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
            {preview.files.length === 0 ? (
              <p className="muted">源工作区与目标基线之间没有可传输的改动。</p>
            ) : (
              preview.files.map((entry) => {
                const checked = selectedFiles.has(entry.path);
                const overLimit = entry.sizeBytes > MAX_ARTIFACT_BYTES;
                return (
                  <div key={`${entry.kind}:${entry.path}`} className="card" style={{ padding: '8px 12px' }}>
                    <div className="row-gap" style={{ justifyContent: 'space-between' }}>
                      <label className="row-gap" style={{ flex: 1, cursor: entry.blocked ? 'not-allowed' : 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={entry.blocked}
                          onChange={() => toggleFile(entry)}
                        />
                        <span className="mono" style={{ fontWeight: 600 }}>{entry.path}</span>
                        <span className="badge">{patchKindLabels[entry.kind]}</span>
                        <span className={'badge ' + (entry.change === 'deleted' ? 'danger' : entry.change === 'added' ? 'ok' : 'accent')}>
                          {entry.change}
                        </span>
                      </label>
                      <span className={'mono ' + (overLimit ? 'job-error' : 'muted')} style={{ fontSize: 12 }}>
                        {(entry.sizeBytes / 1024).toFixed(1)} KiB
                      </span>
                    </div>
                    {entry.blocked && (
                      <div className="muted" style={{ color: 'var(--danger)', fontSize: 12, marginTop: 4 }}>
                        已屏蔽：{entry.blockReason || '受限文件，禁止传输'}
                      </div>
                    )}
                    {!entry.blocked && entry.hunks && entry.hunks.length > 0 && (
                      <details style={{ marginTop: 6 }}>
                        <summary className="muted" style={{ fontSize: 12 }}>
                          片段选择 ({selectedHunks[entry.path]?.size ?? 0}/{entry.hunks.length})
                        </summary>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 }}>
                          {entry.hunks.map((hunk) => (
                            <label key={hunk.hunkId} style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                              <input
                                type="checkbox"
                                checked={selectedHunks[entry.path]?.has(hunk.hunkId) ?? false}
                                onChange={() => toggleHunk(entry.path, hunk.hunkId)}
                              />
                              <div style={{ flex: 1, minWidth: 0 }}>
                                <div className="mono muted">{hunk.header} (+{hunk.additions} / -{hunk.deletions})</div>
                                <pre className="code-block" style={{ maxHeight: 120, marginTop: 4 }}>{hunk.content}</pre>
                              </div>
                            </label>
                          ))}
                        </div>
                      </details>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {submittedRecord && (
        <div className="card" style={{ marginTop: 10, padding: 10, borderColor: 'var(--accent)' }}>
          <div className="row-gap" style={{ justifyContent: 'space-between' }}>
            <strong>已提交补丁传输请求 #{submittedRecord.transferId.slice(0, 8)}</strong>
            <span className="badge accent">{transferStatusLabels[submittedRecord.status]}</span>
          </div>
          <p className="muted" style={{ margin: '4px 0 0' }}>
            请在「审批中心」批准后在目标执行机新建独立 Git 工作树应用选定改动。原目录均保持不变。
          </p>
        </div>
      )}

      {relatedTransfers.length > 0 && (
        <details style={{ marginTop: 10 }}>
          <summary className="title-sm">最近补丁传输记录 ({relatedTransfers.length})</summary>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
            {relatedTransfers.map((t) => (
              <div key={t.transferId} className="card" style={{ padding: 10 }}>
                <div className="row-gap" style={{ justifyContent: 'space-between' }}>
                  <span className="mono">{t.transferId.slice(0, 10)} · {t.selectedPaths.length} 个文件</span>
                  <span className={'badge ' + (t.status === 'applied' ? 'ok' : t.status === 'failed' || t.status === 'conflict' || t.status === 'drifted' ? 'danger' : 'warn')}>
                    {transferStatusLabels[t.status]}
                  </span>
                </div>
                {t.worktreePath && (
                  <div className="mono muted" style={{ marginTop: 4 }}>
                    工作树: {t.worktreePath} {t.branchName ? `(${t.branchName})` : ''}
                  </div>
                )}
                {t.appliedFiles.length > 0 && (
                  <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                    已应用文件：{t.appliedFiles.join('、')}
                  </div>
                )}
                {t.error && <div className="job-error" style={{ fontSize: 12, marginTop: 4 }}>{t.error}</div>}
                {t.worktreePath && t.status !== 'cleaned' && (
                  <div className="row-gap" style={{ marginTop: 6 }}>
                    <button
                      className="btn"
                      type="button"
                      disabled={Boolean(cleaningId)}
                      onClick={() => void handleCleanup(t.transferId)}
                    >
                      <Trash2 size={13} />
                      <span>{cleaningId === t.transferId ? '清理中…' : '清理工作树'}</span>
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </details>
      )}

      <div className="project-actions">
        <button className="btn" type="button" disabled={submitting} onClick={close}>取消</button>
        <button className="btn primary" type="button" disabled={!canConfirm} onClick={() => void handleConfirm()}>
          {submitting ? <LoaderCircle size={14} className="spin" /> : <Send size={14} />}
          <span>确认并提交审批 ({chosenEntries.length}/{MAX_ARTIFACTS_PER_MESSAGE})</span>
        </button>
      </div>
    </Dialog>
  );
}

const featureSwitchMeta: Array<{ key: string; label: string; desc: string }> = [
  { key: 'nativeObserve', label: '原生会话只读监看', desc: '按订阅推送原端对话事件与状态，关闭后立即回收订阅。' },
  { key: 'orcaReadOnly', label: 'Orca 只读接入', desc: '仅读取已绑定项目的 Orca 工作树与 Agent 状态白名单。' },
  { key: 'orcaPlugin', label: 'Orca 右栏插件通道', desc: '允许本机受限 Worker 访问单工作区摘要，关闭后吊销 Worker 凭据。' },
  { key: 'orcaDrafts', label: 'Orca 草稿跳转', desc: '允许从 Orca 插件生成只传 ID 的草稿引用（不直接发送）。' },
  { key: 'orcaDirectSend', label: 'Orca 直发准入（实验性）', desc: '默认关闭，仅在三项安全证明全部通过时允许测试。' },
  { key: 'desktopUserSession', label: 'Web 会话强制认证', desc: '为桌面控制面板启用配对/Cookie 会话与 Origin 校验。' },
];

export function SourcesSettingsDialog({
  api,
  hosts,
  project,
  orcaStatus,
  antigravityBindings,
  antigravityThreads,
  features,
  onOrcaUpdated,
  onAntigravityUpdated,
  onFeaturesUpdated,
  close,
}: {
  api: MultiHarnessApi;
  hosts: HostInfo[];
  project?: Project;
  orcaStatus: OrcaStatusResponse | null;
  antigravityBindings: AntigravityBinding[];
  antigravityThreads: AntigravityThreadState[];
  features: Record<string, boolean>;
  onOrcaUpdated: (status: OrcaStatusResponse) => void;
  onAntigravityUpdated: (bindings: AntigravityBinding[], threads: AntigravityThreadState[]) => void;
  onFeaturesUpdated: (next: Record<string, boolean>) => void;
  close: () => void;
}) {
  const [tab, setTab] = useState<'orca' | 'antigravity' | 'features'>('orca');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');

  // Orca candidates state
  const [orcaHosts, setOrcaHosts] = useState<OrcaHostCandidate[]>([]);
  const [orcaProjects, setOrcaProjects] = useState<OrcaProjectCandidate[]>([]);
  const [orcaWorktrees, setOrcaWorktrees] = useState<OrcaWorktreeCandidate[]>([]);
  const [selectedOrcaHost, setSelectedOrcaHost] = useState('');
  const [selectedOrcaWorkspace, setSelectedOrcaWorkspace] = useState('');
  const [selectedMhHost, setSelectedMhHost] = useState(project?.members[0]?.hostId ?? hosts[0]?.hostId ?? '');
  const [selectedMhCwd, setSelectedMhCwd] = useState(project?.members[0]?.cwd ?? hosts[0]?.nativeCwd ?? '');

  // Antigravity new binding state
  const [agHostId, setAgHostId] = useState(project?.members[0]?.hostId ?? hosts[0]?.hostId ?? '');
  const [agAccountScope, setAgAccountScope] = useState('default');
  const [agCwd, setAgCwd] = useState(project?.members[0]?.cwd ?? hosts[0]?.nativeCwd ?? '');
  const [agTranscriptRoot, setAgTranscriptRoot] = useState('');
  const [agThreadBindingId, setAgThreadBindingId] = useState('');
  const [agThreadId, setAgThreadId] = useState('');

  useEffect(() => {
    if (tab !== 'orca') return;
    api
      .getOrcaCandidates()
      .then((res) => {
        setOrcaHosts(res.hosts ?? []);
        setOrcaProjects(res.projects ?? []);
        setOrcaWorktrees(res.worktrees ?? []);
        if (!selectedOrcaHost && res.hosts?.[0]) setSelectedOrcaHost(res.hosts[0].orcaHostId);
        if (!selectedOrcaWorkspace && res.projects?.[0]) setSelectedOrcaWorkspace(res.projects[0].orcaProjectId);
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  const bindOrca = async () => {
    if (!orcaStatus || busy) return;
    setBusy(true);
    setError('');
    setNote('');
    try {
      const wt = orcaWorktrees.find((w) => w.projectId === selectedOrcaWorkspace && w.orcaHostId === selectedOrcaHost);
      const res = await api.editOrcaBinding({
        action: 'bind',
        connectionId: orcaStatus.connection.connectionId,
        orcaHostId: selectedOrcaHost || orcaStatus.connection.hostScope,
        mhHostId: selectedMhHost,
        groupId: project?.group?.id,
        orcaWorkspaceId: selectedOrcaWorkspace || undefined,
        instanceId: wt?.instanceId,
        realCwd: selectedMhCwd.trim(),
      });
      if (res.status) onOrcaUpdated(res.status);
      else onOrcaUpdated(await api.getOrcaStatus());
      setNote('已添加 Orca 只读项目绑定。');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const unbindOrca = async (binding: OrcaBinding) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await api.editOrcaBinding({
        action: 'unbind',
        bindingId: binding.bindingId,
        expectedVersion: binding.bindingVersion,
      });
      if (res.status) onOrcaUpdated(res.status);
      else onOrcaUpdated(await api.getOrcaStatus());
      setNote('已解除 Orca 绑定，旧观察记录不再展示。');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const editAg = async (req: Parameters<MultiHarnessApi['editAntigravityBinding']>[0], successMsg: string) => {
    if (busy) return;
    setBusy(true);
    setError('');
    setNote('');
    try {
      const res = await api.editAntigravityBinding(req);
      const latest = await api.getAntigravityBindings().catch(() => null);
      onAntigravityUpdated(
        latest?.bindings ?? res.bindings ?? antigravityBindings,
        latest?.threads ?? res.threads ?? antigravityThreads,
      );
      setNote(successMsg);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleFeature = async (key: string, nextVal: boolean) => {
    if (busy) return;
    setBusy(true);
    setError('');
    setNote('');
    try {
      const updated = await api.setFeatures({ [key]: nextVal });
      onFeaturesUpdated(updated);
      setNote(`已${nextVal ? '开启' : '关闭'}「${featureSwitchMeta.find((f) => f.key === key)?.label ?? key}」。`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog title="外部来源与功能开关" close={close} busy={busy} wide>
      <div className="session-tabs" style={{ marginBottom: 14 }}>
        <button type="button" aria-pressed={tab === 'orca'} onClick={() => setTab('orca')}>Orca 只读绑定</button>
        <button type="button" aria-pressed={tab === 'antigravity'} onClick={() => setTab('antigravity')}>Antigravity 授权</button>
        <button type="button" aria-pressed={tab === 'features'} onClick={() => setTab('features')}>
          <Sliders size={14} style={{ verticalAlign: -2, marginRight: 4 }} />功能开关
        </button>
      </div>

      {error && <p className="error-banner" role="alert">{error}</p>}
      {note && <p className="badge ok" style={{ marginBottom: 10 }}>{note}</p>}

      {tab === 'orca' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="card" style={{ padding: 12 }}>
            <div className="row-gap" style={{ justifyContent: 'space-between' }}>
              <strong>Orca 连接状态</strong>
              <span className={'badge ' + (orcaStatus?.enabled && orcaStatus.connection.status === 'ready' ? 'ok' : 'neutral')}>
                {!orcaStatus ? '未加载' : !orcaStatus.enabled ? '未启用' : orcaStatus.connection.status}
                {orcaStatus?.connection.version ? ` · v${orcaStatus.connection.version}` : ''}
              </span>
            </div>
            {orcaStatus?.connection.lastError && (
              <p className="job-error" style={{ marginTop: 6 }}>{orcaStatus.connection.lastError}</p>
            )}
            {orcaStatus?.directSendGate && (
              <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
                直发准入：{orcaStatus.directSendGate.admitted && orcaStatus.directSendGate.enabled ? '已准入开启' : '保持关闭（仅只读观察与定位）'}
              </div>
            )}
          </div>

          <div className="card" style={{ padding: 12 }}>
            <div className="title-sm" style={{ marginBottom: 8 }}>已确认的 Orca 项目绑定 ({orcaStatus?.bindings.length ?? 0})</div>
            {!orcaStatus?.bindings.length ? (
              <p className="muted">暂无绑定。Orca 关闭或未绑定时不影响本地和远程会话主链路。</p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {orcaStatus.bindings.map((b) => (
                  <div key={b.bindingId} className="row-gap" style={{ justifyContent: 'space-between', padding: 8, background: 'var(--bg-elev)', borderRadius: 8 }}>
                    <div>
                      <div className="mono" style={{ fontSize: 12 }}>{b.mhHostId} · {b.realCwd}</div>
                      <div className="muted" style={{ fontSize: 12 }}>
                        Orca: {b.orcaHostId} {b.orcaWorkspaceId ? `· ${b.orcaWorkspaceId}` : ''} · {b.status}
                      </div>
                    </div>
                    <button className="btn danger" type="button" disabled={busy} onClick={() => void unbindOrca(b)}>
                      解除绑定
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="card" style={{ padding: 12 }}>
            <div className="title-sm" style={{ marginBottom: 8 }}>新增 Orca 只读绑定</div>
            <div className="grid-2">
              <label className="field">Orca 主机
                <select className="select" value={selectedOrcaHost} onChange={(e) => setSelectedOrcaHost(e.target.value)}>
                  {!orcaHosts.length && <option value="">无候选主机</option>}
                  {orcaHosts.map((h) => <option key={h.orcaHostId} value={h.orcaHostId}>{h.label} ({h.kind})</option>)}
                </select>
              </label>
              <label className="field">Orca 项目
                <select className="select" value={selectedOrcaWorkspace} onChange={(e) => setSelectedOrcaWorkspace(e.target.value)}>
                  {!orcaProjects.length && <option value="">手动绑定目录</option>}
                  {orcaProjects.map((p) => <option key={p.orcaProjectId} value={p.orcaProjectId}>{p.name}</option>)}
                </select>
              </label>
              <label className="field">MultiHarness 设备
                <select className="select" value={selectedMhHost} onChange={(e) => setSelectedMhHost(e.target.value)}>
                  {hosts.filter((h) => h.mode !== 'hub-only').map((h) => (
                    <option key={h.hostId} value={h.hostId}>{h.name} ({h.hostId})</option>
                  ))}
                </select>
              </label>
              <label className="field">真实工作目录
                <input className="input mono" value={selectedMhCwd} onChange={(e) => setSelectedMhCwd(e.target.value)} />
              </label>
            </div>
            <button className="btn primary" type="button" disabled={busy || !orcaStatus?.enabled || !selectedMhCwd.trim()} onClick={() => void bindOrca()}>
              确认绑定（只读）
            </button>
          </div>
        </div>
      )}

      {tab === 'antigravity' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <p className="muted" style={{ margin: 0 }}>
            Antigravity 仅对显式授权的项目和线程生效，区分 Desktop / IDE / CLI 来源，绝不自动扫描全盘或把 CLI 导入副本混为原线程。
          </p>
          <div className="card" style={{ padding: 12 }}>
            <div className="title-sm" style={{ marginBottom: 8 }}>单项目 Hook 绑定 ({antigravityBindings.length})</div>
            {antigravityBindings.map((b) => (
              <div key={b.bindingId} className="row-gap" style={{ justifyContent: 'space-between', padding: 8, background: 'var(--bg-elev)', borderRadius: 8, marginBottom: 6 }}>
                <div>
                  <div className="mono" style={{ fontSize: 12 }}>{b.hostId} · {b.workspaceCwd}</div>
                  <div className="muted" style={{ fontSize: 12 }}>
                    账号域: {b.accountScope} · 已授权线程: {b.authorizedThreadIds.length} · {b.enabled ? '已启用' : '已停用'}
                  </div>
                </div>
                <div className="row-gap">
                  <button className="btn" type="button" disabled={busy}
                    onClick={() => void editAg({ action: b.enabled ? 'disable' : 'enable', bindingId: b.bindingId, expectedVersion: b.bindingVersion }, b.enabled ? '已停用项目 Hook 绑定' : '已启用项目 Hook 绑定')}>
                    {b.enabled ? '停用' : '启用'}
                  </button>
                  <button className="btn danger" type="button" disabled={busy}
                    onClick={() => void editAg({ action: 'unbind', bindingId: b.bindingId, expectedVersion: b.bindingVersion }, '已移除绑定')}>
                    移除
                  </button>
                </div>
              </div>
            ))}
            <div className="grid-2" style={{ marginTop: 8 }}>
              <label className="field">设备
                <select className="select" value={agHostId} onChange={(e) => setAgHostId(e.target.value)}>
                  {hosts.filter((h) => h.mode !== 'hub-only').map((h) => (
                    <option key={h.hostId} value={h.hostId}>{h.name}</option>
                  ))}
                </select>
              </label>
              <label className="field">账号范围 (accountScope)
                <input className="input mono" value={agAccountScope} onChange={(e) => setAgAccountScope(e.target.value)} />
              </label>
              <label className="field">授权工作区目录
                <input className="input mono" value={agCwd} onChange={(e) => setAgCwd(e.target.value)} />
              </label>
              <label className="field">允许的 Transcript 根目录
                <input className="input mono" placeholder="/Users/<you>/.gemini/antigravity/brain" value={agTranscriptRoot} onChange={(e) => setAgTranscriptRoot(e.target.value)} />
              </label>
            </div>
            <button
              className="btn primary"
              type="button"
              disabled={busy || !agCwd.trim()}
              onClick={() =>
                void editAg(
                  {
                    action: 'bind',
                    hostId: agHostId,
                    accountScope: agAccountScope.trim() || 'default',
                    workspaceCwd: agCwd.trim(),
                    allowedTranscriptRoot: agTranscriptRoot.trim() || agCwd.trim(),
                  },
                  '已添加 Antigravity 单项目授权绑定',
                )
              }
            >
              添加单项目授权
            </button>
          </div>

          {antigravityBindings.some((b) => b.enabled) && (() => {
            const enabledBindings = antigravityBindings.filter((b) => b.enabled);
            const selectedBindingId = enabledBindings.some((b) => b.bindingId === agThreadBindingId)
              ? agThreadBindingId
              : enabledBindings[0].bindingId;
            return (
              <div className="card" style={{ padding: 12 }}>
                <div className="title-sm" style={{ marginBottom: 8 }}>按会话 ID 授权只读（已有 Desktop 会话无需等待 Hook）</div>
                <div className="grid-2">
                  <label className="field">所属项目绑定
                    <select className="select mono" value={selectedBindingId} onChange={(e) => setAgThreadBindingId(e.target.value)}>
                      {enabledBindings.map((b) => (
                        <option key={b.bindingId} value={b.bindingId}>{b.hostId} · {b.workspaceCwd}</option>
                      ))}
                    </select>
                  </label>
                  <label className="field">Desktop 会话 ID
                    <input className="input mono" placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" value={agThreadId} onChange={(e) => setAgThreadId(e.target.value)} />
                  </label>
                </div>
                <button
                  className="btn primary"
                  type="button"
                  disabled={busy || !agThreadId.trim()}
                  onClick={async () => {
                    const tid = agThreadId.trim();
                    if (!tid) return;
                    await editAg(
                      { action: 'authorize_thread', bindingId: selectedBindingId, conversationId: tid },
                      '已授权只读读取该 Antigravity Desktop 会话',
                    );
                    setAgThreadId('');
                  }}
                >
                  <ShieldCheck size={14} />
                  授权此会话
                </button>
              </div>
            );
          })()}

          <div className="card" style={{ padding: 12 }}>
            <div className="title-sm" style={{ marginBottom: 8 }}>已接收或已授权的线程 ({antigravityThreads.length})</div>
            {!antigravityThreads.length ? (
              <p className="muted">尚未收到 Antigravity Hook 事件。</p>
            ) : (
              antigravityThreads.map((t) => (
                <div key={`${t.bindingId}:${t.surface}:${t.conversationId}`} className="row-gap" style={{ justifyContent: 'space-between', padding: 8, background: 'var(--bg-elev)', borderRadius: 8, marginBottom: 6 }}>
                  <div>
                    <div className="row-gap">
                      <strong>{t.title || t.conversationId}</strong>
                      <span className="badge accent">{antigravitySurfaceLabel(t.surface)}</span>
                      {t.isImportCopy && <span className="badge warn">导入副本</span>}
                    </div>
                    <div className="mono muted" style={{ fontSize: 11 }}>{t.conversationId} · {t.accountScope}</div>
                  </div>
                  <button
                    className={'btn ' + (t.authorizedRead ? 'danger' : 'primary')}
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void editAg(
                        {
                          action: t.authorizedRead ? 'revoke_thread' : 'authorize_thread',
                          bindingId: t.bindingId,
                          conversationId: t.conversationId,
                        },
                        t.authorizedRead ? '已撤销线程读取权限' : '已授权只读读取该线程',
                      )
                    }
                  >
                    <ShieldCheck size={14} />
                    {t.authorizedRead ? '撤销读取' : '授权读取'}
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {tab === 'features' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <p className="muted" style={{ margin: 0 }}>
            可随时安全开关各项能力。关闭功能会回收观察订阅与 Worker 凭据，不会删除任何原生会话、项目文件或历史回执。
          </p>
          {featureSwitchMeta.map((item) => {
            const enabled = Boolean(features[item.key]);
            return (
              <div key={item.key} className="card" style={{ padding: 12 }}>
                <div className="row-gap" style={{ justifyContent: 'space-between' }}>
                  <div>
                    <strong>{item.label}</strong>
                    <div className="muted" style={{ fontSize: 12 }}>{item.desc}</div>
                  </div>
                  <button
                    type="button"
                    className={'btn ' + (enabled ? 'ok' : '')}
                    disabled={busy}
                    onClick={() => void toggleFeature(item.key, !enabled)}
                  >
                    {enabled ? <Check size={14} /> : null}
                    {enabled ? '已开启（点击关闭）' : '已关闭（点击开启）'}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="project-actions">
        <button className="btn" type="button" disabled={busy} onClick={close}>关闭</button>
      </div>
    </Dialog>
  );
}

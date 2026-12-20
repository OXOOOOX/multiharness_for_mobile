import { useEffect, useState } from 'react';
import type {
  HostInfo,
  ProjectAccessMode,
  ProjectDirectory,
  ProjectGroup,
} from '@multiharness/protocol';
import {
  AlertCircle,
  CheckCircle2,
  FolderGit2,
  FolderPlus,
  LoaderCircle,
  Minus,
  Pencil,
  Plus,
  Shield,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import type { MultiHarnessApi } from '../lib/api';

export const accessModeLabels: Record<ProjectAccessMode, string> = {
  readonly: '只读',
  approval_required: '改文件需审批',
  workspace_write: '工作区内可写',
  native_default: '沿用原端权限',
};

export const accessModeShort: Record<ProjectAccessMode, string> = {
  readonly: '只读',
  approval_required: '需审批',
  workspace_write: '可写',
  native_default: '原端',
};

interface WorkspaceManagerModalProps {
  api: MultiHarnessApi;
  hosts: HostInfo[];
  groups: ProjectGroup[];
  initialEditGroupId?: string | null;
  startInCreate?: boolean;
  onGroupsUpdated: (groups: ProjectGroup[]) => void;
  onClose: () => void;
}

interface InspectState {
  status: 'loading' | 'ok' | 'error';
  message: string;
}

interface EditableMember {
  hostId: string;
  cwd: string;
  focusText: string;
  excludeText: string;
  accessMode: ProjectAccessMode | '';
}

function leafName(cwd: string): string {
  const cleaned = cwd.trim().replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/);
  return parts.at(-1) || cleaned;
}

function inspectKey(hostId: string, cwd: string): string {
  return `${hostId}::${cwd.trim()}`;
}

function parsePathList(raw: string): string[] | undefined {
  const items = raw
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length ? items : undefined;
}

export function WorkspaceManagerModal({
  api,
  hosts,
  groups,
  initialEditGroupId = null,
  startInCreate = false,
  onGroupsUpdated,
  onClose,
}: WorkspaceManagerModalProps) {
  const devices = hosts.filter((h) => h.mode !== 'hub-only');
  const [editing, setEditing] = useState<ProjectGroup | 'new' | null>(null);
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [isDefault, setIsDefault] = useState(false);
  const [accessMode, setAccessMode] = useState<ProjectAccessMode>('approval_required');
  const [members, setMembers] = useState<EditableMember[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [inspectResults, setInspectResults] = useState<Record<string, InspectState>>({});

  const startCreate = () => {
    const first = devices.find((h) => h.online) ?? devices[0];
    setEditing('new');
    setName('');
    setNote('');
    setIsDefault(groups.length === 0);
    setAccessMode('approval_required');
    setMembers([
      {
        hostId: first?.hostId ?? '',
        cwd: first?.nativeCwd ?? '',
        focusText: '',
        excludeText: '',
        accessMode: '',
      },
    ]);
    setError('');
    setConfirmDeleteId(null);
  };

  const startEdit = (group: ProjectGroup) => {
    setEditing(group);
    setName(group.name);
    setNote(group.note ?? '');
    setIsDefault(Boolean(group.isDefault));
    setAccessMode(group.accessMode ?? 'approval_required');
    setMembers(
      group.members.map((m) => ({
        hostId: m.hostId,
        cwd: m.cwd,
        focusText: m.focusPaths?.join(', ') ?? '',
        excludeText: m.excludePaths?.join(', ') ?? '',
        accessMode: m.accessMode ?? '',
      })),
    );
    setError('');
    setConfirmDeleteId(null);
  };

  useEffect(() => {
    if (startInCreate) {
      startCreate();
      return;
    }
    if (initialEditGroupId) {
      const target = groups.find((g) => g.id === initialEditGroupId);
      if (target) startEdit(target);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialEditGroupId, startInCreate]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose, saving]);

  const runInspect = async (hostId: string, cwd: string) => {
    const trimmed = cwd.trim();
    if (!hostId || !trimmed) return;
    const key = inspectKey(hostId, trimmed);
    setInspectResults((prev) => ({ ...prev, [key]: { status: 'loading', message: '检测中…' } }));
    try {
      const info = await api.project({ hostId, cwd: trimmed, action: 'inspect' });
      const msg = info.git
        ? `Git${info.branch ? ' · ' + info.branch : ''}`
        : '目录可用（非 Git）';
      setInspectResults((prev) => ({ ...prev, [key]: { status: 'ok', message: msg } }));
    } catch (err) {
      setInspectResults((prev) => ({
        ...prev,
        [key]: { status: 'error', message: err instanceof Error ? err.message : String(err) },
      }));
    }
  };

  const handleSave = async () => {
    if (saving) return;
    const cleanedMembers: ProjectDirectory[] = members.map((m) => {
      const focusPaths = parsePathList(m.focusText);
      const excludePaths = parsePathList(m.excludeText);
      return {
        hostId: m.hostId,
        cwd: m.cwd.trim(),
        ...(focusPaths ? { focusPaths } : {}),
        ...(excludePaths ? { excludePaths } : {}),
        ...(m.accessMode ? { accessMode: m.accessMode } : {}),
      };
    });
    if (cleanedMembers.some((m) => !m.hostId || !m.cwd)) {
      setError('请为每条绑定记录选择设备并填写绝对路径。');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const isEdit = editing && editing !== 'new';
      const result = await api.editProjectGroup({
        action: 'save',
        id: isEdit ? editing.id : undefined,
        revision: isEdit ? editing.revision : undefined,
        name: name.trim() || leafName(cleanedMembers[0].cwd),
        members: cleanedMembers,
        isDefault,
        note: note.trim(),
        accessMode,
      });
      onGroupsUpdated(result.groups);
      setEditing(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleDefault = async (group: ProjectGroup) => {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      const result = await api.editProjectGroup({
        action: 'save',
        id: group.id,
        revision: group.revision,
        name: group.name,
        members: group.members,
        isDefault: !group.isDefault,
        note: group.note ?? '',
        accessMode: group.accessMode,
      });
      onGroupsUpdated(result.groups);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (group: ProjectGroup) => {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      const result = await api.editProjectGroup({
        action: 'forget',
        id: group.id,
        revision: group.revision,
      });
      onGroupsUpdated(result.groups);
      setConfirmDeleteId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const hostOf = (hostId: string) => hosts.find((h) => h.hostId === hostId);

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div className="modal-sheet modal-wide workspace-modal" role="dialog" aria-label="项目管理与工作目录">
        <div className="ws-modal-head">
          <div>
            <h2 className="ws-modal-title">
              <FolderGit2 size={19} aria-hidden="true" />
              项目管理与工作目录
            </h2>
            <p className="muted ws-modal-sub">
              以项目为单位绑定多端工作目录、文件权限与检索范围，派发 CLI 时自动匹配对应目录并约束搜索范围。
            </p>
          </div>
          <button type="button" className="icon-button" aria-label="关闭项目管理" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        {error && <p className="error-banner" role="alert">{error}</p>}

        {editing ? (
          <form
            className="ws-form"
            onSubmit={(e) => {
              e.preventDefault();
              void handleSave();
            }}
          >
            <div className="grid-2">
              <label className="field">
                项目名称
                <input
                  className="input"
                  autoFocus
                  maxLength={100}
                  placeholder={leafName(members[0]?.cwd || '') || '例如：Sobosuba'}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  disabled={saving}
                />
              </label>
              <label className="field">
                默认文件权限
                <select
                  className="select"
                  aria-label="项目默认文件权限"
                  value={accessMode}
                  disabled={saving}
                  onChange={(e) => setAccessMode(e.target.value as ProjectAccessMode)}
                >
                  <option value="approval_required">改文件需审批（默认）</option>
                  <option value="readonly">只读（纯只读命令自动放行）</option>
                  <option value="workspace_write">工作区内可写</option>
                  <option value="native_default">沿用原端权限（信任项目）</option>
                </select>
              </label>
              <label className="field" style={{ gridColumn: '1 / -1' }}>
                备注（可选，供助理理解项目用途）
                <input
                  className="input"
                  maxLength={240}
                  placeholder="例如：主仓库，Windows 端用于 GPU 训练"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  disabled={saving}
                />
              </label>
            </div>

            <label className="ws-default-check">
              <input
                type="checkbox"
                checked={isDefault}
                disabled={saving}
                onChange={(e) => setIsDefault(e.target.checked)}
              />
              <span>设为默认项目（APP可见模式下未指定项目时自动优先使用）</span>
            </label>

            <div className="ws-members-editor">
              <div className="ws-members-head">
                <strong>绑定各设备工作目录、检索范围与权限</strong>
                <button
                  type="button"
                  className="btn ws-small-btn"
                  disabled={saving || members.length >= 32 || !devices.length}
                  onClick={() => {
                    const next = devices.find((h) => !members.some((m) => m.hostId === h.hostId)) ?? devices[0];
                    setMembers([
                      ...members,
                      {
                        hostId: next.hostId,
                        cwd: next.nativeCwd ?? '',
                        focusText: '',
                        excludeText: '',
                        accessMode: '',
                      },
                    ]);
                  }}
                >
                  <FolderPlus size={14} />
                  绑定另一台设备目录
                </button>
              </div>

              {members.map((m, i) => {
                const host = hostOf(m.hostId);
                const state = inspectResults[inspectKey(m.hostId, m.cwd)];
                const placeholder = host?.platform === 'win32'
                  ? 'C:\\Users\\name\\project'
                  : '/path/to/project';
                return (
                  <div key={i} className="ws-member-edit-row">
                    <div className="ws-member-edit-grid">
                      <select
                        className="select"
                        aria-label={`工作目录设备 ${i + 1}`}
                        value={m.hostId}
                        disabled={saving}
                        onChange={(e) => {
                          const h = devices.find((d) => d.hostId === e.target.value);
                          setMembers((prev) =>
                            prev.map((x, idx) =>
                              idx === i ? { ...x, hostId: e.target.value, cwd: h?.nativeCwd ?? '' } : x,
                            ),
                          );
                        }}
                      >
                        {devices.map((h) => (
                          <option key={h.hostId} value={h.hostId}>
                            {h.name}{h.online ? '' : ' · 离线'}
                          </option>
                        ))}
                      </select>
                      <input
                        className="input mono"
                        aria-label={`工作目录路径 ${i + 1}`}
                        required
                        placeholder={placeholder}
                        value={m.cwd}
                        disabled={saving}
                        onChange={(e) =>
                          setMembers((prev) =>
                            prev.map((x, idx) => (idx === i ? { ...x, cwd: e.target.value } : x)),
                          )
                        }
                      />
                      <button
                        type="button"
                        className="btn ws-small-btn"
                        disabled={saving || !host?.online || !m.cwd.trim()}
                        title={host?.online ? '检测目录是否存在与 Git 分支' : '设备离线，保存后上线可检测'}
                        onClick={() => void runInspect(m.hostId, m.cwd)}
                      >
                        {state?.status === 'loading' ? <LoaderCircle className="spin" size={14} /> : '检测'}
                      </button>
                      {members.length > 1 && (
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`移除工作目录 ${i + 1}`}
                          disabled={saving}
                          onClick={() => setMembers((prev) => prev.filter((_, idx) => idx !== i))}
                        >
                          <Minus size={16} />
                        </button>
                      )}
                    </div>

                    <div className="ws-member-scope-grid">
                      <label className="field ws-scope-field">
                        <span>优先搜索范围（相对路径，逗号分隔）</span>
                        <input
                          className="input mono"
                          aria-label={`优先搜索范围 ${i + 1}`}
                          placeholder="例如：src, packages/daemon, docs"
                          value={m.focusText}
                          disabled={saving}
                          onChange={(e) =>
                            setMembers((prev) =>
                              prev.map((x, idx) => (idx === i ? { ...x, focusText: e.target.value } : x)),
                            )
                          }
                        />
                      </label>
                      <label className="field ws-scope-field">
                        <span>排除遍历检索路径（不影响调用 .venv 等运行时）</span>
                        <input
                          className="input mono"
                          aria-label={`排除路径 ${i + 1}`}
                          placeholder="例如：dist, node_modules, .env"
                          value={m.excludeText}
                          disabled={saving}
                          onChange={(e) =>
                            setMembers((prev) =>
                              prev.map((x, idx) => (idx === i ? { ...x, excludeText: e.target.value } : x)),
                            )
                          }
                        />
                      </label>
                      <label className="field ws-scope-field">
                        <span>该设备权限覆盖</span>
                        <select
                          className="select"
                          aria-label={`设备权限覆盖 ${i + 1}`}
                          value={m.accessMode}
                          disabled={saving}
                          onChange={(e) =>
                            setMembers((prev) =>
                              prev.map((x, idx) =>
                                idx === i
                                  ? { ...x, accessMode: e.target.value as ProjectAccessMode | '' }
                                  : x,
                              ),
                            )
                          }
                        >
                          <option value="">继承项目（{accessModeShort[accessMode]}）</option>
                          <option value="readonly">只读</option>
                          <option value="approval_required">改文件需审批</option>
                          <option value="workspace_write">工作区内可写</option>
                          <option value="native_default">沿用原端权限</option>
                        </select>
                      </label>
                    </div>

                    {state && state.status !== 'loading' && (
                      <div className={'ws-inspect-msg ' + state.status}>
                        {state.status === 'ok' ? <CheckCircle2 size={13} /> : <AlertCircle size={13} />}
                        <span>{state.message}</span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="project-actions">
              <button
                type="button"
                className="btn"
                disabled={saving}
                onClick={() => {
                  setEditing(null);
                  setError('');
                }}
              >
                返回列表
              </button>
              <button type="submit" className="btn primary" disabled={saving}>
                {saving ? '保存中…' : '保存项目'}
              </button>
            </div>
          </form>
        ) : (
          <div className="ws-list-body">
            <div className="ws-list-toolbar">
              <span className="muted" style={{ fontSize: 13 }}>
                已登记 {groups.length} 个项目
              </span>
              <button
                type="button"
                className="btn primary ws-small-btn"
                disabled={!devices.length}
                onClick={startCreate}
              >
                <Plus size={14} />
                新建项目
              </button>
            </div>

            {groups.length === 0 ? (
              <div className="ws-empty">
                <FolderGit2 size={28} aria-hidden="true" />
                <p>还没有登记任何项目。</p>
                <small className="muted">
                  创建项目后可绑定多端目录、设置只读/审批权限并限定优先搜索范围，侧栏会自动按项目归类对话。
                </small>
                <button type="button" className="btn primary" disabled={!devices.length} onClick={startCreate}>
                  <Plus size={15} />
                  创建第一个项目
                </button>
              </div>
            ) : (
              <div className="ws-card-list">
                {groups.map((g) => {
                  const gAccess = g.accessMode ?? 'approval_required';
                  return (
                    <article key={g.id} className={'ws-card' + (g.isDefault ? ' is-default' : '')}>
                      <div className="ws-card-head">
                        <div className="ws-card-title-group">
                          <strong>{g.name}</strong>
                          <span className={'ws-perm-badge ' + gAccess}>
                            <Shield size={11} aria-hidden="true" />
                            {accessModeShort[gAccess]}
                          </span>
                          {g.isDefault && <span className="badge ok">默认</span>}
                          <span className="badge">{g.members.length} 端</span>
                        </div>
                        <div className="ws-card-actions">
                          <button
                            type="button"
                            className="btn ws-small-btn"
                            disabled={saving}
                            onClick={() => void handleToggleDefault(g)}
                          >
                            <Star size={13} />
                            {g.isDefault ? '取消默认' : '设为默认'}
                          </button>
                          <button
                            type="button"
                            className="btn ws-small-btn"
                            disabled={saving}
                            onClick={() => startEdit(g)}
                          >
                            <Pencil size={13} />
                            编辑
                          </button>
                          {confirmDeleteId === g.id ? (
                            <button
                              type="button"
                              className="btn danger ws-small-btn"
                              disabled={saving}
                              onClick={() => void handleDelete(g)}
                            >
                              确认删除
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="btn ws-small-btn"
                              disabled={saving}
                              onClick={() => setConfirmDeleteId(g.id)}
                            >
                              <Trash2 size={13} />
                              删除
                            </button>
                          )}
                        </div>
                      </div>
                      {g.note && <p className="ws-card-note">{g.note}</p>}
                      <div className="ws-member-list">
                        {g.members.map((m) => {
                          const host = hostOf(m.hostId);
                          const state = inspectResults[inspectKey(m.hostId, m.cwd)];
                          const mAccess = m.accessMode;
                          return (
                            <div key={`${m.hostId}:${m.cwd}`} className="ws-member-row-wrap">
                              <div className="ws-member-row">
                                <span
                                  className={'dot ' + (host?.online ? 'ok' : '')}
                                  aria-label={host?.online ? '在线' : '离线'}
                                />
                                <strong className="ws-host-name">{host?.name ?? m.hostId}</strong>
                                <code className="ws-cwd">{m.cwd}</code>
                                {mAccess && (
                                  <span className={'ws-perm-badge ' + mAccess}>
                                    {accessModeShort[mAccess]}
                                  </span>
                                )}
                                {state && state.status !== 'loading' && (
                                  <span className={'ws-inspect-badge ' + state.status} title={state.message}>
                                    {state.status === 'ok' ? state.message : '异常'}
                                  </span>
                                )}
                                <button
                                  type="button"
                                  className="btn ws-small-btn"
                                  disabled={!host?.online || state?.status === 'loading'}
                                  title={host?.online ? '检测目录与 Git 分支' : '设备离线'}
                                  onClick={() => void runInspect(m.hostId, m.cwd)}
                                >
                                  {state?.status === 'loading' ? <LoaderCircle className="spin" size={13} /> : '检测'}
                                </button>
                              </div>
                              {(m.focusPaths?.length || m.excludePaths?.length) ? (
                                <div className="ws-scope-chips">
                                  {m.focusPaths?.length ? (
                                    <span className="ws-scope-chip focus">
                                      范围: {m.focusPaths.join(', ')}
                                    </span>
                                  ) : null}
                                  {m.excludePaths?.length ? (
                                    <span className="ws-scope-chip exclude">
                                      排除: {m.excludePaths.join(', ')}
                                    </span>
                                  ) : null}
                                </div>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

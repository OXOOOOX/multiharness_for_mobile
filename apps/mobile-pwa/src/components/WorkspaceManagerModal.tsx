import { useEffect, useState } from 'react';
import type { HostInfo, ProjectDirectory, ProjectGroup } from '@multiharness/protocol';
import {
  CheckCircle2,
  FolderGit2,
  FolderPlus,
  LoaderCircle,
  Minus,
  Pencil,
  Plus,
  Star,
  Trash2,
  X,
  AlertCircle,
} from 'lucide-react';
import type { MultiHarnessApi } from '../lib/api';

interface WorkspaceManagerModalProps {
  api: MultiHarnessApi;
  hosts: HostInfo[];
  groups: ProjectGroup[];
  onGroupsUpdated: (groups: ProjectGroup[]) => void;
  onClose: () => void;
}

interface InspectState {
  status: 'loading' | 'ok' | 'error';
  message: string;
}

function leafName(cwd: string): string {
  const cleaned = cwd.trim().replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/);
  return parts.at(-1) || cleaned;
}

function inspectKey(hostId: string, cwd: string): string {
  return `${hostId}::${cwd.trim()}`;
}

export function WorkspaceManagerModal({
  api,
  hosts,
  groups,
  onGroupsUpdated,
  onClose,
}: WorkspaceManagerModalProps) {
  const devices = hosts.filter((h) => h.mode !== 'hub-only');
  const [editing, setEditing] = useState<ProjectGroup | 'new' | null>(null);
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [isDefault, setIsDefault] = useState(false);
  const [members, setMembers] = useState<ProjectDirectory[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [inspectResults, setInspectResults] = useState<Record<string, InspectState>>({});

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose, saving]);

  const startCreate = () => {
    const first = devices.find((h) => h.online) ?? devices[0];
    setEditing('new');
    setName('');
    setNote('');
    setIsDefault(groups.length === 0);
    setMembers([{ hostId: first?.hostId ?? '', cwd: first?.nativeCwd ?? '' }]);
    setError('');
    setConfirmDeleteId(null);
  };

  const startEdit = (group: ProjectGroup) => {
    setEditing(group);
    setName(group.name);
    setNote(group.note ?? '');
    setIsDefault(Boolean(group.isDefault));
    setMembers(group.members.map((m) => ({ hostId: m.hostId, cwd: m.cwd })));
    setError('');
    setConfirmDeleteId(null);
  };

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
    const cleanedMembers = members.map((m) => ({ hostId: m.hostId, cwd: m.cwd.trim() }));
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
      <div className="modal-sheet modal-wide workspace-modal" role="dialog" aria-label="多端工作目录管理">
        <div className="ws-modal-head">
          <div>
            <h2 className="ws-modal-title">
              <FolderGit2 size={19} aria-hidden="true" />
              多端工作目录管理
            </h2>
            <p className="muted ws-modal-sub">
              统一登记各设备上的项目路径，供助理规划、APP可见会话、并行计划与实验一键选用。
            </p>
          </div>
          <button type="button" className="icon-button" aria-label="关闭工作目录管理" onClick={onClose}>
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
              <span>设为默认多端工作目录（APP可见模式下自动优先匹配）</span>
            </label>

            <div className="ws-members-editor">
              <div className="ws-members-head">
                <strong>绑定各设备目录</strong>
                <button
                  type="button"
                  className="btn ws-small-btn"
                  disabled={saving || members.length >= 32 || !devices.length}
                  onClick={() => {
                    const next = devices.find((h) => !members.some((m) => m.hostId === h.hostId)) ?? devices[0];
                    setMembers([...members, { hostId: next.hostId, cwd: next.nativeCwd ?? '' }]);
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
                              idx === i ? { hostId: e.target.value, cwd: h?.nativeCwd ?? '' } : x,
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
                {saving ? '保存中…' : '保存工作目录'}
              </button>
            </div>
          </form>
        ) : (
          <div className="ws-list-body">
            <div className="ws-list-toolbar">
              <span className="muted" style={{ fontSize: 13 }}>
                已登记 {groups.length} 个多端项目
              </span>
              <button
                type="button"
                className="btn primary ws-small-btn"
                disabled={!devices.length}
                onClick={startCreate}
              >
                <Plus size={14} />
                新增多端工作目录
              </button>
            </div>

            {groups.length === 0 ? (
              <div className="ws-empty">
                <FolderGit2 size={28} aria-hidden="true" />
                <p>还没有登记任何多端工作目录。</p>
                <small className="muted">
                  登记后，你可以在「APP可见」模式、并行计划和双学习率实验中一键选用，助理也能自动识别项目在各设备上的路径。
                </small>
                <button type="button" className="btn primary" disabled={!devices.length} onClick={startCreate}>
                  <Plus size={15} />
                  新增第一个工作目录
                </button>
              </div>
            ) : (
              <div className="ws-card-list">
                {groups.map((g) => (
                  <article key={g.id} className={'ws-card' + (g.isDefault ? ' is-default' : '')}>
                    <div className="ws-card-head">
                      <div className="ws-card-title-group">
                        <strong>{g.name}</strong>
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
                        return (
                          <div key={`${m.hostId}:${m.cwd}`} className="ws-member-row">
                            <span
                              className={'dot ' + (host?.online ? 'ok' : '')}
                              aria-label={host?.online ? '在线' : '离线'}
                            />
                            <strong className="ws-host-name">{host?.name ?? m.hostId}</strong>
                            <code className="ws-cwd">{m.cwd}</code>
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
                        );
                      })}
                    </div>
                  </article>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

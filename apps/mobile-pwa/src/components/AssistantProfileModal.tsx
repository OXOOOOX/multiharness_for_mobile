import { useEffect, useState } from 'react';
import type {
  AgentMode,
  AssistantKind,
  AssistantProfile,
  AssistantProfileIcon,
  ProjectGroup,
} from '@multiharness/protocol';
import { Bot, Compass, FlaskConical, Layers, Sparkles, Terminal, Trash2, X } from 'lucide-react';
import type { MultiHarnessApi } from '../lib/api';

export function ProfileIcon({
  icon,
  size = 15,
  className,
}: {
  icon?: AssistantProfileIcon;
  size?: number;
  className?: string;
}) {
  switch (icon) {
    case 'code':
      return <Terminal size={size} className={className} aria-hidden="true" />;
    case 'compass':
      return <Compass size={size} className={className} aria-hidden="true" />;
    case 'layers':
      return <Layers size={size} className={className} aria-hidden="true" />;
    case 'bot':
      return <Bot size={size} className={className} aria-hidden="true" />;
    case 'flask':
      return <FlaskConical size={size} className={className} aria-hidden="true" />;
    case 'sparkles':
    default:
      return <Sparkles size={size} className={className} aria-hidden="true" />;
  }
}

const iconOptions: Array<{ key: AssistantProfileIcon; label: string }> = [
  { key: 'sparkles', label: '星光' },
  { key: 'code', label: '工程' },
  { key: 'compass', label: '研究' },
  { key: 'layers', label: '编排' },
  { key: 'bot', label: '智能' },
  { key: 'flask', label: '实验' },
];

const presets: Array<{
  name: string;
  role: string;
  icon: AssistantProfileIcon;
  maxParallelSubagents: number;
  defaultMode: AgentMode;
  systemPrompt: string;
}> = [
  {
    name: '研发工程领队',
    role: '拆解代码任务、调度跨机审查与测试',
    icon: 'code',
    maxParallelSubagents: 3,
    defaultMode: 'native',
    systemPrompt: '你是研发工程领队。先拆解边界与风险，优先并行派发独立的代码检查/测试子任务，汇总时给出可执行结论与修改清单。',
  },
  {
    name: '研究与资料助理',
    role: '整理跨端文档、聊天与调研结论',
    icon: 'compass',
    maxParallelSubagents: 3,
    defaultMode: 'auto',
    systemPrompt: '你是研究与资料助理。善于把分散在多台设备和项目中的资料拆成并行检索子任务，汇总时标注来源、时间线和不确定项。',
  },
  {
    name: '实验与评测领队',
    role: '统筹参数对比、指标汇总与复盘',
    icon: 'flask',
    maxParallelSubagents: 2,
    defaultMode: 'auto',
    systemPrompt: '你是实验与评测领队。关注可复现条件、对比公平性和失败样本，汇报时先给结论表格再给下一步建议。',
  },
];

const harnessLabels: Record<AssistantKind, string> = {
  codex: 'Codex',
  gemini: 'Gemini',
  deepseek: 'DeepSeek',
  antigravity: 'Antigravity',
};

interface AssistantProfileModalProps {
  api: MultiHarnessApi;
  profile?: AssistantProfile | null;
  groups: ProjectGroup[];
  onProfilesUpdated: (profiles: AssistantProfile[], selectedId?: string) => void;
  onClose: () => void;
}

export function AssistantProfileModal({
  api,
  profile,
  groups,
  onProfilesUpdated,
  onClose,
}: AssistantProfileModalProps) {
  const isEdit = Boolean(profile);
  const [name, setName] = useState(profile?.name ?? '');
  const [role, setRole] = useState(profile?.role ?? '');
  const [icon, setIcon] = useState<AssistantProfileIcon>(profile?.icon ?? 'bot');
  const [systemPrompt, setSystemPrompt] = useState(profile?.systemPrompt ?? '');
  const [defaultHarness, setDefaultHarness] = useState<AssistantKind | ''>(profile?.defaultHarness ?? '');
  const [defaultMode, setDefaultMode] = useState<AgentMode>(profile?.defaultMode ?? 'auto');
  const [maxParallel, setMaxParallel] = useState<number>(profile?.maxParallelSubagents ?? 3);
  const [defaultProjectIds, setDefaultProjectIds] = useState<string[]>(profile?.defaultProjectIds ?? []);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

  const toggleProject = (gid: string) => {
    setDefaultProjectIds((prev) =>
      prev.includes(gid) ? prev.filter((id) => id !== gid) : prev.length < 8 ? [...prev, gid] : prev,
    );
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    setError('');
    try {
      const res = await api.editAssistantProfile({
        action: 'save',
        ...(profile ? { id: profile.id } : {}),
        name: name.trim(),
        ...(role.trim() ? { role: role.trim() } : {}),
        icon,
        ...(systemPrompt.trim() ? { systemPrompt: systemPrompt.trim() } : {}),
        ...(defaultHarness ? { defaultHarness } : {}),
        defaultMode,
        maxParallelSubagents: maxParallel,
        ...(defaultProjectIds.length ? { defaultProjectIds } : {}),
      });
      onProfilesUpdated(res.profiles, res.profile?.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!profile || profile.isDefault || busy) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const res = await api.editAssistantProfile({ action: 'delete', id: profile.id });
      onProfilesUpdated(res.profiles, 'default');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="modal-sheet modal-wide profile-modal" role="dialog" aria-label={isEdit ? '编辑助理' : '新建助理'}>
        <div className="ws-modal-head">
          <div>
            <h2 className="ws-modal-title">
              <ProfileIcon icon={icon} size={19} />
              {isEdit ? `编辑助理 · ${profile!.name}` : '新建专属助理（蜂群领队）'}
            </h2>
            <p className="muted ws-modal-sub">
              为不同场景设置独立领队：拥有专属角色规则、默认项目、并发 subagent 上限与专属记忆。
            </p>
          </div>
          <button type="button" className="icon-button" aria-label="关闭助理编辑窗口" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        {!isEdit && (
          <div className="profile-presets" aria-label="快速模板">
            <span className="muted" style={{ fontSize: 12 }}>快速模板：</span>
            {presets.map((p) => (
              <button
                key={p.name}
                type="button"
                className="btn ws-small-btn"
                onClick={() => {
                  setName(p.name);
                  setRole(p.role);
                  setIcon(p.icon);
                  setMaxParallel(p.maxParallelSubagents);
                  setDefaultMode(p.defaultMode);
                  setSystemPrompt(p.systemPrompt);
                }}
              >
                <ProfileIcon icon={p.icon} size={13} />
                <span>{p.name}</span>
              </button>
            ))}
          </div>
        )}

        {error && <p className="error-banner" role="alert">{error}</p>}

        <form className="profile-form" onSubmit={(e) => void handleSave(e)}>
          <div className="grid-2">
            <label className="field">助理名称
              <input
                className="input"
                required
                maxLength={40}
                placeholder="例如：研发工程领队"
                value={name}
                disabled={busy}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label className="field">职责简介（可选）
              <input
                className="input"
                maxLength={120}
                placeholder="例如：拆解任务并调度跨机审查"
                value={role}
                disabled={busy}
                onChange={(e) => setRole(e.target.value)}
              />
            </label>
          </div>

          <div className="field">
            <span>图标</span>
            <div className="profile-icon-row">
              {iconOptions.map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  className={'profile-icon-chip' + (icon === opt.key ? ' active' : '')}
                  aria-pressed={icon === opt.key}
                  aria-label={opt.label}
                  onClick={() => setIcon(opt.key)}
                >
                  <ProfileIcon icon={opt.key} size={15} />
                  <span>{opt.label}</span>
                </button>
              ))}
            </div>
          </div>

          <label className="field">角色规则 / 领队偏好（System Prompt，可选）
            <textarea
              className="textarea"
              rows={3}
              maxLength={4000}
              placeholder="告诉这位领队如何拆分任务、输出风格与需要遵守的领域约定…"
              value={systemPrompt}
              disabled={busy}
              onChange={(e) => setSystemPrompt(e.target.value)}
            />
          </label>

          <div className="profile-triple-grid">
            <label className="field">默认 Harness
              <select
                className="select"
                value={defaultHarness}
                disabled={busy}
                onChange={(e) => setDefaultHarness(e.target.value as AssistantKind | '')}
              >
                <option value="">跟随当前选择</option>
                {(Object.keys(harnessLabels) as AssistantKind[]).map((k) => (
                  <option key={k} value={k}>{harnessLabels[k]}</option>
                ))}
              </select>
            </label>
            <label className="field">默认执行模式
              <select
                className="select"
                value={defaultMode}
                disabled={busy}
                onChange={(e) => setDefaultMode(e.target.value as AgentMode)}
              >
                <option value="auto">自动</option>
                <option value="native">APP可见</option>
                <option value="background">静默后台</option>
              </select>
            </label>
            <label className="field">并发 subagent 上限
              <select
                className="select"
                value={String(maxParallel)}
                disabled={busy}
                onChange={(e) => setMaxParallel(Number(e.target.value))}
              >
                <option value="1">1（仅单任务）</option>
                <option value="2">2 个并行</option>
                <option value="3">3 个并行</option>
                <option value="4">4 个并行</option>
              </select>
            </label>
          </div>

          {groups.length > 0 && (
            <div className="field">
              <span>默认常驻引入项目（新对话自动勾选）</span>
              <div className="profile-projects-grid">
                {groups.map((g) => {
                  const checked = defaultProjectIds.includes(g.id);
                  return (
                    <label key={g.id} className={'profile-project-check' + (checked ? ' checked' : '')}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={busy}
                        onChange={() => toggleProject(g.id)}
                      />
                      <span>{g.name}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          <div className="profile-modal-actions">
            {isEdit && !profile!.isDefault ? (
              <button
                type="button"
                className={'btn ws-small-btn' + (confirmDelete ? ' danger' : '')}
                disabled={busy}
                onClick={() => void handleDelete()}
              >
                <Trash2 size={14} />
                <span>{confirmDelete ? '再次点击确认删除（历史归入通用助理）' : '删除助理'}</span>
              </button>
            ) : <span />}
            <div className="row-gap">
              <button type="button" className="btn" disabled={busy} onClick={onClose}>
                取消
              </button>
              <button type="submit" className="btn primary" disabled={busy || !name.trim()}>
                {isEdit ? '保存更改' : '创建助理'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}

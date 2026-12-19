import { useMemo, useState } from 'react';
import {
  HARNESS_LABELS,
  type ProjectDirectory,
  type CreateSessionInput,
  type HarnessKind,
  type HostInfo,
  type SessionSummary,
} from '@multiharness/protocol';
import { ShieldAlert, X } from 'lucide-react';
import { AgentIcon } from './AgentIcon';

interface CliDraftProps {
  hosts: HostInfo[];
  directory?: ProjectDirectory;
  members: ProjectDirectory[];
  onClose: () => void;
  onOpen: (session: SessionSummary) => void;
  onCreateSession: (input: CreateSessionInput) => Promise<SessionSummary>;
}

const FALLBACK_HARNESSES: HarnessKind[] = ['deepseek', 'codex', 'gemini', 'antigravity', 'harness_remote', 'simulator'];

export function CliDraft({ hosts, directory, members, onOpen, onClose, onCreateSession }: CliDraftProps) {
  const runnableHosts = useMemo(
    () => hosts.filter((h) => h.mode !== 'hub-only'),
    [hosts],
  );

  const defaultHost = runnableHosts.find(h => h.hostId === directory?.hostId) ?? runnableHosts.find((h) => h.online) ?? runnableHosts[0];
  const [targetHostId, setTargetHostId] = useState<string>(defaultHost?.hostId ?? '');
  const [harness, setHarness] = useState<HarnessKind>(() => defaultHost?.harnesses.find(h => h.available && h.kind !== 'simulator')?.kind ?? 'simulator');
  const [remoteAgentId, setRemoteAgentId] = useState<string>(defaultHost?.harnessRemoteAgents?.[0]?.id ?? '');
  const [cwd, setCwd] = useState<string>(directory?.cwd ?? defaultHost?.nativeCwd ?? '');
  const [prompt, setPrompt] = useState<string>('');
  const [useWorktree, setUseWorktree] = useState<boolean>(false);
  const [requireApproval, setRequireApproval] = useState<boolean>(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeHost = runnableHosts.find((h) => h.hostId === (targetHostId || defaultHost?.hostId));
  const remoteAgents = activeHost?.harnessRemoteAgents ?? [];
  const detectedList = activeHost?.harnesses?.length
    ? activeHost.harnesses
    : FALLBACK_HARNESSES.map((kind) => ({
        kind,
        displayName: HARNESS_LABELS[kind],
        available: false,
      }));

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      const created = await onCreateSession({
        hostId: targetHostId || defaultHost?.hostId,
        harness,
        remoteAgentId: harness === 'harness_remote' ? remoteAgentId || remoteAgents[0]?.id : undefined,
        prompt: prompt.trim(),
        cwd: cwd.trim() || undefined,
        useWorktree,
        requireApprovalBeforeApply: requireApproval,
      });
      onOpen(created);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={() => !submitting && onClose()}>
      <form className="modal-sheet" onClick={(e) => e.stopPropagation()} onSubmit={(e) => void handleCreate(e)}>
        <div className="card-header">
          <span className="title-sm">新建 CLI 会话</span>
          <button className="btn" type="button" aria-label="关闭" onClick={() => !submitting && onClose()} style={{ minHeight: 34, padding: '4px 10px' }}>
            <X size={15} />
          </button>
        </div>

        {error && <div className="error-banner" style={{ marginBottom: 10 }}>{error}</div>}

        <div className="field">
          <label>目标执行主机</label>
          <select
            className="select"
            value={targetHostId}
            onChange={(e) => {
              const nextId = e.target.value;
              setTargetHostId(nextId);
              setCwd(members.find(m => m.hostId === nextId)?.cwd ?? runnableHosts.find(h => h.hostId === nextId)?.nativeCwd ?? '');
              const h = runnableHosts.find((x) => x.hostId === nextId);
              if (!h?.harnesses.some((entry) => entry.available && entry.kind === harness)) {
                setHarness(h?.harnesses.find((entry) => entry.available)?.kind ?? 'simulator');
              }
              setRemoteAgentId(h?.harnessRemoteAgents?.[0]?.id ?? '');
            }}
          >
            {runnableHosts.map((h) => (
              <option key={h.hostId} value={h.hostId}>
                {h.name} ({h.hostId}) {h.online ? '● 在线' : '○ 离线'}
              </option>
            ))}
          </select>
        </div>

        <div className="field">
          <label htmlFor="cli-harness">Harness 运行时</label>
          <div className="agent-select">
            <AgentIcon harness={harness} model={activeHost?.harnesses.find(h => h.kind === harness)?.defaultModel} />
            <select
              id="cli-harness"
              className="select"
              value={harness}
              onChange={(e) => setHarness(e.target.value as HarnessKind)}
            >
              {detectedList.map((entry) => {
                const statusLabel = entry.available ? '就绪' : '未就绪';
                const label = entry.displayName || HARNESS_LABELS[entry.kind] || entry.kind;
                return (
                  <option key={entry.kind} value={entry.kind} disabled={!entry.available}>
                    {label} [{statusLabel}]
                  </option>
                );
              })}
            </select>
          </div>
        </div>

        {harness === 'harness_remote' && (
          <div className="field">
            <label className="agent-title">
              <AgentIcon harness={remoteAgents.find(a => a.id === remoteAgentId)?.label || remoteAgentId} />
              Harness Remote 目标 Agent
            </label>
            {remoteAgents.length > 0 ? (
              <select
                className="select"
                value={remoteAgentId || remoteAgents[0].id}
                onChange={(e) => setRemoteAgentId(e.target.value)}
              >
                {remoteAgents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label} ({a.id} · {a.state})
                  </option>
                ))}
              </select>
            ) : (
              <input
                className="input mono"
                placeholder="例如 deepseek / codex / claude"
                value={remoteAgentId}
                onChange={(e) => setRemoteAgentId(e.target.value)}
              />
            )}
          </div>
        )}

        <div className="field">
          <label>工作目录（留空使用主机默认目录）</label>
          <input
            className="input mono"
            placeholder="C:\Users\...\project 或 /home/user/repo"
            value={cwd}
            onChange={(e) => setCwd(e.target.value)}
          />
        </div>

        <div className="field">
          <label>任务指令 Prompt</label>
          <textarea
            className="textarea"
            rows={4}
            placeholder="输入你要指派给该智能体的任务..."
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            required
          />
        </div>

        <div className="row-gap" style={{ marginBottom: 14 }}>
          <label className="row-gap" style={{ fontSize: 12 }}>
            <input
              type="checkbox"
              checked={useWorktree}
              onChange={(e) => setUseWorktree(e.target.checked)}
            />
            <span>Git Worktree 隔离</span>
          </label>

          <label className="row-gap" style={{ fontSize: 12 }}>
            <input
              type="checkbox"
              checked={requireApproval}
              onChange={(e) => setRequireApproval(e.target.checked)}
            />
            <ShieldAlert size={13} color="#fbbf24" />
            <span>{harness === 'simulator' ? '关键修改前审批' : '每轮执行前审批'}</span>
          </label>
        </div>

        <div className="row-gap" style={{ justifyContent: 'flex-end' }}>
          <button className="btn" type="button" onClick={() => !submitting && onClose()}>
            取消
          </button>
          <button className="btn primary" type="submit" disabled={submitting || !activeHost?.online || !activeHost.harnesses.some((h) => h.kind === harness && h.available)}>
            {submitting ? '派发中...' : '立即执行'}
          </button>
        </div>
      </form>
    </div>
  );
}

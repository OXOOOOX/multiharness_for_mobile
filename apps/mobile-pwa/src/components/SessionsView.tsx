import { useMemo, useState } from 'react';
import {
  HARNESS_LABELS,
  formatAddress,
  type CreateSessionInput,
  type HarnessKind,
  type HostInfo,
  type SessionSummary,
} from '@multiharness/protocol';
import { GitBranch, Plus, ShieldAlert, Terminal, X } from 'lucide-react';

interface SessionsViewProps {
  hosts: HostInfo[];
  sessions: SessionSummary[];
  selectedHostId: string;
  onSelectSession: (sessionId: string) => void;
  onCreateSession: (input: CreateSessionInput) => Promise<SessionSummary>;
}

export function SessionsView({
  hosts,
  sessions,
  selectedHostId,
  onSelectSession,
  onCreateSession,
}: SessionsViewProps) {
  const [showNew, setShowNew] = useState(false);
  const [statusFilter, setStatusFilter] = useState<string>('all');

  const runnableHosts = useMemo(
    () => hosts.filter((h) => h.mode !== 'hub-only'),
    [hosts],
  );

  const defaultHost = runnableHosts.find((h) => h.online) ?? runnableHosts[0];
  const [targetHostId, setTargetHostId] = useState<string>(defaultHost?.hostId ?? '');
  const [harness, setHarness] = useState<HarnessKind>('simulator');
  const [remoteAgentId, setRemoteAgentId] = useState<string>('');
  const [cwd, setCwd] = useState<string>('');
  const [prompt, setPrompt] = useState<string>('');
  const [useWorktree, setUseWorktree] = useState<boolean>(false);
  const [requireApproval, setRequireApproval] = useState<boolean>(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeHost = runnableHosts.find((h) => h.hostId === (targetHostId || defaultHost?.hostId));
  const remoteAgents = activeHost?.harnessRemoteAgents ?? [];

  const filteredSessions = useMemo(() => {
    return sessions.filter((s) => {
      if (selectedHostId !== 'all' && s.hostId !== selectedHostId) return false;
      if (statusFilter !== 'all' && s.status !== statusFilter) return false;
      return true;
    });
  }, [sessions, selectedHostId, statusFilter]);

  const handleOpenNew = () => {
    const pickHost =
      (selectedHostId !== 'all' ? runnableHosts.find((h) => h.hostId === selectedHostId) : null) ??
      runnableHosts.find((h) => h.online) ??
      runnableHosts[0];
    if (pickHost) {
      setTargetHostId(pickHost.hostId);
      const firstReady = pickHost.harnesses.find((h) => h.available && h.kind !== 'simulator');
      setHarness(firstReady?.kind ?? 'simulator');
      if (pickHost.harnessRemoteAgents?.[0]) {
        setRemoteAgentId(pickHost.harnessRemoteAgents[0].id);
      }
    }
    setError(null);
    setShowNew(true);
  };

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
      setPrompt('');
      setShowNew(false);
      onSelectSession(created.sessionId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="row-gap" style={{ justifyContent: 'space-between' }}>
        <div className="row-gap">
          <select
            className="select"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            style={{ width: 'auto', minHeight: 38, padding: '6px 10px' }}
          >
            <option value="all">全部状态 ({sessions.length})</option>
            <option value="running">运行中</option>
            <option value="awaiting_approval">待审批</option>
            <option value="completed">已完成</option>
            <option value="failed">失败</option>
          </select>
        </div>

        <button
          className="btn primary"
          type="button"
          onClick={handleOpenNew}
          disabled={runnableHosts.length === 0}
        >
          <Plus size={16} />
          <span>新建会话</span>
        </button>
      </div>

      {runnableHosts.length === 0 && (
        <div className="card">
          <div className="title-sm">等待 Spoke 主机接入</div>
          <p className="muted" style={{ marginBottom: 0 }}>
            当前 Hub 运行在纯中继模式（hub-only），请在任意开发机以 <span className="mono">--hub</span> 模式连接后再创建会话。
          </p>
        </div>
      )}

      {filteredSessions.length === 0 ? (
        <div className="card" style={{ textAlign: 'center', padding: 24 }}>
          <Terminal size={26} color="#64748b" style={{ marginBottom: 8 }} />
          <div className="title-sm">暂无智能体会话</div>
          <p className="muted">点击右上角“新建会话”，可选择直连 CLI、Harness Remote 或 Simulator 体验手机遥控。</p>
        </div>
      ) : (
        filteredSessions.map((s) => (
          <div
            key={s.sessionId}
            className="card"
            onClick={() => onSelectSession(s.sessionId)}
            style={{ cursor: 'pointer' }}
          >
            <div className="card-header">
              <div style={{ fontWeight: 600, fontSize: 14, wordBreak: 'break-word' }}>{s.title}</div>
              <span className={`badge ${s.status}`}>{s.status}</span>
            </div>

            <div className="row-gap" style={{ marginBottom: 6 }}>
              <span className="badge neutral mono">{formatAddress(s.address)}</span>
              {s.remoteAgentId && <span className="badge purple">agent:{s.remoteAgentId}</span>}
              {s.branchName && (
                <span className="badge accent">
                  <GitBranch size={11} />
                  {s.branchName}
                </span>
              )}
              {s.totalTokens > 0 && <span className="badge neutral">{s.totalTokens} tok</span>}
            </div>

            {s.lastMessagePreview && (
              <div className="muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {s.lastMessagePreview}
              </div>
            )}
          </div>
        ))
      )}

      {showNew && (
        <div className="modal-backdrop" onClick={() => setShowNew(false)}>
          <form className="modal-sheet" onClick={(e) => e.stopPropagation()} onSubmit={(e) => void handleCreate(e)}>
            <div className="card-header">
              <span className="title-sm">派发新智能体会话</span>
              <button className="btn" type="button" onClick={() => setShowNew(false)} style={{ minHeight: 34, padding: '4px 10px' }}>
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
                  const h = runnableHosts.find((x) => x.hostId === nextId);
                  if (h?.harnessRemoteAgents?.[0]) {
                    setRemoteAgentId(h.harnessRemoteAgents[0].id);
                  }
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
              <label>Harness 运行时</label>
              <select
                className="select"
                value={harness}
                onChange={(e) => setHarness(e.target.value as HarnessKind)}
              >
                {(['deepseek', 'codex', 'gemini', 'harness_remote', 'simulator'] as HarnessKind[]).map(
                  (kind) => {
                    const detected = activeHost?.harnesses.find((x) => x.kind === kind);
                    const statusLabel = detected?.available ? '就绪' : '未检测到';
                    return (
                      <option key={kind} value={kind}>
                        {HARNESS_LABELS[kind]} [{statusLabel}]
                      </option>
                    );
                  },
                )}
              </select>
            </div>

            {harness === 'harness_remote' && (
              <div className="field">
                <label>Harness Remote 目标 Agent</label>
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
                <span>关键修改前手机审批</span>
              </label>
            </div>

            <div className="row-gap" style={{ justifyContent: 'flex-end' }}>
              <button className="btn" type="button" onClick={() => setShowNew(false)}>
                取消
              </button>
              <button className="btn primary" type="submit" disabled={submitting}>
                {submitting ? '派发中...' : '立即执行'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

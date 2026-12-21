import { useState } from 'react';
import {
  formatAddress,
  type ApprovalRequest,
  type AssistantJob,
  type HostInfo,
  type ResolveApprovalInput,
} from '@multiharness/protocol';
import { AlertTriangle, Check, Clock, MessageSquarePlus, ShieldCheck, X } from 'lucide-react';

interface ApprovalsViewProps {
  approvals: ApprovalRequest[];
  jobs: AssistantJob[];
  hosts: HostInfo[];
  connected: boolean;
  onResolve: (input: ResolveApprovalInput) => Promise<void>;
}

const scopeKindLabels: Record<NonNullable<ApprovalRequest['scopeKind']>, string> = {
  readonly_plan: '只读计划',
  write: '写入操作',
  model_switch: '切换模型',
  scope_expand: '扩大范围',
  patch_transfer: '跨机补丁传输',
  experiment: '算力实验',
  writeback: '结果回写',
  tool: '工具调用',
};

const stateLabels: Record<ApprovalRequest['state'], string> = {
  pending: '待处理',
  approved: '已批准',
  denied: '已拒绝',
  expired: '已过期',
};

export function ApprovalsView({ approvals, jobs, hosts, connected, onResolve }: ApprovalsViewProps) {
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [resolvingId, setResolvingId] = useState('');
  const pending = approvals.filter((a) => a.state === 'pending');
  const history = approvals.filter((a) => a.state !== 'pending').slice(0, 25);

  const resolve = async (input: ResolveApprovalInput) => {
    setResolvingId(input.approvalId);
    try {
      await onResolve(input);
    } finally {
      setResolvingId('');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div className="title-sm">待处理审批 ({pending.length})</div>

      {pending.length === 0 ? (
        <div className="card" style={{ textAlign: 'center', padding: 24 }}>
          <ShieldCheck size={28} color="var(--ok)" style={{ marginBottom: 8 }} />
          <div className="title-sm">暂无待审批任务</div>
        </div>
      ) : (
        pending.map((apr) => {
          const plan = jobs.find((job) => job.approvalId === apr.id)?.plan;
          const offline = plan?.kind === 'swarm'
            ? plan.subtasks.some((st) => !hosts.some((host) => host.hostId === st.hostId && host.online))
            : !hosts.some((host) => host.hostId === (plan && plan.kind !== 'reply' ? plan.hostId : apr.address.hostId) && host.online);
          const profileName = apr.boundMeta?.profileName;
          const expiredByClock = Boolean(apr.expiresAt && Date.now() >= Date.parse(apr.expiresAt));
          const busy = resolvingId === apr.id;

          return (
            <div key={apr.id} className="card" style={{ borderColor: 'rgba(251, 191, 36, 0.5)' }}>
              <div className="card-header">
                <div className="row-gap">
                  <span className="title-sm">{apr.title}</span>
                  {profileName && (
                    <span className="badge neutral">{profileName}</span>
                  )}
                  {apr.scopeKind && (
                    <span className="badge accent">{scopeKindLabels[apr.scopeKind]}</span>
                  )}
                </div>
                <span className={'badge ' + (apr.risk === 'high' ? 'danger' : 'warn')}>
                  {apr.risk.toUpperCase()}
                </span>
              </div>

              <div className="row-gap" style={{ marginBottom: 8 }}>
                <span className="badge neutral mono">{formatAddress(apr.address)}</span>
                {apr.planDigest && (
                  <span className="badge mono" title={apr.planDigest}>
                    计划摘要 {apr.planDigest.slice(0, 12)}
                    {apr.planVersion !== undefined ? ` · v${apr.planVersion}` : ''}
                  </span>
                )}
                {apr.targetCommit && (
                  <span className="badge mono" title={apr.targetCommit}>
                    Commit {apr.targetCommit.slice(0, 8)}
                  </span>
                )}
                {apr.targetWorktreeInstance && (
                  <span className="badge mono">工作树 {apr.targetWorktreeInstance}</span>
                )}
                {apr.expiresAt && (
                  <span className={'badge ' + (expiredByClock ? 'danger' : 'neutral')}>
                    <Clock size={12} />
                    {expiredByClock
                      ? '已过有效期'
                      : `有效期至 ${new Date(apr.expiresAt).toLocaleTimeString('zh-CN')}`}
                  </span>
                )}
              </div>

              {apr.visibilityNotice && (
                <div className="error-banner" role="note" style={{ marginBottom: 8 }}>
                  <AlertTriangle size={15} />
                  <span>{apr.visibilityNotice}</span>
                </div>
              )}

              <p style={{ margin: '0 0 8px' }}>{apr.description}</p>
              <div className="code-block" style={{ marginBottom: 8 }}>{apr.commandOrAction}</div>

              {apr.boundMeta && Object.keys(apr.boundMeta).length > 0 && (
                <dl className="properties" style={{ margin: '8px 0' }}>
                  {Object.entries(apr.boundMeta).map(([k, v]) => (
                    <div key={k} style={{ display: 'contents' }}>
                      <dt>{k}</dt>
                      <dd className="mono">{v}</dd>
                    </div>
                  ))}
                </dl>
              )}

              {offline && <p className="muted">设备离线，重新连接后可批准执行。</p>}

              {apr.diffPreview && (
                <details style={{ marginBottom: 10 }}>
                  <summary className="muted" style={{ cursor: 'pointer' }}>查看 Diff 预览</summary>
                  <div className="code-block" style={{ marginTop: 6 }}>{apr.diffPreview}</div>
                </details>
              )}

              <div className="field">
                <input
                  className="input"
                  placeholder="可选：附带批注（例如要求顺便补充单测）"
                  value={notes[apr.id] ?? ''}
                  onChange={(e) => setNotes((prev) => ({ ...prev, [apr.id]: e.target.value }))}
                />
              </div>

              <div className="row-gap">
                <button
                  className="btn ok"
                  type="button"
                  disabled={!connected || offline || busy || expiredByClock}
                  onClick={() => void resolve({ approvalId: apr.id, decision: 'approve' })}
                >
                  <Check size={15} />
                  <span>批准</span>
                </button>
                {!jobs.some((job) => job.approvalId === apr.id) && (
                  <button
                    className="btn"
                    type="button"
                    disabled={!connected || offline || busy || expiredByClock}
                    title="批准本次操作，并在本会话内自动放行安全的纯只读检索命令"
                    onClick={() =>
                      void resolve({
                        approvalId: apr.id,
                        decision: 'approve',
                        approveScope: 'session_readonly',
                        note: notes[apr.id]?.trim() || '批准并放行本会话只读',
                      })
                    }
                  >
                    <ShieldCheck size={15} />
                    <span>批准并放行本会话只读</span>
                  </button>
                )}
                <button
                  className="btn primary"
                  type="button"
                  disabled={!connected || offline || busy || expiredByClock || !notes[apr.id]?.trim()}
                  onClick={() =>
                    void resolve({
                      approvalId: apr.id,
                      decision: 'approve_with_note',
                      note: notes[apr.id].trim(),
                    })
                  }
                >
                  <MessageSquarePlus size={15} />
                  <span>批注放行</span>
                </button>
                <button
                  className="btn danger"
                  type="button"
                  disabled={!connected || busy || (offline && !plan && apr.scopeKind !== 'patch_transfer' && apr.scopeKind !== 'experiment' && apr.scopeKind !== 'readonly_plan')}
                  onClick={() =>
                    void resolve({
                      approvalId: apr.id,
                      decision: 'deny',
                      note: notes[apr.id] || undefined,
                    })
                  }
                >
                  <X size={15} />
                  <span>拒绝</span>
                </button>
              </div>
            </div>
          );
        })
      )}

      {history.length > 0 && (
        <>
          <div className="title-sm" style={{ marginTop: 6 }}>最近审批记录</div>
          {history.map((apr) => (
            <div key={apr.id} className="card" style={{ padding: '10px 12px' }}>
              <div className="card-header" style={{ marginBottom: 4 }}>
                <div className="row-gap">
                  <span style={{ fontWeight: 600 }}>{apr.title}</span>
                  {apr.scopeKind && <span className="badge">{scopeKindLabels[apr.scopeKind]}</span>}
                </div>
                <span className={`badge ${apr.state === 'approved' ? 'ok' : 'danger'}`}>
                  {stateLabels[apr.state]}
                </span>
              </div>
              <div className="muted mono">
                {formatAddress(apr.address)} · {apr.commandOrAction}
                {apr.planDigest ? ` · ${apr.planDigest.slice(0, 10)}` : ''}
              </div>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

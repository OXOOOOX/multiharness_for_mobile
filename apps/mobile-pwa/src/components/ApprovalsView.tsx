import { useState } from 'react';
import {
  formatAddress,
  type ApprovalRequest,
  type ResolveApprovalInput,
} from '@multiharness/protocol';
import { Check, MessageSquarePlus, ShieldCheck, X } from 'lucide-react';

interface ApprovalsViewProps {
  approvals: ApprovalRequest[];
  onResolve: (input: ResolveApprovalInput) => Promise<void>;
}

export function ApprovalsView({ approvals, onResolve }: ApprovalsViewProps) {
  const [notes, setNotes] = useState<Record<string, string>>({});
  const pending = approvals.filter((a) => a.state === 'pending');
  const history = approvals.filter((a) => a.state !== 'pending').slice(0, 20);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div className="title-sm">待处理审批 ({pending.length})</div>

      {pending.length === 0 ? (
        <div className="card" style={{ textAlign: 'center', padding: 24 }}>
          <ShieldCheck size={28} color="#34d399" style={{ marginBottom: 8 }} />
          <div className="title-sm">暂无阻塞的权限请求</div>
          <p className="muted">当任何一台电脑上的 Agent 需要执行危险命令、修改文件或跨机交接时，卡片会实时推送到这里。</p>
        </div>
      ) : (
        pending.map((apr) => (
          <div key={apr.id} className="card" style={{ borderColor: 'rgba(251, 191, 36, 0.5)' }}>
            <div className="card-header">
              <span className="title-sm">{apr.title}</span>
              <span className="badge warn">{apr.risk.toUpperCase()}</span>
            </div>
            <div className="badge neutral mono" style={{ marginBottom: 8 }}>
              {formatAddress(apr.address)}
            </div>
            <p style={{ margin: '0 0 8px' }}>{apr.description}</p>
            <div className="code-block" style={{ marginBottom: 8 }}>{apr.commandOrAction}</div>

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
                onClick={() => void onResolve({ approvalId: apr.id, decision: 'approve' })}
              >
                <Check size={15} />
                <span>批准</span>
              </button>
              <button
                className="btn primary"
                type="button"
                onClick={() =>
                  void onResolve({
                    approvalId: apr.id,
                    decision: 'approve_with_note',
                    note: notes[apr.id] || '已放行，请保持改动精简。',
                  })
                }
              >
                <MessageSquarePlus size={15} />
                <span>批注放行</span>
              </button>
              <button
                className="btn danger"
                type="button"
                onClick={() =>
                  void onResolve({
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
        ))
      )}

      {history.length > 0 && (
        <>
          <div className="title-sm" style={{ marginTop: 6 }}>最近审批记录</div>
          {history.map((apr) => (
            <div key={apr.id} className="card" style={{ padding: '10px 12px' }}>
              <div className="card-header" style={{ marginBottom: 4 }}>
                <span style={{ fontWeight: 600 }}>{apr.title}</span>
                <span className={`badge ${apr.state === 'approved' ? 'ok' : 'danger'}`}>
                  {apr.state}
                </span>
              </div>
              <div className="muted mono">
                {formatAddress(apr.address)} · {apr.commandOrAction}
              </div>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

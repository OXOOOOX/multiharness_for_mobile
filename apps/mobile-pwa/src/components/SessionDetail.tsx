import { useState } from 'react';
import {
  formatAddress,
  type ApprovalRequest,
  type ResolveApprovalInput,
  type SessionEvent,
  type SessionSummary,
} from '@multiharness/protocol';
import { ArrowLeft, Check, Send, ShieldAlert, Square, Wrench, X } from 'lucide-react';

interface SessionDetailProps {
  session: SessionSummary;
  events: SessionEvent[];
  pendingApprovals: ApprovalRequest[];
  onBack: () => void;
  onSendPrompt: (sessionId: string, prompt: string) => Promise<void>;
  onAbort: (sessionId: string) => Promise<void>;
  onResolveApproval: (input: ResolveApprovalInput) => Promise<void>;
}

function renderPatchLines(patch: string) {
  return patch.split(/\r?\n/).map((line, i) => {
    let cls = '';
    if (line.startsWith('+') && !line.startsWith('+++')) cls = 'diff-line-add';
    else if (line.startsWith('-') && !line.startsWith('---')) cls = 'diff-line-del';
    else if (line.startsWith('@@')) cls = 'diff-line-hunk';
    return (
      <div key={i} className={cls}>
        {line || ' '}
      </div>
    );
  });
}

export function SessionDetail({
  session,
  events,
  pendingApprovals,
  onBack,
  onSendPrompt,
  onAbort,
  onResolveApproval,
}: SessionDetailProps) {
  const [promptText, setPromptText] = useState('');
  const [sending, setSending] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!promptText.trim() || sending) return;
    setSending(true);
    try {
      await onSendPrompt(session.sessionId, promptText.trim());
      setPromptText('');
    } finally {
      setSending(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="card">
        <div className="row-gap" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
          <button className="btn" type="button" onClick={onBack} style={{ minHeight: 34, padding: '4px 10px' }}>
            <ArrowLeft size={15} />
            <span>返回</span>
          </button>

          <div className="row-gap">
            <span className={`badge ${session.status}`}>{session.status}</span>
            {(session.status === 'running' || session.status === 'awaiting_approval') && (
              <button
                className="btn danger"
                type="button"
                onClick={() => void onAbort(session.sessionId)}
                style={{ minHeight: 34, padding: '4px 10px' }}
              >
                <Square size={13} />
                <span>中止</span>
              </button>
            )}
          </div>
        </div>

        <div className="title-sm">{session.title}</div>
        <div className="muted mono" style={{ marginTop: 4 }}>
          {formatAddress(session.address)} · {session.cwd}
        </div>
      </div>

      {pendingApprovals.map((apr) => (
        <div key={apr.id} className="card" style={{ borderColor: 'rgba(251, 191, 36, 0.55)' }}>
          <div className="row-gap" style={{ marginBottom: 6 }}>
            <ShieldAlert size={16} color="#fbbf24" />
            <span className="title-sm">{apr.title}</span>
            <span className="badge warn">{apr.risk.toUpperCase()}</span>
          </div>
          <p style={{ margin: '4px 0 8px' }}>{apr.description}</p>
          <div className="code-block" style={{ marginBottom: 8 }}>{apr.commandOrAction}</div>
          {apr.diffPreview && (
            <div className="code-block" style={{ marginBottom: 8 }}>
              {renderPatchLines(apr.diffPreview)}
            </div>
          )}
          <div className="row-gap">
            <button
              className="btn ok"
              type="button"
              onClick={() => void onResolveApproval({ approvalId: apr.id, decision: 'approve' })}
            >
              <Check size={15} />
              <span>批准放行</span>
            </button>
            <button
              className="btn danger"
              type="button"
              onClick={() => void onResolveApproval({ approvalId: apr.id, decision: 'deny' })}
            >
              <X size={15} />
              <span>拒绝</span>
            </button>
          </div>
        </div>
      ))}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {events.map((ev) => {
          if (ev.type === 'chunk') {
            return (
              <div key={ev.id} className="card" style={{ padding: '10px 12px' }}>
                <div className="muted" style={{ marginBottom: 4, fontWeight: 600 }}>
                  {ev.role === 'system' ? '指令' : ev.role === 'stderr' ? 'STDERR' : '输出'}
                </div>
                <div className="mono" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 13 }}>
                  {ev.text}
                </div>
              </div>
            );
          }

          if (ev.type === 'tool_call' || ev.type === 'tool_result') {
            return (
              <details key={ev.id} className="card" style={{ padding: '10px 12px' }}>
                <summary className="row-gap" style={{ cursor: 'pointer', listStyle: 'none' }}>
                  <Wrench size={14} color="#38bdf8" />
                  <span className="mono" style={{ fontWeight: 600 }}>{ev.toolName}</span>
                  <span className={`badge ${ev.type === 'tool_call' ? 'accent' : ev.ok ? 'ok' : 'danger'}`}>
                    {ev.type === 'tool_call' ? '调用中' : ev.ok ? '成功' : '异常'}
                  </span>
                </summary>
                <div className="code-block" style={{ marginTop: 8 }}>
                  {ev.type === 'tool_call' ? ev.argsPreview : ev.outputPreview}
                </div>
              </details>
            );
          }

          if (ev.type === 'diff') {
            return (
              <div key={ev.id} className="card" style={{ padding: '10px 12px' }}>
                <div className="title-sm" style={{ marginBottom: 6 }}>{ev.summary}</div>
                <div className="code-block">{renderPatchLines(ev.patch)}</div>
              </div>
            );
          }

          if (ev.type === 'error') {
            return (
              <div key={ev.id} className="error-banner">
                {ev.message}
              </div>
            );
          }

          return null;
        })}
      </div>

      <form className="composer-sticky" onSubmit={(e) => void handleSubmit(e)}>
        <div className="row-gap">
          <input
            className="input"
            placeholder="向当前智能体追加指令..."
            value={promptText}
            onChange={(e) => setPromptText(e.target.value)}
            style={{ flex: 1 }}
          />
          <button className="btn primary" type="submit" disabled={sending || !promptText.trim()}>
            <Send size={15} />
            <span>发送</span>
          </button>
        </div>
      </form>
    </div>
  );
}

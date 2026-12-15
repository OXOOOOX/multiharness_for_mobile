import { useMemo, useState } from 'react';
import {
  HARNESS_LABELS,
  formatAddress,
  type ArtifactKind,
  type CollabTask,
  type CollabWorkflowPresetInput,
  type HarnessKind,
  type HostInfo,
  type MailboxEndpoint,
  type MailboxMessage,
  type SendMailboxInput,
  type SessionSummary,
} from '@multiharness/protocol';
import { ArrowRight, FileText, Mail, Play, Send, Sparkles } from 'lucide-react';

interface CollabViewProps {
  hosts: HostInfo[];
  sessions: SessionSummary[];
  tasks: CollabTask[];
  mailbox: MailboxMessage[];
  onLaunchPreset: (input: CollabWorkflowPresetInput) => Promise<CollabTask>;
  onSendMailbox: (input: SendMailboxInput) => Promise<MailboxMessage>;
}

function formatEndpointLabel(ep: MailboxEndpoint): string {
  if (ep === 'human') return '控制台';
  if (ep === 'broadcast') return '全部会话';
  return formatAddress(ep);
}

export function CollabView({
  hosts,
  sessions,
  tasks,
  mailbox,
  onLaunchPreset,
  onSendMailbox,
}: CollabViewProps) {
  const runnableHosts = useMemo(() => hosts.filter((h) => h.mode !== 'hub-only'), [hosts]);
  const onlineHosts = useMemo(() => runnableHosts.filter((h) => h.online), [runnableHosts]);
  const defaultHostA = onlineHosts[0]?.hostId ?? runnableHosts[0]?.hostId ?? '';
  const defaultHostB = onlineHosts[1]?.hostId ?? defaultHostA;

  const [title, setTitle] = useState('跨电脑多智能体协同任务');
  const [goal, setGoal] = useState('设计并实现轻量健康检查与配置校验模块，并输出评审摘要。');
  const [plannerHost, setPlannerHost] = useState(defaultHostA);
  const [plannerHarness, setPlannerHarness] = useState<HarnessKind>('simulator');
  const [coderHost, setCoderHost] = useState(defaultHostB);
  const [coderHarness, setCoderHarness] = useState<HarnessKind>('simulator');
  const [reviewerHost, setReviewerHost] = useState(defaultHostA);
  const [reviewerHarness, setReviewerHarness] = useState<HarnessKind>('simulator');
  const [plannerCwd, setPlannerCwd] = useState('');
  const [coderCwd, setCoderCwd] = useState('');
  const [reviewerCwd, setReviewerCwd] = useState('');
  const [requireHandoffApproval, setRequireHandoffApproval] = useState(true);
  const [launching, setLaunching] = useState(false);

  const [targetAddress, setTargetAddress] = useState('');
  const [msgTopic, setMsgTopic] = useState('跨机上下文补充');
  const [msgPayload, setMsgPayload] = useState('');
  const [attachName, setAttachName] = useState('');
  const [attachKind, setAttachKind] = useState<ArtifactKind>('markdown');
  const [attachContent, setAttachContent] = useState('');
  const [error, setError] = useState<string | null>(null);

  const handleLaunch = async (isDemo: boolean) => {
    setLaunching(true);
    setError(null);
    try {
      const hA = plannerHost || defaultHostA;
      const hB = coderHost || defaultHostB || hA;
      const hC = reviewerHost || defaultHostA || hA;
      await onLaunchPreset({
        title: isDemo ? '演示：跨电脑 Planner → Coder → Reviewer' : title,
        goal,
        useWorktree: false,
        requireHandoffApproval,
        planner: { hostId: hA, harness: isDemo ? 'simulator' : plannerHarness, cwd: plannerCwd.trim() || undefined },
        coder: { hostId: hB, harness: isDemo ? 'simulator' : coderHarness, cwd: coderCwd.trim() || undefined },
        reviewer: { hostId: hC, harness: isDemo ? 'simulator' : reviewerHarness, cwd: reviewerCwd.trim() || undefined },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLaunching(false);
    }
  };

  const handleSendMsg = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!msgPayload.trim()) return;
    setError(null);
    try {
      const to = targetAddress === 'broadcast' ? 'broadcast'
        : sessions.find((s) => formatAddress(s.address) === targetAddress)?.address;
      if (!to) throw new Error('请选择有效的投递目标。');
      const artifacts =
        attachName.trim() && attachContent.trim()
          ? [
              {
                name: attachName.trim(),
                kind: attachKind,
                mimeType: attachKind === 'json' ? 'application/json' : 'text/plain; charset=utf-8',
                content: attachContent,
              },
            ]
          : undefined;

      await onSendMailbox({
        from: 'human',
        to,
        topic: msgTopic.trim() || '协同指令',
        payload: msgPayload.trim(),
        artifacts,
        autoDeliver: true,
      });
      setMsgPayload('');
      setAttachName('');
      setAttachContent('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {error && <div className="error-banner">{error}</div>}

      <div className="card">
        <div className="card-header">
          <span className="title-sm">跨电脑多智能体编排 (Planner → Coder → Reviewer)</span>
          <button
            className="btn"
            type="button"
            disabled={launching || runnableHosts.length === 0}
            onClick={() => void handleLaunch(true)}
            style={{ minHeight: 34, padding: '4px 10px' }}
          >
            <Sparkles size={14} color="#a78bfa" />
            <span>一键演示</span>
          </button>
        </div>

        <p className="muted" style={{ marginTop: 0 }}>
          通过 Hub 自动接力摘要与 ≤1MB 轻量 Artifact（无需共享磁盘或重文件同步），支持把不同阶段指派给不同电脑与 Harness。
        </p>

        <div className="field">
          <label>任务标题</label>
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} />
        </div>

        <div className="field">
          <label>协作目标</label>
          <textarea className="textarea" rows={2} value={goal} onChange={(e) => setGoal(e.target.value)} />
        </div>

        <div className="grid-2" style={{ marginBottom: 10 }}>
          <div className="field" style={{ marginBottom: 0 }}>
            <label>1. Planner 主机 & 工具</label>
            <select className="select" value={plannerHost || defaultHostA} onChange={(e) => { setPlannerHost(e.target.value); setPlannerCwd(''); }} style={{ marginBottom: 6 }}>
              {runnableHosts.map((h) => (
                <option key={h.hostId} value={h.hostId}>{h.name}</option>
              ))}
            </select>
            <select className="select" value={plannerHarness} onChange={(e) => setPlannerHarness(e.target.value as HarnessKind)}>
              {(Object.keys(HARNESS_LABELS) as HarnessKind[]).map((k) => (
                <option key={k} value={k}>{HARNESS_LABELS[k]}</option>
              ))}
            </select>
            <input className="input" aria-label="规划主机的工作目录" placeholder="主机默认目录"
              value={plannerCwd} onChange={(e) => setPlannerCwd(e.target.value)} />
          </div>

          <div className="field" style={{ marginBottom: 0 }}>
            <label>2. Coder 主机 & 工具</label>
            <select className="select" value={coderHost || defaultHostB} onChange={(e) => { setCoderHost(e.target.value); setCoderCwd(''); }} style={{ marginBottom: 6 }}>
              {runnableHosts.map((h) => (
                <option key={h.hostId} value={h.hostId}>{h.name}</option>
              ))}
            </select>
            <select className="select" value={coderHarness} onChange={(e) => setCoderHarness(e.target.value as HarnessKind)}>
              {(Object.keys(HARNESS_LABELS) as HarnessKind[]).map((k) => (
                <option key={k} value={k}>{HARNESS_LABELS[k]}</option>
              ))}
            </select>
            <input className="input" aria-label="开发主机的工作目录" placeholder="主机默认目录"
              value={coderCwd} onChange={(e) => setCoderCwd(e.target.value)} />
          </div>

          <div className="field" style={{ marginBottom: 0 }}>
            <label>3. Reviewer 主机 & 工具</label>
            <select className="select" value={reviewerHost || defaultHostA} onChange={(e) => { setReviewerHost(e.target.value); setReviewerCwd(''); }} style={{ marginBottom: 6 }}>
              {runnableHosts.map((h) => (
                <option key={h.hostId} value={h.hostId}>{h.name}</option>
              ))}
            </select>
            <select className="select" value={reviewerHarness} onChange={(e) => setReviewerHarness(e.target.value as HarnessKind)}>
              {(Object.keys(HARNESS_LABELS) as HarnessKind[]).map((k) => (
                <option key={k} value={k}>{HARNESS_LABELS[k]}</option>
              ))}
            </select>
            <input className="input" aria-label="审查主机的工作目录" placeholder="主机默认目录"
              value={reviewerCwd} onChange={(e) => setReviewerCwd(e.target.value)} />
          </div>
        </div>

        <div className="row-gap" style={{ justifyContent: 'space-between' }}>
          <label className="row-gap" style={{ fontSize: 12 }}>
            <input
              type="checkbox"
              checked={requireHandoffApproval}
              onChange={(e) => setRequireHandoffApproval(e.target.checked)}
            />
            <span>阶段交接时人工审批</span>
          </label>
          <button
            className="btn primary"
            type="button"
            disabled={launching || runnableHosts.length === 0}
            onClick={() => void handleLaunch(false)}
          >
            <Play size={15} />
            <span>{launching ? '启动中…' : '启动协同'}</span>
          </button>
        </div>
      </div>

      {tasks.length > 0 && (
        <div className="card">
          <div className="title-sm" style={{ marginBottom: 8 }}>协同任务进度 ({tasks.length})</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {tasks.map((t) => (
              <div key={t.id} style={{ padding: 10, borderRadius: 10, background: 'var(--bg-elev)', border: '1px solid var(--border)' }}>
                <div className="card-header" style={{ marginBottom: 6 }}>
                  <span style={{ fontWeight: 600 }}>{t.title}</span>
                  <span className={`badge ${t.status}`}>{t.status}</span>
                </div>
                <div className="row-gap">
                  {t.steps.map((step, idx) => (
                    <div key={step.stepIndex} className="row-gap">
                      <span className={`badge ${step.status}`}>
                        {step.role} · {step.harness}@{step.hostId}
                      </span>
                      {idx < t.steps.length - 1 && <ArrowRight size={13} color="#64748b" />}
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="card">
        <div className="card-header">
          <span className="title-sm">
            <Mail size={15} style={{ verticalAlign: 'middle', marginRight: 6 }} />
            跨机 Mailbox 与轻量 Artifact 信箱 ({mailbox.length})
          </span>
        </div>

        <form onSubmit={(e) => void handleSendMsg(e)} style={{ marginBottom: 12 }}>
          <div className="grid-2">
            <div className="field">
              <label>投递目标</label>
              <select className="select" required value={targetAddress} onChange={(e) => setTargetAddress(e.target.value)}>
                <option value="" disabled>选择目标会话</option>
                <option value="broadcast">广播至全部活跃会话</option>
                {sessions.map((s) => (
                  <option key={formatAddress(s.address)} value={formatAddress(s.address)}>
                    {s.title} ({formatAddress(s.address)})
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>主题</label>
              <input className="input" value={msgTopic} onChange={(e) => setMsgTopic(e.target.value)} />
            </div>
          </div>

          <div className="field">
            <label>指令 / 交接内容</label>
            <textarea
              className="textarea"
              rows={2}
              placeholder="输入跨电脑传递的上下文或后续指令..."
              value={msgPayload}
              onChange={(e) => setMsgPayload(e.target.value)}
            />
          </div>

          <details style={{ marginBottom: 10 }}>
            <summary className="muted" style={{ cursor: 'pointer' }}>附带轻量文本 / JSON / Patch Artifact（≤1MB）</summary>
            <div className="grid-2" style={{ marginTop: 8 }}>
              <input
                className="input"
                placeholder="文件名（如 spec.md）"
                value={attachName}
                onChange={(e) => setAttachName(e.target.value)}
              />
              <select className="select" value={attachKind} onChange={(e) => setAttachKind(e.target.value as ArtifactKind)}>
                <option value="markdown">markdown</option>
                <option value="json">json</option>
                <option value="patch">patch</option>
                <option value="text">text</option>
              </select>
            </div>
            <textarea
              className="textarea mono"
              rows={3}
              style={{ marginTop: 8 }}
              placeholder="粘贴轻量规格、JSON 配置或 Diff 内容..."
              value={attachContent}
              onChange={(e) => setAttachContent(e.target.value)}
            />
          </details>

          <button className="btn primary" type="submit" disabled={!targetAddress || !msgPayload.trim()}>
            <Send size={14} />
            <span>投递 Mailbox</span>
          </button>
        </form>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {mailbox.slice().reverse().map((m) => (
            <div key={m.id} style={{ padding: 10, borderRadius: 10, background: 'var(--bg-elev)', border: '1px solid var(--border)' }}>
              <div className="card-header" style={{ marginBottom: 4 }}>
                <span style={{ fontWeight: 600 }}>{m.topic}</span>
                <span className={`badge ${m.delivered ? 'ok' : 'neutral'}`}>
                  {m.delivered ? '已投递' : '已记录'}
                </span>
              </div>
              <div className="muted mono" style={{ marginBottom: 6 }}>
                {formatEndpointLabel(m.from)} → {formatEndpointLabel(m.to)}
              </div>
              <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 13 }}>{m.payload}</div>
              {m.artifacts && m.artifacts.length > 0 && (
                <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {m.artifacts.map((art) => (
                    <details key={art.id} style={{ background: 'var(--bg)', padding: 8, borderRadius: 8, border: '1px solid var(--border)' }}>
                      <summary className="row-gap" style={{ cursor: 'pointer', fontSize: 12 }}>
                        <FileText size={13} color="#38bdf8" />
                        <span className="mono">{art.name}</span>
                        <span className="badge neutral">{art.kind} · {art.sizeBytes} B</span>
                      </summary>
                      <div className="code-block" style={{ marginTop: 6 }}>{art.content}</div>
                    </details>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

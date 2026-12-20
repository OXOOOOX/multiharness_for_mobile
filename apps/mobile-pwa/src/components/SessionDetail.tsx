import { useEffect, useMemo, useRef, useState } from 'react';
import {
  formatAddress,
  type ApprovalRequest,
  type LocateResult,
  type ObservationMode,
  type ObservationState,
  type ResolveApprovalInput,
  type SessionEvent,
  type SessionSummary,
  type WriteOwnership,
} from '@multiharness/protocol';
import {
  ArrowDown,
  ArrowLeft,
  Check,
  Copy,
  ExternalLink,
  GitBranch,
  Pause,
  Pencil,
  Play,
  RotateCcw,
  Send,
  ShieldAlert,
  Square,
  Wrench,
  X,
} from 'lucide-react';
import { clearDraft, loadDraft, saveDraft, type MultiHarnessApi } from '../lib/api';
import { observationModeLabels, ownershipLabels } from './NativeDetail';

interface SessionDetailProps {
  session: SessionSummary;
  events: SessionEvent[];
  pendingApprovals: ApprovalRequest[];
  api?: MultiHarnessApi;
  connected?: boolean;
  observation?: ObservationState;
  onBack: () => void;
  onSendPrompt: (sessionId: string, prompt: string) => Promise<void>;
  onAbort: (sessionId: string) => Promise<void>;
  onResolveApproval: (input: ResolveApprovalInput) => Promise<void>;
  onSelectSession?: (sessionId: string) => void;
  onSessionUpdated?: (session: SessionSummary) => void;
  onEventsReplaced?: (sessionId: string, events: SessionEvent[]) => void;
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

export function SessionApproval({ approval, onResolve, disabled = false }: {
  approval: ApprovalRequest;
  onResolve: SessionDetailProps['onResolveApproval'];
  disabled?: boolean;
}) {
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState('');
  const decide = async (decision: 'approve' | 'deny') => {
    setWaiting(true);
    setError('');
    try {
      await onResolve({ approvalId: approval.id, decision });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setWaiting(false);
    }
  };
  return (
    <section className="approval-sheet">
      <h3>
        <ShieldAlert size={17} />
        {approval.title}
        <span className={'badge ' + (approval.risk === 'high' ? 'danger' : 'warn')}>
          {{ high: '高风险', medium: '中风险', low: '低风险' }[approval.risk]}
        </span>
        {approval.scopeKind && <span className="badge accent">{scopeKindLabels[approval.scopeKind]}</span>}
      </h3>
      {approval.visibilityNotice && (
        <p className="error-banner" role="note" style={{ marginTop: 8 }}>
          {approval.visibilityNotice}
        </p>
      )}
      <p className="muted">{approval.description}</p>
      <pre className="code-block">{approval.commandOrAction}</pre>
      {(approval.planDigest || approval.targetCommit || approval.expiresAt) && (
        <div className="row-gap muted" style={{ fontSize: 12, marginTop: 6 }}>
          {approval.planDigest && <span className="mono">摘要 {approval.planDigest.slice(0, 12)}</span>}
          {approval.targetCommit && <span className="mono">Commit {approval.targetCommit.slice(0, 8)}</span>}
          {approval.expiresAt && <span>有效期至 {new Date(approval.expiresAt).toLocaleTimeString('zh-CN')}</span>}
        </div>
      )}
      {approval.diffPreview && <div className="code-block">{renderPatchLines(approval.diffPreview)}</div>}
      {error && <p role="alert" className="error-banner">{error}</p>}
      <div className="row-gap">
        <button type="button" className="btn ok" disabled={waiting || disabled} onClick={() => void decide('approve')}>
          <Check size={15} />批准放行
        </button>
        <button type="button" className="btn danger" disabled={waiting || disabled} onClick={() => void decide('deny')}>
          <X size={15} />拒绝
        </button>
      </div>
    </section>
  );
}

export function SessionDetail({
  session,
  events,
  pendingApprovals,
  api,
  connected = true,
  observation,
  onBack,
  onSendPrompt,
  onAbort,
  onResolveApproval,
  onSelectSession,
  onSessionUpdated,
  onEventsReplaced,
}: SessionDetailProps) {
  const draftKey = useMemo(() => `session:${session.sessionId}`, [session.sessionId]);
  const [promptText, setPromptText] = useState(() => loadDraft(draftKey));
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [locateInfo, setLocateInfo] = useState<LocateResult | null>(null);
  const [copiedLocate, setCopiedLocate] = useState(false);
  const [hasNewEvents, setHasNewEvents] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(session.title);
  const [editingEventId, setEditingEventId] = useState<string | null>(null);
  const [eventPromptDraft, setEventPromptDraft] = useState('');
  const [mutating, setMutating] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const isAtBottomRef = useRef(true);

  useEffect(() => {
    setTitleDraft(session.title);
    setEditingTitle(false);
    setEditingEventId(null);
  }, [session.sessionId, session.title]);

  useEffect(() => {
    setPromptText(loadDraft(draftKey));
  }, [draftKey]);

  const updatePrompt = (val: string) => {
    setPromptText(val);
    saveDraft(draftKey, val);
  };

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (isAtBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      setHasNewEvents(false);
    } else if (events.length) {
      setHasNewEvents(true);
    }
  }, [events.length]);

  const handleScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    isAtBottomRef.current = nearBottom;
    if (nearBottom) setHasNewEvents(false);
  };

  const scrollToBottom = () => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    isAtBottomRef.current = true;
    setHasNewEvents(false);
  };

  const report = (err: unknown) => setError(err instanceof Error ? err.message : String(err));

  const ownership: WriteOwnership =
    observation?.ownership ?? session.native?.ownership ?? 'platform';
  const mode: ObservationMode = !connected
    ? 'offline'
    : observation?.mode ?? session.native?.observationMode ?? 'live_events';
  const lastSuccessAt = observation?.lastSuccessAt ?? session.native?.lastSuccessAt ?? session.updatedAt;
  const gapReason = observation?.gapReason;

  const handleLocate = async () => {
    setError('');
    if (api && (session.harness === 'codex' || session.harness === 'gemini' || session.harness === 'deepseek' || session.harness === 'antigravity')) {
      try {
        const res = await api.native({
          action: 'locate',
          hostId: session.hostId,
          harness: session.harness,
          cwd: session.worktreePath || session.cwd,
          sessionId: session.sessionId,
          externalSessionId: session.externalSessionId,
        });
        if (res.locate) {
          setLocateInfo(res.locate);
          return;
        }
      } catch {
        // Fall through to manual hint
      }
    }
    setLocateInfo({
      ok: true,
      method: 'manual_hint',
      hostId: session.hostId,
      cwd: session.worktreePath || session.cwd,
      externalSessionId: session.externalSessionId,
      surface: session.harness,
      hint: '请在目标设备工作区目录中查看或打开该会话。',
      copyText: `${session.hostId} | ${session.worktreePath || session.cwd} | ${session.externalSessionId || session.sessionId}`,
    });
  };

  const handleCopyLocate = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedLocate(true);
      setTimeout(() => setCopiedLocate(false), 1600);
    } catch {
      setError('无法访问剪贴板，请手动复制。');
    }
  };

  const handleTogglePause = async () => {
    if (!api || !observation) return;
    try {
      await api.observePause(observation.subscriptionId, !observation.paused);
    } catch (err) {
      report(err);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!promptText.trim() || sending) return;
    setSending(true);
    setError('');
    try {
      await onSendPrompt(session.sessionId, promptText.trim());
      setPromptText('');
      clearDraft(draftKey);
    } catch (err) {
      report(err);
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
            <span className={'badge ' + (ownership === 'platform' ? 'accent' : 'warn')}>
              {ownershipLabels[ownership]}
            </span>
            <span className={'badge ' + (mode === 'live_events' ? 'ok' : mode === 'offline' ? 'warn' : '')}>
              {observationModeLabels[mode]}
            </span>
            <span className={`badge ${session.status}`}>{session.status}</span>
            {api && (
              <button
                className="btn"
                type="button"
                disabled={mutating}
                style={{ minHeight: 34, padding: '4px 10px' }}
                title="从当前会话创建独立分支（不修改原会话）"
                onClick={async () => {
                  setMutating(true);
                  setError('');
                  try {
                    const res = await api.forkSession(session.sessionId, {});
                    onSessionUpdated?.(res.session);
                    onEventsReplaced?.(res.session.sessionId, res.events);
                    onSelectSession?.(res.session.sessionId);
                  } catch (err) {
                    report(err);
                  } finally {
                    setMutating(false);
                  }
                }}
              >
                <GitBranch size={13} />
                <span>分支会话</span>
              </button>
            )}
            <button className="btn" type="button" style={{ minHeight: 34, padding: '4px 10px' }} onClick={() => void handleLocate()}>
              <ExternalLink size={13} />
              <span>在原端打开</span>
            </button>
            {api && observation && (
              <button className="btn" type="button" style={{ minHeight: 34, padding: '4px 10px' }} onClick={() => void handleTogglePause()}>
                {observation.paused ? <Play size={13} /> : <Pause size={13} />}
                <span>{observation.paused ? '继续监看' : '暂停监看'}</span>
              </button>
            )}
            {(session.status === 'running' || session.status === 'awaiting_approval') && (
              <button
                className="btn danger"
                type="button"
                onClick={() => void onAbort(session.sessionId).catch(report)}
                style={{ minHeight: 34, padding: '4px 10px' }}
              >
                <Square size={13} />
                <span>中止</span>
              </button>
            )}
          </div>
        </div>

        {editingTitle && api ? (
          <form
            className="row-gap"
            onSubmit={async (e) => {
              e.preventDefault();
              if (!titleDraft.trim() || mutating) return;
              setMutating(true);
              setError('');
              try {
                const updated = await api.updateSession(session.sessionId, { title: titleDraft.trim() });
                onSessionUpdated?.(updated);
                setEditingTitle(false);
              } catch (err) {
                report(err);
              } finally {
                setMutating(false);
              }
            }}
          >
            <input
              className="input"
              value={titleDraft}
              maxLength={160}
              onChange={(e) => setTitleDraft(e.target.value)}
              style={{ flex: 1, minHeight: 32 }}
            />
            <button className="btn primary" type="submit" disabled={mutating || !titleDraft.trim()} style={{ minHeight: 32, padding: '2px 10px' }}>保存</button>
            <button className="btn" type="button" disabled={mutating} onClick={() => { setTitleDraft(session.title); setEditingTitle(false); }} style={{ minHeight: 32, padding: '2px 10px' }}>取消</button>
          </form>
        ) : (
          <div className="row-gap">
            <div className="title-sm">{session.title}</div>
            {api && (
              <button
                type="button"
                className="icon-button"
                aria-label="重命名会话"
                title="重命名会话"
                style={{ width: 28, height: 28 }}
                onClick={() => setEditingTitle(true)}
              >
                <Pencil size={13} />
              </button>
            )}
            {session.branchLabel && <span className="badge accent">{session.branchLabel}</span>}
            {session.parentSessionId && (
              <button
                type="button"
                className="branch-chip"
                onClick={() => onSelectSession?.(session.parentSessionId!)}
              >
                <GitBranch size={12} />
                <span>来自 {session.parentSessionId.slice(0, 12)}</span>
              </button>
            )}
            {(session.rewindCount ?? 0) > 0 && (
              <span className="badge warn">已回退 {session.rewindCount} 次</span>
            )}
          </div>
        )}
        <div className="muted mono" style={{ marginTop: 4 }}>
          {formatAddress(session.address)} · {session.worktreePath || session.cwd}
          {lastSuccessAt && ` · 同步 ${new Date(lastSuccessAt).toLocaleTimeString('zh-CN')}`}
        </div>
        {gapReason && <div className="badge warn" style={{ marginTop: 6 }}>同步缺口：{gapReason}</div>}
        {locateInfo && (
          <div className="card" style={{ marginTop: 8, padding: '8px 10px', background: 'var(--bg-elev)' }}>
            <div className="row-gap" style={{ justifyContent: 'space-between' }}>
              <span style={{ fontSize: 12 }}>{locateInfo.hint}</span>
              <button className="btn" type="button" style={{ minHeight: 28, padding: '2px 8px', fontSize: 12 }}
                onClick={() => void handleCopyLocate(locateInfo.copyText)}>
                {copiedLocate ? <Check size={12} /> : <Copy size={12} />}
                <span>{copiedLocate ? '已复制' : '复制'}</span>
              </button>
            </div>
            <div className="mono muted" style={{ marginTop: 4 }}>{locateInfo.copyText}</div>
          </div>
        )}
      </div>

      {error && <p className="error-banner" role="alert">{error}</p>}
      {pendingApprovals.map((apr) => (
        <SessionApproval key={apr.id} approval={apr} onResolve={onResolveApproval} />
      ))}

      <div
        ref={listRef}
        onScroll={handleScroll}
        style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: '55dvh', overflowY: 'auto' }}
      >
        {events.map((ev, evIdx) => {
          if (ev.type === 'chunk') {
            const isPromptEvent = ev.role === 'system' && ev.text.startsWith('[Prompt] ');
            const rawPrompt = isPromptEvent ? ev.text.replace(/^\[Prompt\]\s*/, '').replace(/\n$/, '') : '';
            const isEditingThis = editingEventId === ev.id;
            const prevEventId = evIdx > 0 ? events[evIdx - 1].id : undefined;
            let turnEndEventId = ev.id;
            if (isPromptEvent) {
              for (let j = evIdx + 1; j < events.length; j++) {
                const nxt = events[j];
                if (nxt.type === 'chunk' && nxt.role === 'system' && nxt.text.startsWith('[Prompt] ')) break;
                turnEndEventId = nxt.id;
              }
            }
            const busySession = session.status === 'running' || session.status === 'awaiting_approval';
            return (
              <div key={ev.id} className="card" style={{ padding: '10px 12px' }}>
                <div className="row-gap" style={{ justifyContent: 'space-between', marginBottom: 4 }}>
                  <div className="muted" style={{ fontWeight: 600 }}>
                    {ev.role === 'system' ? '指令' : ev.role === 'stderr' ? 'STDERR' : '输出'}
                  </div>
                  {api && isPromptEvent && !isEditingThis && (
                    <div className="row-gap" style={{ gap: 4 }}>
                      <button
                        type="button"
                        className="turn-action-btn"
                        disabled={mutating}
                        onClick={() => {
                          setEditingEventId(ev.id);
                          setEventPromptDraft(rawPrompt);
                        }}
                      >
                        <Pencil size={12} />
                        <span>编辑并分支</span>
                      </button>
                      <button
                        type="button"
                        className="turn-action-btn"
                        disabled={mutating}
                        title="保留至本轮结束并新建分支"
                        onClick={async () => {
                          setMutating(true);
                          setError('');
                          try {
                            const res = await api.forkSession(session.sessionId, { upToEventId: turnEndEventId });
                            onSessionUpdated?.(res.session);
                            onEventsReplaced?.(res.session.sessionId, res.events);
                            onSelectSession?.(res.session.sessionId);
                          } catch (err) {
                            report(err);
                          } finally {
                            setMutating(false);
                          }
                        }}
                      >
                        <GitBranch size={12} />
                        <span>从此处分支</span>
                      </button>
                      <button
                        type="button"
                        className="turn-action-btn"
                        disabled={mutating || busySession || Boolean(session.native)}
                        title={
                          session.native
                            ? '原生外部会话不支持回退原端历史，请改用分支'
                            : busySession
                              ? '会话执行中，请先中止'
                              : '回退到本轮之前并将指令放回输入框'
                        }
                        onClick={async () => {
                          setMutating(true);
                          setError('');
                          try {
                            const res = await api.rewindSession(session.sessionId, { beforeEventId: ev.id });
                            onSessionUpdated?.(res.session);
                            onEventsReplaced?.(res.session.sessionId, res.events);
                            updatePrompt(rawPrompt);
                          } catch (err) {
                            report(err);
                          } finally {
                            setMutating(false);
                          }
                        }}
                      >
                        <RotateCcw size={12} />
                        <span>回退至此</span>
                      </button>
                    </div>
                  )}
                </div>
                {isEditingThis ? (
                  <div className="turn-edit-box">
                    <textarea
                      className="textarea"
                      rows={3}
                      value={eventPromptDraft}
                      onChange={(e) => setEventPromptDraft(e.target.value)}
                      disabled={mutating}
                    />
                    <div className="row-gap" style={{ justifyContent: 'flex-end', marginTop: 6 }}>
                      <button
                        type="button"
                        className="btn"
                        style={{ minHeight: 28, padding: '2px 8px', fontSize: 12 }}
                        onClick={() => setEditingEventId(null)}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="btn primary"
                        style={{ minHeight: 28, padding: '2px 8px', fontSize: 12 }}
                        disabled={mutating || !eventPromptDraft.trim()}
                        onClick={async () => {
                          if (!api) return;
                          setMutating(true);
                          setError('');
                          try {
                            const res = await api.forkSession(session.sessionId, {
                              upToEventId: prevEventId,
                              prompt: eventPromptDraft.trim(),
                            });
                            setEditingEventId(null);
                            onSessionUpdated?.(res.session);
                            onEventsReplaced?.(res.session.sessionId, res.events);
                            onSelectSession?.(res.session.sessionId);
                          } catch (err) {
                            report(err);
                          } finally {
                            setMutating(false);
                          }
                        }}
                      >
                        <GitBranch size={12} />
                        <span>创建分支并发送</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="mono" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 13 }}>
                    {ev.text}
                  </div>
                )}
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
        {hasNewEvents && (
          <button
            type="button"
            className="btn primary"
            onClick={scrollToBottom}
            style={{ position: 'sticky', bottom: 8, alignSelf: 'center' }}
          >
            <ArrowDown size={14} />有新消息
          </button>
        )}
      </div>

      <form className="composer-sticky" onSubmit={(e) => void handleSubmit(e)}>
        <div className="row-gap">
          <input
            className="input"
            placeholder="向当前智能体追加指令..."
            value={promptText}
            onChange={(e) => updatePrompt(e.target.value)}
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

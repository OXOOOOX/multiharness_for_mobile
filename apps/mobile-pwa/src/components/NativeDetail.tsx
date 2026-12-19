import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AntigravityThreadState,
  LocateResult,
  NativeMessage,
  NativeRequest,
  ObservationMode,
  ObservationState,
  ObservationTarget,
  SessionEvent,
  SessionSummary,
  SourceKind,
  WriteOwnership,
} from '@multiharness/protocol';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  LoaderCircle,
  Pause,
  Play,
  RefreshCw,
  ShieldAlert,
  Square,
  Wrench,
} from 'lucide-react';
import { clearDraft, getTabId, loadDraft, newRequestId, saveDraft } from '../lib/api';
import { antigravitySurfaceLabel } from '../lib/projects';
import { SessionApproval } from './SessionDetail';
import { assistantNames } from './AssistantView';
import { AgentIcon } from './AgentIcon';
import type { NativeProps } from './NativeSessions';

export type NativeTarget = Pick<
  NativeRequest,
  'hostId' | 'harness' | 'cwd' | 'externalSessionId' | 'sessionId' | 'accountScope' | 'sourceKind'
> & {
  title: string;
  antigravityThread?: AntigravityThreadState;
};

type Operation = 'preview' | 'takeover' | 'release' | 'refresh' | 'locate';

const stateLabel = {
  managed: '平台已接管',
  readonly: '只读跟随',
  releasing: '交接中',
  busy: '原端占用',
};

const statusLabel = {
  idle: '就绪',
  running: '执行中',
  awaiting_approval: '待审批',
  awaiting_input: '等待输入',
  completed: '已完成',
  failed: '失败',
  aborted: '已中止',
};

export const ownershipLabels: Record<WriteOwnership, string> = {
  native_client: '原端占用',
  platform: '平台已接管',
  handoff_pending: '交接中',
  unknown: '发送端待确认',
};

export const observationModeLabels: Record<ObservationMode, string> = {
  live_events: '实时跟随',
  snapshot_poll: '定时刷新',
  manual_preview: '手动预览',
  index_only: '仅索引',
  offline: '离线',
  unavailable: '离线',
};

const shortTime = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

export function Ownership({ session, ownership }: { session?: SessionSummary; ownership?: WriteOwnership }) {
  const effective = ownership ?? session?.native?.ownership;
  if (effective) {
    return (
      <span className={'badge ' + (effective === 'platform' ? 'accent' : effective === 'unknown' ? '' : 'warn')}>
        {effective === 'unknown' && <Eye size={13} />}
        {ownershipLabels[effective]}
      </span>
    );
  }
  const state = session?.native?.state ?? 'readonly';
  return (
    <span className={'badge ' + (state === 'managed' ? 'accent' : state === 'readonly' ? '' : 'warn')}>
      {state === 'readonly' && <Eye size={13} />}
      {stateLabel[state]}
    </span>
  );
}

function turnFrom(events: SessionEvent[]) {
  let prompt = '';
  let answer = '';
  let issue = '';
  const tools = new Map<string, Extract<SessionEvent, { type: 'tool_call' | 'tool_result' }>>();
  for (const event of events) {
    if (event.type === 'chunk' && event.role === 'system' && event.text.startsWith('[Prompt] ')) {
      prompt = event.text.slice(9).trim();
      answer = '';
      issue = '';
      tools.clear();
    } else if (event.type === 'chunk' && event.role === 'assistant') answer += event.text;
    else if (event.type === 'error') issue = event.message;
    else if (event.type === 'tool_call' || event.type === 'tool_result') tools.set(event.callId, event);
  }
  return { prompt, answer, issue, tools: [...tools.values()] };
}

function Message({ message, agent, model }: { message: NativeMessage; agent: string; model?: string }) {
  if (message.role === 'user') return <div className="question"><div className="job-text">{message.text}</div></div>;
  return (
    <>
      <div className="reply-head"><AgentIcon harness={agent} model={model} size={30} /><strong>{agent}</strong></div>
      <div className="job-text reply-body">{message.text}</div>
    </>
  );
}

function defaultSourceKind(harness: NativeTarget['harness']): SourceKind {
  if (harness === 'codex') return 'codex_desktop';
  if (harness === 'gemini') return 'gemini_cli';
  if (harness === 'antigravity') return 'antigravity_cli';
  return 'dsh';
}

function mergeObservedMessages(base: NativeMessage[], observed?: ObservationState): NativeMessage[] {
  if (!observed?.messages?.length) return base;
  return observed.messages
    .slice()
    .sort((a, b) => a.seq - b.seq)
    .map((m) => ({
      role: m.role,
      text: m.text,
      messageId: m.messageId,
      revision: m.revision,
      seq: m.seq,
      createdAt: m.createdAt,
    }));
}

export function NativeDetail({
  target,
  onBack,
  connected,
  hosts,
  sessions,
  approvals,
  events,
  observations = {},
  antigravityThreads = [],
  onResolve,
  api,
  onSession,
  onAntigravityUpdated,
}: NativeProps & { target: NativeTarget; onBack: () => void }) {
  const { hostId, harness, cwd } = target;
  const host = hosts.find(h => h.hostId === hostId);
  const adapter = host?.harnesses.find(h => h.kind === harness);
  const online = Boolean(connected && host?.online);

  const liveAgThread = target.antigravityThread
    ? antigravityThreads.find(
        (t) =>
          t.bindingId === target.antigravityThread!.bindingId &&
          t.conversationId === target.antigravityThread!.conversationId,
      ) ?? target.antigravityThread
    : undefined;
  const isAntigravity = Boolean(liveAgThread || target.sourceKind?.startsWith('antigravity'));

  const [boundId, setBoundId] = useState(target.sessionId);
  const session = isAntigravity
    ? undefined
    : sessions.find(
        (s) =>
          s.native &&
          s.hostId === hostId &&
          s.harness === harness &&
          (boundId
            ? s.sessionId === boundId
            : s.cwd === cwd && target.externalSessionId && s.externalSessionId === target.externalSessionId),
      );
  const sessionId = session?.sessionId ?? boundId;
  const externalSessionId = liveAgThread?.conversationId ?? session?.externalSessionId ?? target.externalSessionId;
  const state = session?.native?.state ?? 'readonly';
  const managed = !isAntigravity && state === 'managed';
  const working = Boolean(session && ['running', 'awaiting_approval'].includes(session.status));
  const agent = isAntigravity
    ? `Antigravity (${liveAgThread ? antigravitySurfaceLabel(liveAgThread.surface) : 'Desktop'})`
    : assistantNames[harness];
  const model = session?.model ?? adapter?.defaultModel;
  const pending = approvals.filter(
    (a) =>
      a.state === 'pending' &&
      a.sessionId === sessionId &&
      a.address.hostId === hostId &&
      a.address.harness === harness &&
      a.address.sessionId === sessionId,
  );

  const draftKey = useMemo(
    () => `native:${JSON.stringify([hostId, target.sourceKind ?? harness, target.accountScope ?? '', cwd, externalSessionId ?? sessionId ?? ''])}`,
    [hostId, target.sourceKind, harness, target.accountScope, cwd, externalSessionId, sessionId],
  );

  const [messages, setMessages] = useState<NativeMessage[]>([]);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [operation, setOperation] = useState<Operation | null>(null);
  const [sending, setSending] = useState(false);
  const [prompt, setPrompt] = useState(() => loadDraft(draftKey));
  const [leaseToken, setLeaseToken] = useState<string | undefined>(undefined);
  const [copiedId, setCopiedId] = useState(false);
  const [copiedLocate, setCopiedLocate] = useState(false);
  const [locateResult, setLocateResult] = useState<LocateResult | null>(liveAgThread?.locate ?? null);
  const [handoffReleaseState, setHandoffReleaseState] = useState<'none' | 'released'>('none');
  const [subscriptionId, setSubscriptionId] = useState<string | null>(null);
  const [revokedObs, setRevokedObs] = useState(false);
  const [authorizingAg, setAuthorizingAg] = useState(false);
  const [hasNewMessages, setHasNewMessages] = useState(false);

  const history = useRef<HTMLDivElement>(null);
  const isAtBottomRef = useRef(true);
  const locked = useRef(false);
  const retry = useRef<{ text: string; id: string } | null>(null);
  const tabId = useMemo(() => getTabId(), []);

  useEffect(() => {
    setPrompt(loadDraft(draftKey));
  }, [draftKey]);

  const updatePrompt = (val: string) => {
    setPrompt(val);
    saveDraft(draftKey, val);
  };

  const live = turnFrom(
    ((sessionId && events[sessionId]) || []).filter(
      (e) => e.address.hostId === hostId && e.address.harness === harness && e.address.sessionId === sessionId,
    ),
  );

  const obsTarget: ObservationTarget | null = externalSessionId
    ? {
        hostId,
        accountScope: liveAgThread?.accountScope ?? target.accountScope ?? session?.accountScope,
        sourceKind: liveAgThread?.surface ?? target.sourceKind ?? session?.sourceKind ?? defaultSourceKind(harness),
        harness: isAntigravity ? undefined : harness,
        cwd,
        externalSessionId,
        sessionId,
      }
    : null;

  const activeObservation: ObservationState | undefined = useMemo(() => {
    if (subscriptionId && observations[subscriptionId]) {
      return observations[subscriptionId];
    }
    if (!externalSessionId) return undefined;
    return Object.values(observations).find(
      (o) =>
        o.target.hostId === hostId &&
        o.target.externalSessionId === externalSessionId &&
        o.target.cwd === cwd,
    );
  }, [subscriptionId, observations, externalSessionId, hostId, cwd]);

  const displayMessages = useMemo(() => {
    const merged = mergeObservedMessages(messages, activeObservation);
    return merged;
  }, [messages, activeObservation]);

  const effectiveOwnership: WriteOwnership = isAntigravity
    ? 'native_client'
    : activeObservation?.ownership ??
      session?.native?.ownership ??
      (state === 'managed'
        ? 'platform'
        : state === 'releasing'
          ? 'handoff_pending'
          : state === 'busy'
            ? 'native_client'
            : 'unknown');

  const effectiveMode: ObservationMode = !online
    ? 'offline'
    : liveAgThread
      ? liveAgThread.observationMode
      : activeObservation?.mode ??
        session?.native?.observationMode ??
        (managed ? 'live_events' : 'manual_preview');

  const effectiveLastSuccess = activeObservation?.lastSuccessAt ?? liveAgThread?.lastSuccessAt ?? session?.native?.lastSuccessAt;
  const effectiveGapReason = activeObservation?.gapReason ?? liveAgThread?.gapReason;
  const isStale = Boolean(activeObservation?.stale || effectiveMode === 'offline' || effectiveMode === 'unavailable');

  const disabled = !online || Boolean(operation) || sending || state === 'releasing';

  const request = useCallback(
    async (action: Exclude<Operation, 'locate'>) => {
      if (locked.current) return;
      if (isAntigravity) {
        if (!liveAgThread || !liveAgThread.authorizedRead) return;
        locked.current = true;
        setOperation(action);
        setError('');
        try {
          const slice = await api.readAntigravityThread(liveAgThread.bindingId, liveAgThread.conversationId);
          setMessages(
            slice.messages.map((m) => ({
              role: m.role,
              text: m.text,
              messageId: m.messageId,
              revision: m.revision,
              seq: m.seq,
              createdAt: m.createdAt,
            })),
          );
          if (slice.gapReason) setNote(slice.gapReason);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          locked.current = false;
          setOperation(null);
        }
        return;
      }

      locked.current = true;
      setOperation(action);
      setError('');
      try {
        const res = await api.native({
          action,
          hostId,
          harness,
          cwd,
          sessionId,
          externalSessionId,
          accountScope: target.accountScope ?? session?.accountScope,
          sourceKind: target.sourceKind ?? session?.sourceKind,
          tabId: action === 'takeover' || action === 'release' ? tabId : undefined,
          leaseToken: action === 'release' ? leaseToken : undefined,
        });
        if (res.session) {
          const s = res.session;
          if (
            !s.native ||
            s.hostId !== hostId ||
            s.harness !== harness ||
            (sessionId && s.sessionId !== sessionId) ||
            (externalSessionId && s.externalSessionId !== externalSessionId)
          ) {
            throw new Error('会话身份不匹配，请重新发现会话。');
          }
          setBoundId(s.sessionId);
          onSession(s);
        }
        if (action === 'takeover') {
          if (res.lease?.leaseToken) setLeaseToken(res.lease.leaseToken);
          setHandoffReleaseState('none');
        }
        if (action === 'release') {
          setLeaseToken(undefined);
          setHandoffReleaseState('released');
        }
        if (res.messages) setMessages(res.messages);
        if (res.locate) setLocateResult(res.locate);
        setNote(res.note || '');
      } catch (err) {
        // Keep unsent draft intact in localStorage on busy lock / takeover conflict.
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        locked.current = false;
        setOperation(null);
      }
    },
    [
      api,
      isAntigravity,
      liveAgThread,
      hostId,
      harness,
      cwd,
      sessionId,
      externalSessionId,
      target.accountScope,
      target.sourceKind,
      session?.accountScope,
      session?.sourceKind,
      tabId,
      leaseToken,
      onSession,
    ],
  );

  // Locate in native client without ever taking over, sending, or creating a session.
  const handleLocate = useCallback(async () => {
    if (!online || operation) return;
    setOperation('locate');
    setError('');
    try {
      const res = isAntigravity && liveAgThread
        ? await api.locateAntigravityThread(liveAgThread.bindingId, liveAgThread.conversationId)
        : (
            await api.native({
              action: 'locate',
              hostId,
              harness,
              cwd,
              sessionId,
              externalSessionId,
              accountScope: target.accountScope ?? session?.accountScope,
              sourceKind: target.sourceKind ?? session?.sourceKind,
            })
          ).locate ?? null;
      if (res) {
        setLocateResult(res);
      } else {
        setLocateResult({
          ok: false,
          method: 'manual_hint',
          hostId,
          cwd,
          externalSessionId,
          surface: agent,
          hint: '未返回快捷跳转链接，请使用下方主机、目录与原生 ID 在原端定位。',
          copyText: `${host?.name || hostId} | ${cwd} | ${externalSessionId || sessionId || ''}`,
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setOperation(null);
    }
  }, [
    online,
    operation,
    isAntigravity,
    liveAgThread,
    api,
    hostId,
    harness,
    cwd,
    sessionId,
    externalSessionId,
    target.accountScope,
    target.sourceKind,
    session?.accountScope,
    session?.sourceKind,
    agent,
    host?.name,
  ]);

  // Release and open in native client ("交还并打开原端"): check release first, then locate, then resume observation.
  const handleReleaseAndLocate = async () => {
    if (disabled || working || pending.length || isAntigravity) return;
    await request('release');
    try {
      const locateRes = await api.native({
        action: 'locate',
        hostId,
        harness,
        cwd,
        sessionId,
        externalSessionId,
        accountScope: target.accountScope ?? session?.accountScope,
        sourceKind: target.sourceKind ?? session?.sourceKind,
      });
      if (locateRes.locate) setLocateResult(locateRes.locate);
    } catch {
      // Locate failure never reverts release; user can still retry opening.
    }
    if (obsTarget && connected && !revokedObs) {
      void api.observeSubscribe(obsTarget).then((st) => setSubscriptionId(st.subscriptionId)).catch(() => {});
    }
  };

  // A read-only request is the only automatic operation. Never load or claim a writer on selection.
  useEffect(() => {
    if (!online || working || !externalSessionId) return;
    if (isAntigravity && !liveAgThread?.authorizedRead) return;
    const timer = setTimeout(() => void request(sessionId ? 'refresh' : 'preview'), 0);
    return () => clearTimeout(timer);
  }, [online, working, session?.status, externalSessionId, sessionId, isAntigravity, liveAgThread?.authorizedRead, request]);

  // Subscribe to WS read-only observation when connected & authorized; unsubscribe on leave.
  useEffect(() => {
    if (!connected || !online || !obsTarget || revokedObs) return;
    if (isAntigravity && !liveAgThread?.authorizedRead) return;
    let active = true;
    let subId: string | null = null;
    api
      .observeSubscribe(obsTarget)
      .then((st) => {
        if (!active) {
          void api.observeUnsubscribe(st.subscriptionId).catch(() => {});
          return;
        }
        subId = st.subscriptionId;
        setSubscriptionId(st.subscriptionId);
      })
      .catch(() => {
        // Fallback to HTTP preview/refresh when hub WS observation isn't enabled for this source.
      });
    return () => {
      active = false;
      if (subId) {
        void api.observeUnsubscribe(subId).catch(() => {});
      }
      setSubscriptionId(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected, online, hostId, cwd, externalSessionId, isAntigravity, liveAgThread?.authorizedRead, revokedObs]);

  // Preserve scroll position when user is reading history; auto-scroll only when at bottom.
  useEffect(() => {
    const area = history.current;
    if (!area) return;
    if (isAtBottomRef.current) {
      area.scrollTop = area.scrollHeight;
      setHasNewMessages(false);
    } else if (displayMessages.length || live.answer) {
      setHasNewMessages(true);
    }
  }, [displayMessages, live.answer, pending.length, working]);

  const handleScroll = () => {
    const area = history.current;
    if (!area) return;
    const nearBottom = area.scrollHeight - area.scrollTop - area.clientHeight < 48;
    isAtBottomRef.current = nearBottom;
    if (nearBottom) setHasNewMessages(false);
  };

  const scrollToBottom = () => {
    const area = history.current;
    if (!area) return;
    area.scrollTop = area.scrollHeight;
    isAtBottomRef.current = true;
    setHasNewMessages(false);
  };

  const togglePauseObserve = async () => {
    if (!subscriptionId || !activeObservation) return;
    try {
      await api.observePause(subscriptionId, !activeObservation.paused);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRevokeObserve = async () => {
    if (!obsTarget) return;
    try {
      await api.revokeObservation(obsTarget);
      if (subscriptionId) {
        await api.observeUnsubscribe(subscriptionId).catch(() => {});
      }
      setSubscriptionId(null);
      setRevokedObs(true);
      setNote('已撤销此会话的只读观察，不再接收更新。');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const authorizeAntigravityThread = async () => {
    if (!liveAgThread || authorizingAg) return;
    setAuthorizingAg(true);
    setError('');
    try {
      const res = await api.editAntigravityBinding({
        action: 'authorize_thread',
        bindingId: liveAgThread.bindingId,
        conversationId: liveAgThread.conversationId,
      });
      if (res.threads && onAntigravityUpdated) onAntigravityUpdated(res.threads);
      setNote('已授权只读读取该 Antigravity 线程。');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAuthorizingAg(false);
    }
  };

  const act = async (abort = false) => {
    if (!sessionId || disabled || !managed || (!abort && (working || !prompt.trim()))) return;
    setSending(true);
    setError('');
    try {
      if (abort) {
        onSession(await api.abortSession(sessionId));
      } else {
        const text = prompt.trim();
        if (retry.current?.text !== text) retry.current = { text, id: newRequestId() };
        onSession(await api.sendPrompt(sessionId, text, retry.current.id, leaseToken));
        retry.current = null;
        setPrompt('');
        clearDraft(draftKey);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const copyText = async (val: string, kind: 'id' | 'locate') => {
    try {
      await navigator.clipboard.writeText(val);
      if (kind === 'id') {
        setCopiedId(true);
        setTimeout(() => setCopiedId(false), 1600);
      } else {
        setCopiedLocate(true);
        setTimeout(() => setCopiedLocate(false), 1600);
      }
    } catch {
      setError('无法访问剪贴板，请手动复制。');
    }
  };

  const notice = !online
    ? '设备已离线，重连后可刷新消息。'
    : isAntigravity
      ? liveAgThread?.writeDisabledReason || 'Antigravity 线程当前仅支持只读观察与原端定位。'
      : !adapter?.available
        ? adapter?.note || '请在执行设备上配置 Agent，再接管会话。'
        : note ||
          session?.native?.note ||
          (state === 'busy' ? '原客户端正在占用该会话。草稿已保留在本地，请先停止原端写入再尝试接管。' : '');

  const releaseVisibilityLabel =
    handoffReleaseState === 'released'
      ? session?.native?.visibility === 'verified_visible' && locateResult?.ok
        ? '已释放 · 原端已验证可见'
        : '已释放 · 原端待确认'
      : null;

  return (
    <section className="native-detail">
      <div className="native-header">
        <div className="native-controls">
          <button
            className="native-back"
            onClick={onBack}
            disabled={operation === 'takeover' || operation === 'release'}
          >
            <ArrowLeft size={16} />返回列表
          </button>

          <Ownership session={session} ownership={effectiveOwnership} />
          <span className={'badge ' + (isStale ? 'warn' : effectiveMode === 'live_events' ? 'ok' : '')}>
            {observationModeLabels[effectiveMode]}
          </span>
          {liveAgThread && (
            <span className="badge accent">
              {antigravitySurfaceLabel(liveAgThread.surface)}
              {liveAgThread.isImportCopy ? ' · 导入副本' : ''}
            </span>
          )}
          {session && <span className={'badge ' + session.status}>{statusLabel[session.status]}</span>}
          {releaseVisibilityLabel && <span className="badge ok">{releaseVisibilityLabel}</span>}

          <div className="row-gap">
            <button
              className="btn"
              type="button"
              disabled={!online || Boolean(operation)}
              onClick={() => void handleLocate()}
              title="仅在原端定位并打开，不接管也不发送"
            >
              <ExternalLink size={14} />在原端打开
            </button>
            <button
              className="btn"
              type="button"
              disabled={disabled || working || !externalSessionId || (isAntigravity && !liveAgThread?.authorizedRead)}
              onClick={() => void request(sessionId ? 'refresh' : 'preview')}
            >
              <RefreshCw className={operation === 'refresh' || operation === 'preview' ? 'spin' : ''} size={14} />
              刷新
            </button>
            {activeObservation && !revokedObs && (
              <>
                <button className="btn" type="button" onClick={() => void togglePauseObserve()}>
                  {activeObservation.paused ? <Play size={14} /> : <Pause size={14} />}
                  {activeObservation.paused ? '继续监看' : '暂停监看'}
                </button>
                <button className="btn" type="button" onClick={() => void handleRevokeObserve()}>
                  <EyeOff size={14} />撤销观察
                </button>
              </>
            )}
            {!isAntigravity && (managed || state === 'releasing' ? (
              <button
                className="btn"
                type="button"
                disabled={disabled || working || !!pending.length}
                onClick={() => void handleReleaseAndLocate()}
              >
                {operation === 'release' || state === 'releasing' ? '正在交还…' : '交还并打开原端'}
              </button>
            ) : (
              <button
                className="btn primary"
                type="button"
                disabled={disabled || working || !externalSessionId || !adapter?.available || !adapter.acp}
                onClick={() => void request('takeover')}
              >
                {operation === 'takeover' ? '正在交接…' : '在平台继续'}
              </button>
            ))}
          </div>
        </div>

        <h2 title={session?.title || target.title}>{session?.title || target.title || '未命名会话'}</h2>
        <div className="native-meta muted">
          <span>{host?.name || hostId} · {agent}</span>
          <span className="mono">{cwd}</span>
          {effectiveLastSuccess && (
            <span>最近同步 {shortTime.format(new Date(effectiveLastSuccess))}</span>
          )}
          {effectiveGapReason && <span className="badge warn">同步缺口：{effectiveGapReason}</span>}
        </div>
        {externalSessionId && (
          <div className="native-meta muted">
            原生 ID <span className="mono">{externalSessionId}</span>
            <button
              className="icon-button"
              aria-label={copiedId ? '已复制' : '复制原生 ID'}
              title={copiedId ? '已复制' : '复制原生 ID'}
              onClick={() => void copyText(externalSessionId, 'id')}
            >
              {copiedId ? <Check size={14} /> : <Copy size={14} />}
            </button>
          </div>
        )}
        {locateResult && (
          <div className="card" style={{ marginTop: 8, padding: '8px 12px', background: 'var(--bg-elev)' }}>
            <div className="row-gap" style={{ justifyContent: 'space-between' }}>
              <span style={{ fontSize: 13 }}>
                <strong>原端定位 ({locateResult.surface})</strong>：{locateResult.hint}
              </span>
              {locateResult.copyText && (
                <button className="btn" type="button" style={{ minHeight: 28, padding: '2px 8px', fontSize: 12 }}
                  onClick={() => void copyText(locateResult.copyText, 'locate')}>
                  {copiedLocate ? <Check size={13} /> : <Copy size={13} />}
                  <span>{copiedLocate ? '已复制定位信息' : '复制定位信息'}</span>
                </button>
              )}
            </div>
            {locateResult.copyText && (
              <div className="mono muted" style={{ marginTop: 4 }}>{locateResult.copyText}</div>
            )}
          </div>
        )}
        {isAntigravity && liveAgThread && !liveAgThread.authorizedRead && (
          <div className="card" style={{ marginTop: 8, padding: '10px 12px', borderColor: 'var(--accent)' }}>
            <div className="row-gap" style={{ justifyContent: 'space-between' }}>
              <span style={{ fontSize: 13 }}>
                <ShieldAlert size={14} style={{ verticalAlign: -2, marginRight: 5 }} />
                尚未授权读取此 Antigravity 线程的对话内容（当前仅显示索引元数据）。
              </span>
              <button
                className="btn primary"
                type="button"
                disabled={!online || authorizingAg}
                onClick={() => void authorizeAntigravityThread()}
              >
                {authorizingAg ? '授权中…' : '授权读取此线程'}
              </button>
            </div>
          </div>
        )}
        {notice && <p role="status" className="muted native-note">{notice}</p>}
        {error && <p role="alert" className="error-banner">{error}</p>}
      </div>

      <div className="chat-scroll" ref={history} onScroll={handleScroll} style={{ position: 'relative' }}>
        <div className="chat-content">
          {displayMessages.map((message, i) => (
            <Message key={message.messageId ?? `${message.seq ?? i}`} message={message} agent={agent} model={model} />
          ))}
          {!working && !displayMessages.length && !notice && !error && (
            <p className="muted">{operation ? '正在读取会话…' : '暂无可预览的消息。'}</p>
          )}
          {working && (
            <>
              {live.prompt && <Message message={{ role: 'user', text: live.prompt }} agent={agent} model={model} />}
              {live.answer && <Message message={{ role: 'assistant', text: live.answer }} agent={agent} model={model} />}
              {!pending.length && <p className="muted row-gap"><LoaderCircle className="spin" size={15} />处理中…</p>}
            </>
          )}
          {live.tools.map((tool) => (
            <details className="raw-output" key={tool.callId}>
              <summary><Wrench size={14} /> {tool.toolName} · {tool.type === 'tool_call' ? '调用' : tool.ok ? '成功' : '异常'}</summary>
              <pre>{tool.type === 'tool_call' ? tool.argsPreview : tool.outputPreview}</pre>
            </details>
          ))}
          {session?.latestDiff && (
            <details className="raw-output">
              <summary>查看最近的工作区变更</summary>
              <pre>{session.latestDiff}</pre>
            </details>
          )}
          {session?.status === 'failed' && (
            <p className="error-banner">
              {live.issue || session.lastMessagePreview || '本轮执行失败，请核对会话记录。'}
            </p>
          )}
          {pending.map((approval) => (
            <SessionApproval approval={approval} key={approval.id} disabled={!online} onResolve={onResolve} />
          ))}
        </div>
        {hasNewMessages && (
          <button
            type="button"
            className="btn primary"
            onClick={scrollToBottom}
            style={{ position: 'sticky', bottom: 12, alignSelf: 'center', marginBottom: 8, zIndex: 10 }}
          >
            <ArrowDown size={14} />有新消息
          </button>
        )}
      </div>

      {/* Preserve local draft composer even in readonly/busy/Antigravity modes; only enable Send when platform holds lease! */}
      <div className="composer-area">
        <form
          className="chat-composer"
          onSubmit={(e) => {
            e.preventDefault();
            void act();
          }}
        >
          <textarea
            aria-label={managed ? '继续原生对话' : '本地草稿（切换标签或等待交接期间自动保留）'}
            rows={2}
            maxLength={16000}
            value={prompt}
            disabled={sending}
            placeholder={
              managed
                ? working
                  ? '等待这一轮完成…'
                  : '继续与 ' + agent + ' 对话…（需点击发送才会提交）'
                : '可在此先写下草稿（自动保存，不会自动发送）。点击「在平台继续」完成交接后即可发送。'
            }
            onChange={(e) => updatePrompt(e.target.value)}
            onKeyDown={(e) => {
              if (managed && e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                void act();
              }
            }}
          />
          <div className="composer-actions">
            <span className="muted">
              {host?.name || hostId} · {agent}
              {!managed && prompt.trim() ? ' · 草稿已本地保存' : ''}
            </span>
            {managed ? (
              working ? (
                <button type="button" disabled={disabled} className="btn danger" onClick={() => void act(true)}>
                  <Square size={14} />中止
                </button>
              ) : (
                <button type="submit" disabled={disabled || !prompt.trim()} className="send" aria-label="发送消息">
                  <ArrowUp size={20} />
                </button>
              )
            ) : (
              <span className="badge">{isAntigravity ? '只读线程 · 不可在平台发送' : '只读中 · 仅草稿'}</span>
            )}
          </div>
        </form>
      </div>
    </section>
  );
}

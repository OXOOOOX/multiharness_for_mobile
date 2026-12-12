import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ApprovalRequest,
  ClientInboundFrame,
  CollabTask,
  CollabWorkflowPresetInput,
  CreateSessionInput,
  HostInfo,
  MailboxMessage,
  ResolveApprovalInput,
  SendMailboxInput,
  SessionEvent,
  SessionSummary,
  UsageAggregate,
} from '@multiharness/protocol';
import { BarChart3, Network, ShieldAlert, Terminal } from 'lucide-react';
import {
  MultiHarnessApi,
  loadConnectionConfig,
  saveConnectionConfig,
  type ConnectionConfig,
} from './lib/api';
import { HostBar } from './components/HostBar';
import { ConnectModal } from './components/ConnectModal';
import { SessionsView } from './components/SessionsView';
import { SessionDetail } from './components/SessionDetail';
import { ApprovalsView } from './components/ApprovalsView';
import { CollabView } from './components/CollabView';
import { UsageView } from './components/UsageView';

type TabKey = 'sessions' | 'approvals' | 'collab' | 'usage';

function upsertById<T>(items: T[], next: T, getId: (x: T) => string, prepend = true): T[] {
  const targetId = getId(next);
  const idx = items.findIndex((item) => getId(item) === targetId);
  if (idx === -1) {
    return prepend ? [next, ...items] : [...items, next];
  }
  const copy = items.slice();
  copy[idx] = next;
  return copy;
}

export function App() {
  const [connConfig, setConnConfig] = useState<ConnectionConfig>(() => loadConnectionConfig());
  const connRef = useRef(connConfig);
  connRef.current = connConfig;

  const api = useMemo(() => new MultiHarnessApi(() => connRef.current), []);

  const [wsStatus, setWsStatus] = useState<
    'connecting' | 'connected' | 'disconnected' | 'unauthorized'
  >('connecting');
  const [tab, setTab] = useState<TabKey>('sessions');
  const [selectedHostId, setSelectedHostId] = useState<string>('all');
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [showConnectModal, setShowConnectModal] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);

  const [hosts, setHosts] = useState<HostInfo[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [mailbox, setMailbox] = useState<MailboxMessage[]>([]);
  const [tasks, setTasks] = useState<CollabTask[]>([]);
  const [usage, setUsage] = useState<UsageAggregate>({
    byHarness: [],
    byHost: [],
    totals: { promptTokens: 0, completionTokens: 0, totalTokens: 0, sessionCount: 0 },
  });
  const [eventsBySession, setEventsBySession] = useState<Record<string, SessionEvent[]>>({});

  const applyFrame = useCallback((frame: ClientInboundFrame) => {
    switch (frame.type) {
      case 'snapshot':
        setHosts(frame.snapshot.hosts);
        setSessions(frame.snapshot.sessions);
        setApprovals(frame.snapshot.approvals);
        setMailbox(frame.snapshot.mailbox);
        setTasks(frame.snapshot.tasks);
        setUsage(frame.snapshot.usage);
        setBannerError(null);
        break;
      case 'host_update':
        setHosts((prev) => upsertById(prev, frame.host, (h) => h.hostId, false));
        break;
      case 'session_update':
        setSessions((prev) => upsertById(prev, frame.session, (s) => s.sessionId, true));
        break;
      case 'session_event':
        setEventsBySession((prev) => {
          const list = prev[frame.event.sessionId] ?? [];
          if (list.some((e) => e.id === frame.event.id)) return prev;
          return { ...prev, [frame.event.sessionId]: [...list, frame.event] };
        });
        break;
      case 'approval_update':
        setApprovals((prev) => upsertById(prev, frame.approval, (a) => a.id, true));
        break;
      case 'mailbox_message':
        setMailbox((prev) => upsertById(prev, frame.message, (m) => m.id, false));
        break;
      case 'task_update':
        setTasks((prev) => upsertById(prev, frame.task, (t) => t.id, true));
        break;
      case 'usage_update':
        setUsage(frame.usage);
        break;
    }
  }, []);

  useEffect(() => {
    const disconnect = api.connectWs(applyFrame, (status) => {
      setWsStatus(status);
      if (status === 'unauthorized') {
        setShowConnectModal(true);
      }
    });
    return disconnect;
  }, [api, applyFrame, connConfig]);

  useEffect(() => {
    if (!activeSessionId) return;
    let cancelled = false;
    api
      .listSessionEvents(activeSessionId)
      .then((events) => {
        if (!cancelled) {
          setEventsBySession((prev) => ({ ...prev, [activeSessionId]: events }));
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setBannerError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeSessionId, api]);

  const pendingApprovalsCount = approvals.filter((a) => a.state === 'pending').length;
  const activeSession = sessions.find((s) => s.sessionId === activeSessionId) ?? null;

  const handleSaveConnect = (nextCfg: ConnectionConfig) => {
    saveConnectionConfig(nextCfg);
    setConnConfig({ ...nextCfg });
  };

  const handleCreateSession = async (input: CreateSessionInput) => {
    const created = await api.createSession(input);
    setSessions((prev) => upsertById(prev, created, (s) => s.sessionId, true));
    return created;
  };

  const handleSendPrompt = async (sessionId: string, prompt: string) => {
    await api.sendPrompt(sessionId, prompt);
  };

  const handleAbort = async (sessionId: string) => {
    await api.abortSession(sessionId);
  };

  const handleResolveApproval = async (input: ResolveApprovalInput) => {
    const updated = await api.resolveApproval(input);
    setApprovals((prev) => upsertById(prev, updated, (a) => a.id, true));
  };

  const handleSendMailbox = async (input: SendMailboxInput) => {
    const msg = await api.sendMailbox(input);
    setMailbox((prev) => upsertById(prev, msg, (m) => m.id, false));
    return msg;
  };

  const handleLaunchPreset = async (input: CollabWorkflowPresetInput) => {
    const task = await api.launchCollabPreset(input);
    setTasks((prev) => upsertById(prev, task, (t) => t.id, true));
    return task;
  };

  return (
    <div className="app-shell">
      <HostBar
        wsStatus={wsStatus}
        hosts={hosts}
        selectedHostId={selectedHostId}
        onSelectHost={(hostId) => {
          setSelectedHostId(hostId);
          setActiveSessionId(null);
        }}
        onOpenConnect={() => setShowConnectModal(true)}
      />

      <main className="main-area">
        {bannerError && <div className="error-banner">{bannerError}</div>}

        {tab === 'sessions' && activeSession ? (
          <SessionDetail
            session={activeSession}
            events={eventsBySession[activeSession.sessionId] ?? []}
            pendingApprovals={approvals.filter(
              (a) => a.sessionId === activeSession.sessionId && a.state === 'pending',
            )}
            onBack={() => setActiveSessionId(null)}
            onSendPrompt={handleSendPrompt}
            onAbort={handleAbort}
            onResolveApproval={handleResolveApproval}
          />
        ) : tab === 'sessions' ? (
          <SessionsView
            hosts={hosts}
            sessions={sessions}
            selectedHostId={selectedHostId}
            onSelectSession={(id) => setActiveSessionId(id)}
            onCreateSession={handleCreateSession}
          />
        ) : tab === 'approvals' ? (
          <ApprovalsView approvals={approvals} onResolve={handleResolveApproval} />
        ) : tab === 'collab' ? (
          <CollabView
            hosts={hosts}
            sessions={sessions}
            tasks={tasks}
            mailbox={mailbox}
            onLaunchPreset={handleLaunchPreset}
            onSendMailbox={handleSendMailbox}
          />
        ) : (
          <UsageView usage={usage} hosts={hosts} />
        )}
      </main>

      <nav className="bottom-nav">
        <button
          type="button"
          className={`nav-item ${tab === 'sessions' ? 'active' : ''}`}
          onClick={() => setTab('sessions')}
        >
          <Terminal size={19} />
          <span>会话</span>
        </button>

        <button
          type="button"
          className={`nav-item ${tab === 'approvals' ? 'active' : ''}`}
          onClick={() => setTab('approvals')}
        >
          <ShieldAlert size={19} />
          <span>审批</span>
          {pendingApprovalsCount > 0 && (
            <span className="nav-badge">{pendingApprovalsCount}</span>
          )}
        </button>

        <button
          type="button"
          className={`nav-item ${tab === 'collab' ? 'active' : ''}`}
          onClick={() => setTab('collab')}
        >
          <Network size={19} />
          <span>多机协同</span>
        </button>

        <button
          type="button"
          className={`nav-item ${tab === 'usage' ? 'active' : ''}`}
          onClick={() => setTab('usage')}
        >
          <BarChart3 size={19} />
          <span>HUD</span>
        </button>
      </nav>

      {showConnectModal && (
        <ConnectModal
          config={connConfig}
          onSave={handleSaveConnect}
          onClose={() => setShowConnectModal(false)}
        />
      )}
    </div>
  );
}

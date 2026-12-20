import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AntigravityBinding,
  AntigravityThreadState,
  ApprovalRequest,
  AssistantJob,
  AssistantMemoryState,
  ClientInboundFrame,
  CollabTask,
  CollabWorkflowPresetInput,
  CreateSessionInput,
  ExecutionPlan,
  ExperimentComparison,
  HostInfo,
  MailboxMessage,
  ObservationState,
  OrcaDraft,
  OrcaStatusResponse,
  PatchTransferRecord,
  ProjectBot,
  ProjectGroup,
  ResolveApprovalInput,
  SavedSuggestion,
  SendMailboxInput,
  SessionEvent,
  SessionSummary,
  SourceCapabilityProfile,
  SubmitJobInput,
  UsageAggregate,
} from '@multiharness/protocol';
import { FolderGit2, Menu, Pencil, Plus, Settings2, X } from 'lucide-react';
import {
  MultiHarnessApi,
  loadConnectionConfig,
  saveConnectionConfig,
  type ConnectionConfig,
} from './lib/api';
import { HostBar, HostDetail, navigation, type TabKey } from './components/HostBar';
import { AssistantView } from './components/AssistantView';
import { ConnectModal } from './components/ConnectModal';
import { AssistantMemoryModal } from './components/AssistantMemoryModal';
import { WorkspaceManagerModal, accessModeShort } from './components/WorkspaceManagerModal';
import { BotLinks } from './components/BotPanel';
import { ProjectSessions } from './components/ProjectSessions';
import type { NativeLink } from './components/NativeSessions';
import { SessionDetail } from './components/SessionDetail';
import { ApprovalsView } from './components/ApprovalsView';
import { CollabView } from './components/CollabView';
import { UsageView } from './components/UsageView';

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

// The POST response can arrive after a more recent progress event over WebSocket.
function mergeJob(jobs: AssistantJob[], job: AssistantJob) {
  const existing = jobs.find((j) => j.id === job.id);
  if (existing && existing.updatedAt >= job.updatedAt) return jobs;
  return upsertById(jobs, job, (j) => j.id);
}

export function App() {
  const [connConfig, setConnConfig] = useState<ConnectionConfig>(() => loadConnectionConfig());
  return <Workspace key={connConfig.hubBaseUrl} connConfig={connConfig} setConnConfig={setConnConfig} />;
}

function Workspace({
  connConfig,
  setConnConfig,
}: {
  connConfig: ConnectionConfig;
  setConnConfig: (cfg: ConnectionConfig) => void;
}) {
  const api = useMemo(() => new MultiHarnessApi(() => connConfig), [connConfig]);

  const [wsStatus, setWsStatus] = useState<
    'connecting' | 'connected' | 'disconnected' | 'unauthorized'
  >('connecting');
  const [tab, setTab] = useState<TabKey>('assistant');
  useEffect(() => {
    document.title = 'MultiHarness · ' + navigation[tab].label;
  }, [tab]);
  const [showNav, setShowNav] = useState(false);
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [jobs, setJobs] = useState<AssistantJob[]>([]);
  const [hubHostId, setHubHostId] = useState('');
  const [threadId, setThreadId] = useState<string | null>();
  const [selectedHostId, setSelectedHostId] = useState<string>('all');
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [projectRail, setProjectRail] = useState<HTMLDivElement | null>(null);
  const [groups, setGroups] = useState<ProjectGroup[]>([]);
  const [saved, setSaved] = useState<SavedSuggestion[]>([]);
  const [bots, setBots] = useState<ProjectBot[]>([]);
  const [botLink, setBotLink] = useState<{ id: string; opened: number }>();
  const [seed, setSeed] = useState<{ goal: string; cwd: string }>();
  const [retractedComposer, setRetractedComposer] = useState<{
    draft: string;
    attachedProjectIds: string[];
  } | null>(null);
  const [orcaDraft, setOrcaDraft] = useState<OrcaDraft | null>(null);
  const [nativeLink, setNativeLink] = useState<NativeLink>();
  const [showConnectModal, setShowConnectModal] = useState(false);
  const [showMemoryModal, setShowMemoryModal] = useState(false);
  const [assistantMemory, setAssistantMemory] = useState<AssistantMemoryState>({
    notes: '',
    items: [],
    updatedAt: '',
  });
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [workspaceModal, setWorkspaceModal] = useState<{
    open: boolean;
    editId?: string | null;
    create?: boolean;
  }>({ open: false });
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

  // Extended state (A1-E3)
  const [observations, setObservations] = useState<Record<string, ObservationState>>({});
  const [orcaStatus, setOrcaStatus] = useState<OrcaStatusResponse | null>(null);
  const [antigravityBindings, setAntigravityBindings] = useState<AntigravityBinding[]>([]);
  const [antigravityThreads, setAntigravityThreads] = useState<AntigravityThreadState[]>([]);
  const [plans, setPlans] = useState<ExecutionPlan[]>([]);
  const [patchTransfers, setPatchTransfers] = useState<PatchTransferRecord[]>([]);
  const [experiments, setExperiments] = useState<ExperimentComparison[]>([]);
  const [features, setFeatures] = useState<Record<string, boolean>>({});
  const [capabilities, setCapabilities] = useState<SourceCapabilityProfile[]>([]);

  const draftHandledRef = useRef(false);

  const mergeSession = useCallback((session: SessionSummary) => {
    setSessions((prev) => {
      const existing = prev.find((s) => s.sessionId === session.sessionId);
      if (
        existing &&
        (existing.hostId !== session.hostId ||
          existing.harness !== session.harness ||
          existing.updatedAt > session.updatedAt)
      ) {
        return prev;
      }
      return upsertById(prev, session, (s) => s.sessionId);
    });
  }, []);

  const applyFrame = useCallback(
    (frame: ClientInboundFrame) => {
      switch (frame.type) {
        case 'snapshot':
          setHubHostId(frame.snapshot.hubHostId);
          setJobs(frame.snapshot.jobs ?? []);
          setThreadId((current) =>
            current === undefined
              ? frame.snapshot.jobs?.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]?.threadId ?? null
              : current,
          );
          setGroups(frame.snapshot.projectGroups ?? []);
          if (frame.snapshot.assistantMemory) {
            setAssistantMemory(frame.snapshot.assistantMemory);
          }
          setBots(frame.snapshot.bots ?? []);
          setSaved(frame.snapshot.savedSuggestions ?? []);
          setHosts(frame.snapshot.hosts);
          setSessions(frame.snapshot.sessions);
          setApprovals(frame.snapshot.approvals);
          setMailbox(frame.snapshot.mailbox);
          setTasks(frame.snapshot.tasks);
          setUsage(frame.snapshot.usage);
          setBannerError(null);
          break;
        case 'bots':
          setBots(frame.bots);
          break;
        case 'project_groups':
          setGroups(frame.groups);
          break;
        case 'assistant_memory':
          setAssistantMemory(frame.memory);
          break;
        case 'saved_suggestions':
          setSaved(frame.items);
          break;
        case 'job_update':
          setJobs((prev) => upsertById(prev, frame.job, (j) => j.id));
          break;
        case 'jobs_snapshot':
          setJobs(frame.jobs);
          setThreadId((prev) => (prev && !frame.jobs.some((j) => j.threadId === prev) ? null : prev));
          break;
        case 'host_update':
          setHosts((prev) => upsertById(prev, frame.host, (h) => h.hostId, false));
          break;
        case 'hosts_snapshot':
          setHosts(frame.hosts);
          break;
        case 'session_update':
          mergeSession(frame.session);
          break;
        case 'session_event':
          setEventsBySession((prev) => {
            const list = prev[frame.event.sessionId] ?? [];
            if (list.some((e) => e.id === frame.event.id)) return prev;
            return { ...prev, [frame.event.sessionId]: [...list, frame.event] };
          });
          break;
        case 'session_events_replaced':
          setEventsBySession((prev) => ({ ...prev, [frame.sessionId]: frame.events }));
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
        case 'observation_snapshot':
          setObservations((prev) => ({
            ...prev,
            [frame.state.subscriptionId]: frame.state,
          }));
          break;
        case 'observation_delta':
          setObservations((prev) => ({
            ...prev,
            [frame.subscriptionId]: frame.state,
          }));
          break;
        case 'observation_closed':
          setObservations((prev) => {
            if (!prev[frame.subscriptionId]) return prev;
            const copy = { ...prev };
            delete copy[frame.subscriptionId];
            return copy;
          });
          break;
        case 'orca_update':
          setOrcaStatus(frame.status);
          break;
        case 'antigravity_update':
          setAntigravityThreads(frame.threads);
          break;
        case 'plan_update':
          setPlans((prev) => upsertById(prev, frame.plan, (p) => p.planId, true));
          break;
        case 'patch_transfer_update':
          setPatchTransfers((prev) => upsertById(prev, frame.transfer, (t) => t.transferId, true));
          break;
        case 'experiment_update':
          setExperiments((prev) => upsertById(prev, frame.experiment, (e) => e.experimentId, true));
          break;
        case 'features_update':
          setFeatures(frame.features);
          break;
      }
    },
    [mergeSession],
  );

  useEffect(() => {
    const disconnect = api.connectWs(applyFrame, (status) => {
      setWsStatus(status);
      if (status === 'unauthorized') {
        setShowConnectModal(true);
      }
    });
    return disconnect;
  }, [api, applyFrame, connConfig]);

  // Hydrate extended state & handle ?draftId= on connect
  useEffect(() => {
    if (wsStatus !== 'connected') return;
    void api.getFeatures().then(setFeatures).catch(() => {});
    void api.getCapabilities().then(setCapabilities).catch(() => {});
    void api.getOrcaStatus().then(setOrcaStatus).catch(() => {});
    void api
      .getAntigravityBindings()
      .then((res) => {
        setAntigravityBindings(res.bindings ?? []);
        setAntigravityThreads(res.threads ?? []);
      })
      .catch(() => {});
    void api.listPlans().then(setPlans).catch(() => {});
    void api.listPatchTransfers().then(setPatchTransfers).catch(() => {});
    void api.listExperiments().then(setExperiments).catch(() => {});

    if (!draftHandledRef.current) {
      const url = new URL(window.location.href);
      const draftId = url.searchParams.get('draftId');
      if (draftId) {
        draftHandledRef.current = true;
        url.searchParams.delete('draftId');
        window.history.replaceState({}, '', url.toString());
        void api
          .loadDraftById(draftId)
          .then((loaded) => {
            setOrcaDraft(loaded);
            setTab('assistant');
            setThreadId(null);
            setSeed({ goal: loaded.prompt, cwd: loaded.cwd });
          })
          .catch((err) => {
            setBannerError(err instanceof Error ? err.message : String(err));
          });
      }
    }
  }, [wsStatus, api]);

  useEffect(() => {
    if (activeProjectId && !groups.some((g) => g.id === activeProjectId)) {
      setActiveProjectId(null);
    }
  }, [activeProjectId, groups]);

  useEffect(() => {
    if (!deviceId && !showConnectModal && !showMemoryModal && !workspaceModal.open && !showNav) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setDeviceId(null);
        setShowConnectModal(false);
        setShowMemoryModal(false);
        setWorkspaceModal({ open: false });
        setShowNav(false);
      }
    };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [deviceId, showConnectModal, showMemoryModal, workspaceModal.open, showNav]);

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
  const device = hosts.find((host) => host.hostId === deviceId);
  const threads = useMemo(() => {
    const byThread = new Map<string, AssistantJob[]>();
    for (const job of jobs.slice().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const turns = byThread.get(job.threadId) ?? [];
      turns.push(job);
      byThread.set(job.threadId, turns);
    }
    return Array.from(byThread.values()).sort((a, b) =>
      b[b.length - 1].updatedAt.localeCompare(a[a.length - 1].updatedAt),
    );
  }, [jobs]);
  const current = threads.find((turns) => turns[0].threadId === threadId) ?? [];

  const navigate = (next: TabKey) => {
    setTab(next);
    setShowNav(false);
    setBannerError(null);
    setActiveSessionId(null);
    setNativeLink(undefined);
    setBotLink(undefined);
    setSeed(undefined);
    setRetractedComposer(null);
    setSelectedHostId('all');
  };

  const handleSubmit = async (input: SubmitJobInput) => {
    const job = await api.submitJob(input);
    setSeed((currentSeed) => (currentSeed === seed ? undefined : currentSeed));
    setRetractedComposer(null);
    setOrcaDraft(null);
    setJobs((prev) => mergeJob(prev, job));
    setThreadId((id) => (id === threadId ? job.threadId : id));
  };

  const handleSaveConnect = (nextCfg: ConnectionConfig) => {
    saveConnectionConfig(nextCfg);
    setConnConfig({ ...nextCfg });
  };

  const handleCreateSession = async (input: CreateSessionInput) => {
    const created = await api.createSession(input);
    mergeSession(created);
    return created;
  };

  const handleSendPrompt = async (sessionId: string, prompt: string) => {
    await api.sendPrompt(sessionId, prompt);
  };

  const handleAbort = async (sessionId: string) => {
    await api.abortSession(sessionId);
  };

  const handleResolveApproval = async (input: ResolveApprovalInput) => {
    try {
      const updated = await api.resolveApproval(input);
      setApprovals((prev) => upsertById(prev, updated, (a) => a.id, true));
      setBannerError(null);
    } catch (err) {
      if (tab === 'assistant' || tab === 'sessions') throw err;
      setBannerError(err instanceof Error ? err.message : String(err));
    }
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

  const handleProbeCapabilities = async (hostId: string) => {
    const next = await api.probeCapabilities(hostId);
    setCapabilities((prev) => {
      const others = prev.filter((p) => p.hostId !== hostId);
      return [...others, ...next];
    });
  };

  return (
    <div className={'app-shell' + (showNav ? ' show-nav' : '')}>
      <button className="icon-button menu-toggle" aria-label="打开导航" onClick={() => setShowNav(true)}>
        <Menu size={20} />
      </button>
      {showNav && <button className="nav-scrim" aria-label="收起导航" onClick={() => setShowNav(false)} />}
      <HostBar
        wsStatus={wsStatus}
        hosts={hosts}
        tab={tab}
        onTab={navigate}
        pending={pendingApprovalsCount}
        onSelectHost={(id) => {
          setDeviceId(id);
          setShowNav(false);
        }}
        onOpenConnect={() => {
          setShowConnectModal(true);
          setShowNav(false);
        }}
      >
        <BotLinks
          bots={bots}
          onChoose={(b) => {
            navigate('sessions');
            setBotLink({ id: b.id, opened: Date.now() });
          }}
        />
        {tab === 'sessions' ? (
          <div ref={setProjectRail} />
        ) : (() => {
          const threadMatchesProject = (turns: AssistantJob[], gid: string) =>
            turns.some(
              (j) =>
                j.projectGroupId === gid ||
                j.attachedProjectIds?.includes(gid) ||
                (j.plan?.kind === 'agent' && j.plan.projectGroupId === gid),
            );
          const activeProject = activeProjectId
            ? groups.find((g) => g.id === activeProjectId)
            : undefined;
          const filteredThreads = activeProject
            ? threads.filter((turns) => threadMatchesProject(turns, activeProject.id))
            : threads;
          const countForProject = (gid: string) =>
            threads.filter((turns) => threadMatchesProject(turns, gid)).length;
          return (
            <>
              <section className="rail-group projects-rail">
                <div className="rail-group-head">
                  <h2>项目</h2>
                  <div className="rail-head-actions">
                    <button
                      type="button"
                      className="rail-mini-btn"
                      title="新建项目"
                      aria-label="新建项目"
                      onClick={() => {
                        setWorkspaceModal({ open: true, create: true });
                        setShowNav(false);
                      }}
                    >
                      <Plus size={14} />
                    </button>
                    <button
                      type="button"
                      className="rail-mini-btn"
                      title="管理全部项目与工作目录"
                      aria-label="管理项目"
                      onClick={() => {
                        setWorkspaceModal({ open: true });
                        setShowNav(false);
                      }}
                    >
                      <Settings2 size={14} />
                    </button>
                  </div>
                </div>
                <button
                  type="button"
                  aria-current={tab === 'assistant' && !activeProjectId ? 'true' : undefined}
                  onClick={() => {
                    navigate('assistant');
                    setActiveProjectId(null);
                  }}
                >
                  <span>全部对话</span>
                  <span className="ws-rail-count">{threads.length}</span>
                </button>
                {groups.length === 0 ? (
                  <button
                    type="button"
                    className="workspace-rail-btn"
                    onClick={() => {
                      setWorkspaceModal({ open: true, create: true });
                      setShowNav(false);
                    }}
                  >
                    <Plus size={15} />
                    <span>新建第一个项目</span>
                  </button>
                ) : (
                  groups.map((g) => {
                    const gAccess = g.accessMode;
                    const gCount = countForProject(g.id);
                    return (
                      <div key={g.id} className="project-rail-row">
                        <button
                          type="button"
                          className="project-rail-main"
                          title={g.note || g.name}
                          aria-current={tab === 'assistant' && activeProjectId === g.id ? 'true' : undefined}
                          onClick={() => {
                            navigate('assistant');
                            setActiveProjectId(g.id);
                            setSeed(undefined);
                            setRetractedComposer(null);
                            setOrcaDraft(null);
                            const matching = threads
                              .filter((turns) => threadMatchesProject(turns, g.id))
                              .sort((a, b) =>
                                b[b.length - 1].updatedAt.localeCompare(a[a.length - 1].updatedAt),
                              );
                            setThreadId(matching[0]?.[0].threadId ?? null);
                          }}
                        >
                          <FolderGit2 size={15} className="project-rail-icon" aria-hidden="true" />
                          <span className="project-rail-name">{g.name}</span>
                          {gAccess && gAccess !== 'approval_required' && (
                            <span className={'ws-perm-mini ' + gAccess}>
                              {accessModeShort[gAccess]}
                            </span>
                          )}
                          {gCount > 0 && <span className="ws-rail-count">{gCount}</span>}
                        </button>
                        <button
                          type="button"
                          className="project-rail-edit"
                          aria-label={`编辑项目 ${g.name}`}
                          title="编辑目录、权限与检索范围"
                          onClick={() => {
                            setWorkspaceModal({ open: true, editId: g.id });
                            setShowNav(false);
                          }}
                        >
                          <Pencil size={13} />
                        </button>
                      </div>
                    );
                  })
                )}
              </section>
              <section className="rail-group history">
                <h2>{activeProject ? `项目对话 · ${activeProject.name}` : '最近对话'}</h2>
                {!filteredThreads.length && (
                  <p className="rail-note">
                    {activeProject ? '该项目暂无对话，直接在右侧开始提问' : '暂无对话'}
                  </p>
                )}
                {filteredThreads.map((turns) => {
                  const first = turns[0];
                  const latest = turns[turns.length - 1];
                  return (
                    <button
                      key={first.threadId}
                      title={first.goal}
                      aria-current={tab === 'assistant' && threadId === first.threadId ? 'true' : undefined}
                      onClick={() => {
                        navigate('assistant');
                        setRetractedComposer(null);
                        setThreadId(first.threadId);
                      }}
                    >
                      <span>{first.goal}</span>
                      {latest.status === 'awaiting_approval' && <span className="dot warn" aria-label="待审批" />}
                      {['planning', 'dispatching', 'running'].includes(latest.status) && (
                        <span className="dot busy" aria-label="进行中" />
                      )}
                    </button>
                  );
                })}
              </section>
            </>
          );
        })()}
      </HostBar>
      <main className="main-area">
        {tab === 'assistant' ? (
          <AssistantView
            key={JSON.stringify([hubHostId, threadId ?? 'new'])}
            seed={threadId === null ? seed : undefined}
            retractedComposer={threadId === null ? retractedComposer : null}
            onConsumeRetracted={() => setRetractedComposer(null)}
            onRetractToNew={(payload) => {
              setSeed(undefined);
              setOrcaDraft(null);
              setRetractedComposer(payload);
              setThreadId(null);
            }}
            orcaDraft={orcaDraft}
            api={api}
            hubBaseUrl={connConfig.hubBaseUrl}
            hub={hosts.find((h) => h.hostId === hubHostId)}
            hosts={hosts}
            jobs={current}
            connected={wsStatus === 'connected'}
            approvals={approvals}
            plans={plans}
            experiments={experiments}
            sessions={sessions}
            groups={groups}
            assistantMemory={assistantMemory}
            onOpenMemory={() => setShowMemoryModal(true)}
            onMemoryUpdated={setAssistantMemory}
            activeProjectId={activeProjectId}
            onSelectProject={setActiveProjectId}
            onOpenWorkspaces={(opts) => setWorkspaceModal({ open: true, ...opts })}
            onPlanUpdated={(plan) => setPlans((prev) => upsertById(prev, plan, (p) => p.planId, true))}
            onExperimentUpdated={(exp) =>
              setExperiments((prev) => upsertById(prev, exp, (e) => e.experimentId, true))
            }
            onNative={(job, session) => {
              navigate('sessions');
              setNativeLink({ job, session });
            }}
            onSubmit={handleSubmit}
            onResolve={handleResolveApproval}
            onSelectThread={(nextThreadId) => {
              setSeed(undefined);
              setRetractedComposer(null);
              setOrcaDraft(null);
              setThreadId(nextThreadId);
            }}
            onNew={() => {
              setSeed(undefined);
              setRetractedComposer(null);
              setOrcaDraft(null);
              setThreadId(null);
            }}
          />
        ) : tab === 'sessions' ? (
          <ProjectSessions
            key={JSON.stringify([selectedHostId, nativeLink?.job.id, botLink?.opened])}
            bots={bots}
            initialBotId={botLink?.id}
            api={api}
            hostId={selectedHostId}
            hubHostId={hubHostId}
            hubBaseUrl={connConfig.hubBaseUrl}
            rail={projectRail}
            groups={groups}
            saved={saved}
            initial={nativeLink}
            hosts={hosts}
            connected={wsStatus === 'connected'}
            sessions={sessions}
            events={eventsBySession}
            approvals={approvals}
            observations={observations}
            orcaStatus={orcaStatus}
            antigravityBindings={antigravityBindings}
            antigravityThreads={antigravityThreads}
            patchTransfers={patchTransfers}
            features={features}
            onOrcaUpdated={setOrcaStatus}
            onAntigravityStateUpdated={(b, t) => {
              setAntigravityBindings(b);
              setAntigravityThreads(t);
            }}
            onPatchTransferUpdated={(rec) =>
              setPatchTransfers((prev) => upsertById(prev, rec, (t) => t.transferId, true))
            }
            onFeaturesUpdated={setFeatures}
            onResolve={handleResolveApproval}
            onSession={mergeSession}
            onCreateSession={handleCreateSession}
            onSelect={setActiveSessionId}
            onNavigate={() => setShowNav(false)}
            error={bannerError}
            onAssist={(goal, cwd) => {
              navigate('assistant');
              setThreadId(null);
              setSeed({ goal, cwd });
            }}
          >
            {activeSession && (
              <SessionDetail
                session={activeSession}
                api={api}
                connected={wsStatus === 'connected'}
                observation={Object.values(observations).find(
                  (o) => o.target.sessionId === activeSession.sessionId,
                )}
                events={(eventsBySession[activeSession.sessionId] ?? []).filter(
                  (e) =>
                    e.address.hostId === activeSession.hostId &&
                    e.address.harness === activeSession.harness,
                )}
                pendingApprovals={approvals.filter(
                  (a) =>
                    a.sessionId === activeSession.sessionId &&
                    a.state === 'pending' &&
                    a.address.hostId === activeSession.hostId &&
                    a.address.harness === activeSession.harness,
                )}
                onBack={() => setActiveSessionId(null)}
                onSendPrompt={handleSendPrompt}
                onAbort={handleAbort}
                onResolveApproval={handleResolveApproval}
                onSelectSession={setActiveSessionId}
                onSessionUpdated={mergeSession}
                onEventsReplaced={(sid, evs) =>
                  setEventsBySession((prev) => ({ ...prev, [sid]: evs }))
                }
              />
            )}
          </ProjectSessions>
        ) : (
          <>
            <header className="pane-title">
              <h1>{navigation[tab].label}</h1>
            </header>
            <div className="page-scroll">
              {bannerError && (
                <div className="error-banner" role="alert">
                  {bannerError}
                  <button
                    className="icon-button"
                    aria-label="关闭提示"
                    onClick={() => setBannerError(null)}
                  >
                    <X size={15} />
                  </button>
                </div>
              )}
              {tab === 'approvals' ? (
                <ApprovalsView
                  approvals={approvals}
                  onResolve={handleResolveApproval}
                  jobs={jobs}
                  hosts={hosts}
                  connected={wsStatus === 'connected'}
                />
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
            </div>
          </>
        )}
      </main>
      {device && (
        <HostDetail
          host={device}
          sessions={sessions}
          capabilities={capabilities}
          features={features}
          onProbeCapabilities={handleProbeCapabilities}
          onCheckNetwork={(hostId) => api.checkHostNetwork(hostId)}
          onClose={() => setDeviceId(null)}
          onSessions={() => {
            navigate('sessions');
            setSelectedHostId(device.hostId);
            setDeviceId(null);
          }}
        />
      )}
      {showConnectModal && (
        <ConnectModal
          config={connConfig}
          api={api}
          hosts={hosts}
          onSave={handleSaveConnect}
          onClose={() => setShowConnectModal(false)}
        />
      )}
      {showMemoryModal && (
        <AssistantMemoryModal
          api={api}
          memory={assistantMemory}
          onMemoryUpdated={setAssistantMemory}
          onClose={() => setShowMemoryModal(false)}
        />
      )}
      {workspaceModal.open && (
        <WorkspaceManagerModal
          api={api}
          hosts={hosts}
          groups={groups}
          initialEditGroupId={workspaceModal.editId ?? null}
          startInCreate={Boolean(workspaceModal.create)}
          onGroupsUpdated={setGroups}
          onClose={() => setWorkspaceModal({ open: false })}
        />
      )}
    </div>
  );
}

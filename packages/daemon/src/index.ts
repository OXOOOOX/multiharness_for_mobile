import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import type {
  ApprovalRequest,
  JobDispatch,
  JobExecution,
  CollabWorkflowPresetInput,
  CreateSessionInput,
  DetectedHarness,
  ExperimentComparison,
  HostInfo,
  MailboxMessage,
  NativeRequest, ProjectRequest, ProjectResponse, BridgeSessionsRequest, BridgeSessionsResponse,
  NativeResponse,
  ObservationTarget,
  OrcaBindingRequest,
  OrcaDraft,
  OrcaPluginContext,
  PatchApplyResult,
  PatchPreviewRequest,
  PatchTransferRequest,
  ReferencedSessionRef,
  ResolveApprovalInput,
  RpcAction,
  SendMailboxInput,
  SessionEvent,
  SessionSummary,
  SubmitExperimentInput,
  SubmitPlanInput,
  SystemSnapshot,
  WritebackRequest,
} from '@multiharness/protocol';
import { directoryKey } from '@multiharness/protocol';
import { AdapterRegistry } from './adapters/registry.js';
import { supportsNative } from './adapters/nativeAgent.js';
import {
  bootstrapProxyEnvironment,
  checkOutboundNetwork,
  describeProxyEnv,
  parseDaemonConfig,
  type DaemonConfig,
  type FeatureFlags,
  type ParseConfigOverrides,
} from './config.js';
import { AntigravityAdapter } from './runtime/antigravity/adapter.js';
import { ApprovalGate } from './runtime/approvalGate.js';
import { runReadOnlyAgent } from './runtime/assistant.js';
import { CapabilityRegistry, probeLocalCapabilities } from './runtime/capabilities.js';
import { ExperimentCoordinator, ExperimentRunner, type StartExperimentPayload } from './runtime/experiments.js';
import { JobCoordinator, RejectedDispatch } from './runtime/jobCoordinator.js';
import { JobRunner, localHardware } from './runtime/jobRunner.js';
import type { planAssistant, ReferencedSessionContext } from './runtime/assistant.js';
import { formatEndpoint, MailboxRouter } from './runtime/mailboxRouter.js';
import { ObservationManager, observationTargetKey } from './runtime/observer.js';
import { CollabOrchestrator } from './runtime/orchestrator.js';
import { OrcaBindingManager } from './runtime/orca/bindings.js';
import { OrcaClient } from './runtime/orca/client.js';
import { evaluateOrcaDirectSend } from './runtime/orca/directSendGate.js';
import { PatchTransferManager, type PatchApplyPayload, type PatchHostAction } from './runtime/patchTransfer.js';
import { PlanCoordinator } from './runtime/planCoordinator.js';
import { suggestNext } from './runtime/suggestions.js';
import { ProjectBots } from './runtime/projectBots.js';
import { ProjectGit } from './runtime/projectGit.js';
import { SessionManager } from './runtime/sessionManager.js';
import { WorktreeManager } from './runtime/worktreeManager.js';
import { AuthManager } from './server/authManager.js';
import { createHttpServer } from './server/httpServer.js';
import { RemoteBridge } from './server/remoteBridge.js';
import { WsHub } from './server/wsHub.js';
import { SqliteStore } from './store/sqliteStore.js';

export interface RunningDaemon {
  config: DaemonConfig;
  port: number;
  store: SqliteStore;
  authManager: AuthManager;
  capabilityRegistry: CapabilityRegistry;
  orcaClient: OrcaClient;
  orcaBindings: OrcaBindingManager;
  antigravity: AntigravityAdapter;
  observationManager: ObservationManager;
  patchTransfer: PatchTransferManager;
  experimentCoordinator: ExperimentCoordinator;
  experimentRunner: ExperimentRunner;
  planCoordinator: PlanCoordinator;
  sessionManager: SessionManager;
  approvalGate: ApprovalGate;
  mailboxRouter: MailboxRouter;
  orchestrator: CollabOrchestrator;
  wsHub: WsHub | null;
  remoteBridge: RemoteBridge | null;
  httpServer: http.Server | null;
  getFeatures: () => FeatureFlags;
  updateFeatures: (patch: Partial<FeatureFlags>) => FeatureFlags;
  getSnapshot: () => Promise<SystemSnapshot>;
  close: () => Promise<void>;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== 'ESRCH';
  }
}

export function acquireDataDirLock(dataDir: string, hostId: string): () => void {
  fs.mkdirSync(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, 'daemon.lock');

  const tryAcquire = (allowReclaim: boolean): number => {
    try {
      return fs.openSync(lockPath, 'wx', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
      let existingPid = 0;
      try {
        const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid?: unknown };
        if (typeof parsed?.pid === 'number') existingPid = parsed.pid;
      } catch {
        // Treat unreadable/corrupted lockfile as stale.
      }
      if (existingPid && existingPid !== process.pid && isPidAlive(existingPid)) {
        throw new Error(
          `数据目录 ${dataDir} 已被另一个 MultiHarness 进程 (PID ${existingPid}) 占用，请先停止旧进程，避免同设备重复连接抢占会话。`,
        );
      }
      if (!allowReclaim) throw err;
      try {
        fs.unlinkSync(lockPath);
      } catch (unlinkErr) {
        if ((unlinkErr as NodeJS.ErrnoException)?.code !== 'ENOENT') throw unlinkErr;
      }
      return tryAcquire(false);
    }
  };

  const fd = tryAcquire(true);
  try {
    fs.writeFileSync(
      fd,
      JSON.stringify({ pid: process.pid, hostId, startedAt: new Date().toISOString() }),
      'utf8',
    );
  } finally {
    fs.closeSync(fd);
  }

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    process.off('exit', release);
    try {
      const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid?: unknown };
      if (parsed?.pid === process.pid) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // Already removed or unreadable.
    }
  };
  process.once('exit', release);
  return release;
}

export async function createDaemon(
  overrides: ParseConfigOverrides = {},
  argv: string[] = process.argv.slice(2),
  planner?: typeof planAssistant,
): Promise<RunningDaemon> {
  const config = parseDaemonConfig(argv, overrides);
  const releaseLock = acquireDataDirLock(config.dataDir, config.hostId);
  let createdStore: SqliteStore | undefined;
  try {
  const store = (createdStore = new SqliteStore(config.dataDir));
  const features: FeatureFlags = { ...config.features };
  const authManager = new AuthManager(store);
  const capabilityRegistry = new CapabilityRegistry(store);
  const orcaClient = new OrcaClient({
    enabled: features.orcaReadOnly,
    orcaBin: config.orcaBin,
    hostScope: config.hostId,
  });
  const orcaBindings = new OrcaBindingManager(store);
  const antigravity = new AntigravityAdapter(store, config.hostId);
  let directSendGate = evaluateOrcaDirectSend({
    agentId: 'orca-default',
    stdinOnlyProven: false,
    toolApprovalBlockProven: false,
    receiptCorrelationProven: false,
  });

  const registry = new AdapterRegistry({
    url: config.harnessRemoteUrl,
    username: config.harnessRemoteUser,
    password: config.harnessRemotePass,
  });
  const approvalGate = new ApprovalGate(store);
  const projectGit = new ProjectGit(
    config.nativeRoot,
    config.dataDir,
    checkout => {
      for (const session of store.listSessions(-1)) {
        if (session.hostId !== config.hostId) continue;
        if (!['running', 'awaiting_approval', 'awaiting_input'].includes(session.status) &&
            (!session.native || session.native.state === 'readonly')) continue;
        const location = session.worktreePath || session.cwd;
        let real = location;
        try { real = fs.realpathSync.native(location); } catch { /* Also protect moved checkouts. */ }
        const relative = path.relative(checkout, real);
        if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
          throw new Error('该工作区有进行中的任务或已接管的会话，请先结束任务并交还会话。');
        }
      }
    },
    checkout => {
      const own = orcaBindings.getWorktreeOwnership(config.hostId, checkout);
      return own.manager === 'orca' || own.busy ? own : undefined;
    },
  );
  const worktreeManager = new WorktreeManager(config.dataDir, projectGit, config.hostId);
  const mailboxRouter = new MailboxRouter(store);

  const isHubOnly = config.mode === 'hub-only';
  const hardware = isHubOnly ? undefined : await localHardware();
  const discover = config.mode === 'hub' && !config.noAuth;
  let detectedHarnesses: DetectedHarness[] = isHubOnly ? [] :
    discover ? await registry.detectForHub() : await registry.detectAll();

  const buildLocalHostInfo = async (): Promise<HostInfo> => {
    if (isHubOnly) {
      return {
        hostId: config.hostId,
        name: config.hostName,
        platform: os.platform(),
        arch: os.arch(),
        mode: 'hub-only',
        online: true,
        addresses: config.lanAddresses,
        harnesses: [],
        lastSeenAt: new Date().toISOString(),
      };
    }

    const remoteAgents = registry.getHarnessRemoteAdapter().listCachedAgents();
    const localCaps = probeLocalCapabilities({
      hostId: config.hostId,
      harnesses: detectedHarnesses,
      orcaEnabled: features.orcaReadOnly,
      orcaAvailable: orcaClient.getConnection().status === 'ready',
      orcaVersion: orcaClient.getConnection().version,
      antigravityConfigured: antigravity.listBindings().some(b => b.enabled),
      harnessRemoteAgents: remoteAgents,
    });
    capabilityRegistry.recordHostCapabilities(config.hostId, localCaps);
    return {
      hostId: config.hostId,
      name: config.hostName,
      platform: os.platform(),
      arch: os.arch(),
      mode: config.mode,
      online: true,
      addresses: config.lanAddresses,
      nativeCwd: config.nativeCwd,
      proxySummary: config.proxySummary ?? describeProxyEnv(process.env),
      harnesses: detectedHarnesses.map(h => ({ ...h, acp: !config.noAuth && supportsNative(h) })),
      jobs: ['train-smoke', 'dual-lr-mlp'],
      hardware,
      harnessRemoteUrl: config.harnessRemoteUrl,
      harnessRemoteAgents: remoteAgents.length > 0 ? remoteAgents : undefined,
      capabilities: localCaps,
      protocolVersion: 2,
      lastSeenAt: new Date().toISOString(),
    };
  };

  const initialHost = await buildLocalHostInfo();
  store.upsertHost(initialHost);
  if (config.mode === 'hub' || config.mode === 'hub-only') {
    store.deduplicateOfflineSpokeHosts();
  }

  let wsHub: WsHub | null = null;
  let remoteBridge: RemoteBridge | null = null;
  const runner = new JobRunner(initialHost, store, execution => {
    if (config.mode === 'spoke') remoteBridge?.send({ type: 'execution_update', execution });
    else coordinator.accept(config.hostId, execution);
  }, (dispatch, signal) => {
    if (!sessionManager.native) throw new Error('此设备不支持原生委派。');
    return sessionManager.native.runJob(dispatch, signal);
  });

  const listHosts = () => store.listHosts().map(host => ({
    ...host, online: host.hostId === config.hostId || Boolean(wsHub?.hasSpoke(host.hostId)),
  }));
  const readNativeSessionContext = async (
    refs: ReferencedSessionRef[],
  ): Promise<ReferencedSessionContext[]> => {
    const out: ReferencedSessionContext[] = [];
    const hosts = listHosts();
    for (const ref of refs.slice(0, 4)) {
      const host = hosts.find((h) => h.hostId === ref.hostId);
      if (!host?.online) continue;
      try {
        const res = await dispatchNative({
          hostId: ref.hostId,
          harness: ref.harness,
          cwd: ref.cwd,
          action: 'observe_read',
          externalSessionId: ref.externalSessionId,
        });
        const msgs = (res.messages ?? [])
          .slice(-10)
          .map((m) => ({ role: String(m.role), text: String(m.text ?? '').slice(0, 500) }));
        if (msgs.length > 0) {
          out.push({
            hostId: ref.hostId,
            hostName: host.name,
            harness: ref.harness,
            cwd: ref.cwd,
            externalSessionId: ref.externalSessionId,
            ...(ref.title ? { title: ref.title } : {}),
            messages: msgs,
          });
        }
      } catch {
        // Ignore unavailable/offline reference sessions without blocking planning.
      }
    }
    return out;
  };
  const dispatchExecution = async (
    dispatch: JobDispatch,
    queryOnly: boolean,
  ): Promise<JobExecution | undefined> => {
    const { id, plan } = dispatch;
    if (plan.hostId === config.hostId) {
      if (queryOnly) return store.getExecution(id);
      try {
        return runner.start({ id, plan });
      } catch (error) {
        throw new RejectedDispatch(String(error));
      }
    }
    if (!wsHub) throw new Error('Hub 未启动。');
    const response = await wsHub.invokeSpokeRpc(plan.hostId, queryOnly
      ? { action: 'get_execution', payload: { id } }
      : { action: 'start_job', payload: { id, plan } }) as JobExecution | undefined;
    if (response && (response.id !== id || response.plan?.hostId !== plan.hostId)) {
      throw new RejectedDispatch('远端任务身份不匹配。');
    }
    return response;
  };
  const coordinator = new JobCoordinator({
    store,
    plan: planner,
    resolveAntigravityContext: (goal, history) => antigravity.readAuthorizedContextForAssistant(goal, history),
    readNativeSessionContext,
    hubHostId: config.hostId,
    approvals: approvalGate,
    hosts: listHosts,
    publish: job => wsHub?.broadcast({ type: 'job_update', job }),
    publishAll: jobs => wsHub?.broadcast({ type: 'jobs_snapshot', jobs }),
    dispatchExecution,
    dispatch: async (job, queryOnly) => {
      const { id, plan } = job;
      if (!plan || plan.kind === 'reply' || plan.kind === 'swarm') {
        throw new RejectedDispatch('缺少派工计划。');
      }
      return dispatchExecution({ id, plan }, queryOnly);
    },
  });
  if (config.mode === 'hub') coordinator.recover();
  const sessionWaiters = new Map<string, Set<(s: SessionSummary) => void>>();

  const notifySessionWaiters = (session: SessionSummary) => {
    const waiters = sessionWaiters.get(session.sessionId);
    if (!waiters) return;
    if (
      session.status === 'completed' ||
      session.status === 'failed' ||
      session.status === 'aborted'
    ) {
      for (const resolve of waiters) {
        resolve(session);
      }
      sessionWaiters.delete(session.sessionId);
    }
  };

  const sessionManager = new SessionManager(
    config.hostId,
    process.cwd(),
    store,
    registry,
    approvalGate,
    worktreeManager,
    {
      onSessionUpdate: (session) => {
        notifySessionWaiters(session);
        wsHub?.broadcast({ type: 'session_update', session });
        remoteBridge?.send({ type: 'session_update', session });
      },
      onSessionEvent: (event) => {
        wsHub?.broadcast({ type: 'session_event', event });
        if (event.type === 'usage') {
          wsHub?.broadcast({ type: 'usage_update', usage: store.getUsageAggregate() });
        }
        remoteBridge?.send({ type: 'session_event', event });
      },
      onSessionEventsReplaced: (sessionId, events) => {
        wsHub?.broadcast({ type: 'session_events_replaced', sessionId, events });
      },
    },
    initialHost, config.nativeRoot,
  );

  approvalGate.onApprovalUpdate((approval) => {
    wsHub?.broadcast({ type: 'approval_update', approval });
    remoteBridge?.send({ type: 'approval_update', approval });
  });

  mailboxRouter.onMessage((message) => {
    wsHub?.broadcast({ type: 'mailbox_message', message });
    remoteBridge?.send({ type: 'mailbox_message', message });
  });

  const deliverMailboxLocally = async (msg: MailboxMessage): Promise<boolean> => {
    if (msg.to === 'human') return true;
    const destination = msg.to;
    const targets =
      msg.to === 'broadcast'
        ? sessionManager.listLocalSessions().filter((s) => s.status !== 'aborted' && !s.native)
        : [sessionManager.getSession(msg.to.sessionId)].filter(
            (s): s is SessionSummary => Boolean(s && destination !== 'broadcast' &&
              destination.hostId === config.hostId && s.hostId === config.hostId &&
              s.harness === destination.harness && s.sessionId === destination.sessionId &&
              (!s.native || s.native.state === 'managed')),
          );

    if (targets.length === 0) return false;

    const artifactSection =
      msg.artifacts && msg.artifacts.length > 0
        ? '\n附带轻量 Artifact：\n' +
          msg.artifacts
            .map(
              (a) =>
                `--- ${a.name} (${a.kind}, ${a.sizeBytes} B) ---\n${a.content.slice(0, 8000)}`,
            )
            .join('\n\n')
        : '';

    for (const target of targets) {
      const prompt = [
        `[Mailbox 消息来自 ${formatEndpoint(msg.from)}]`,
        `主题：${msg.topic}`,
        msg.payload,
        msg.diffPreview ? `\n附带 Diff：\n${msg.diffPreview}` : '',
        artifactSection,
      ]
        .filter(Boolean)
        .join('\n');
      await sessionManager.sendPrompt(target.sessionId, prompt);
    }
    return true;
  };

  mailboxRouter.setDeliveryHandler(async (msg) => {
    if (msg.to === 'human') return true;
    if (msg.to === 'broadcast') {
      const localOk = isHubOnly ? false : await deliverMailboxLocally(msg);
      let spokeOk = false;
      if (wsHub) {
        for (const spoke of wsHub.listConnectedSpokes()) {
          if (wsHub.forwardMailboxToSpoke(spoke.hostId, msg)) {
            spokeOk = true;
          }
        }
      }
      return localOk || spokeOk;
    }
    if (msg.to.hostId === config.hostId) {
      if (isHubOnly) return false;
      return deliverMailboxLocally(msg);
    }
    if (wsHub && wsHub.hasSpoke(msg.to.hostId)) {
      return wsHub.forwardMailboxToSpoke(msg.to.hostId, msg);
    }
    return false;
  });

  const dispatchCreateSession = async (input: CreateSessionInput): Promise<SessionSummary> => {
    const targetHostId = input.hostId || config.hostId;
    if (targetHostId === config.hostId) {
      if (isHubOnly) {
        throw new Error(
          `主机 "${config.hostId}" 处于 hub-only 中继模式，请在目标主机中选择一台已连接的 Spoke 电脑。`,
        );
      }
      return sessionManager.createSession(input);
    }
    if (wsHub && wsHub.hasSpoke(targetHostId)) {
      return (await wsHub.invokeSpokeRpc(targetHostId, {
        action: 'create_session',
        payload: input,
      })) as SessionSummary;
    }
    throw new Error(`Target host "${targetHostId}" is not connected`);
  };

  const localProject = (input: ProjectRequest) => {
    if (config.noAuth || isHubOnly || input?.hostId !== config.hostId) throw new Error('项目与执行设备不匹配。');
    return projectGit.handle(input);
  };
  const dispatchProject = async (input: ProjectRequest): Promise<ProjectResponse> => {
    if (!input?.hostId || config.noAuth) throw new Error('请选择已配对的目标主机。');
    if (input.hostId === config.hostId) return localProject(input);
    if (!wsHub?.hasSpoke(input.hostId)) throw new Error('目标设备离线。');
    return await wsHub.invokeSpokeRpc(input.hostId, { action: 'project', payload: input }, 60_000) as ProjectResponse;
  };

  const localBridgeSessions = (input: BridgeSessionsRequest) => {
    if (config.noAuth || !sessionManager.bridgeSessions || input?.hostId !== config.hostId) {
      throw new Error('网关与执行设备不匹配。');
    }
    return sessionManager.bridgeSessions.handle(input);
  };
  const dispatchBridgeSessions = async (input: BridgeSessionsRequest): Promise<BridgeSessionsResponse> => {
    if (!input?.hostId || config.noAuth) throw new Error('请选择已配对的目标主机。');
    if (input.hostId === config.hostId) return localBridgeSessions(input);
    if (!wsHub?.hasSpoke(input.hostId)) throw new Error('目标设备离线。');
    const response = await wsHub.invokeSpokeRpc(input.hostId, { action: 'bridge_sessions', payload: input }, 60_000) as BridgeSessionsResponse;
    const s = response?.session;
    if (s && (input.action !== 'open' || s.hostId !== input.hostId || s.harness !== 'harness_remote' ||
        s.remoteAgentId !== input.remoteAgentId || s.externalSessionId !== input.externalSessionId ||
        s.address.hostId !== input.hostId || s.address.harness !== s.harness || s.address.sessionId !== s.sessionId)) {
      throw new Error('远程网关会话身份不匹配。');
    }
    return response;
  };

  const dispatchNative = async (input: NativeRequest): Promise<NativeResponse> => {
    if (!input || !input.hostId || config.noAuth) throw new Error('请选择已配对的目标主机。');
    if (input.sourceJobId !== undefined) {
      const source = store.getJob(input.sourceJobId);
      if (input.action !== 'create' || !source || source.status !== 'completed') throw new Error('原任务不可用。');
    }
    if (input.hostId === config.hostId && sessionManager.native) return sessionManager.native.handle(input);
    if (!wsHub?.hasSpoke(input.hostId)) throw new Error('目标设备离线或仅提供中继。');
    const response = await wsHub.invokeSpokeRpc(input.hostId, { action: 'native', payload: input }, 75_000) as NativeResponse;
    const session = response?.session;
    if (session && (!session.native || session.hostId !== input.hostId || session.harness !== input.harness ||
        session.address.hostId !== input.hostId || session.address.harness !== input.harness ||
        session.address.sessionId !== session.sessionId || (input.sessionId && input.sessionId !== session.sessionId) ||
        (input.externalSessionId && session.externalSessionId !== input.externalSessionId))) {
      throw new Error('远程原生会话身份不匹配。');
    }
    return response;
  };

  const requireV2Spoke = (hostId: string): void => {
    if (!wsHub?.hasSpoke(hostId)) throw new Error('目标设备离线。');
    if (wsHub.getSpokeProtocolVersion(hostId) < 2) {
      throw new Error(`设备 ${hostId} 使用旧版 Spoke 协议，拒绝降级执行受控操作，请先升级 Spoke。`);
    }
  };

  const observationManager = new ObservationManager({
    onSnapshot: (clientId, state) => wsHub?.sendToClient(clientId, { type: 'observation_snapshot', state }),
    onDelta: (clientId, subscriptionId, state) => wsHub?.sendToClient(clientId, { type: 'observation_delta', subscriptionId, state }),
    onClosed: (clientId, subscriptionId, reason) => wsHub?.sendToClient(clientId, { type: 'observation_closed', subscriptionId, reason }),
  });

  const patchTransfer: PatchTransferManager = new PatchTransferManager(store, config.nativeRoot, {
    dispatchApply: async (record, payload): Promise<PatchApplyResult> => {
      if (record.targetHostId === config.hostId) {
        return patchTransfer.applyOnTarget(payload);
      }
      requireV2Spoke(record.targetHostId);
      return await wsHub!.invokeSpokeRpc(record.targetHostId, {
        action: 'patch_apply',
        payload,
      }, 60_000) as PatchApplyResult;
    },
    onUpdate: (transfer) => {
      wsHub?.broadcast({ type: 'patch_transfer_update', transfer });
    },
  });

  let experimentCoordinator: ExperimentCoordinator;
  const experimentRunner = new ExperimentRunner(config.hostId, store, (experiment) => {
    if (config.mode === 'spoke') {
      remoteBridge?.send({ type: 'experiment_update', experiment });
    } else {
      experimentCoordinator?.acceptUpdate(experiment);
    }
  });
  experimentCoordinator = new ExperimentCoordinator({
    hubHostId: config.hostId,
    store,
    publish: (experiment) => wsHub?.broadcast({ type: 'experiment_update', experiment }),
    dispatchStart: async (hostId, payload) => {
      if (hostId === config.hostId) {
        if (isHubOnly) throw new Error('hub-only 中继不能运行本地计算实验。');
        return experimentRunner.start(payload);
      }
      requireV2Spoke(hostId);
      return await wsHub!.invokeSpokeRpc(hostId, {
        action: 'start_experiment',
        payload: {
          experimentId: payload.experimentId,
          input: payload.input,
          commit: payload.commit,
          dirty: payload.dirty,
          inputDigest: payload.inputDigest,
        },
      }, 30_000) as ExperimentComparison;
    },
    cancelRemote: async (hostId, experimentId) => {
      if (hostId === config.hostId) {
        return (await experimentRunner.cancel(experimentId)) ?? undefined;
      }
      if (!wsHub?.hasSpoke(hostId) || wsHub.getSpokeProtocolVersion(hostId) < 2) return undefined;
      return (await wsHub.invokeSpokeRpc(hostId, {
        action: 'cancel_experiment',
        payload: { experimentId },
      })) as ExperimentComparison | undefined;
    },
  });

  const planCoordinator = new PlanCoordinator({
    hubHostId: config.hostId,
    store,
    approvals: approvalGate,
    hosts: listHosts,
    publishPlan: (plan) => wsHub?.broadcast({ type: 'plan_update', plan }),
    checkCapability: (hostId, sourceKind, accountScope) =>
      capabilityRegistry.get({ hostId, sourceKind, accountScope }),
    runBackgroundStep: async ({ step, signal }) => {
      const attachmentText = (step.attachments ?? [])
        .map(a => `\n--- ${a.name} (${a.kind}) ---\n${a.content}`)
        .join('\n');
      const prompt = [step.inputSlice ?? step.title, attachmentText].filter(Boolean).join('\n');
      const output = await runReadOnlyAgent({
        goal: prompt,
        assistant: step.harness ?? 'codex',
        model: step.model,
        thinking: step.thinking,
        signal,
      });
      return { status: 'completed', output };
    },
    runNativeStep: async ({ plan, step }) => {
      if (!step.harness || !step.cwd) {
        return { status: 'failed', error: '原生步骤缺少 harness 或 cwd。' };
      }
      const res = step.externalSessionId
        ? await dispatchNative({
            hostId: step.hostId,
            harness: step.harness,
            cwd: step.cwd,
            action: 'takeover',
            externalSessionId: step.externalSessionId,
          })
        : await dispatchNative({
            hostId: step.hostId,
            harness: step.harness,
            cwd: step.cwd,
            action: 'create',
            prompt: step.inputSlice ?? plan.intent,
            requestId: `plan_${plan.planId}_${step.stepId}`.slice(0, 120),
          });
      if (step.externalSessionId && res.session?.sessionId && step.inputSlice) {
        await dispatchSendPrompt(res.session.sessionId, step.inputSlice, `wb_${Date.now()}`);
      }
      return {
        status: 'completed',
        output: res.note ?? '原生步骤已派发',
        sessionId: res.session?.sessionId,
        externalSessionId: res.session?.externalSessionId,
      };
    },
    runComputeStep: async ({ step }) => {
      return {
        status: 'completed',
        output: `计算步骤 ${step.title} 已调度。`,
      };
    },
  });
  if (config.mode === 'hub') planCoordinator.recover();

  const dispatchSendPrompt = async (sessionId: string, prompt: string, requestId?: string, leaseToken?: string): Promise<SessionSummary> => {
    const existing = store.getSession(sessionId);
    if (!existing) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    if (existing.hostId === config.hostId) {
      return sessionManager.sendPrompt(sessionId, prompt, requestId, leaseToken);
    }
    if (wsHub && wsHub.hasSpoke(existing.hostId)) {
      return (await wsHub.invokeSpokeRpc(existing.hostId, {
        action: 'send_prompt',
        payload: { sessionId, prompt, requestId, leaseToken },
      })) as SessionSummary;
    }
    throw new Error(`Host "${existing.hostId}" for session ${sessionId} is offline`);
  };

  const dispatchAbortSession = async (sessionId: string): Promise<SessionSummary> => {
    const existing = store.getSession(sessionId);
    if (!existing) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    if (existing.hostId === config.hostId) {
      return sessionManager.abortSession(sessionId);
    }
    if (wsHub && wsHub.hasSpoke(existing.hostId)) {
      return (await wsHub.invokeSpokeRpc(existing.hostId, {
        action: 'abort_session',
        payload: { sessionId },
      })) as SessionSummary;
    }
    throw new Error(`Host "${existing.hostId}" for session ${sessionId} is offline`);
  };

  const dispatchResolveApproval = async (
    input: ResolveApprovalInput,
  ): Promise<ApprovalRequest> => {
    const existing = store.getApproval(input.approvalId);
    if (!existing) {
      throw new Error(`Approval not found: ${input.approvalId}`);
    }
    if (approvalGate.hasPending(input.approvalId) || existing.address.hostId === config.hostId) {
      if (input.approveScope === 'session_readonly' && input.decision !== 'deny') {
        sessionManager.grantSessionReadOnly(existing.sessionId);
      }
      return approvalGate.resolve(input);
    }
    if (wsHub && wsHub.hasSpoke(existing.address.hostId)) {
      return (await wsHub.invokeSpokeRpc(existing.address.hostId, {
        action: 'resolve_approval',
        payload: input,
      })) as ApprovalRequest;
    }
    throw new Error(`Host "${existing.address.hostId}" for approval ${input.approvalId} is offline`);
  };

  const waitForSessionDone = async (
    sessionId: string,
    timeoutMs = 120000,
    signal?: AbortSignal,
  ): Promise<SessionSummary | null> => {
    if (signal?.aborted) return null;
    const cur = store.getSession(sessionId);
    if (
      cur &&
      (cur.status === 'completed' || cur.status === 'failed' || cur.status === 'aborted')
    ) {
      return cur;
    }

    return new Promise((resolve) => {
      let timer: NodeJS.Timeout;
      const onAbort = () => waiter(null);
      const waiter = (s: SessionSummary | null) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        set?.delete(waiter);
        if (set?.size === 0) sessionWaiters.delete(sessionId);
        resolve(s);
      };

      let set = sessionWaiters.get(sessionId);
      if (!set) {
        set = new Set();
        sessionWaiters.set(sessionId, set);
      }
      set.add(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => waiter(store.getSession(sessionId)), timeoutMs);
    });
  };

  const orchestrator = new CollabOrchestrator({
    hubHostId: config.hostId,
    defaultCwd: process.cwd(),
    store,
    mailboxRouter,
    approvalGate,
    dispatchCreateSession,
    waitForSessionDone,
  });

  orchestrator.onTaskUpdate((task) => {
    wsHub?.broadcast({ type: 'task_update', task });
  });

  let lastDiscovery = Date.now();
  let refresh: Promise<void> | undefined;
  let closing = false;
  function refreshModels() {
    if (!discover || closing || refresh || Date.now() - lastDiscovery < 30_000) return;
    lastDiscovery = Date.now();
    refresh = registry.detectForHub(detectedHarnesses).then(async next => {
      if (closing || JSON.stringify(next) === JSON.stringify(detectedHarnesses)) return;
      detectedHarnesses = next;
      const host = await buildLocalHostInfo();
      if (closing) return;
      initialHost.harnesses = host.harnesses;
      store.upsertHost(host);
      wsHub?.broadcast({ type: 'host_update', host });
    }).catch(() => {
      // Preserve the last good catalog and avoid logging private CLI diagnostics.
      console.warn('暂时无法刷新助理模型，稍后将自动重试。');
    }).finally(() => { refresh = undefined; });
  }

  const bots = !config.noAuth && config.mode !== 'spoke' ? new ProjectBots({
    store, hosts: listHosts, hubHostId: config.hostId,
    project: dispatchProject, native: dispatchNative, bridge: dispatchBridgeSessions,
    publish: bots => wsHub?.broadcast({ type: 'bots', bots }),
  }) : undefined;

  const getSnapshot = async (): Promise<SystemSnapshot> => {
    refreshModels();
    const localHost = await buildLocalHostInfo();
    store.upsertHost(localHost);
    return {
      hubHostId: config.hostId,
      hosts: listHosts(),
      jobs: store.listJobs(),
      projectGroups: store.listProjectGroups(),
      assistantProfiles: store.listAssistantProfiles(),
      assistantMemory: store.getAssistantMemory('global'),
      assistantScopedMemories: store.listAssistantScopedMemories(),
      bots: bots ? store.listBots() : undefined,
      savedSuggestions: store.savedSuggestions(),
      sessions: store.listSessions(),
      approvals: store.listApprovals(),
      mailbox: store.listMailboxMessages(),
      tasks: store.listTasks(),
      usage: store.getUsageAggregate(),
      serverTime: new Date().toISOString(),
    };
  };

  const getFeatures = (): FeatureFlags => ({ ...features });
  const updateFeatures = (patch: Partial<FeatureFlags>): FeatureFlags => {
    if (typeof patch.orcaReadOnly === 'boolean') {
      features.orcaReadOnly = patch.orcaReadOnly;
      orcaClient.setEnabled(patch.orcaReadOnly);
    }
    if (typeof patch.nativeObserve === 'boolean') {
      features.nativeObserve = patch.nativeObserve;
      if (!patch.nativeObserve) {
        void observationManager.close();
      }
    }
    if (typeof patch.orcaPlugin === 'boolean') {
      features.orcaPlugin = patch.orcaPlugin;
      if (patch.orcaPlugin) {
        features.desktopUserSession = true;
      } else {
        authManager.revokeAllByKind('orca_worker');
      }
    }
    if (typeof patch.orcaDrafts === 'boolean') {
      features.orcaDrafts = patch.orcaDrafts;
    }
    if (typeof patch.desktopUserSession === 'boolean') {
      features.desktopUserSession = features.orcaPlugin || patch.desktopUserSession;
      if (!features.desktopUserSession) {
        authManager.revokeAllByKind('web_user');
      }
    }
    if (patch.orcaDirectSend === true) {
      if (!directSendGate.admitted) {
        throw new Error('Orca 直接发送准入条件尚未满足，无法启用。');
      }
      features.orcaDirectSend = true;
      directSendGate = { ...directSendGate, enabled: true };
    } else if (patch.orcaDirectSend === false) {
      features.orcaDirectSend = false;
      directSendGate = { ...directSendGate, enabled: false };
    }
    wsHub?.broadcast({ type: 'features_update', features: { ...features } });
    return { ...features };
  };

  const readObservationTarget = async (target: ObservationTarget, cursorId?: string) => {
    if (target.sourceKind === 'antigravity_desktop' || target.sourceKind === 'antigravity_ide') {
      const binding = antigravity.listBindings().find(b =>
        b.hostId === target.hostId &&
        directoryKey({ hostId: b.hostId, cwd: b.workspaceCwd }) === directoryKey({ hostId: target.hostId, cwd: target.cwd })
      );
      if (!binding) return { messages: [], stale: true, gapReason: '未绑定 Antigravity 项目。' };
      const slice = antigravity.readThread(binding.bindingId, target.externalSessionId);
      return {
        messages: slice.messages,
        truncated: slice.truncated,
        gapReason: slice.gapReason,
        mode: slice.thread.observationMode,
        granularity: slice.thread.granularity,
      };
    }
    const resp = await dispatchNative({
      hostId: target.hostId,
      harness: target.harness === 'harness_remote' ? 'codex' : (target.harness ?? 'codex'),
      cwd: target.cwd,
      action: 'observe_read',
      externalSessionId: target.externalSessionId,
      sessionId: target.sessionId,
      accountScope: target.accountScope,
      bindingVersion: target.bindingVersion,
      cursorId,
      sourceKind: target.sourceKind,
    });
    return {
      messages: resp.messages ?? [],
      cursorId: resp.cursorId,
      generation: resp.generation,
      truncated: resp.truncated,
    };
  };

  const handleLocalRpc = async (action: RpcAction, clientId = 'local'): Promise<unknown> => {
    switch (action.action) {
      case 'get_snapshot':
        return getSnapshot();
      case 'create_session':
        return dispatchCreateSession(action.payload);
      case 'send_prompt':
        return dispatchSendPrompt(action.payload.sessionId, action.payload.prompt, action.payload.requestId, action.payload.leaseToken);
      case 'abort_session':
        return dispatchAbortSession(action.payload.sessionId);
      case 'resolve_approval':
        return dispatchResolveApproval(action.payload);
      case 'send_mailbox':
        return mailboxRouter.send(action.payload);
      case 'launch_collab_preset':
        return orchestrator.launchPreset(action.payload);
      case 'observe_subscribe': {
        if (!features.nativeObserve) throw new Error('只读观察能力尚未启用。');
        const target = action.payload.target;
        return observationManager.subscribe(
          clientId,
          target,
          {
            read: (cursorId) => readObservationTarget(target, cursorId),
            close: () => undefined,
          },
          { subscriptionId: action.payload.subscriptionId },
        );
      }
      case 'observe_unsubscribe':
        await observationManager.unsubscribe(clientId, action.payload.subscriptionId);
        return { ok: true };
      case 'observe_pause':
        return observationManager.pause(clientId, action.payload.subscriptionId, action.payload.paused);
    }
  };

  let httpServer: http.Server | null = null;
  let tunnelServer: http.Server | undefined;
  let actualPort = config.port;

  if (config.mode === 'hub' || config.mode === 'hub-only') {
    wsHub = new WsHub(config, store, {
      getSnapshot,
      onExecution: (hostId, execution) => coordinator.accept(hostId, execution),
      onRemoteExperimentUpdate: (_hostId, experiment) => experimentCoordinator.acceptUpdate(experiment),
      onRemoteObservationPush: (_hostId, target, state) => {
        const generation = state.generation ?? observationManager.getStreamGeneration(target);
        if (generation === undefined) return;
        observationManager.applyUpdate(observationTargetKey(target), generation, {
          messages: state.messages,
          cursorId: state.cursorId,
          generation,
          truncated: state.truncated,
          lastSourceWriteAt: state.lastSourceWriteAt,
          stale: state.stale,
          gapReason: state.gapReason,
          mode: state.mode,
          granularity: state.granularity,
          ownership: state.ownership,
        });
      },
      onHostChanged: (hostId, online) => {
        coordinator.hostChanged(hostId, online);
        if (online) {
          const remoteHost = wsHub?.listConnectedSpokes().find(h => h.hostId === hostId);
          if (remoteHost?.capabilities?.length) {
            capabilityRegistry.recordHostCapabilities(hostId, remoteHost.capabilities);
          }
          void experimentCoordinator.reconcileOnReconnect(hostId, async (targetHostId, experimentId) => {
            if (wsHub?.getSpokeProtocolVersion(targetHostId) && wsHub.getSpokeProtocolVersion(targetHostId) >= 2) {
              return await wsHub.invokeSpokeRpc(targetHostId, {
                action: 'get_experiment',
                payload: { experimentId },
              }) as ExperimentComparison | null;
            }
            return null;
          });
        }
      },
      onClientDisconnected: (clientId) => {
        void observationManager.unsubscribeClient(clientId);
      },
      handleRpc: handleLocalRpc,
      onRemoteSessionUpdate: (session) => {
        store.upsertSession(session);
        notifySessionWaiters(session);
        wsHub?.broadcast({ type: 'session_update', session });
      },
      onRemoteSessionEvent: (event: SessionEvent) => {
        store.appendEvent(event);
        if (event.type === 'usage') {
          store.recordUsage(event.usage);
          wsHub?.broadcast({ type: 'usage_update', usage: store.getUsageAggregate() });
        }
        wsHub?.broadcast({ type: 'session_event', event });
      },
      onRemoteApprovalUpdate: (approval) => {
        store.upsertApproval(approval);
        wsHub?.broadcast({ type: 'approval_update', approval });
      },
      onRemoteMailboxMessage: (message) => {
        mailboxRouter.recordExternal(message);
        wsHub?.broadcast({ type: 'mailbox_message', message });
      },
    }, authManager);

    httpServer = createHttpServer({
      config,
      auth: authManager,
      getFeatures,
      updateFeatures,
      submitJob: input => coordinator.submit(input),
      native: dispatchNative,
      project: dispatchProject,
      bots: input => {
        if (!bots) throw new Error('项目 Bot 需要配对认证。');
        return bots.handle(input);
      },
      suggest: input => suggestNext(input, listHosts(), config.hostId),
      editSuggestion: input => {
        const items = store.editSuggestion(input);
        wsHub?.broadcast({ type: 'saved_suggestions', items });
        return { items };
      },
      bridgeSessions: dispatchBridgeSessions,
      editProjectGroup: input => {
        const result = store.editProjectGroup(input);
        wsHub?.broadcast({ type: 'project_groups', groups: result.groups });
        return result;
      },
      editAssistantProfile: input => {
        const result = store.editAssistantProfile(input);
        wsHub?.broadcast({ type: 'assistant_profiles', profiles: result.profiles });
        if (input.action === 'delete') {
          wsHub?.broadcast({ type: 'jobs_snapshot', jobs: store.listJobs() });
        }
        return result;
      },
      editAssistantMemory: input => {
        const scope = typeof input.scope === 'string' && input.scope.trim() ? input.scope.trim() : 'global';
        const memory = store.editAssistantMemory(input);
        wsHub?.broadcast({ type: 'assistant_memory', memory, scope });
        return memory;
      },
      store,
      getSnapshot,
      createSession: dispatchCreateSession,
      sendPrompt: dispatchSendPrompt,
      abortSession: dispatchAbortSession,
      updateSession: (sessionId, input) => {
        const existing = store.getSession(sessionId);
        if (!existing) throw new Error(`Session not found: ${sessionId}`);
        if (existing.hostId !== config.hostId) {
          throw new Error('暂仅支持在所属主控机编辑本地会话标题。');
        }
        return sessionManager.updateSession(sessionId, input);
      },
      forkSession: async (sessionId, input) => {
        const existing = store.getSession(sessionId);
        if (!existing) throw new Error(`Session not found: ${sessionId}`);
        if (existing.hostId !== config.hostId) {
          throw new Error('暂仅支持在主控机分支本地会话，请在目标设备上操作。');
        }
        return sessionManager.forkSession(sessionId, input);
      },
      rewindSession: async (sessionId, input) => {
        const existing = store.getSession(sessionId);
        if (!existing) throw new Error(`Session not found: ${sessionId}`);
        if (existing.hostId !== config.hostId) {
          throw new Error('暂仅支持在主控机回退本地会话。');
        }
        return sessionManager.rewindSession(sessionId, input);
      },
      forkThread: (input) => coordinator.forkThread(input),
      rewindThread: (input) => coordinator.rewindThread(input),
      listSessionEvents: (sessionId) => store.listSessionEvents(sessionId),
      resolveApproval: dispatchResolveApproval,
      sendMailbox: (input: SendMailboxInput) => mailboxRouter.send(input),
      launchCollabPreset: (input: CollabWorkflowPresetInput) => orchestrator.launchPreset(input),
      getCapabilities: (hostId) => capabilityRegistry.list(hostId),
      probeCapabilities: async (hostId) => {
        if (!hostId || hostId === config.hostId) {
          const host = await buildLocalHostInfo();
          return host.capabilities ?? [];
        }
        requireV2Spoke(hostId);
        const caps = await wsHub!.invokeSpokeRpc(hostId, { action: 'probe_capabilities' });
        if (Array.isArray(caps)) capabilityRegistry.recordHostCapabilities(hostId, caps);
        return caps;
      },
      checkHostNetwork: async (hostId) => {
        if (!hostId || hostId === config.hostId) {
          return checkOutboundNetwork(process.env);
        }
        requireV2Spoke(hostId);
        return wsHub!.invokeSpokeRpc(hostId, { action: 'check_network' }, 15_000);
      },
      getOrcaStatus: () => ({
        enabled: features.orcaReadOnly,
        connection: orcaClient.getConnection(),
        bindings: orcaBindings.listBindings(),
        observations: orcaBindings.listObservations(),
        directSendGate,
      }),
      getOrcaCandidates: async () => {
        if (!features.orcaReadOnly) return { hosts: [], projects: [], worktrees: [] };
        const [hostsRes, projectsRes, worktreesRes, agentsRes] = await Promise.all([
          orcaClient.listHosts(),
          orcaClient.listProjects(),
          orcaClient.listWorktrees(),
          orcaClient.listAgents(),
        ]);
        if (agentsRes.ok) orcaBindings.updateObservations(orcaClient.getConnection().connectionId, agentsRes.data);
        if (worktreesRes.ok) orcaBindings.detectDrift(orcaClient.getConnection().connectionId, worktreesRes.data);
        return {
          hosts: hostsRes.ok ? hostsRes.data : [],
          projects: projectsRes.ok ? projectsRes.data : [],
          worktrees: worktreesRes.ok ? worktreesRes.data : [],
          observations: agentsRes.ok ? agentsRes.data : [],
        };
      },
      editOrcaBinding: (input: OrcaBindingRequest) => {
        const binding = orcaBindings.handleRequest(input);
        if (binding.status === 'revoked') {
          authManager.revokeByBinding(binding.bindingId);
          store.deleteHandoffDraftsForBinding(binding.bindingId);
        }
        return { binding, bindings: orcaBindings.listBindings() };
      },
      probeOrcaDirectSend: (input) => {
        directSendGate = evaluateOrcaDirectSend({
          agentId: String(input.agentId ?? 'orca-default'),
          orcaVersion: typeof input.orcaVersion === 'string' ? input.orcaVersion : undefined,
          stdinOnlyProven: Boolean(input.stdinOnlyProven),
          toolApprovalBlockProven: Boolean(input.toolApprovalBlockProven),
          receiptCorrelationProven: Boolean(input.receiptCorrelationProven),
          argvUsed: Boolean(input.argvUsed),
          nonBlockingHooks: Boolean(input.nonBlockingHooks),
          acceptedOnlyReceipt: Boolean(input.acceptedOnlyReceipt),
          forceEnableFlag: features.orcaDirectSend,
        });
        return { directSendGate };
      },
      getOrcaPluginContext: async (scope): Promise<OrcaPluginContext> => {
        const group = store.listProjectGroups().find(g =>
          g.members.some(m => directoryKey(m) === directoryKey({ hostId: scope.hostId, cwd: scope.cwd }))
        );
        const sessions = store.listSessions().filter(s =>
          directoryKey({ hostId: s.hostId, cwd: s.worktreePath || s.cwd }) === directoryKey({ hostId: scope.hostId, cwd: scope.cwd })
        );
        const approvals = store.listApprovals().filter(a => a.state === 'pending');
        const needsYou = [
          ...approvals
            .filter(a => sessions.some(s => s.sessionId === a.sessionId))
            .map(a => ({ id: a.id, title: a.title, kind: 'approval' as const, hostId: a.address.hostId, source: a.address.harness })),
          ...sessions
            .filter(s => s.status === 'awaiting_input' || s.status === 'failed')
            .map(s => ({ id: s.sessionId, title: s.title, kind: (s.status === 'failed' ? 'failed' : 'input') as 'failed' | 'input', hostId: s.hostId, source: s.harness })),
        ];
        const inProgress = sessions
          .filter(s => s.status === 'running')
          .map(s => ({ id: s.sessionId, title: s.title, hostId: s.hostId, source: s.harness, status: s.status }));
        const recentCompleted = sessions
          .filter(s => s.status === 'completed')
          .slice(0, 5)
          .map(s => ({ id: s.sessionId, title: s.title, hostId: s.hostId, source: s.harness, updatedAt: s.updatedAt }));
        const suggestions = store.savedSuggestions()
          .filter(item => directoryKey(item) === directoryKey({ hostId: scope.hostId, cwd: scope.cwd }))
          .slice(0, 5)
          .map(item => ({ id: item.id, text: item.text, source: item.source }));
        return {
          bindingId: scope.bindingId,
          projectName: group?.name ?? path.basename(scope.cwd),
          hostId: scope.hostId,
          cwd: scope.cwd,
          branch: sessions.find(s => s.branchName)?.branchName,
          needsYouCount: needsYou.length,
          runningCount: inProgress.length,
          recentCompletedCount: recentCompleted.length,
          needsYou,
          inProgress,
          recentCompleted,
          suggestions,
          allowDrafts: features.orcaDrafts && scope.allowDrafts,
          webUrl: `http://127.0.0.1:${actualPort}/`,
          updatedAt: new Date().toISOString(),
        };
      },
      createOrcaDraft: (scope, body) => {
        const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
        if (!prompt || prompt.length > 16_000) throw new Error('草稿内容无效或过长。');
        const draftId = `draft_${crypto.randomUUID().slice(0, 12)}`;
        const nowIso = new Date().toISOString();
        const draft: OrcaDraft = {
          draftId,
          bindingId: scope.bindingId,
          hostId: scope.hostId,
          cwd: scope.cwd,
          title: (typeof body.title === 'string' && body.title.trim() ? body.title.trim() : prompt).slice(0, 80),
          prompt,
          createdAt: nowIso,
          expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        };
        store.saveHandoffDraft(draft);
        return {
          draftId,
          webUrl: `http://127.0.0.1:${actualPort}/?draftId=${encodeURIComponent(draftId)}`,
        };
      },
      getOrcaDraft: (draftId) => {
        store.purgeExpiredDrafts();
        return store.getHandoffDraft(draftId);
      },
      getAntigravityBindings: () => ({
        bindings: antigravity.listBindings(),
        threads: antigravity.listThreads(),
      }),
      editAntigravityBinding: (input) => {
        const action = input.action;
        if (action === 'register' || action === 'bind') {
          antigravity.registerBinding({
            bindingId: typeof input.bindingId === 'string' ? input.bindingId : undefined,
            hostId: typeof input.hostId === 'string' ? input.hostId : undefined,
            accountScope: typeof input.accountScope === 'string' ? input.accountScope : undefined,
            workspaceCwd: String(input.workspaceCwd ?? ''),
            allowedTranscriptRoot: String(input.allowedTranscriptRoot ?? ''),
            enabled: typeof input.enabled === 'boolean' ? input.enabled : true,
          });
        } else if (action === 'enable') {
          antigravity.enableBinding(String(input.bindingId ?? ''));
        } else if (action === 'disable') {
          antigravity.disableBinding(String(input.bindingId ?? ''));
        } else if (action === 'unbind') {
          antigravity.removeBinding(String(input.bindingId ?? ''));
        } else if (action === 'authorize_thread') {
          antigravity.authorizeThread(String(input.bindingId ?? ''), String(input.conversationId ?? ''));
        } else if (action === 'revoke_thread') {
          antigravity.revokeThread(String(input.bindingId ?? ''), String(input.conversationId ?? ''));
        } else {
          throw new Error('不支持的 Antigravity 绑定操作。');
        }
        const threads = antigravity.listThreads();
        wsHub?.broadcast({ type: 'antigravity_update', threads });
        return { bindings: antigravity.listBindings(), threads };
      },
      ingestAntigravityHook: (raw) => {
        const thread = antigravity.handleHookEvent(raw);
        const threads = antigravity.listThreads();
        wsHub?.broadcast({ type: 'antigravity_update', threads });
        return { accepted: true, thread };
      },
      readAntigravityThread: (bindingId, conversationId) => antigravity.readThread(bindingId, conversationId),
      locateAntigravityThread: (bindingId, conversationId) => antigravity.locateThread(bindingId, conversationId),
      previewPatchTransfer: async (req: PatchPreviewRequest) => {
        return patchTransfer.previewCrossHost(
          req,
          async (
            hostId: string,
            cwd: string,
            action: PatchHostAction,
            extra?: { commit?: string; otherCommit?: string; baseCommit?: string; includeUntracked?: string[] },
          ) => {
            if (hostId === config.hostId) {
              return patchTransfer.handleLocalAction(cwd, action, extra);
            }
            requireV2Spoke(hostId);
            return await wsHub!.invokeSpokeRpc(hostId, {
              action: 'patch_preview',
              payload: {
                sourceHostId: hostId,
                sourceCwd: cwd,
                targetHostId: req.targetHostId,
                targetCwd: req.targetCwd,
                includeUntracked: extra?.includeUntracked,
                ...extra,
                action,
              } as PatchPreviewRequest,
            });
          },
        );
      },
      requestPatchTransfer: async (req: PatchTransferRequest) => patchTransfer.requestTransfer(req, approvalGate, config.hostId),
      listPatchTransfers: () => store.listPatchTransfers(),
      cleanupPatchTransfer: async (transferId: string) => {
        return patchTransfer.cleanupTransfer(
          transferId,
          async (hostId: string, cwd: string, worktreePath: string) => {
            if (hostId === config.hostId) {
              await patchTransfer.cleanupLocalWorktree(cwd, worktreePath);
              return;
            }
            requireV2Spoke(hostId);
            await wsHub!.invokeSpokeRpc(hostId, {
              action: 'patch_cleanup',
              payload: { cwd, worktreePath },
            });
          },
        );
      },
      submitPlan: (input: SubmitPlanInput) => planCoordinator.submitPlan(input),
      listPlans: () => planCoordinator.listPlans(),
      getPlan: (planId: string) => planCoordinator.getPlan(planId),
      modifyPlan: (planId: string, patch) => planCoordinator.modifyPlan(planId, patch),
      cancelPlan: (planId: string) => planCoordinator.cancelPlan(planId),
      prepareWriteback: (planId: string, input: WritebackRequest) =>
        planCoordinator.prepareWriteback({ ...input, planId }),
      submitExperiment: async (input: SubmitExperimentInput) => {
        return experimentCoordinator.submit(
          input,
          async (hostId, cwd) => {
            const inspected = await dispatchProject({ hostId, cwd, action: 'inspect' });
            const active = inspected.worktrees.find(w => w.path === inspected.cwd) ?? inspected.worktrees[0];
            return { commit: active?.commit ?? '', dirty: Boolean(active?.dirty) };
          },
          approvalGate,
        );
      },
      listExperiments: () => store.listExperiments(),
      getExperiment: (experimentId: string) => store.getExperiment(experimentId),
      cancelExperiment: (experimentId: string) => experimentCoordinator.cancel(experimentId),
      revokeObservation: async (target: ObservationTarget) => {
        await observationManager.revokeTarget(target);
      },
    });

    wsHub.attachToServer(httpServer);

    await new Promise<void>((resolve, reject) => {
      httpServer!.once('error', reject);
      httpServer!.listen(config.port, config.host, () => {
        httpServer!.removeListener('error', reject);
        resolve();
      });
    });

    const addr = httpServer.address();
    if (addr && typeof addr === 'object') {
      actualPort = addr.port;
    }
    if (config.tunnelPort !== undefined) {
      // SSH forwarding appears to come from loopback. Never grant it console access.
      const server = http.createServer((_req, res) => res.writeHead(403).end());
      tunnelServer = server;
      wsHub.attachToServer(server, true);
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(config.tunnelPort, '127.0.0.1', () => {
            server.removeListener('error', reject);
            resolve();
          });
        });
        const bound = server.address();
        if (bound && typeof bound === 'object') config.tunnelPort = bound.port;
      } catch (error) {
        await wsHub.close();
        httpServer.close();
        store.close();
        throw error;
      }
    }
  } else if (config.hubUrl) {
    remoteBridge = new RemoteBridge({
      hubUrl: config.hubUrl,
      fallbackHub: config.fallbackHub,
      token: config.token,
      getHostInfo: buildLocalHostInfo,
      getLocalSessions: () => sessionManager.listLocalSessions(),
      getLocalApprovals: () => store.listApprovals().filter(approval => approval.address.hostId === config.hostId),
      handleRpc: async (action) => {
        switch (action.action) {
          case 'project':
            return localProject(action.payload);
          case 'bridge_sessions':
            return localBridgeSessions(action.payload);
          case 'native':
            if (!sessionManager.native || config.noAuth) throw new Error('本机未开启原生会话。');
            return sessionManager.native.handle(action.payload);
          case 'start_job':
            return runner.start(action.payload);
          case 'get_execution':
            return store.getExecution(action.payload.id);
          case 'create_session':
            return sessionManager.createSession(action.payload);
          case 'send_prompt':
            return sessionManager.sendPrompt(action.payload.sessionId, action.payload.prompt, action.payload.requestId, action.payload.leaseToken);
          case 'abort_session':
            return sessionManager.abortSession(action.payload.sessionId);
          case 'resolve_approval': {
            const existing = store.getApproval(action.payload.approvalId);
            if (existing && action.payload.approveScope === 'session_readonly' && action.payload.decision !== 'deny') {
              sessionManager.grantSessionReadOnly(existing.sessionId);
            }
            return approvalGate.resolve(action.payload);
          }
          case 'patch_preview': {
            const p = action.payload as PatchPreviewRequest & { action?: 'inspect' | 'has_commit' | 'merge_base' | 'preview_local'; commit?: string; otherCommit?: string; baseCommit?: string };
            return patchTransfer.handleLocalAction(p.sourceCwd, p.action ?? 'preview_local', {
              commit: p.commit,
              otherCommit: p.otherCommit,
              baseCommit: p.baseCommit,
              includeUntracked: p.includeUntracked,
            });
          }
          case 'patch_apply':
            return patchTransfer.applyOnTarget(action.payload as PatchApplyPayload);
          case 'patch_cleanup':
            return patchTransfer.cleanupLocalWorktree(action.payload.cwd, action.payload.worktreePath);
          case 'start_experiment':
            return experimentRunner.start(action.payload as StartExperimentPayload);
          case 'cancel_experiment':
            return experimentRunner.cancel(action.payload.experimentId);
          case 'get_experiment':
            return experimentRunner.get(action.payload.experimentId);
          case 'observe_read':
            return readObservationTarget(action.payload.target, action.payload.cursorId);
          case 'probe_capabilities': {
            const host = await buildLocalHostInfo();
            return host.capabilities ?? [];
          }
          case 'check_network':
            return checkOutboundNetwork(process.env);
          default:
            throw new Error(`Unsupported spoke RPC action: ${(action as { action: string }).action}`);
        }
      },
      deliverMailbox: async (msg) => {
        await deliverMailboxLocally(msg);
      },
    });
    await remoteBridge.start();
  }

  bots?.start();
  const polling = discover ? setInterval(() => {
    if (wsHub?.hasClients) refreshModels();
  }, 30_000).unref() : undefined;
  const close = async () => {
    closing = true;
    clearInterval(polling);
    await Promise.all([
      bots?.close(),
      coordinator.close(),
      runner.close(),
      observationManager.close(),
      experimentRunner.close(),
      planCoordinator.close(),
    ]);
    approvalGate.cancelAllPending();
    await sessionManager.shutdown();
    await orchestrator.shutdown();
    if (remoteBridge) {
      await remoteBridge.close();
    }
    if (wsHub) {
      await wsHub.close();
    }
    if (tunnelServer) {
      await new Promise<void>(resolve => tunnelServer!.close(() => resolve()));
    }
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
    }
    store.close();
    releaseLock();
  };

  return {
    config,
    port: actualPort,
    store,
    authManager,
    capabilityRegistry,
    orcaClient,
    orcaBindings,
    antigravity,
    observationManager,
    patchTransfer,
    experimentCoordinator,
    experimentRunner,
    planCoordinator,
    sessionManager,
    approvalGate,
    mailboxRouter,
    orchestrator,
    wsHub,
    remoteBridge,
    httpServer,
    getFeatures,
    updateFeatures,
    getSnapshot,
    close,
  };
  } catch (err) {
    try { createdStore?.close(); } catch { /* ignore */ }
    releaseLock();
    throw err;
  }
}

async function main(): Promise<void> {
  const preflight = parseDaemonConfig();
  const proxySummary = await bootstrapProxyEnvironment({
    hubUrl: preflight.hubUrl,
    fallbackHub: preflight.fallbackHub,
    explicitProxy: preflight.proxy,
  });
  const daemon = await createDaemon({ proxySummary });
  const { config, port } = daemon;
  const snap = await daemon.getSnapshot();
  const localHost = snap.hosts.find((h) => h.hostId === config.hostId);

  console.log('\n============================================================');
  console.log('  MultiHarness 已启动');
  console.log('============================================================');
  console.log(`  Host ID   : ${config.hostId} (${config.hostName})`);
  console.log(`  Mode      : ${config.mode.toUpperCase()}`);
  console.log(`  Data Dir  : ${path.resolve(config.dataDir)}`);
  console.log(`  出网代理  : ${localHost?.proxySummary ?? proxySummary}`);

  if (config.desktop) {
    console.log(`  控制台    : http://localhost:${port}`);
    console.log(`  设备入口  : ws://<Mac 局域网地址>:${port}/ws/daemon`);
    if (config.tunnelPort) console.log(`  隧道入口  : ws://127.0.0.1:${config.tunnelPort}/ws/daemon`);
    console.log('  配对凭据  : 使用数据目录中 identity.json 的 token 或已配置的 MULTIHARNESS_TOKEN');
  } else if (config.mode === 'hub' || config.mode === 'hub-only') {
    const tokenQuery = config.noAuth ? '' : `/?token=${config.token}`;
    console.log(`  Pairing   : ${config.noAuth ? '(auth disabled)' : config.token}`);
    console.log(`  Local PWA : http://localhost:${port}${tokenQuery}`);
    for (const ip of config.lanAddresses) {
      console.log(`  Mobile LAN: http://${ip}:${port}${tokenQuery}`);
    }
    console.log(
      `  Spoke Join: node packages/daemon/dist/index.js --hub ws://<HUB_IP>:${port}/ws/daemon --token ${config.token}`,
    );
  } else {
    const hub = new URL(config.hubUrl!);
    console.log(`  Hub       : ${hub.origin}${hub.pathname}`);
  }

  if (config.mode !== 'hub-only') {
    console.log('\n  Harnesses:');
    for (const h of localHost?.harnesses ?? []) {
      const flag = h.available ? '[READY]' : '[MISSING]';
      const ver = h.version ? ` (${h.version})` : '';
      const note = h.note ? ` - ${h.note}` : '';
      console.log(`    ${flag.padEnd(9)} ${h.displayName}${ver}${note}`);
    }
  } else {
    console.log('\n  Relay Role: hub-only（等待多台 Spoke 电脑连接并聚合管理）');
  }
  console.log('============================================================\n');

  const shutdown = async () => {
    await daemon.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

const isEntrypoint =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  main().catch((err) => {
    console.error('Failed to start MultiHarness daemon:', err);
    process.exit(1);
  });
}

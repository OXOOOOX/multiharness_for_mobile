import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';
import { pathToFileURL } from 'node:url';
import type {
  ApprovalRequest,
  CollabWorkflowPresetInput,
  CreateSessionInput,
  DetectedHarness,
  HostInfo,
  MailboxMessage,
  ResolveApprovalInput,
  RpcAction,
  SendMailboxInput,
  SessionEvent,
  SessionSummary,
  SystemSnapshot,
} from '@multiharness/protocol';
import { AdapterRegistry } from './adapters/registry.js';
import { parseDaemonConfig, type DaemonConfig, type ParseConfigOverrides } from './config.js';
import { ApprovalGate } from './runtime/approvalGate.js';
import { formatEndpoint, MailboxRouter } from './runtime/mailboxRouter.js';
import { CollabOrchestrator } from './runtime/orchestrator.js';
import { SessionManager } from './runtime/sessionManager.js';
import { WorktreeManager } from './runtime/worktreeManager.js';
import { createHttpServer } from './server/httpServer.js';
import { RemoteBridge } from './server/remoteBridge.js';
import { WsHub } from './server/wsHub.js';
import { SqliteStore } from './store/sqliteStore.js';

export interface RunningDaemon {
  config: DaemonConfig;
  port: number;
  store: SqliteStore;
  sessionManager: SessionManager;
  approvalGate: ApprovalGate;
  mailboxRouter: MailboxRouter;
  orchestrator: CollabOrchestrator;
  wsHub: WsHub | null;
  remoteBridge: RemoteBridge | null;
  httpServer: http.Server | null;
  getSnapshot: () => Promise<SystemSnapshot>;
  close: () => Promise<void>;
}

export async function createDaemon(
  overrides: ParseConfigOverrides = {},
  argv: string[] = process.argv.slice(2),
): Promise<RunningDaemon> {
  const config = parseDaemonConfig(argv, overrides);
  const store = new SqliteStore(config.dataDir);
  const registry = new AdapterRegistry({
    url: config.harnessRemoteUrl,
    username: config.harnessRemoteUser,
    password: config.harnessRemotePass,
  });
  const approvalGate = new ApprovalGate(store);
  const worktreeManager = new WorktreeManager(config.dataDir);
  const mailboxRouter = new MailboxRouter(store);

  const isHubOnly = config.mode === 'hub-only';
  let detectedHarnesses: DetectedHarness[] = isHubOnly ? [] : await registry.detectAll();

  const buildLocalHostInfo = async (refresh = false): Promise<HostInfo> => {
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

    if (refresh) {
      detectedHarnesses = await registry.detectAll();
    }
    const remoteAgents = registry.getHarnessRemoteAdapter().listCachedAgents();
    return {
      hostId: config.hostId,
      name: config.hostName,
      platform: os.platform(),
      arch: os.arch(),
      mode: config.mode,
      online: true,
      addresses: config.lanAddresses,
      harnesses: detectedHarnesses,
      harnessRemoteUrl: config.harnessRemoteUrl,
      harnessRemoteAgents: remoteAgents.length > 0 ? remoteAgents : undefined,
      lastSeenAt: new Date().toISOString(),
    };
  };

  const initialHost = await buildLocalHostInfo(false);
  store.upsertHost(initialHost);

  let wsHub: WsHub | null = null;
  let remoteBridge: RemoteBridge | null = null;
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
    },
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
    const targets =
      msg.to === 'broadcast'
        ? sessionManager.listLocalSessions().filter((s) => s.status !== 'aborted')
        : [sessionManager.getSession(msg.to.sessionId)].filter(
            (s): s is SessionSummary => Boolean(s && s.hostId === config.hostId),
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

  const dispatchSendPrompt = async (sessionId: string, prompt: string): Promise<SessionSummary> => {
    const existing = store.getSession(sessionId);
    if (!existing) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    if (existing.hostId === config.hostId) {
      return sessionManager.sendPrompt(sessionId, prompt);
    }
    if (wsHub && wsHub.hasSpoke(existing.hostId)) {
      return (await wsHub.invokeSpokeRpc(existing.hostId, {
        action: 'send_prompt',
        payload: { sessionId, prompt },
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
  ): Promise<SessionSummary | null> => {
    const cur = store.getSession(sessionId);
    if (
      cur &&
      (cur.status === 'completed' || cur.status === 'failed' || cur.status === 'aborted')
    ) {
      return cur;
    }

    return new Promise((resolve) => {
      let timer: NodeJS.Timeout;
      const waiter = (s: SessionSummary) => {
        clearTimeout(timer);
        resolve(s);
      };

      let set = sessionWaiters.get(sessionId);
      if (!set) {
        set = new Set();
        sessionWaiters.set(sessionId, set);
      }
      set.add(waiter);

      timer = setTimeout(() => {
        set?.delete(waiter);
        resolve(store.getSession(sessionId));
      }, timeoutMs);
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

  const getSnapshot = async (): Promise<SystemSnapshot> => {
    const localHost = await buildLocalHostInfo(false);
    store.upsertHost(localHost);
    const allHosts = store.listHosts().map((h) => {
      if (h.hostId === config.hostId) return localHost;
      if (wsHub?.hasSpoke(h.hostId)) return { ...h, online: true };
      return { ...h, online: false };
    });

    return {
      hubHostId: config.hostId,
      hosts: allHosts,
      sessions: store.listSessions(),
      approvals: store.listApprovals(),
      mailbox: store.listMailboxMessages(),
      tasks: store.listTasks(),
      usage: store.getUsageAggregate(),
      serverTime: new Date().toISOString(),
    };
  };

  const handleLocalRpc = async (action: RpcAction): Promise<unknown> => {
    switch (action.action) {
      case 'get_snapshot':
        return getSnapshot();
      case 'create_session':
        return dispatchCreateSession(action.payload);
      case 'send_prompt':
        return dispatchSendPrompt(action.payload.sessionId, action.payload.prompt);
      case 'abort_session':
        return dispatchAbortSession(action.payload.sessionId);
      case 'resolve_approval':
        return dispatchResolveApproval(action.payload);
      case 'send_mailbox':
        return mailboxRouter.send(action.payload);
      case 'launch_collab_preset':
        return orchestrator.launchPreset(action.payload);
    }
  };

  let httpServer: http.Server | null = null;
  let actualPort = config.port;

  if (config.mode === 'hub' || config.mode === 'hub-only') {
    wsHub = new WsHub(config, store, {
      getSnapshot,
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
    });

    httpServer = createHttpServer({
      config,
      store,
      getSnapshot,
      createSession: dispatchCreateSession,
      sendPrompt: dispatchSendPrompt,
      abortSession: dispatchAbortSession,
      listSessionEvents: (sessionId) => store.listSessionEvents(sessionId),
      resolveApproval: dispatchResolveApproval,
      sendMailbox: (input: SendMailboxInput) => mailboxRouter.send(input),
      launchCollabPreset: (input: CollabWorkflowPresetInput) => orchestrator.launchPreset(input),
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
  } else if (config.hubUrl) {
    remoteBridge = new RemoteBridge({
      hubUrl: config.hubUrl,
      token: config.token,
      getHostInfo: () => buildLocalHostInfo(false),
      getLocalSessions: () => sessionManager.listLocalSessions(),
      handleRpc: async (action) => {
        switch (action.action) {
          case 'create_session':
            return sessionManager.createSession(action.payload);
          case 'send_prompt':
            return sessionManager.sendPrompt(action.payload.sessionId, action.payload.prompt);
          case 'abort_session':
            return sessionManager.abortSession(action.payload.sessionId);
          case 'resolve_approval':
            return approvalGate.resolve(action.payload);
          default:
            throw new Error(`Unsupported spoke RPC action: ${action.action}`);
        }
      },
      deliverMailbox: async (msg) => {
        await deliverMailboxLocally(msg);
      },
    });
    await remoteBridge.start();
  }

  const close = async () => {
    approvalGate.cancelAllPending();
    await sessionManager.shutdown();
    await orchestrator.shutdown();
    if (remoteBridge) {
      await remoteBridge.close();
    }
    if (wsHub) {
      await wsHub.close();
    }
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
    }
    store.close();
  };

  return {
    config,
    port: actualPort,
    store,
    sessionManager,
    approvalGate,
    mailboxRouter,
    orchestrator,
    wsHub,
    remoteBridge,
    httpServer,
    getSnapshot,
    close,
  };
}

async function main(): Promise<void> {
  const daemon = await createDaemon();
  const { config, port } = daemon;
  const snap = await daemon.getSnapshot();
  const localHost = snap.hosts.find((h) => h.hostId === config.hostId);

  console.log('\n============================================================');
  console.log('  MultiHarness for Mobile Daemon 已启动');
  console.log('============================================================');
  console.log(`  Host ID   : ${config.hostId} (${config.hostName})`);
  console.log(`  Mode      : ${config.mode.toUpperCase()}`);
  console.log(`  Data Dir  : ${path.resolve(config.dataDir)}`);

  if (config.mode === 'hub' || config.mode === 'hub-only') {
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
    console.log(`  Connected : ${config.hubUrl}`);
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

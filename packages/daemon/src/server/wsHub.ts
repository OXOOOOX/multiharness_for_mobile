import crypto from 'node:crypto';
import type http from 'node:http';
import { URL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import type {
  ApprovalRequest,
  ClientInboundFrame,
  ClientOutboundFrame,
  DaemonAction,
  JobExecution,
  DaemonToHubFrame,
  ExperimentComparison,
  HostInfo,
  HubToDaemonFrame,
  MailboxMessage,
  ObservationState,
  ObservationTarget,
  RpcAction,
  SessionEvent,
  SessionSummary,
  SystemSnapshot,
} from '@multiharness/protocol';
import type { DaemonConfig } from '../config.js';
import type { SqliteStore } from '../store/sqliteStore.js';
import { RejectedDispatch } from '../runtime/jobCoordinator.js';
import type { AuthManager } from './authManager.js';
import { isLocalConsole } from './httpServer.js';
import { challenge, matchesProof, proof } from './pairing.js';

export interface HubActionHandler {
  getSnapshot(): Promise<SystemSnapshot>;
  handleRpc(action: RpcAction, clientId: string): Promise<unknown>;
  onClientDisconnected?(clientId: string): void;
  onRemoteSessionUpdate(session: SessionSummary): void;
  onRemoteSessionEvent(event: SessionEvent): void;
  onRemoteApprovalUpdate(approval: ApprovalRequest): void;
  onRemoteMailboxMessage(message: MailboxMessage): void;
  onExecution(hostId: string, execution: JobExecution): void;
  onRemoteExperimentUpdate?(hostId: string, experiment: ExperimentComparison): void;
  onRemoteObservationPush?(hostId: string, target: ObservationTarget, state: Partial<ObservationState>): void;
  onHostChanged(hostId: string, online: boolean): void;
}

interface PendingDaemonRpc {
  ws: WebSocket;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class WsHub {
  private readonly clientWss = new WebSocketServer({ noServer: true });
  private readonly daemonWss = new WebSocketServer({ noServer: true });
  private readonly clients = new Set<WebSocket>();
  private readonly clientIds = new Map<WebSocket, string>();
  private readonly clientsById = new Map<string, WebSocket>();
  private readonly spokes = new Map<string, { ws: WebSocket; host: HostInfo; protocolVersion: number }>();
  private readonly pendingDaemonRpcs = new Map<string, PendingDaemonRpc>();
  private readonly registrationProofs = new WeakMap<http.IncomingMessage, string>();

  constructor(
    private readonly config: DaemonConfig,
    private readonly store: SqliteStore,
    private readonly handler: HubActionHandler,
    private readonly authManager?: AuthManager,
  ) {
    this.setupClientWss();
    this.setupDaemonWss();
  }

  get hasClients(): boolean { return this.clients.size > 0; }

  attachToServer(server: http.Server, tunnelOnly = false): void {
    server.on('upgrade', (req, socket, head) => {
      const url = URL.parse(req.url || '/', 'http://localhost');
      if (!url) return socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      if (tunnelOnly && url.pathname !== '/ws/daemon') {
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
      const local = this.config.desktop && url.pathname === '/ws/client';
      const nonce = req.headers['x-mh-challenge'];
      const pairing = url.pathname === '/ws/daemon' && typeof nonce === 'string' && /^[0-9a-f]{48}$/.test(nonce);
      if (local) {
        if (!isLocalConsole(req)) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        if (this.config.features.desktopUserSession && this.authManager) {
          const token = this.authManager.extractTokenFromRequest(req, url);
          try {
            if (!token) throw new Error('Missing web user session');
            this.authManager.authenticate(token, 'web_user');
          } catch {
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
            socket.destroy();
            return;
          }
        }
      } else if (!pairing && !this.isAuthorized(req, url)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      } else if (url.pathname === '/ws/client' && this.config.features.desktopUserSession && this.authManager) {
        const token = this.authManager.extractTokenFromRequest(req, url);
        try {
          if (!token) throw new Error('Missing web user session');
          this.authManager.authenticate(token, 'web_user');
        } catch {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
      }

      if (url.pathname === '/ws/client') {
        this.clientWss.handleUpgrade(req, socket, head, (ws) => {
          this.clientWss.emit('connection', ws, req);
        });
      } else if (url.pathname === '/ws/daemon') {
        this.daemonWss.handleUpgrade(req, socket, head, (ws) => {
          this.daemonWss.emit('connection', ws, req);
        });
      } else {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
      }
    });
  }

  private isAuthorized(req: http.IncomingMessage, url: URL): boolean {
    if (this.config.noAuth) return true;
    const queryToken = url.searchParams.get('token');
    const authHeader = req.headers.authorization;
    const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    const provided = queryToken || bearerToken;
    return provided === this.config.token;
  }

  private setupClientWss(): void {
    this.clientWss.on('connection', (ws) => {
      const clientId = `cli_${crypto.randomUUID().slice(0, 12)}`;
      ws.on('error', () => ws.terminate());
      this.clients.add(ws);
      this.clientIds.set(ws, clientId);
      this.clientsById.set(clientId, ws);
      void this.sendInitialSnapshot(ws);

      ws.on('message', (raw) => {
        void this.handleClientMessage(ws, raw.toString());
      });

      ws.on('close', () => {
        this.clients.delete(ws);
        this.clientIds.delete(ws);
        this.clientsById.delete(clientId);
        this.handler.onClientDisconnected?.(clientId);
      });
    });
  }

  private async sendInitialSnapshot(ws: WebSocket): Promise<void> {
    try {
      const snapshot = await this.handler.getSnapshot();
      this.sendToSocket(ws, { type: 'snapshot', snapshot });
    } catch {
      // Socket may already be closed
    }
  }

  private async handleClientMessage(ws: WebSocket, raw: string): Promise<void> {
    let parsed: ClientOutboundFrame;
    try {
      parsed = JSON.parse(raw) as ClientOutboundFrame;
    } catch {
      return;
    }
    if (parsed.type !== 'rpc_request') return;

    const clientId = this.clientIds.get(ws) ?? 'unknown';
    try {
      const result = await this.handler.handleRpc(parsed, clientId);
      this.sendToSocket(ws, {
        type: 'rpc_response',
        requestId: parsed.requestId,
        ok: true,
        result,
      });
    } catch (err) {
      this.sendToSocket(ws, {
        type: 'rpc_response',
        requestId: parsed.requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private setupDaemonWss(): void {
    this.daemonWss.on('headers', (headers, req) => {
      const nonce = req.headers['x-mh-challenge'];
      if (typeof nonce !== 'string' || !/^[0-9a-f]{48}$/.test(nonce)) return;
      const server = challenge();
      headers.push('X-MH-Reply: ' + server + '.' + proof(this.config.token, 'hub', nonce, server));
      this.registrationProofs.set(req, proof(this.config.token, 'spoke', nonce, server));
    });
    this.daemonWss.on('connection', (ws, req) => {
      const expectedProof = this.registrationProofs.get(req);
      let registeredHostId: string | null = null;
      const peer = req.socket.remoteAddress?.replace(/^::ffff:/, '');
      const connectedHost = (host: HostInfo): HostInfo => {
        const addresses = Array.isArray(host.addresses) ? host.addresses : [];
        return {
          ...host, online: true, lastSeenAt: new Date().toISOString(),
          connection: req.socket.localPort === this.config.tunnelPort ? 'tunnel' : 'direct',
          addresses: peer && addresses.includes(peer) ? [peer, ...addresses.filter(ip => ip !== peer)] : addresses,
        };
      };
      ws.on('error', () => ws.terminate());
      const registrationTimeout = setTimeout(() => ws.terminate(), 10_000);
      const timeout = setTimeout(() => ws.terminate(), 50_000);

      const ownsSession = (session: SessionSummary): boolean => {
        const old = this.store.getSession(session.sessionId);
        return session.hostId === registeredHostId && session.address?.hostId === registeredHostId &&
          session.address.sessionId === session.sessionId && session.address.harness === session.harness &&
          (!old || (old.hostId === registeredHostId && old.harness === session.harness));
      };

      ws.on('message', (raw) => {
        let frame: DaemonToHubFrame;
        try {
          frame = JSON.parse(raw.toString()) as DaemonToHubFrame;
        } catch {
          return;
        }

        if (!frame || typeof frame !== 'object') return;
        if (frame.type === 'daemon_register') {
          if ((expectedProof && !matchesProof(frame.proof, expectedProof)) ||
              registeredHostId || !frame.host?.hostId || frame.host.hostId === this.config.hostId ||
              !Array.isArray(frame.sessions) || !Array.isArray(frame.host.harnesses)) {
            ws.close(1008);
            return;
          }
          clearTimeout(registrationTimeout);
          registeredHostId = frame.host.hostId;
          const protocolVersion = typeof frame.protocolVersion === 'number'
            ? frame.protocolVersion
            : (frame.host.protocolVersion ?? 1);
          const prevHost = this.store.listHosts().find((h) => h.hostId === registeredHostId);
          const connectedAt = new Date().toISOString();
          const baseHost = connectedHost(frame.host);
          let lastConnectionChangeAt = prevHost?.lastConnectionChangeAt;
          let lastConnectionChangeReason = prevHost?.lastConnectionChangeReason;
          if (prevHost?.connection && prevHost.connection !== baseHost.connection) {
            lastConnectionChangeAt = connectedAt;
            lastConnectionChangeReason =
              prevHost.connection === 'tunnel' ? '已从端口映射切换为局域网直连' : '已从局域网直连切换为端口映射';
          } else if (prevHost && !prevHost.online) {
            lastConnectionChangeAt = connectedAt;
            lastConnectionChangeReason =
              baseHost.connection === 'tunnel' ? '通过端口映射重新上线' : '通过局域网直连重新上线';
          }
          const onlineHost: HostInfo = {
            ...baseHost,
            protocolVersion,
            ...(lastConnectionChangeAt ? { lastConnectionChangeAt } : {}),
            ...(lastConnectionChangeReason ? { lastConnectionChangeReason } : {}),
          };
          this.spokes.get(registeredHostId)?.ws.terminate();
          this.spokes.set(registeredHostId, { ws, host: onlineHost, protocolVersion });
          this.store.upsertHost(onlineHost);
          const merged = this.store.mergeDuplicateSpokeHosts(onlineHost, new Set(this.spokes.keys()));
          for (const s of frame.sessions) {
            if (s && ownsSession(s)) this.handler.onRemoteSessionUpdate(s);
          }
          this.sendToDaemon(ws, {
            type: 'daemon_registered',
            hubHostId: this.config.hostId,
            protocolVersion: 2,
          });
          if (merged.removedHostIds.length > 0) {
            const allHosts = this.store.listHosts().map((h) => ({
              ...h,
              online: h.hostId === this.config.hostId || this.hasSpoke(h.hostId),
            }));
            this.broadcast({ type: 'hosts_snapshot', hosts: allHosts });
            if (merged.migratedProjectGroups.length > 0) {
              this.broadcast({ type: 'project_groups', groups: this.store.listProjectGroups() });
            }
          } else {
            this.broadcast({ type: 'host_update', host: onlineHost });
          }
          this.handler.onHostChanged(registeredHostId, true);
        } else if (!registeredHostId || this.spokes.get(registeredHostId)?.ws !== ws) {
          ws.close(1008);
          return;
        } else if (frame.type === 'daemon_heartbeat') {
          if (frame.host?.hostId !== registeredHostId || !Array.isArray(frame.host.harnesses)) return;
          timeout.refresh();
          const currentProto = this.spokes.get(registeredHostId)?.protocolVersion ?? 1;
          const onlineHost = { ...connectedHost(frame.host), protocolVersion: frame.host.protocolVersion ?? currentProto };
          if (registeredHostId) {
            this.spokes.set(registeredHostId, { ws, host: onlineHost, protocolVersion: onlineHost.protocolVersion });
          }
          this.store.upsertHost(onlineHost);
          this.broadcast({ type: 'host_update', host: onlineHost });
          this.handler.onHostChanged(registeredHostId, true);
        } else if (frame.type === 'execution_update') {
          if (frame.execution?.id) this.handler.onExecution(registeredHostId, frame.execution);
        } else if (frame.type === 'experiment_update') {
          if (frame.experiment?.experimentId) {
            this.handler.onRemoteExperimentUpdate?.(registeredHostId, frame.experiment);
          }
        } else if (frame.type === 'observation_push') {
          if (frame.target?.hostId === registeredHostId) {
            this.handler.onRemoteObservationPush?.(registeredHostId, frame.target, frame.state);
          }
        } else if (frame.type === 'session_update') {
          if (frame.session && ownsSession(frame.session)) this.handler.onRemoteSessionUpdate(frame.session);
        } else if (frame.type === 'session_event') {
          const event = frame.event;
          if (event?.address?.hostId !== registeredHostId || event.sessionId !== event.address.sessionId) return;
          const session = this.store.getSession(event.sessionId);
          if (!session || !ownsSession(session) || session.harness !== event.address.harness) return;
          if (event.type === 'usage' && (event.usage?.hostId !== registeredHostId ||
              event.usage.sessionId !== event.sessionId || event.usage.harness !== session.harness)) return;
          this.handler.onRemoteSessionEvent(frame.event);
        } else if (frame.type === 'approval_update') {
          const approval = frame.approval;
          if (approval?.address?.hostId !== registeredHostId || approval.sessionId !== approval.address.sessionId) return;
          const session = this.store.getSession(approval.sessionId);
          const old = this.store.getApproval(approval.id);
          if (!session || !ownsSession(session) || session.harness !== approval.address.harness ||
              (old && (old.address.hostId !== registeredHostId || old.sessionId !== approval.sessionId))) return;
          this.handler.onRemoteApprovalUpdate(frame.approval);
        } else if (frame.type === 'mailbox_message') {
          this.handler.onRemoteMailboxMessage(frame.message);
        } else if (frame.type === 'daemon_rpc_response') {
          const pending = this.pendingDaemonRpcs.get(frame.requestId);
          if (pending && pending.ws === ws) {
            clearTimeout(pending.timer);
            this.pendingDaemonRpcs.delete(frame.requestId);
            if (frame.ok) {
              pending.resolve(frame.result);
            } else {
              pending.reject(new RejectedDispatch(frame.error || 'Remote daemon RPC failed'));
            }
          }
        }
      });

      ws.on('close', () => {
        clearTimeout(registrationTimeout);
        clearTimeout(timeout);
        for (const [id, pending] of this.pendingDaemonRpcs) {
          if (pending.ws !== ws) continue;
          clearTimeout(pending.timer);
          this.pendingDaemonRpcs.delete(id);
          pending.reject(new Error('执行设备已断开。'));
        }
        if (!registeredHostId) return;
        const entry = this.spokes.get(registeredHostId);
        if (entry && entry.ws === ws) {
          this.spokes.delete(registeredHostId);
          const offlineHost: HostInfo = {
            ...entry.host,
            online: false,
            lastSeenAt: new Date().toISOString(),
          };
          this.store.upsertHost(offlineHost);
          this.broadcast({ type: 'host_update', host: offlineHost });
          this.handler.onHostChanged(registeredHostId, false);
        }
      });
    });
  }

  hasSpoke(hostId: string): boolean {
    const entry = this.spokes.get(hostId);
    return Boolean(entry && entry.ws.readyState === WebSocket.OPEN);
  }

  getSpokeProtocolVersion(hostId: string): number {
    const entry = this.spokes.get(hostId);
    if (!entry || entry.ws.readyState !== WebSocket.OPEN) return 0;
    return entry.protocolVersion;
  }

  listConnectedSpokes(): HostInfo[] {
    return Array.from(this.spokes.values()).map((s) => s.host);
  }

  sendToClient(clientId: string, frame: ClientInboundFrame): boolean {
    const ws = this.clientsById.get(clientId);
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(frame));
    return true;
  }

  async invokeSpokeRpc(hostId: string, action: DaemonAction, timeoutMs = 20000): Promise<unknown> {
    const entry = this.spokes.get(hostId);
    if (!entry || entry.ws.readyState !== WebSocket.OPEN) {
      throw new Error(`Remote host ${hostId} is offline`);
    }

    const requestId = `drpc_${crypto.randomUUID().slice(0, 12)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingDaemonRpcs.delete(requestId);
        reject(new Error(`Remote RPC timeout for host ${hostId}`));
      }, timeoutMs);

      this.pendingDaemonRpcs.set(requestId, { ws: entry.ws, resolve, reject, timer });
      const payload: HubToDaemonFrame = {
        type: 'daemon_rpc_request',
        requestId,
        ...action,
      };
      this.sendToDaemon(entry.ws, payload);
    });
  }

  forwardMailboxToSpoke(hostId: string, message: MailboxMessage): boolean {
    const entry = this.spokes.get(hostId);
    if (!entry || entry.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.sendToDaemon(entry.ws, {
      type: 'deliver_mailbox',
      message,
    });
    return true;
  }

  broadcast(frame: ClientInboundFrame): void {
    const serialized = JSON.stringify(frame);
    for (const ws of this.clients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(serialized);
      }
    }
  }

  private sendToSocket(ws: WebSocket, frame: ClientInboundFrame): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(frame));
    }
  }

  private sendToDaemon(ws: WebSocket, frame: HubToDaemonFrame): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(frame));
    }
  }

  async close(): Promise<void> {
    for (const [id, pending] of this.pendingDaemonRpcs.entries()) {
      clearTimeout(pending.timer);
      this.pendingDaemonRpcs.delete(id);
      pending.reject(new Error('Hub shutting down'));
    }
    for (const ws of this.clients) {
      ws.terminate();
    }
    this.clients.clear();
    this.clientIds.clear();
    this.clientsById.clear();
    for (const ws of this.daemonWss.clients) {
      ws.terminate();
    }
    this.spokes.clear();
    await Promise.all([
      new Promise<void>((resolve) => this.clientWss.close(() => resolve())),
      new Promise<void>((resolve) => this.daemonWss.close(() => resolve())),
    ]);
  }
}

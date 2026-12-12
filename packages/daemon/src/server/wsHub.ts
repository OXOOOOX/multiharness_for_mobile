import crypto from 'node:crypto';
import type http from 'node:http';
import { URL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import type {
  ApprovalRequest,
  ClientInboundFrame,
  ClientOutboundFrame,
  CollabTask,
  DaemonToHubFrame,
  HostInfo,
  HubToDaemonFrame,
  MailboxMessage,
  RpcAction,
  SessionEvent,
  SessionSummary,
  SystemSnapshot,
} from '@multiharness/protocol';
import type { DaemonConfig } from '../config.js';
import type { SqliteStore } from '../store/sqliteStore.js';

export interface HubActionHandler {
  getSnapshot(): Promise<SystemSnapshot>;
  handleRpc(action: RpcAction): Promise<unknown>;
  onRemoteSessionUpdate(session: SessionSummary): void;
  onRemoteSessionEvent(event: SessionEvent): void;
  onRemoteApprovalUpdate(approval: ApprovalRequest): void;
  onRemoteMailboxMessage(message: MailboxMessage): void;
}

interface PendingDaemonRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class WsHub {
  private readonly clientWss = new WebSocketServer({ noServer: true });
  private readonly daemonWss = new WebSocketServer({ noServer: true });
  private readonly clients = new Set<WebSocket>();
  private readonly spokes = new Map<string, { ws: WebSocket; host: HostInfo }>();
  private readonly pendingDaemonRpcs = new Map<string, PendingDaemonRpc>();

  constructor(
    private readonly config: DaemonConfig,
    private readonly store: SqliteStore,
    private readonly handler: HubActionHandler,
  ) {
    this.setupClientWss();
    this.setupDaemonWss();
  }

  attachToServer(server: http.Server): void {
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url || '/', 'http://localhost');
      if (!this.isAuthorized(req, url)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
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
      this.clients.add(ws);
      void this.sendInitialSnapshot(ws);

      ws.on('message', (raw) => {
        void this.handleClientMessage(ws, raw.toString());
      });

      ws.on('close', () => {
        this.clients.delete(ws);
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

    try {
      const result = await this.handler.handleRpc(parsed);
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
    this.daemonWss.on('connection', (ws) => {
      let registeredHostId: string | null = null;

      ws.on('message', (raw) => {
        let frame: DaemonToHubFrame;
        try {
          frame = JSON.parse(raw.toString()) as DaemonToHubFrame;
        } catch {
          return;
        }

        if (frame.type === 'daemon_register') {
          registeredHostId = frame.host.hostId;
          const onlineHost: HostInfo = {
            ...frame.host,
            online: true,
            lastSeenAt: new Date().toISOString(),
          };
          this.spokes.set(registeredHostId, { ws, host: onlineHost });
          this.store.upsertHost(onlineHost);
          for (const s of frame.sessions) {
            this.handler.onRemoteSessionUpdate(s);
          }
          this.sendToDaemon(ws, {
            type: 'daemon_registered',
            hubHostId: this.config.hostId,
          });
          this.broadcast({ type: 'host_update', host: onlineHost });
        } else if (frame.type === 'daemon_heartbeat') {
          const onlineHost: HostInfo = {
            ...frame.host,
            online: true,
            lastSeenAt: new Date().toISOString(),
          };
          if (registeredHostId) {
            this.spokes.set(registeredHostId, { ws, host: onlineHost });
          }
          this.store.upsertHost(onlineHost);
          this.broadcast({ type: 'host_update', host: onlineHost });
        } else if (frame.type === 'session_update') {
          this.handler.onRemoteSessionUpdate(frame.session);
        } else if (frame.type === 'session_event') {
          this.handler.onRemoteSessionEvent(frame.event);
        } else if (frame.type === 'approval_update') {
          this.handler.onRemoteApprovalUpdate(frame.approval);
        } else if (frame.type === 'mailbox_message') {
          this.handler.onRemoteMailboxMessage(frame.message);
        } else if (frame.type === 'daemon_rpc_response') {
          const pending = this.pendingDaemonRpcs.get(frame.requestId);
          if (pending) {
            clearTimeout(pending.timer);
            this.pendingDaemonRpcs.delete(frame.requestId);
            if (frame.ok) {
              pending.resolve(frame.result);
            } else {
              pending.reject(new Error(frame.error || 'Remote daemon RPC failed'));
            }
          }
        }
      });

      ws.on('close', () => {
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
        }
      });
    });
  }

  hasSpoke(hostId: string): boolean {
    const entry = this.spokes.get(hostId);
    return Boolean(entry && entry.ws.readyState === WebSocket.OPEN);
  }

  listConnectedSpokes(): HostInfo[] {
    return Array.from(this.spokes.values()).map((s) => s.host);
  }

  async invokeSpokeRpc(hostId: string, action: RpcAction, timeoutMs = 20000): Promise<unknown> {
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

      this.pendingDaemonRpcs.set(requestId, { resolve, reject, timer });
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
    for (const { ws } of this.spokes.values()) {
      ws.terminate();
    }
    this.spokes.clear();
    await Promise.all([
      new Promise<void>((resolve) => this.clientWss.close(() => resolve())),
      new Promise<void>((resolve) => this.daemonWss.close(() => resolve())),
    ]);
  }
}

import { WebSocket } from 'ws';
import { challenge, matchesProof, proof } from './pairing.js';
import type {
  ApprovalRequest,
  DaemonToHubFrame,
  HostInfo,
  HubToDaemonFrame,
  MailboxMessage,
  DaemonAction,
  SessionSummary,
} from '@multiharness/protocol';

export interface RemoteBridgeOptions {
  hubUrl: string;
  fallbackHub?: string;
  token: string;
  getHostInfo: () => Promise<HostInfo>;
  getLocalSessions: () => SessionSummary[];
  getLocalApprovals?: () => ApprovalRequest[];
  handleRpc: (action: DaemonAction) => Promise<unknown>;
  deliverMailbox: (msg: MailboxMessage) => Promise<void>;
  onConnected?: (hubHostId: string) => void;
}

export class RemoteBridge {
  private ws: WebSocket | null = null;
  private closed = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private retryAttempt = 0;
  private missedPong = false;

  constructor(private readonly opts: RemoteBridgeOptions) {}

  async start(): Promise<void> {
    this.closed = false;
    await this.connectOnce();
  }

  private async connectOnce(): Promise<void> {
    if (this.closed) return;

    const tunnel = this.opts.fallbackHub && this.retryAttempt % 2 === 1;
    const primary = new URL(this.opts.hubUrl);
    const token = primary.searchParams.get('token') || this.opts.token;
    const targetUrl = tunnel ? new URL(this.opts.fallbackHub!) : primary;
    targetUrl.searchParams.delete('token');
    const nonce = this.opts.fallbackHub ? challenge() : undefined;

    await new Promise<void>((resolve) => {
      const ws = new WebSocket(targetUrl.toString(), {
        headers: nonce ? { 'X-MH-Challenge': nonce } : { Authorization: 'Bearer ' + token },
        handshakeTimeout: 10_000,
      });
      this.ws = ws;
      let resolved = false;
      const done = () => {
        if (!resolved) {
          resolved = true;
          resolve();
        }
      };

      let response: string | undefined;
      ws.on('upgrade', res => {
        if (!nonce) return;
        const header = res.headers['x-mh-reply'];
        const match = typeof header === 'string' && /^([0-9a-f]{48})\.([0-9a-f]{64})$/.exec(header);
        if (match && matchesProof(match[2], proof(token, 'hub', nonce, match[1]))) {
          response = proof(token, 'spoke', nonce, match[1]);
        }
      });

      ws.on('open', async () => {
        try {
          if (nonce && !response) return ws.terminate();
          const host = await this.opts.getHostInfo();
          if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
          this.send({
            type: 'daemon_register',
            proof: response,
            host,
            sessions: this.opts.getLocalSessions(),
            protocolVersion: 2,
          });
          // Registration establishes session ownership before the Hub can accept approvals.
          for (const approval of this.opts.getLocalApprovals?.() ?? []) {
            this.send({ type: 'approval_update', approval });
          }
          this.startHeartbeat(ws);
        } catch {
          ws.terminate();
        } finally {
          done();
        }
      });

      ws.on('pong', () => {
        if (this.ws === ws) this.missedPong = false;
      });
      ws.on('message', (raw) => {
        if (this.ws !== ws || (nonce && !response)) return;
        void this.handleMessage(raw.toString());
      });

      ws.on('error', () => {
        done();
      });

      ws.on('close', () => {
        if (this.ws === ws) {
          this.stopHeartbeat();
          this.ws = null;
          if (!this.closed) this.scheduleReconnect();
        }
        done();
      });
    });
  }

  private startHeartbeat(ws: WebSocket): void {
    this.stopHeartbeat();
    this.missedPong = false;
    this.heartbeatTimer = setInterval(async () => {
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      if (this.missedPong) return ws.terminate();
      this.missedPong = true;
      ws.ping();
      const host = await this.opts.getHostInfo();
      this.send({ type: 'daemon_heartbeat', host });
    }, 15000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.closed) return;
    const delay = Math.min(15000, 1000 * 2 ** this.retryAttempt);
    this.retryAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectOnce();
    }, delay);
  }

  private async handleMessage(raw: string): Promise<void> {
    let frame: HubToDaemonFrame;
    try {
      frame = JSON.parse(raw) as HubToDaemonFrame;
    } catch {
      return;
    }

    if (!frame || typeof frame !== 'object') return;
    if (frame.type === 'daemon_registered') {
      this.retryAttempt = 0;
      this.opts.onConnected?.(frame.hubHostId);
    } else if (frame.type === 'deliver_mailbox') {
      await this.opts.deliverMailbox(frame.message);
    } else if (frame.type === 'daemon_rpc_request') {
      try {
        const result = await this.opts.handleRpc(frame);
        this.send({
          type: 'daemon_rpc_response',
          requestId: frame.requestId,
          ok: true,
          result,
        });
      } catch (err) {
        this.send({
          type: 'daemon_rpc_response',
          requestId: frame.requestId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  send(frame: DaemonToHubFrame): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(frame));
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopHeartbeat();
    if (this.ws) {
      this.ws.terminate();
      this.ws = null;
    }
  }
}

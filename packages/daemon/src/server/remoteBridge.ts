import { WebSocket } from 'ws';
import type {
  DaemonToHubFrame,
  HostInfo,
  HubToDaemonFrame,
  MailboxMessage,
  RpcAction,
  SessionSummary,
} from '@multiharness/protocol';

export interface RemoteBridgeOptions {
  hubUrl: string;
  token: string;
  getHostInfo: () => Promise<HostInfo>;
  getLocalSessions: () => SessionSummary[];
  handleRpc: (action: RpcAction) => Promise<unknown>;
  deliverMailbox: (msg: MailboxMessage) => Promise<void>;
  onConnected?: (hubHostId: string) => void;
}

export class RemoteBridge {
  private ws: WebSocket | null = null;
  private closed = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private retryAttempt = 0;

  constructor(private readonly opts: RemoteBridgeOptions) {}

  async start(): Promise<void> {
    this.closed = false;
    await this.connectOnce();
  }

  private async connectOnce(): Promise<void> {
    if (this.closed) return;

    const targetUrl = new URL(this.opts.hubUrl);
    if (!targetUrl.searchParams.has('token') && this.opts.token) {
      targetUrl.searchParams.set('token', this.opts.token);
    }

    await new Promise<void>((resolve) => {
      const ws = new WebSocket(targetUrl.toString());
      this.ws = ws;
      let resolved = false;
      const done = () => {
        if (!resolved) {
          resolved = true;
          resolve();
        }
      };

      ws.on('open', async () => {
        this.retryAttempt = 0;
        try {
          const host = await this.opts.getHostInfo();
          this.send({
            type: 'daemon_register',
            host,
            sessions: this.opts.getLocalSessions(),
          });
          this.startHeartbeat();
        } catch {
          // Ignore if closing
        }
        done();
      });

      ws.on('message', (raw) => {
        void this.handleMessage(raw.toString());
      });

      ws.on('error', () => {
        done();
      });

      ws.on('close', () => {
        this.stopHeartbeat();
        if (this.ws === ws) {
          this.ws = null;
        }
        done();
        if (!this.closed) {
          this.scheduleReconnect();
        }
      });
    });
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(async () => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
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

    if (frame.type === 'daemon_registered') {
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

import type {
  ApprovalRequest,
  ClientInboundFrame,
  CollabTask,
  CollabWorkflowPresetInput,
  CreateSessionInput,
  MailboxMessage,
  ResolveApprovalInput,
  SendMailboxInput,
  SessionEvent,
  SessionSummary,
  SystemSnapshot,
} from '@multiharness/protocol';

const TOKEN_STORAGE_KEY = 'multiharness.pairing.token';
const HUB_URL_STORAGE_KEY = 'multiharness.hub.url';

export interface ConnectionConfig {
  hubBaseUrl: string;
  token: string;
}

export function loadConnectionConfig(): ConnectionConfig {
  const url = new URL(window.location.href);
  const queryToken = url.searchParams.get('token');
  if (queryToken) {
    localStorage.setItem(TOKEN_STORAGE_KEY, queryToken);
    url.searchParams.delete('token');
    window.history.replaceState({}, '', url.toString());
  }

  return {
    hubBaseUrl: (localStorage.getItem(HUB_URL_STORAGE_KEY) || '').replace(/\/+$/, ''),
    token: localStorage.getItem(TOKEN_STORAGE_KEY) || '',
  };
}

export function saveConnectionConfig(cfg: ConnectionConfig): void {
  const cleanUrl = cfg.hubBaseUrl.trim().replace(/\/+$/, '');
  if (cleanUrl) {
    localStorage.setItem(HUB_URL_STORAGE_KEY, cleanUrl);
  } else {
    localStorage.removeItem(HUB_URL_STORAGE_KEY);
  }
  localStorage.setItem(TOKEN_STORAGE_KEY, cfg.token.trim());
}

export class MultiHarnessApi {
  constructor(private getConfig: () => ConnectionConfig) {}

  private buildHttpUrl(path: string): string {
    const { hubBaseUrl } = this.getConfig();
    return `${hubBaseUrl}${path}`;
  }

  private buildWsUrl(): string {
    const { hubBaseUrl, token } = this.getConfig();
    const base = hubBaseUrl
      ? new URL(hubBaseUrl)
      : new URL(window.location.origin);
    base.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
    base.pathname = '/ws/client';
    if (token) {
      base.searchParams.set('token', token);
    }
    return base.toString();
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const { token } = this.getConfig();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(init.headers as Record<string, string> | undefined),
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const res = await fetch(this.buildHttpUrl(path), { ...init, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
    }
    return data as T;
  }

  getSnapshot(): Promise<SystemSnapshot> {
    return this.request<SystemSnapshot>('/api/snapshot');
  }

  async createSession(input: CreateSessionInput): Promise<SessionSummary> {
    const res = await this.request<{ session: SessionSummary }>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return res.session;
  }

  async sendPrompt(sessionId: string, prompt: string): Promise<SessionSummary> {
    const res = await this.request<{ session: SessionSummary }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/prompt`,
      {
        method: 'POST',
        body: JSON.stringify({ prompt }),
      },
    );
    return res.session;
  }

  async abortSession(sessionId: string): Promise<SessionSummary> {
    const res = await this.request<{ session: SessionSummary }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/abort`,
      { method: 'POST', body: '{}' },
    );
    return res.session;
  }

  async listSessionEvents(sessionId: string): Promise<SessionEvent[]> {
    const res = await this.request<{ events: SessionEvent[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/events`,
    );
    return res.events;
  }

  async resolveApproval(input: ResolveApprovalInput): Promise<ApprovalRequest> {
    const res = await this.request<{ approval: ApprovalRequest }>(
      `/api/approvals/${encodeURIComponent(input.approvalId)}/resolve`,
      {
        method: 'POST',
        body: JSON.stringify({
          decision: input.decision,
          note: input.note,
          resolvedBy: input.resolvedBy ?? 'mobile-pwa',
        }),
      },
    );
    return res.approval;
  }

  async sendMailbox(input: SendMailboxInput): Promise<MailboxMessage> {
    const res = await this.request<{ message: MailboxMessage }>('/api/mailbox', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return res.message;
  }

  async launchCollabPreset(input: CollabWorkflowPresetInput): Promise<CollabTask> {
    const res = await this.request<{ task: CollabTask }>('/api/tasks/preset', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return res.task;
  }

  connectWs(
    onFrame: (frame: ClientInboundFrame) => void,
    onStatusChange: (status: 'connecting' | 'connected' | 'disconnected' | 'unauthorized') => void,
  ): () => void {
    let closed = false;
    let ws: WebSocket | null = null;
    let retryTimer: number | null = null;
    let attempt = 0;

    const connect = () => {
      if (closed) return;
      onStatusChange('connecting');
      ws = new WebSocket(this.buildWsUrl());

      ws.onopen = () => {
        attempt = 0;
        onStatusChange('connected');
      };

      ws.onmessage = (evt) => {
        try {
          const frame = JSON.parse(String(evt.data)) as ClientInboundFrame;
          onFrame(frame);
        } catch {
          // Ignore malformed frame
        }
      };

      ws.onclose = (evt) => {
        if (closed) return;
        if (evt.code === 1008) {
          onStatusChange('unauthorized');
          return;
        }
        onStatusChange('disconnected');
        const delay = Math.min(10000, 800 * 2 ** attempt);
        attempt++;
        retryTimer = window.setTimeout(connect, delay);
      };

      ws.onerror = () => {
        ws?.close();
      };
    };

    connect();

    return () => {
      closed = true;
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
      }
      ws?.close();
    };
  }
}

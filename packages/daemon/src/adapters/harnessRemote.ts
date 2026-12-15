import crypto from 'node:crypto';
import path from 'node:path';
import type {
  DetectedHarness,
  HarnessRemoteAgentSummary,
  NativeEntry,
  NativeMessage,
  SessionEventPayload,
} from '@multiharness/protocol';
import type {
  AdapterTurnContext,
  AdapterTurnResult,
  HarnessAdapter,
} from './base.js';

export interface HarnessRemoteConfig {
  url?: string;
  username?: string;
  password?: string;
  pollIntervalMs?: number;
}

interface MachineResponse {
  agents?: Array<{
    id: string;
    label?: string;
    backend?: string;
    state?: string;
  }>;
}

interface RemoteSessionResponse {
  id: string;
  title?: string;
  directory?: string;
  time?: { updated?: number };
}

class GatewayError extends Error {
  constructor(readonly status: number) {
    super(`Harness Remote 请求失败（HTTP ${status}）。`);
  }
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,255}$/.test(value);
}

interface RemotePermission {
  id: string;
  sessionID?: string;
  sessionId?: string;
  permission?: string;
  patterns?: string[];
  metadata?: Record<string, unknown>;
}

interface RemoteMessageEntry {
  info?: {
    id?: string;
    sessionID?: string;
    sessionId?: string;
    role?: string;
    tokens?: {
      input?: number;
      output?: number;
    };
  };
  parts?: Array<{
    sessionID?: string;
    sessionId?: string;
    type?: string;
    text?: string;
    tool?: string;
    callID?: string;
    state?: {
      status?: string;
      input?: unknown;
      output?: string;
      error?: string;
    };
  }>;
}

export interface HarnessRemoteStreamEvent {
  type: 'status' | 'messages' | 'error';
  status?: string;
  messages?: NativeMessage[];
  stale?: boolean;
  reason?: string;
}

export class HarnessRemoteAdapter implements HarnessAdapter {
  readonly kind = 'harness_remote' as const;
  readonly displayName = 'Harness Remote Bridge';
  private cachedAgents: HarnessRemoteAgentSummary[] = [];

  constructor(private readonly cfg: HarnessRemoteConfig = {}) {}

  private getBaseUrl(): string | undefined {
    const raw = this.cfg.url ?? process.env.HARNESS_REMOTE_URL;
    return raw ? raw.replace(/\/+$/, '') : undefined;
  }

  private getAuthHeader(): string | undefined {
    const user = this.cfg.username ?? process.env.HARNESS_REMOTE_USER ?? 'harness';
    const pass = this.cfg.password ?? process.env.HARNESS_REMOTE_PASS;
    if (!pass) return undefined;
    return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
  }

  listCachedAgents(): HarnessRemoteAgentSummary[] {
    return this.cachedAgents;
  }

  private async requestJson<T>(
    pathAndQuery: string,
    init: RequestInit = {},
    timeoutMs = 5000,
  ): Promise<T> {
    return (await this.requestPage<T>(pathAndQuery, init, timeoutMs)).body;
  }

  private async requestPage<T>(
    pathAndQuery: string,
    init: RequestInit = {},
    timeoutMs = 5000,
  ): Promise<{ body: T; nextCursor?: string }> {
    const baseUrl = this.getBaseUrl();
    if (!baseUrl) {
      throw new Error('Harness Remote 网关地址未配置（可通过 --harness-remote 指定）。');
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(init.headers as Record<string, string> | undefined),
    };
    const auth = this.getAuthHeader();
    if (auth) {
      headers.Authorization = auth;
    }

    const res = await fetch(`${baseUrl}${pathAndQuery}`, {
      ...init,
      redirect: 'error',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      await res.body?.cancel();
      throw new GatewayError(res.status);
    }

    const text = await res.text();
    return { body: (text ? JSON.parse(text) : undefined) as T, nextCursor: res.headers.get('x-next-cursor') || undefined };
  }

  async checkAgent(agentId: string): Promise<void> {
    if (!validId(agentId)) throw new Error('网关 Agent ID 无效。');
    if (!this.cachedAgents.length) await this.detect();
    if (!this.cachedAgents.some(agent => agent.id === agentId)) throw new Error('该设备未连接指定网关 Agent。');
  }

  private async sessionIndex(agentId: string, cwd?: string, cursor?: string) {
    await this.checkAgent(agentId);
    if (cursor !== undefined && (typeof cursor !== 'string' || !cursor || cursor.length > 4096)) {
      throw new Error('网关会话分页标记无效。');
    }
    const base = `/v1/agents/${agentId}`;
    const query = new URLSearchParams();
    if (cwd) query.set('directory', cwd);
    if (cursor) query.set('cursor', cursor);
    // The experimental index skips transcript restoration. Use the legacy API
    // only when the index route itself is unavailable, never on an auth failure.
    const page = await this.requestPage<RemoteSessionResponse[]>(`${base}/experimental/session?${query}`)
      .catch(error => {
        if (cursor || !(error instanceof GatewayError) || ![404, 405, 501].includes(error.status)) throw error;
        // Never fall back to restoring every transcript for global discovery.
        if (!cwd) return { body: [], nextCursor: undefined };
        return this.requestPage<RemoteSessionResponse[]>(`${base}/session?${query}`);
      });
    if (!Array.isArray(page.body)) throw new Error('网关返回的会话列表无效。');
    return { rows: page.body, nextCursor: page.nextCursor !== cursor ? page.nextCursor : undefined };
  }

  async listProjects(agentId: string, cursor?: string) {
    const { rows, nextCursor } = await this.sessionIndex(agentId, undefined, cursor);
    const directories = new Set<string>();
    for (const row of rows) {
      if (validId(row?.id) && typeof row.directory === 'string') directories.add(row.directory);
    }
    return { directories, nextCursor };
  }

  async listSessions(agentId: string, cwd: string, cursor?: string) {
    const { rows, nextCursor } = await this.sessionIndex(agentId, cwd, cursor);
    const entries: NativeEntry[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      if (!validId(row?.id) || seen.has(row.id) || typeof row.directory !== 'string' ||
          !path.isAbsolute(row.directory) || path.relative(cwd, row.directory)) continue;
      seen.add(row.id);
      const updated = row.time?.updated;
      entries.push({
        externalSessionId: row.id,
        title: typeof row.title === 'string' && row.title.trim() ? row.title.trim().slice(0, 240) : row.id,
        cwd,
        updatedAt: typeof updated === 'number' && updated > 0 && updated <= 8.64e15
          ? new Date(updated).toISOString() : undefined,
      });
    }
    return { entries, nextCursor };
  }

  async readHistory(agentId: string, cwd: string, sessionId: string): Promise<NativeMessage[]> {
    await this.checkAgent(agentId);
    if (!validId(sessionId)) throw new Error('无效网关会话 ID。');
    const query = new URLSearchParams({ directory: cwd, limit: '50' });
    const rows = await this.requestJson<RemoteMessageEntry[]>(
      `/v1/agents/${agentId}/session/${sessionId}/message?${query}`, {}, 8000,
    );
    if (!Array.isArray(rows)) throw new Error('网关返回的会话历史无效。');
    const history: NativeMessage[] = [];
    for (const row of rows.slice(-50)) {
      const role = row?.info?.role;
      if ((role !== 'user' && role !== 'assistant') || !Array.isArray(row.parts) ||
          (row.info?.sessionID ?? row.info?.sessionId) !== sessionId) continue;
      const text = row.parts.filter(part => part?.type === 'text' && typeof part.text === 'string' &&
        (part.sessionID ?? part.sessionId ?? sessionId) === sessionId).map(part => part.text).join('');
      if (text.trim()) history.push({ role, text: text.length > 4000 ? text.slice(0, 4000) + '…' : text });
    }
    return history;
  }

  /**
   * Subscribes to Harness Remote SSE events (/v1/agents/:agentId/event?directory=...)
   * with strict session/event validation, status vs message body separation, automatic
   * reconnect with backoff, and bounded polling fallback on stream drop.
   */
  async subscribeEvents(
    agentId: string,
    cwd: string,
    sessionId: string,
    onEvent: (event: HarnessRemoteStreamEvent) => void,
    signal: AbortSignal,
  ): Promise<void> {
    await this.checkAgent(agentId);
    if (!validId(sessionId)) throw new Error('无效网关会话 ID。');
    const baseUrl = this.getBaseUrl();
    if (!baseUrl) {
      throw new Error('Harness Remote 网关地址未配置（可通过 --harness-remote 指定）。');
    }

    const dirQuery = `?directory=${encodeURIComponent(cwd)}`;
    const ssePath = `/v1/agents/${encodeURIComponent(agentId)}/event${dirQuery}`;
    const pollInterval = Math.max(500, this.cfg.pollIntervalMs ?? 2000);
    let backoffMs = 1000;

    const pollOnce = async () => {
      try {
        const [statuses, messages] = await Promise.all([
          this.requestJson<Record<string, { type?: string }>>(
            `/v1/agents/${encodeURIComponent(agentId)}/session/status${dirQuery}`,
            {},
            5000,
          ),
          this.readHistory(agentId, cwd, sessionId),
        ]);
        if (signal.aborted) return;
        const status = statuses?.[sessionId]?.type;
        if (status) {
          onEvent({ type: 'status', status, stale: false });
        }
        onEvent({ type: 'messages', messages, stale: false });
      } catch (err) {
        if (signal.aborted) return;
        onEvent({
          type: 'error',
          stale: true,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    };

    while (!signal.aborted) {
      const headers: Record<string, string> = { Accept: 'text/event-stream' };
      const auth = this.getAuthHeader();
      if (auth) headers.Authorization = auth;

      try {
        const res = await fetch(`${baseUrl}${ssePath}`, {
          method: 'GET',
          headers,
          redirect: 'error',
          signal,
        });

        if (!res.ok || !res.body) {
          await res.body?.cancel().catch(() => {});
          // SSE unsupported or transient HTTP failure: fall back to bounded polling.
          if ([404, 405, 501].includes(res.status)) {
            while (!signal.aborted) {
              await pollOnce();
              await new Promise((r) => setTimeout(r, pollInterval));
            }
            return;
          }
          throw new GatewayError(res.status);
        }

        backoffMs = 1000;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        const processFrame = async (rawFrame: string) => {
          const dataLines: string[] = [];
          let eventType = '';
          for (const line of rawFrame.split(/\r?\n/)) {
            if (line.startsWith('event:')) {
              eventType = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
          const dataStr = dataLines.join('\n').trim();
          if (!dataStr || dataStr === '[DONE]') return;
          let parsed: unknown;
          try {
            parsed = JSON.parse(dataStr);
          } catch {
            return;
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
          const obj = parsed as Record<string, unknown>;
          const props =
            obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)
              ? (obj.properties as Record<string, unknown>)
              : undefined;
          const evSessionId =
            obj.sessionID ?? obj.sessionId ?? props?.sessionID ?? props?.sessionId;
          if (typeof evSessionId === 'string' && evSessionId !== sessionId) return;

          const kind = String(obj.type ?? eventType ?? '');
          if (
            kind === 'session.status' ||
            kind === 'session.idle' ||
            kind === 'session.busy' ||
            kind === 'status'
          ) {
            const status =
              typeof obj.status === 'string'
                ? obj.status
                : typeof props?.status === 'string'
                  ? props.status
                  : kind === 'session.idle'
                    ? 'idle'
                    : kind === 'session.busy'
                      ? 'busy'
                      : 'unknown';
            onEvent({ type: 'status', status, stale: false });
            return;
          }

          if (
            kind === 'message.updated' ||
            kind === 'message.part.updated' ||
            kind === 'messages'
          ) {
            if (Array.isArray(obj.messages)) {
              const msgs: NativeMessage[] = [];
              for (const row of obj.messages) {
                if (!row || typeof row !== 'object') continue;
                const r = row as Record<string, unknown>;
                const role = r.role === 'user' || r.role === 'system' ? r.role : 'assistant';
                const text = typeof r.text === 'string' ? r.text : '';
                if (!text) continue;
                msgs.push({
                  role,
                  text,
                  ...(typeof r.messageId === 'string' ? { messageId: r.messageId } : {}),
                  ...(typeof r.revision === 'number' ? { revision: r.revision } : {}),
                  ...(typeof r.seq === 'number' ? { seq: r.seq } : {}),
                  ...(typeof r.createdAt === 'string' ? { createdAt: r.createdAt } : {}),
                });
              }
              onEvent({ type: 'messages', messages: msgs, stale: false });
            } else {
              const messages = await this.readHistory(agentId, cwd, sessionId);
              if (!signal.aborted) {
                onEvent({ type: 'messages', messages, stale: false });
              }
            }
          }
        };

        for (;;) {
          if (signal.aborted) break;
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          if (buffer.length > 1024 * 1024) {
            buffer = buffer.slice(-256 * 1024);
          }
          let splitIdx = buffer.search(/\r?\n\r?\n/);
          while (splitIdx !== -1) {
            const frame = buffer.slice(0, splitIdx);
            const sepMatch = buffer.slice(splitIdx).match(/^\r?\n\r?\n/);
            buffer = buffer.slice(splitIdx + (sepMatch?.[0].length ?? 2));
            await processFrame(frame);
            splitIdx = buffer.search(/\r?\n\r?\n/);
          }
        }
      } catch (err) {
        if (signal.aborted) return;
        onEvent({
          type: 'error',
          stale: true,
          reason: err instanceof Error ? err.message : String(err),
        });
      }

      if (signal.aborted) return;
      // Stream dropped: run bounded polling fallback once before reconnecting SSE with backoff.
      await pollOnce();
      await new Promise((r) => setTimeout(r, backoffMs));
      backoffMs = Math.min(backoffMs * 2, 15_000);
    }
  }

  async detect(): Promise<DetectedHarness> {
    const baseUrl = this.getBaseUrl();
    if (!baseUrl) {
      this.cachedAgents = [];
      return {
        kind: this.kind,
        displayName: this.displayName,
        available: false,
        note: '可复用本机 harness-remote 网关：启动 npx harness-remote 后，加 --harness-remote http://127.0.0.1:4097 --hr-pass <密码> 接入。',
        capabilities: {
          streamingJson: true,
          resumeSession: true,
          worktreeSupport: false,
          interactiveApproval: true,
        },
      };
    }

    try {
      const machine = await this.requestJson<MachineResponse>('/v1/machine', {}, 3000);
      const agents: HarnessRemoteAgentSummary[] = (machine.agents ?? []).map((a) => ({
        id: a.id,
        label: a.label || a.id,
        backend: a.backend || a.id,
        state: a.state || 'unknown',
      }));
      this.cachedAgents = agents;
      const summary = agents.map((a) => `${a.id}(${a.state})`).join(', ');
      return {
        kind: this.kind,
        displayName: this.displayName,
        available: agents.length > 0,
        binaryPath: baseUrl,
        version: `${agents.length} agents`,
        note: agents.length > 0 ? `已桥接：${summary}` : '已连接网关但未发现可用 Agent。',
        capabilities: {
          streamingJson: true,
          resumeSession: true,
          worktreeSupport: false,
          interactiveApproval: true,
        },
      };
    } catch (err) {
      this.cachedAgents = [];
      return {
        kind: this.kind,
        displayName: this.displayName,
        available: false,
        binaryPath: baseUrl,
        note: `无法连接 harness-remote (${baseUrl})：${err instanceof Error ? err.message : String(err)}`,
        capabilities: {
          streamingJson: true,
          resumeSession: true,
          worktreeSupport: false,
          interactiveApproval: true,
        },
      };
    }
  }

  parseOutputLine(line: string): SessionEventPayload[] {
    return [{ type: 'chunk', role: 'assistant', text: `${line}\n` }];
  }

  async runTurn(ctx: AdapterTurnContext): Promise<AdapterTurnResult> {
    if (this.cachedAgents.length === 0) {
      await this.detect();
    }
    const agentId = ctx.remoteAgentId || this.cachedAgents[0]?.id;
    if (!agentId) {
      throw new Error('Harness Remote 中没有可用 Agent，请确认网关已就绪。');
    }
    await this.checkAgent(agentId);

    const dirQuery = `?directory=${encodeURIComponent(ctx.cwd)}`;
    let sessionId = ctx.externalSessionId;

    if (!sessionId) {
      const created = await this.requestJson<RemoteSessionResponse>(
        `/v1/agents/${encodeURIComponent(agentId)}/session${dirQuery}`,
        {
          method: 'POST',
          body: JSON.stringify({ title: ctx.prompt.slice(0, 60) }),
        },
        10000,
      );
      if (!validId(created?.id)) throw new Error('Harness Remote 未返回有效的会话标识。');
      sessionId = created.id;
      ctx.setExternalSessionId(sessionId);
    } else {
      if (!validId(sessionId)) throw new Error('无效网关会话 ID。');
      // The gateway addresses messages by ID alone. Before writing to an old
      // binding, verify it still belongs to this directory and has no active turn.
      const statuses = await this.requestJson<Record<string, { type?: string }>>(
        `/v1/agents/${agentId}/session/status${dirQuery}`,
      );
      if (!statuses || !Object.hasOwn(statuses, sessionId) || statuses[sessionId]?.type !== 'idle') {
        throw new Error('网关会话已移出当前目录或正在执行任务，请刷新后重试。');
      }
    }

    const messagesPath = `/v1/agents/${encodeURIComponent(agentId)}/session/${encodeURIComponent(sessionId)}/message${dirQuery}`;
    const previousMessages = ctx.externalSessionId
      ? await this.requestJson<RemoteMessageEntry[]>(messagesPath, {}, 8000)
      : [];
    const previousIds = new Set(previousMessages.map((msg) => msg.info?.id));
    const seenPartKeys = new Set<string>();
    const handledPermIds = new Set<string>();

    const abortHandler = () => {
      void this.requestJson(
        `/v1/agents/${encodeURIComponent(agentId)}/session/${encodeURIComponent(sessionId!)}/abort${dirQuery}`,
        { method: 'POST', body: '{}' },
        4000,
      ).catch(() => {});
    };

    if (ctx.signal.aborted) {
      throw new Error('Aborted');
    }
    ctx.signal.addEventListener('abort', abortHandler, { once: true });

    try {
      await this.requestJson(
        `/v1/agents/${encodeURIComponent(agentId)}/session/${encodeURIComponent(sessionId)}/prompt_async${dirQuery}`,
        {
          method: 'POST',
          body: JSON.stringify({
            parts: [{ type: 'text', text: ctx.prompt }],
          }),
        },
        15000,
      );

      const pollInterval = this.cfg.pollIntervalMs ?? 500;
      let latestText = '';
      let promptTokens = 0;
      let completionTokens = 0;
      let sawBusy = false;

      let consecutiveFailures = 0;
      for (;;) {
        if (ctx.signal.aborted) {
          throw new Error('Aborted');
        }

        const [statuses, permissions, messages] = await Promise.all([
          this.requestJson<Record<string, { type?: string }>>(
            `/v1/agents/${encodeURIComponent(agentId)}/session/status${dirQuery}`,
            {},
            5000,
          ).catch(() => null),
          this.requestJson<RemotePermission[]>(
            `/v1/agents/${encodeURIComponent(agentId)}/permission${dirQuery}`,
            {},
            5000,
          ).catch(() => null),
          this.requestJson<RemoteMessageEntry[]>(messagesPath, {}, 8000).catch(() => null),
        ]);
        ctx.signal.throwIfAborted();
        if (!statuses?.[sessionId] || !permissions || !messages) {
          if (++consecutiveFailures >= 10) throw new Error('无法确认 Harness Remote 会话状态，请检查网关。');
          await new Promise((r) => setTimeout(r, pollInterval));
          continue;
        }
        consecutiveFailures = 0;

        for (const perm of permissions) {
          if (!perm?.id || handledPermIds.has(perm.id)) continue;
          // The gateway lists permissions for every session in this directory.
          if ((perm.sessionID ?? perm.sessionId) !== sessionId) continue;
          handledPermIds.add(perm.id);
          const decision = await ctx.requestApproval({
            title: `Harness Remote 权限请求 (${agentId})`,
            description: perm.permission || '请求执行工具操作',
            commandOrAction: (perm.patterns ?? []).join(', ') || JSON.stringify(perm.metadata ?? {}),
            risk: 'medium',
          });
          ctx.signal.throwIfAborted();
          const reply = decision.decision === 'approve' || decision.decision === 'approve_with_note' ? 'once' : 'reject';
          const accepted = await this.requestJson(
            `/v1/agents/${encodeURIComponent(agentId)}/permission/${encodeURIComponent(perm.id)}/reply${dirQuery}`,
            {
              method: 'POST',
              body: JSON.stringify({ reply }),
            },
            8000,
          );
          if (accepted === false) throw new Error('Harness Remote 权限请求已失效。');
        }

        let currentAssistantText = '';
        let nextPromptTokens = 0;
        let nextCompletionTokens = 0;

        for (const msg of messages) {
          if (msg.info?.role !== 'assistant') continue;
          if ((msg.info.sessionID ?? msg.info.sessionId ?? sessionId) !== sessionId) continue;
          if (previousIds.has(msg.info.id)) continue;
          if (msg.info.tokens) {
            nextPromptTokens += Number(msg.info.tokens.input ?? 0);
            nextCompletionTokens += Number(msg.info.tokens.output ?? 0);
          }
          for (let pIdx = 0; pIdx < (msg.parts?.length ?? 0); pIdx++) {
            const part = msg.parts![pIdx];
            if ((part.sessionID ?? part.sessionId ?? sessionId) !== sessionId) continue;
            const partKey = `${msg.info?.id ?? 'm'}:${pIdx}:${part.type}:${part.state?.status ?? ''}`;
            if (part.type === 'text' && part.text) {
              currentAssistantText += part.text;
            } else if (part.type === 'tool' && !seenPartKeys.has(partKey)) {
              seenPartKeys.add(partKey);
              const callId = part.callID || crypto.randomUUID();
              if (part.state?.status === 'completed' || part.state?.status === 'error') {
                ctx.emit({
                  type: 'tool_result',
                  callId,
                  toolName: part.tool || 'tool',
                  ok: part.state.status === 'completed',
                  outputPreview: String(part.state.output ?? part.state.error ?? '').slice(0, 1200),
                });
              } else {
                ctx.emit({
                  type: 'tool_call',
                  callId,
                  toolName: part.tool || 'tool',
                  argsPreview: JSON.stringify(part.state?.input ?? {}).slice(0, 400),
                });
              }
            }
          }
        }

        if (currentAssistantText && currentAssistantText.length > latestText.length) {
          const delta = currentAssistantText.slice(latestText.length);
          latestText = currentAssistantText;
          ctx.emit({ type: 'chunk', role: 'assistant', text: delta });
        }

        promptTokens = nextPromptTokens;
        completionTokens = nextCompletionTokens;

        const curStatus = statuses[sessionId]?.type;
        if (curStatus === 'busy' || curStatus === 'retry') {
          sawBusy = true;
        } else if (curStatus === 'idle' && (sawBusy || latestText.length > 0)) {
          break;
        }

        await new Promise((r) => setTimeout(r, pollInterval));
      }

      if (latestText && !latestText.endsWith('\n')) {
        ctx.emit({ type: 'chunk', role: 'assistant', text: '\n' });
      }

      return {
        finalText: latestText.trim(),
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      };
    } finally {
      ctx.signal.removeEventListener('abort', abortHandler);
    }
  }
}

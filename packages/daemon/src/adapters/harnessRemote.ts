import crypto from 'node:crypto';
import type {
  DetectedHarness,
  HarnessRemoteAgentSummary,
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
}

interface RemotePermission {
  id: string;
  permission?: string;
  patterns?: string[];
  metadata?: Record<string, unknown>;
}

interface RemoteMessageEntry {
  info?: {
    id?: string;
    role?: string;
    tokens?: {
      input?: number;
      output?: number;
    };
  };
  parts?: Array<{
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
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Harness Remote ${res.status}: ${body || res.statusText}`);
    }

    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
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
      sessionId = created.id;
      ctx.setExternalSessionId(sessionId);
    }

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

      for (let i = 0; i < 600; i++) {
        if (ctx.signal.aborted) {
          throw new Error('Aborted');
        }

        const [statuses, permissions, messages] = await Promise.all([
          this.requestJson<Record<string, { type?: string }>>(
            `/v1/agents/${encodeURIComponent(agentId)}/session/status${dirQuery}`,
            {},
            5000,
          ).catch(() => ({} as Record<string, { type?: string }>)),
          this.requestJson<RemotePermission[]>(
            `/v1/agents/${encodeURIComponent(agentId)}/permission${dirQuery}`,
            {},
            5000,
          ).catch(() => [] as RemotePermission[]),
          this.requestJson<RemoteMessageEntry[]>(
            `/v1/agents/${encodeURIComponent(agentId)}/session/${encodeURIComponent(sessionId)}/message${dirQuery}`,
            {},
            8000,
          ).catch(() => [] as RemoteMessageEntry[]),
        ]);

        for (const perm of permissions) {
          if (!perm?.id || handledPermIds.has(perm.id)) continue;
          handledPermIds.add(perm.id);
          const decision = await ctx.requestApproval({
            title: `Harness Remote 权限请求 (${agentId})`,
            description: perm.permission || '请求执行工具操作',
            commandOrAction: (perm.patterns ?? []).join(', ') || JSON.stringify(perm.metadata ?? {}),
            risk: 'medium',
          });
          const reply = decision.decision === 'deny' ? 'reject' : 'once';
          await this.requestJson(
            `/v1/agents/${encodeURIComponent(agentId)}/permission/${encodeURIComponent(perm.id)}/reply${dirQuery}`,
            {
              method: 'POST',
              body: JSON.stringify({ reply }),
            },
            8000,
          );
        }

        let currentAssistantText = '';
        let nextPromptTokens = 0;
        let nextCompletionTokens = 0;

        for (const msg of messages) {
          if (msg.info?.role !== 'assistant') continue;
          if (msg.info.tokens) {
            nextPromptTokens += Number(msg.info.tokens.input ?? 0);
            nextCompletionTokens += Number(msg.info.tokens.output ?? 0);
          }
          for (let pIdx = 0; pIdx < (msg.parts?.length ?? 0); pIdx++) {
            const part = msg.parts![pIdx];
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
        } else if (curStatus === 'idle' && (sawBusy || latestText.length > 0 || i > 0)) {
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

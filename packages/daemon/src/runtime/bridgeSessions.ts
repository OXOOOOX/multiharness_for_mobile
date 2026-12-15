import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type {
  BridgeSessionsRequest, BridgeSessionsResponse, NativeEntry, SessionEventPayload, SessionSummary,
} from '@multiharness/protocol';
import type { HarnessRemoteAdapter } from '../adapters/harnessRemote.js';
import type { SqliteStore } from '../store/sqliteStore.js';
import { allowedProjectDirs, resolveSessionDirectory } from './nativeSessions.js';

interface BridgeHooks {
  closing(): boolean;
  save(session: SessionSummary): void;
  event(session: SessionSummary, payload: SessionEventPayload): void;
}

export class BridgeSessions {
  private readonly discovered = new Map<string, { entry: NativeEntry; expires: number }>();

  constructor(
    private readonly hostId: string,
    private readonly gateway: HarnessRemoteAdapter,
    private readonly store: SqliteStore,
    private readonly hooks: BridgeHooks,
    private readonly root?: string,
  ) {}

  directory(raw: string): string {
    return resolveSessionDirectory(raw, this.root);
  }

  private bound(agentId: string, cwd: string, externalId: string) {
    const found = this.store.findBridge(this.hostId, agentId, externalId);
    if (found && path.relative(cwd, found.worktreePath || found.cwd)) {
      throw new Error('网关会话已关联其他项目。');
    }
    return found;
  }

  async handle(input: BridgeSessionsRequest): Promise<BridgeSessionsResponse> {
    if (this.hooks.closing()) throw new Error('服务正在退出。');
    if (input?.hostId !== this.hostId) throw new Error('网关目标设备不匹配。');
    const cwd = this.directory(input.cwd);
    const { remoteAgentId, externalSessionId } = input;
    if (input.action === 'projects') {
      const { directories, nextCursor } = await this.gateway.listProjects(remoteAgentId, input.cursor);
      return { projectDirs: allowedProjectDirs(directories, this.root), nextCursor };
    }
    const key = (id: string) => JSON.stringify([remoteAgentId, cwd, id]);
    if (input.action === 'list') {
      const page = await this.gateway.listSessions(remoteAgentId, cwd, input.cursor);
      const expires = Date.now() + 15 * 60_000;
      for (const entry of page.entries) {
        const id = key(entry.externalSessionId);
        this.discovered.delete(id);
        this.discovered.set(id, { entry, expires });
        if (this.discovered.size > 2000) this.discovered.delete(this.discovered.keys().next().value!);
      }
      return page;
    }
    if (input.action !== 'open' || typeof externalSessionId !== 'string' || !externalSessionId) {
      throw new Error('无效网关会话请求。');
    }
    await this.gateway.checkAgent(remoteAgentId);
    const existing = this.bound(remoteAgentId, cwd, externalSessionId);
    if (existing) return { session: existing };

    // /session/:id/message may ignore directory. Only send IDs this exact
    // gateway agent has recently listed under the canonical project directory.
    const binding = this.discovered.get(key(externalSessionId));
    if (!binding || binding.expires < Date.now()) throw new Error('请先在当前项目刷新网关会话。');
    const messages = await this.gateway.readHistory(remoteAgentId, cwd, externalSessionId);
    if (this.hooks.closing()) throw new Error('服务正在退出。');
    if (this.directory(cwd) !== cwd) throw new Error('网关项目目录已变更。');
    // Another click may have attached it while the transcript was in flight.
    const linked = this.bound(remoteAgentId, cwd, externalSessionId);
    if (linked) return { session: linked };
    const now = new Date().toISOString();
    const address = { hostId: this.hostId, harness: 'harness_remote' as const, sessionId: 'ses_' + randomUUID() };
    const session: SessionSummary = {
      ...address, address, cwd, remoteAgentId, externalSessionId, title: binding.entry.title,
      createdAt: now, updatedAt: now, status: 'idle', requireApprovalBeforeApply: true,
      lastMessagePreview: messages.at(-1)?.text.trim().slice(0, 140),
      promptTokens: 0, completionTokens: 0, totalTokens: 0,
    };
    this.hooks.save(session);
    for (const message of messages) {
      this.hooks.event(session, message.role === 'user'
        ? { type: 'chunk', role: 'system', text: '[Prompt] ' + message.text }
        : { type: 'chunk', role: 'assistant', text: message.text });
    }
    return { session, messages };
  }
}

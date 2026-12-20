import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  directoryKey,
  type AntigravityBinding,
  type AntigravityHookEvent,
  type AntigravitySurface,
  type AntigravityThreadState,
  type AntigravityTranscriptSlice,
  type LocateResult,
  type ObservedMessage,
} from '@multiharness/protocol';
import type { SqliteStore } from '../../store/sqliteStore.js';

const WRITE_DISABLED_REASON =
  '平台向 Antigravity 原线程发送消息已禁用：当前未证明存在安全且幂等的同 ID 原生写入接口，请使用定位功能在原端继续。';

const VALID_SURFACES = new Set<AntigravitySurface>([
  'antigravity_desktop',
  'antigravity_ide',
  'antigravity_cli',
  'gemini_cli',
]);

const THREAD_ID_RE = /^[a-zA-Z0-9._:-]{1,200}$/;
const MAX_MESSAGES = 400;
const MAX_TEXT_BYTES = 256 * 1024;
const MAX_READ_BYTES = 2 * 1024 * 1024;

interface TranscriptBufferState {
  byteOffset: number;
  inode?: number;
  remainder: string;
  messages: ObservedMessage[];
  nextSeq: number;
  truncated: boolean;
  gapReason?: string;
}

interface InternalThreadRecord {
  state: AntigravityThreadState;
  transcriptPath?: string;
  buffer?: TranscriptBufferState;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asNonEmptyString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return undefined;
  return trimmed;
}

function resolveExistingDirectory(dir: string): string {
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || /[\0\r\n]/.test(dir)) {
    throw new Error('请提供真实存在的绝对目录路径。');
  }
  const stat = fs.statSync(dir, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) {
    throw new Error(`目录不存在或不可访问：${dir}`);
  }
  return fs.realpathSync.native(dir);
}

function assertSafeTranscriptFile(rawPath: string, allowedTranscriptRoot: string): string {
  if (typeof rawPath !== 'string' || !rawPath.trim() || /[\0\r\n]/.test(rawPath)) {
    throw new Error('transcriptPath 格式无效。');
  }
  // Reject explicit traversal segments before resolving.
  const segments = rawPath.split(/[\\/]+/);
  if (segments.includes('..')) {
    throw new Error('transcriptPath 包含非法路径跳转，已拒绝读取。');
  }
  if (!path.isAbsolute(rawPath)) {
    throw new Error('transcriptPath 必须是绝对路径。');
  }
  const lstat = fs.lstatSync(rawPath, { throwIfNoEntry: false });
  if (!lstat) {
    throw new Error('transcriptPath 指向的文件不存在。');
  }
  if (lstat.isSymbolicLink()) {
    throw new Error('transcriptPath 不能是符号链接，已拒绝读取。');
  }
  if (!lstat.isFile()) {
    throw new Error('transcriptPath 必须是普通文件。');
  }

  const realRoot = fs.realpathSync.native(allowedTranscriptRoot);
  const realFile = fs.realpathSync.native(rawPath);
  const rel = path.relative(realRoot, realFile);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new Error('transcriptPath 超出绑定允许的 transcript 根目录，已拒绝读取。');
  }
  return realFile;
}

function extractMessageFromJsonLine(parsed: unknown): {
  role: ObservedMessage['role'];
  text: string;
  messageId?: string;
  revision?: number;
  createdAt?: string;
} | null {
  if (!isPlainObject(parsed)) return null;
  const rawType = typeof parsed.type === 'string' ? parsed.type : undefined;
  if (rawType === 'GENERIC' && parsed.role === undefined) return null;

  const rawRole = parsed.role ?? (isPlainObject(parsed.message) ? parsed.message.role : undefined) ?? rawType;
  const role: ObservedMessage['role'] =
    rawRole === 'user' || rawRole === 'human' || rawRole === 'USER_INPUT'
      ? 'user'
      : rawRole === 'system'
        ? 'system'
        : rawRole === 'assistant' || rawRole === 'model' || rawRole === 'agent' || rawRole === 'PLANNER_RESPONSE'
          ? 'assistant'
          : 'assistant';

  const contentSource =
    parsed.text ??
    parsed.content ??
    (isPlainObject(parsed.message) ? parsed.message.text ?? parsed.message.content : undefined);

  let text = '';
  if (typeof contentSource === 'string') {
    text = contentSource;
  } else if (Array.isArray(contentSource)) {
    text = contentSource
      .map((part) => (isPlainObject(part) && typeof part.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('');
  }
  if (!text) return null;

  const stepFallback =
    typeof parsed.step_index === 'number' && Number.isInteger(parsed.step_index)
      ? `step_${parsed.step_index}`
      : undefined;
  const messageId = asNonEmptyString(parsed.messageId ?? parsed.id ?? stepFallback, 200);
  const revision = typeof parsed.revision === 'number' && Number.isInteger(parsed.revision) ? parsed.revision : undefined;
  const createdAt = asNonEmptyString(parsed.createdAt ?? parsed.created_at ?? parsed.timestamp, 80);

  return { role, text, messageId, revision, createdAt };
}

export interface AntigravityAssistantThreadContext {
  conversationId: string;
  hostId?: string;
  bindingId?: string;
  surface?: AntigravitySurface;
  authorized: boolean;
  messageCount?: number;
  truncated?: boolean;
  messages?: Array<{ role: ObservedMessage['role']; text: string; createdAt?: string }>;
  hint?: string;
}

export interface AntigravityAssistantContext {
  authorizedDesktopThreads: Array<{ conversationId: string; hostId: string; workspaceCwd: string }>;
  threads: AntigravityAssistantThreadContext[];
}

export interface RegisterAntigravityBindingInput {
  bindingId?: string;
  hostId?: string;
  accountScope?: string;
  workspaceCwd: string;
  allowedTranscriptRoot: string;
  enabled?: boolean;
}

export interface RecordAntigravityCliAttemptInput {
  bindingId: string;
  conversationId: string;
  errorCode?: number | string;
  importedFromId?: string;
  newThreadId?: string;
  workspaceCwd?: string;
  title?: string;
}

/**
 * Opt-in read-only adapter for Antigravity Desktop / IDE / CLI surfaces.
 * Strictly drops lastUserInput and secrets, enforces per-project opt-in and per-thread
 * read authorization, validates transcript paths under allowedTranscriptRoot via realpath,
 * and never maps CLI import copies or -32002 failures onto Antigravity Desktop threads.
 */
export class AntigravityAdapter {
  private readonly threads = new Map<string, InternalThreadRecord>();

  constructor(
    private readonly store: SqliteStore,
    private readonly hostId: string = 'local',
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  private threadKey(bindingId: string, surface: AntigravitySurface, conversationId: string): string {
    return JSON.stringify([bindingId, surface, conversationId]);
  }

  listBindings(): AntigravityBinding[] {
    return this.store.listExternalBindings<AntigravityBinding>('antigravity');
  }

  getBinding(bindingId: string): AntigravityBinding | null {
    const binding = this.store.getExternalBinding<AntigravityBinding>(bindingId);
    return binding && 'allowedTranscriptRoot' in binding ? binding : null;
  }

  registerBinding(input: RegisterAntigravityBindingInput): AntigravityBinding {
    const hostId = input.hostId?.trim() || this.hostId;
    const accountScope = input.accountScope?.trim() || 'default';
    const workspaceCwd = resolveExistingDirectory(input.workspaceCwd);
    const allowedTranscriptRoot = resolveExistingDirectory(input.allowedTranscriptRoot);
    const targetDirKey = directoryKey({ hostId, cwd: workspaceCwd });

    const existing = input.bindingId
      ? this.getBinding(input.bindingId)
      : this.listBindings().find(
          (b) =>
            b.hostId === hostId &&
            b.accountScope === accountScope &&
            directoryKey({ hostId: b.hostId, cwd: b.workspaceCwd }) === targetDirKey,
        );

    const timestamp = this.now();
    if (existing) {
      const updated: AntigravityBinding = {
        ...existing,
        workspaceCwd,
        allowedTranscriptRoot,
        enabled: input.enabled ?? true,
        bindingVersion: existing.bindingVersion + 1,
        updatedAt: timestamp,
      };
      this.store.upsertExternalBinding(updated.bindingId, 'antigravity', updated.hostId, updated, timestamp);
      return updated;
    }

    const binding: AntigravityBinding = {
      bindingId: input.bindingId?.trim() || `ag_${crypto.randomUUID().slice(0, 12)}`,
      hostId,
      accountScope,
      workspaceCwd,
      allowedTranscriptRoot,
      enabled: input.enabled ?? true,
      authorizedThreadIds: [],
      bindingVersion: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.store.upsertExternalBinding(binding.bindingId, 'antigravity', binding.hostId, binding, timestamp);
    return binding;
  }

  disableBinding(bindingId: string): AntigravityBinding {
    const binding = this.getBinding(bindingId);
    if (!binding) throw new Error('未找到指定的 Antigravity 项目绑定。');
    const timestamp = this.now();
    const updated: AntigravityBinding = {
      ...binding,
      enabled: false,
      bindingVersion: binding.bindingVersion + 1,
      updatedAt: timestamp,
    };
    this.store.upsertExternalBinding(updated.bindingId, 'antigravity', updated.hostId, updated, timestamp);

    // Purge all in-memory transcript buffers for this binding immediately.
    for (const record of this.threads.values()) {
      if (record.state.bindingId !== bindingId) continue;
      record.buffer = undefined;
      record.state = {
        ...record.state,
        authorizedRead: false,
        observationMode: 'unavailable',
        granularity: 'none',
        gapReason: '项目绑定已禁用，已撤销只读授权并清理内存缓存。',
      };
    }
    return updated;
  }

  enableBinding(bindingId: string): AntigravityBinding {
    const binding = this.getBinding(bindingId);
    if (!binding) throw new Error('未找到指定的 Antigravity 项目绑定。');
    const timestamp = this.now();
    const updated: AntigravityBinding = {
      ...binding,
      enabled: true,
      bindingVersion: binding.bindingVersion + 1,
      updatedAt: timestamp,
    };
    this.store.upsertExternalBinding(updated.bindingId, 'antigravity', updated.hostId, updated, timestamp);
    return updated;
  }

  removeBinding(bindingId: string): void {
    for (const [key, record] of this.threads.entries()) {
      if (record.state.bindingId === bindingId) {
        this.threads.delete(key);
      }
    }
    this.store.deleteExternalBinding(bindingId);
  }

  authorizeThread(bindingId: string, conversationId: string): AntigravityBinding {
    const binding = this.getBinding(bindingId);
    if (!binding) throw new Error('未找到指定的 Antigravity 项目绑定。');
    if (!binding.enabled) throw new Error('Antigravity 项目绑定已禁用，请先启用项目绑定。');
    if (!THREAD_ID_RE.test(conversationId)) throw new Error('Antigravity 会话 ID 无效。');

    const timestamp = this.now();
    const alreadyAuthorized = binding.authorizedThreadIds.includes(conversationId);
    const updated: AntigravityBinding = alreadyAuthorized
      ? binding
      : {
          ...binding,
          authorizedThreadIds: [...binding.authorizedThreadIds, conversationId],
          bindingVersion: binding.bindingVersion + 1,
          updatedAt: timestamp,
        };
    if (!alreadyAuthorized) {
      this.store.upsertExternalBinding(updated.bindingId, 'antigravity', updated.hostId, updated, timestamp);
    }

    let matched = false;
    for (const record of this.threads.values()) {
      if (record.state.bindingId === bindingId && record.state.conversationId === conversationId && !record.state.isImportCopy) {
        matched = true;
        record.state = {
          ...record.state,
          authorizedRead: true,
        };
      }
    }
    if (!matched) {
      const surface: AntigravitySurface = 'antigravity_desktop';
      const key = this.threadKey(bindingId, surface, conversationId);
      this.threads.set(key, {
        state: {
          bindingId: updated.bindingId,
          hostId: updated.hostId,
          accountScope: updated.accountScope,
          surface,
          conversationId,
          workspaceCwd: updated.workspaceCwd,
          title: `Antigravity Desktop (${conversationId.slice(0, 12)})`,
          authorizedRead: true,
          observationMode: 'index_only',
          granularity: 'metadata_only',
          writeDisabledReason: WRITE_DISABLED_REASON,
          locate: this.buildLocateResult(updated, conversationId, surface),
        },
      });
    }
    return updated;
  }

  revokeThread(bindingId: string, conversationId: string): AntigravityBinding {
    const binding = this.getBinding(bindingId);
    if (!binding) throw new Error('未找到指定的 Antigravity 项目绑定。');

    const timestamp = this.now();
    const updated: AntigravityBinding = {
      ...binding,
      authorizedThreadIds: binding.authorizedThreadIds.filter((id) => id !== conversationId),
      bindingVersion: binding.bindingVersion + 1,
      updatedAt: timestamp,
    };
    this.store.upsertExternalBinding(updated.bindingId, 'antigravity', updated.hostId, updated, timestamp);

    // Purge in-memory transcript buffers immediately and set authorizedRead = false.
    for (const record of this.threads.values()) {
      if (record.state.bindingId === bindingId && record.state.conversationId === conversationId) {
        record.buffer = undefined;
        record.state = {
          ...record.state,
          authorizedRead: false,
          observationMode: 'index_only',
          granularity: 'metadata_only',
          gapReason: '已撤回该线程的只读授权并清空缓冲内容。',
        };
      }
    }
    return updated;
  }

  /**
   * Validates and extracts strictly whitelisted metadata from an official Hook event.
   * Explicitly drops lastUserInput and all extra fields, and rejects unbound/disabled projects.
   */
  handleHookEvent(rawJson: string | Record<string, unknown>): AntigravityThreadState {
    let parsed: unknown = rawJson;
    if (typeof rawJson === 'string') {
      try {
        parsed = JSON.parse(rawJson);
      } catch {
        throw new Error('Antigravity Hook 负载不是有效的 JSON。');
      }
    }
    if (!isPlainObject(parsed)) {
      throw new Error('Antigravity Hook 负载格式无效。');
    }

    const conversationId = asNonEmptyString(parsed.conversationId, 200);
    const workspaceCwdRaw = asNonEmptyString(parsed.workspaceCwd, 4096);
    const eventType = asNonEmptyString(parsed.eventType, 100);
    const surfaceRaw = asNonEmptyString(parsed.surface, 64) as AntigravitySurface | undefined;
    const timestamp = asNonEmptyString(parsed.timestamp, 80);

    if (!conversationId || !THREAD_ID_RE.test(conversationId)) {
      throw new Error('Hook 事件缺少有效的 conversationId。');
    }
    if (!workspaceCwdRaw) {
      throw new Error('Hook 事件缺少有效的 workspaceCwd。');
    }
    if (!eventType) {
      throw new Error('Hook 事件缺少有效的 eventType。');
    }
    if (!surfaceRaw || !VALID_SURFACES.has(surfaceRaw)) {
      throw new Error('Hook 事件的 surface 类型无效。');
    }
    if (!timestamp) {
      throw new Error('Hook 事件缺少有效的 timestamp。');
    }

    // Build strictly whitelisted event (explicitly dropping lastUserInput and any extra keys).
    const cleanEvent: AntigravityHookEvent = {
      conversationId,
      workspaceCwd: resolveExistingDirectory(workspaceCwdRaw),
      eventType,
      surface: surfaceRaw,
      timestamp,
      ...(asNonEmptyString(parsed.title, 240) ? { title: asNonEmptyString(parsed.title, 240) } : {}),
      ...(asNonEmptyString(parsed.transcriptPath, 4096)
        ? { transcriptPath: asNonEmptyString(parsed.transcriptPath, 4096) }
        : {}),
      ...(asNonEmptyString(parsed.accountScope, 128)
        ? { accountScope: asNonEmptyString(parsed.accountScope, 128) }
        : {}),
    };

    const hookDirKey = directoryKey({ hostId: this.hostId, cwd: cleanEvent.workspaceCwd });
    const bindings = this.listBindings().filter(
      (b) =>
        b.hostId === this.hostId &&
        directoryKey({ hostId: b.hostId, cwd: b.workspaceCwd }) === hookDirKey &&
        (!cleanEvent.accountScope || b.accountScope === cleanEvent.accountScope),
    );
    const binding = bindings.find((b) => b.enabled);
    if (!binding) {
      const disabledMatch = bindings.length > 0;
      throw new Error(
        disabledMatch
          ? '该项目的 Antigravity Hook 集成已禁用，已忽略事件。'
          : '未绑定该 Antigravity 项目目录，已拒绝 Hook 事件。',
      );
    }

    const authorizedRead = binding.authorizedThreadIds.includes(cleanEvent.conversationId);
    const key = this.threadKey(binding.bindingId, cleanEvent.surface, cleanEvent.conversationId);
    const existing = this.threads.get(key);

    const state: AntigravityThreadState = {
      bindingId: binding.bindingId,
      hostId: binding.hostId,
      accountScope: binding.accountScope,
      surface: cleanEvent.surface,
      conversationId: cleanEvent.conversationId,
      workspaceCwd: binding.workspaceCwd,
      title: cleanEvent.title ?? existing?.state.title ?? `Antigravity (${cleanEvent.conversationId.slice(0, 12)})`,
      authorizedRead,
      observationMode: existing?.state.observationMode ?? 'index_only',
      granularity: existing?.state.granularity ?? 'metadata_only',
      lastEventType: cleanEvent.eventType,
      lastEventAt: cleanEvent.timestamp,
      lastSuccessAt: existing?.state.lastSuccessAt,
      gapReason: existing?.state.gapReason,
      isImportCopy: existing?.state.isImportCopy,
      importedFromId: existing?.state.importedFromId,
      writeDisabledReason: WRITE_DISABLED_REASON,
      locate: this.buildLocateResult(binding, cleanEvent.conversationId, cleanEvent.surface),
    };

    this.threads.set(key, {
      state,
      transcriptPath: cleanEvent.transcriptPath ?? existing?.transcriptPath,
      buffer: existing?.buffer,
    });

    return { ...state };
  }

  /**
   * Incrementally reads an authorized thread's JSONL transcript from allowedTranscriptRoot.
   */
  readThread(
    bindingId: string,
    conversationId: string,
    opts?: { surface?: AntigravitySurface; transcriptPath?: string },
  ): AntigravityTranscriptSlice {
    const binding = this.getBinding(bindingId);
    if (!binding || !binding.enabled) {
      throw new Error('Antigravity 项目绑定不存在或已禁用。');
    }
    if (!binding.authorizedThreadIds.includes(conversationId)) {
      throw new Error('该 Antigravity 线程未获得只读授权，请先在项目中授权后再读取。');
    }

    const surface = opts?.surface ?? this.findPrimarySurface(bindingId, conversationId) ?? 'antigravity_desktop';
    const key = this.threadKey(bindingId, surface, conversationId);
    let record = this.threads.get(key);
    if (!record) {
      record = {
        state: {
          bindingId: binding.bindingId,
          hostId: binding.hostId,
          accountScope: binding.accountScope,
          surface,
          conversationId,
          workspaceCwd: binding.workspaceCwd,
          title: `Antigravity (${conversationId.slice(0, 12)})`,
          authorizedRead: true,
          observationMode: 'index_only',
          granularity: 'metadata_only',
          writeDisabledReason: WRITE_DISABLED_REASON,
          locate: this.buildLocateResult(binding, conversationId, surface),
        },
      };
      this.threads.set(key, record);
    }

    let rawPath = opts?.transcriptPath ?? record.transcriptPath;
    if (!rawPath) {
      const candidates = [
        path.join(binding.allowedTranscriptRoot, conversationId, '.system_generated', 'logs', 'transcript.jsonl'),
        path.join(binding.allowedTranscriptRoot, `${conversationId}.jsonl`),
      ];
      for (const cand of candidates) {
        if (fs.lstatSync(cand, { throwIfNoEntry: false })) {
          rawPath = cand;
          break;
        }
      }
    }
    if (!rawPath) {
      return {
        thread: { ...record.state, authorizedRead: true },
        messages: [],
        truncated: false,
        byteOffset: 0,
      };
    }

    const realFile = assertSafeTranscriptFile(rawPath, binding.allowedTranscriptRoot);
    record.transcriptPath = realFile;

    const stat = fs.statSync(realFile);
    const buffer: TranscriptBufferState = record.buffer ?? {
      byteOffset: 0,
      inode: stat.ino,
      remainder: '',
      messages: [],
      nextSeq: 1,
      truncated: false,
    };

    let gapReason: string | undefined;
    if (buffer.inode !== undefined && stat.ino !== buffer.inode) {
      buffer.byteOffset = 0;
      buffer.remainder = '';
      buffer.messages = [];
      buffer.nextSeq = 1;
      buffer.truncated = false;
      gapReason = 'Transcript 日志文件已轮转（inode 变更），已从新文件起始位置重读。';
    } else if (stat.size < buffer.byteOffset) {
      buffer.byteOffset = 0;
      buffer.remainder = '';
      buffer.messages = [];
      buffer.nextSeq = 1;
      buffer.truncated = false;
      gapReason = 'Transcript 日志文件发生截断（体积缩小），已从头重读。';
    }
    buffer.inode = stat.ino;

    const bytesAvailable = Math.max(0, stat.size - buffer.byteOffset);
    const toRead = Math.min(bytesAvailable, MAX_READ_BYTES);
    if (bytesAvailable > MAX_READ_BYTES) {
      buffer.truncated = true;
      gapReason = gapReason ?? '单次读取超出 2 MiB 上限，历史内容已截断。';
    }

    let malformed = false;
    if (toRead > 0) {
      const chunkBuf = Buffer.allocUnsafe(toRead);
      const fd = fs.openSync(realFile, 'r');
      let bytesRead = 0;
      try {
        bytesRead = fs.readSync(fd, chunkBuf, 0, toRead, buffer.byteOffset);
      } finally {
        fs.closeSync(fd);
      }
      buffer.byteOffset += bytesRead;

      const text = buffer.remainder + chunkBuf.subarray(0, bytesRead).toString('utf8');
      const parts = text.split('\n');
      // Always retain the trailing segment after the last '\n' as partial-line buffer.
      buffer.remainder = parts.pop() ?? '';

      for (const rawLine of parts) {
        const line = rawLine.replace(/\r$/, '').trim();
        if (!line) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          malformed = true;
          gapReason = '检测到损坏的 JSONL 记录行，已降级为仅索引模式。';
          continue;
        }
        const extracted = extractMessageFromJsonLine(parsed);
        if (!extracted) continue;
        this.appendBufferedMessage(buffer, extracted);
      }
    }

    record.buffer = buffer;
    const nowIso = this.now();
    const hasMessages = buffer.messages.length > 0;
    record.state = {
      ...record.state,
      authorizedRead: true,
      observationMode: malformed && !hasMessages ? 'index_only' : hasMessages ? 'snapshot_poll' : 'index_only',
      granularity: malformed && !hasMessages ? 'metadata_only' : hasMessages ? 'full_turn' : 'metadata_only',
      lastSuccessAt: nowIso,
      gapReason,
      locate: this.buildLocateResult(binding, conversationId, surface),
    };

    return {
      thread: { ...record.state },
      messages: buffer.messages.map((m) => ({ ...m })),
      truncated: buffer.truncated,
      ...(gapReason ? { gapReason } : {}),
      byteOffset: buffer.byteOffset,
    };
  }

  /**
   * Records agy acp (-32002) failures or agy resume imported copies strictly under antigravity_cli,
   * never overwriting or aliasing the original antigravity_desktop thread.
   */
  recordCliAttempt(opts: RecordAntigravityCliAttemptInput): AntigravityThreadState {
    const binding = this.getBinding(opts.bindingId);
    if (!binding) throw new Error('未找到指定的 Antigravity 项目绑定。');

    const isImportCopy = Boolean(opts.importedFromId || opts.newThreadId);
    const cliThreadId = opts.newThreadId || opts.conversationId;
    const key = this.threadKey(binding.bindingId, 'antigravity_cli', cliThreadId);
    const existing = this.threads.get(key);
    const timestamp = this.now();

    let gapReason: string | undefined;
    if (opts.errorCode === -32002 || opts.errorCode === '-32002') {
      gapReason = 'agy acp 返回 -32002（不支持直接连接原桌面线程），已隔离记录在 CLI 视图。';
    } else if (isImportCopy) {
      gapReason = `agy resume 创建了独立导入副本（源线程 ${opts.importedFromId ?? opts.conversationId}），不会合并回原桌面线程。`;
    }

    const state: AntigravityThreadState = {
      bindingId: binding.bindingId,
      hostId: binding.hostId,
      accountScope: binding.accountScope,
      surface: 'antigravity_cli',
      conversationId: cliThreadId,
      workspaceCwd: opts.workspaceCwd ? resolveExistingDirectory(opts.workspaceCwd) : binding.workspaceCwd,
      title: opts.title ?? existing?.state.title ?? `Antigravity CLI (${cliThreadId.slice(0, 12)})`,
      authorizedRead: false,
      observationMode: 'index_only',
      granularity: 'none',
      lastEventType: opts.errorCode !== undefined ? `cli_error_${opts.errorCode}` : 'cli_import_copy',
      lastEventAt: timestamp,
      gapReason,
      isImportCopy,
      importedFromId: opts.importedFromId ?? (isImportCopy ? opts.conversationId : undefined),
      writeDisabledReason: WRITE_DISABLED_REASON,
      locate: this.buildLocateResult(binding, cliThreadId, 'antigravity_cli'),
    };

    this.threads.set(key, { state });
    return { ...state };
  }

  locateThread(
    bindingId: string,
    conversationId: string,
    surface: AntigravitySurface = 'antigravity_desktop',
  ): LocateResult {
    const binding = this.getBinding(bindingId);
    if (!binding) {
      return {
        ok: false,
        method: 'unavailable',
        hostId: this.hostId,
        cwd: '',
        externalSessionId: conversationId,
        surface,
        hint: `未找到 Antigravity 项目绑定。${WRITE_DISABLED_REASON}`,
        copyText: conversationId,
        error: '未找到 Antigravity 项目绑定。',
      };
    }
    return this.buildLocateResult(binding, conversationId, surface);
  }

  listThreads(bindingId?: string): AntigravityThreadState[] {
    // Hydrate authorized thread IDs from persisted enabled bindings so they stay visible across restarts.
    for (const binding of this.listBindings()) {
      if (!binding.enabled) continue;
      if (bindingId && binding.bindingId !== bindingId) continue;
      for (const conversationId of binding.authorizedThreadIds) {
        const hasAny = this.findPrimarySurface(binding.bindingId, conversationId);
        if (hasAny) continue;
        const surface: AntigravitySurface = 'antigravity_desktop';
        const key = this.threadKey(binding.bindingId, surface, conversationId);
        this.threads.set(key, {
          state: {
            bindingId: binding.bindingId,
            hostId: binding.hostId,
            accountScope: binding.accountScope,
            surface,
            conversationId,
            workspaceCwd: binding.workspaceCwd,
            title: `Antigravity Desktop (${conversationId.slice(0, 12)})`,
            authorizedRead: true,
            observationMode: 'index_only',
            granularity: 'metadata_only',
            writeDisabledReason: WRITE_DISABLED_REASON,
            locate: this.buildLocateResult(binding, conversationId, surface),
          },
        });
      }
    }

    const result: AntigravityThreadState[] = [];
    for (const record of this.threads.values()) {
      if (bindingId && record.state.bindingId !== bindingId) continue;
      result.push({ ...record.state });
    }
    return result;
  }

  /**
   * Builds bounded read-only Desktop transcript context for the Assistant planner.
   * Never reads disk for unauthorized conversation IDs.
   */
  readAuthorizedContextForAssistant(goal: string, history: string[] = []): AntigravityAssistantContext {
    const enabledBindings = this.listBindings().filter((b) => b.enabled);
    const authorizedDesktopThreads: AntigravityAssistantContext['authorizedDesktopThreads'] = [];
    for (const binding of enabledBindings) {
      for (const conversationId of binding.authorizedThreadIds) {
        if (authorizedDesktopThreads.length >= 16) break;
        authorizedDesktopThreads.push({
          conversationId,
          hostId: binding.hostId,
          workspaceCwd: binding.workspaceCwd,
        });
      }
    }

    const uuidRe = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
    const targetIds: string[] = [];
    const seen = new Set<string>();
    const addId = (raw: string) => {
      const id = raw.toLowerCase();
      if (seen.has(id) || targetIds.length >= 3) return;
      seen.add(id);
      targetIds.push(id);
    };

    for (const match of goal.matchAll(uuidRe)) addId(match[0]);
    for (const entry of history.slice(-4).reverse()) {
      for (const match of entry.matchAll(uuidRe)) addId(match[0]);
    }

    if (
      targetIds.length === 0 &&
      authorizedDesktopThreads.length === 1 &&
      /(antigravity|桌面会话)/i.test(goal)
    ) {
      addId(authorizedDesktopThreads[0].conversationId);
    }

    const threads: AntigravityAssistantThreadContext[] = [];
    for (const id of targetIds) {
      const matchBinding = enabledBindings.find((b) =>
        b.authorizedThreadIds.some((tid) => tid.toLowerCase() === id),
      );
      if (!matchBinding) {
        threads.push({
          conversationId: id,
          authorized: false,
          hint: '该 Antigravity Desktop 会话尚未授权只读读取，请在「外部来源与功能开关 → Antigravity 授权」中启用绑定并授权该会话 ID。',
        });
        continue;
      }
      const exactId = matchBinding.authorizedThreadIds.find((tid) => tid.toLowerCase() === id) ?? id;
      try {
        const slice = this.readThread(matchBinding.bindingId, exactId);
        let clipped = slice.messages.length > 24;
        let budget = 20_000;
        const picked: Array<{ role: ObservedMessage['role']; text: string; createdAt?: string }> = [];
        for (const msg of slice.messages.slice(-24).reverse()) {
          if (budget <= 0) {
            clipped = true;
            break;
          }
          let text = msg.text;
          if (text.length > 2_500) {
            text = `${text.slice(0, 2_500)}…`;
            clipped = true;
          }
          if (text.length > budget) {
            text = `${text.slice(0, budget)}…`;
            clipped = true;
          }
          budget -= text.length;
          picked.push({
            role: msg.role,
            text,
            ...(msg.createdAt ? { createdAt: msg.createdAt } : {}),
          });
        }
        picked.reverse();
        threads.push({
          conversationId: exactId,
          hostId: matchBinding.hostId,
          bindingId: matchBinding.bindingId,
          surface: slice.thread.surface,
          authorized: true,
          messageCount: slice.messages.length,
          truncated: slice.truncated || clipped,
          messages: picked,
          ...(slice.gapReason ? { hint: slice.gapReason } : {}),
        });
      } catch (err) {
        threads.push({
          conversationId: exactId,
          hostId: matchBinding.hostId,
          bindingId: matchBinding.bindingId,
          authorized: true,
          hint: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { authorizedDesktopThreads, threads };
  }

  private findPrimarySurface(bindingId: string, conversationId: string): AntigravitySurface | undefined {
    for (const surface of ['antigravity_desktop', 'antigravity_ide', 'gemini_cli'] as const) {
      if (this.threads.has(this.threadKey(bindingId, surface, conversationId))) {
        return surface;
      }
    }
    return undefined;
  }

  private appendBufferedMessage(
    buffer: TranscriptBufferState,
    msg: {
      role: ObservedMessage['role'];
      text: string;
      messageId?: string;
      revision?: number;
      createdAt?: string;
    },
  ): void {
    if (msg.messageId) {
      const idx = buffer.messages.findIndex((m) => m.messageId === msg.messageId);
      if (idx >= 0) {
        const existing = buffer.messages[idx];
        if (
          msg.revision !== undefined &&
          (existing.revision === undefined || msg.revision > existing.revision)
        ) {
          buffer.messages[idx] = {
            ...existing,
            role: msg.role,
            text: msg.text,
            revision: msg.revision,
            ...(msg.createdAt ? { createdAt: msg.createdAt } : {}),
          };
        }
        return;
      }
    }

    buffer.messages.push({
      ...(msg.messageId ? { messageId: msg.messageId } : {}),
      ...(msg.revision !== undefined ? { revision: msg.revision } : {}),
      seq: buffer.nextSeq++,
      role: msg.role,
      text: msg.text,
      ...(msg.createdAt ? { createdAt: msg.createdAt } : {}),
    });

    let totalBytes = buffer.messages.reduce((sum, item) => sum + item.text.length, 0);
    while (buffer.messages.length > MAX_MESSAGES || totalBytes > MAX_TEXT_BYTES) {
      buffer.truncated = true;
      const removed = buffer.messages.shift();
      if (!removed) break;
      totalBytes -= removed.text.length;
    }
  }

  private buildLocateResult(
    binding: AntigravityBinding,
    conversationId: string,
    surface: AntigravitySurface,
  ): LocateResult {
    const appLabel =
      surface === 'antigravity_desktop'
        ? 'Antigravity Desktop'
        : surface === 'antigravity_ide'
          ? 'Antigravity IDE'
          : surface === 'antigravity_cli'
            ? 'Antigravity CLI (agy)'
            : 'Gemini CLI';

    const copyText =
      surface === 'antigravity_cli'
        ? `agy resume ${conversationId}`
        : surface === 'gemini_cli'
          ? `gemini --resume ${conversationId}`
          : conversationId;

    return {
      ok: true,
      method: surface === 'antigravity_desktop' || surface === 'antigravity_ide' ? 'manual_hint' : 'cli_open',
      hostId: binding.hostId,
      cwd: binding.workspaceCwd,
      externalSessionId: conversationId,
      surface,
      hint: `请在主机 ${binding.hostId} 的 ${appLabel} 中打开项目 ${binding.workspaceCwd} 并定位会话 ${conversationId}。${WRITE_DISABLED_REASON}`,
      copyText,
    };
  }
}

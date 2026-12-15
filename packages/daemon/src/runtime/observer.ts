import crypto from 'node:crypto';
import type {
  NativeEntry,
  ObservationGranularity,
  ObservationMode,
  ObservationState,
  ObservationTarget,
  ObservedMessage,
  SourceKind,
  WriteOwnership,
} from '@multiharness/protocol';

const DEFAULT_DISCOVERY_TTL_MS = 15 * 60_000;
const DEFAULT_MAX_PAGES = 20;
const MAX_SNAPSHOT_MESSAGES = 400;
const MAX_SNAPSHOT_BYTES = 256 * 1024;

export interface ProjectScanner {
  subscribeList?: (onChange: (entries: NativeEntry[]) => void) => Promise<void>;
  unsubscribeList?: () => Promise<void>;
  list: (cursor?: string) => Promise<{ entries: NativeEntry[]; nextCursor?: string }>;
}

export interface ReaderMessageInput {
  messageId?: string;
  revision?: number;
  seq?: number;
  role: 'user' | 'assistant' | 'system';
  text: string;
  createdAt?: string;
}

export interface ReaderReadResult {
  messages?: ReaderMessageInput[];
  cursorId?: string;
  generation?: number;
  truncated?: boolean;
  lastSourceWriteAt?: string;
  statusOnly?: boolean;
  stale?: boolean;
  gapReason?: string;
  mode?: ObservationMode;
  granularity?: ObservationGranularity;
  ownership?: WriteOwnership;
}

export interface TranscriptReader {
  read: (cursorId?: string) => Promise<ReaderReadResult>;
  subscribe?: (
    onUpdate: (update: ReaderReadResult) => void,
    signal: AbortSignal,
  ) => Promise<void> | (() => void) | void;
  close: () => Promise<void> | void;
}

export interface CachedObservedEntry extends NativeEntry {
  stale?: boolean;
}

export interface ScanProjectOptions {
  hostId: string;
  sourceKind: SourceKind;
  cwd: string;
  accountScope?: string;
  scanner: ProjectScanner;
  maxPages?: number;
  useCacheIfFresh?: boolean;
  pollIntervalMs?: number;
}

export interface ScanProjectResult {
  entries: CachedObservedEntry[];
  stale: boolean;
  fromCache: boolean;
  discoveredAt: string;
  expiresAt: string;
}

export interface SubscribeObservationOptions {
  subscriptionId?: string;
  mode?: ObservationMode;
  granularity?: ObservationGranularity;
  ownership?: WriteOwnership;
  pollIntervalMs?: number;
}

export interface ObservationManagerHooks {
  onSnapshot?: (clientId: string, state: ObservationState) => void;
  onDelta?: (clientId: string, subscriptionId: string, state: ObservationState) => void;
  onClosed?: (clientId: string, subscriptionId: string, reason: string) => void;
  now?: () => number;
  discoveryTtlMs?: number;
}

interface ProjectCacheRecord {
  entries: CachedObservedEntry[];
  discoveredAtMs: number;
  expiresAtMs: number;
  stale: boolean;
  pollTimer?: ReturnType<typeof setInterval>;
}

interface SubscriptionRecord {
  subscriptionId: string;
  clientId: string;
  targetKey: string;
  target: ObservationTarget;
  paused: boolean;
  generation: number;
}

interface TargetStream {
  targetKey: string;
  target: ObservationTarget;
  reader: TranscriptReader;
  generation: number;
  mode: ObservationMode;
  granularity: ObservationGranularity;
  ownership: WriteOwnership;
  cursorId?: string;
  lastSuccessAt?: string;
  lastSourceWriteAt?: string;
  stale: boolean;
  gapReason?: string;
  truncated?: boolean;
  messages: ObservedMessage[];
  nextSeq: number;
  subscriptions: Map<string, SubscriptionRecord>;
  abortController?: AbortController;
  pollTimer?: ReturnType<typeof setInterval>;
  inFlightRead?: Promise<void>;
  readerClosed: boolean;
}

export function projectScanKey(params: {
  hostId: string;
  accountScope?: string;
  sourceKind: SourceKind;
  cwd: string;
}): string {
  return JSON.stringify([params.hostId, params.accountScope ?? 'default', params.sourceKind, params.cwd]);
}

export function observationTargetKey(target: ObservationTarget): string {
  return JSON.stringify([
    target.hostId,
    target.accountScope ?? 'default',
    target.sourceKind,
    target.cwd,
    target.externalSessionId,
    target.bindingVersion ?? 0,
  ]);
}

function cloneMessages(messages: ObservedMessage[]): ObservedMessage[] {
  return messages.map((m) => ({ ...m }));
}

function boundMessages(messages: ObservedMessage[]): { messages: ObservedMessage[]; truncated: boolean } {
  const list = [...messages];
  let truncated = false;
  let totalBytes = list.reduce((sum, item) => sum + item.text.length, 0);
  while (list.length > MAX_SNAPSHOT_MESSAGES || totalBytes > MAX_SNAPSHOT_BYTES) {
    truncated = true;
    const removed = list.shift();
    if (!removed) break;
    totalBytes -= removed.text.length;
  }
  return { messages: list, truncated };
}

/**
 * Coordinates authorized read-only project discovery scans and targeted,
 * per-client thread observation without ever persisting bodies to SQLite,
 * logs, SystemSnapshot, Bots, or model inputs.
 */
export class ObservationManager {
  private readonly now: () => number;
  private readonly discoveryTtlMs: number;
  private readonly projectCaches = new Map<string, ProjectCacheRecord>();
  private readonly inFlightScans = new Map<string, Promise<ScanProjectResult>>();
  private readonly targetStreams = new Map<string, TargetStream>();
  private readonly subscriptionIndex = new Map<string, SubscriptionRecord>();

  constructor(private readonly hooks: ObservationManagerHooks = {}) {
    this.now = hooks.now ?? (() => Date.now());
    this.discoveryTtlMs = hooks.discoveryTtlMs ?? DEFAULT_DISCOVERY_TTL_MS;
  }

  getCachedProjectScan(params: {
    hostId: string;
    sourceKind: SourceKind;
    cwd: string;
    accountScope?: string;
  }): ScanProjectResult | undefined {
    const key = projectScanKey(params);
    const cache = this.projectCaches.get(key);
    if (!cache) return undefined;
    const expired = this.now() >= cache.expiresAtMs;
    return {
      entries: cache.entries.map((e) => ({ ...e })),
      stale: cache.stale || expired,
      fromCache: true,
      discoveredAt: new Date(cache.discoveredAtMs).toISOString(),
      expiresAt: new Date(cache.expiresAtMs).toISOString(),
    };
  }

  async ensureProjectDiscovered(opts: ScanProjectOptions): Promise<ScanProjectResult> {
    const key = projectScanKey(opts);
    const cache = this.projectCaches.get(key);
    if (cache && this.now() < cache.expiresAtMs) {
      return {
        entries: cache.entries.map((e) => ({ ...e })),
        stale: cache.stale,
        fromCache: true,
        discoveredAt: new Date(cache.discoveredAtMs).toISOString(),
        expiresAt: new Date(cache.expiresAtMs).toISOString(),
      };
    }
    return this.scanProject(opts);
  }

  async scanProject(opts: ScanProjectOptions): Promise<ScanProjectResult> {
    const key = projectScanKey(opts);
    if (opts.useCacheIfFresh) {
      const existing = this.projectCaches.get(key);
      if (existing && this.now() < existing.expiresAtMs) {
        return {
          entries: existing.entries.map((e) => ({ ...e })),
          stale: existing.stale,
          fromCache: true,
          discoveredAt: new Date(existing.discoveredAtMs).toISOString(),
          expiresAt: new Date(existing.expiresAtMs).toISOString(),
        };
      }
    }

    const active = this.inFlightScans.get(key);
    if (active) {
      return active;
    }

    const promise = this.executeProjectScan(key, opts).finally(() => {
      if (this.inFlightScans.get(key) === promise) {
        this.inFlightScans.delete(key);
      }
    });
    this.inFlightScans.set(key, promise);
    return promise;
  }

  private async executeProjectScan(key: string, opts: ScanProjectOptions): Promise<ScanProjectResult> {
    const previous = this.projectCaches.get(key);
    const bufferedChanges: NativeEntry[] = [];
    let subscribed = false;

    // Subscribe-before-paginate: capture _session/list/changes during initial pagination.
    if (opts.scanner.subscribeList) {
      try {
        await opts.scanner.subscribeList((entries) => {
          if (Array.isArray(entries)) {
            bufferedChanges.push(...entries);
          }
        });
        subscribed = true;
      } catch {
        subscribed = false;
      }
    }

    const byId = new Map<string, CachedObservedEntry>();
    const maxPages = opts.maxPages ?? DEFAULT_MAX_PAGES;
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    let scanError = false;

    try {
      for (let page = 0; page < maxPages; page++) {
        const res = await opts.scanner.list(cursor);
        for (const entry of res.entries ?? []) {
          byId.set(entry.externalSessionId, { ...entry, stale: false });
        }
        if (!res.nextCursor || seenCursors.has(res.nextCursor)) break;
        seenCursors.add(res.nextCursor);
        cursor = res.nextCursor;
      }
    } catch {
      scanError = true;
    }

    // Merge buffered list changes that arrived while paginating.
    for (const change of bufferedChanges) {
      byId.set(change.externalSessionId, { ...change, stale: false });
    }

    if (!subscribed && opts.pollIntervalMs && opts.pollIntervalMs > 0) {
      this.ensureProjectPolling(key, opts);
    }

    const nowMs = this.now();
    const expiresAtMs = nowMs + this.discoveryTtlMs;
    const merged = Array.from(byId.values());

    // Transient empty page or failed scan must NEVER delete previously cached entries; mark stale instead.
    if ((scanError || merged.length === 0) && previous && previous.entries.length > 0) {
      const staleEntries = previous.entries.map((entry) => ({ ...entry, stale: true }));
      const nextCache: ProjectCacheRecord = {
        entries: staleEntries,
        discoveredAtMs: previous.discoveredAtMs,
        expiresAtMs: nowMs + this.discoveryTtlMs,
        stale: true,
        pollTimer: previous.pollTimer,
      };
      this.projectCaches.set(key, nextCache);
      return {
        entries: staleEntries.map((e) => ({ ...e })),
        stale: true,
        fromCache: false,
        discoveredAt: new Date(nextCache.discoveredAtMs).toISOString(),
        expiresAt: new Date(nextCache.expiresAtMs).toISOString(),
      };
    }

    const nextCache: ProjectCacheRecord = {
      entries: merged,
      discoveredAtMs: nowMs,
      expiresAtMs,
      stale: scanError,
      pollTimer: previous?.pollTimer,
    };
    this.projectCaches.set(key, nextCache);

    return {
      entries: merged.map((e) => ({ ...e })),
      stale: scanError,
      fromCache: false,
      discoveredAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  private ensureProjectPolling(key: string, opts: ScanProjectOptions): void {
    const existing = this.projectCaches.get(key);
    if (existing?.pollTimer) return;
    const timer = setInterval(() => {
      void this.scanProject({ ...opts, pollIntervalMs: undefined }).catch(() => {});
    }, opts.pollIntervalMs);
    timer.unref?.();
    if (existing) {
      existing.pollTimer = timer;
    } else {
      this.projectCaches.set(key, {
        entries: [],
        discoveredAtMs: 0,
        expiresAtMs: 0,
        stale: false,
        pollTimer: timer,
      });
    }
  }

  async subscribe(
    clientId: string,
    target: ObservationTarget,
    reader: TranscriptReader,
    opts: SubscribeObservationOptions = {},
  ): Promise<ObservationState> {
    const targetKey = observationTargetKey(target);
    const subscriptionId = opts.subscriptionId?.trim() || `obs_${crypto.randomUUID().slice(0, 12)}`;

    // If this subscriptionId was previously bound to a different target, detach it first.
    const prevSub = this.subscriptionIndex.get(subscriptionId);
    if (prevSub && prevSub.targetKey !== targetKey) {
      await this.unsubscribe(prevSub.clientId, subscriptionId);
    }

    let stream = this.targetStreams.get(targetKey);
    if (!stream) {
      stream = {
        targetKey,
        target: { ...target },
        reader,
        generation: 1,
        mode: opts.mode ?? 'snapshot_poll',
        granularity: opts.granularity ?? 'full_turn',
        ownership: opts.ownership ?? 'native_client',
        stale: false,
        messages: [],
        nextSeq: 1,
        subscriptions: new Map(),
        readerClosed: false,
      };
      this.targetStreams.set(targetKey, stream);
    } else {
      // Increment generation on new subscriber / reader reattach to invalidate stale in-flight reads.
      stream.generation += 1;
      stream.reader = reader;
      stream.readerClosed = false;
      if (opts.mode) stream.mode = opts.mode;
      if (opts.granularity) stream.granularity = opts.granularity;
      if (opts.ownership) stream.ownership = opts.ownership;
    }

    const sub: SubscriptionRecord = {
      subscriptionId,
      clientId,
      targetKey,
      target: { ...target },
      paused: false,
      generation: stream.generation,
    };
    stream.subscriptions.set(subscriptionId, sub);
    this.subscriptionIndex.set(subscriptionId, sub);

    await this.startStreamActivity(stream, opts.pollIntervalMs);
    const snapshot = this.buildStateForSub(stream, sub);
    this.hooks.onSnapshot?.(clientId, snapshot);
    return snapshot;
  }

  async refresh(subscriptionId: string): Promise<ObservationState | undefined> {
    const sub = this.subscriptionIndex.get(subscriptionId);
    if (!sub || sub.paused) return undefined;
    const stream = this.targetStreams.get(sub.targetKey);
    if (!stream) return undefined;
    await this.readStreamOnce(stream, stream.generation);
    return this.buildStateForSub(stream, sub);
  }

  async pause(clientId: string, subscriptionId: string, paused: boolean): Promise<ObservationState | undefined> {
    const sub = this.subscriptionIndex.get(subscriptionId);
    if (!sub || sub.clientId !== clientId) return undefined;
    const stream = this.targetStreams.get(sub.targetKey);
    if (!stream) return undefined;

    if (sub.paused === paused) {
      return this.buildStateForSub(stream, sub);
    }

    sub.paused = paused;
    stream.generation += 1;
    sub.generation = stream.generation;

    if (paused) {
      await this.stopReaderIfIdle(stream);
      return this.buildStateForSub(stream, sub);
    }

    stream.readerClosed = false;
    await this.startStreamActivity(stream);
    const state = this.buildStateForSub(stream, sub);
    this.hooks.onSnapshot?.(clientId, state);
    return state;
  }

  async unsubscribe(clientId: string, subscriptionId: string): Promise<void> {
    const sub = this.subscriptionIndex.get(subscriptionId);
    if (!sub || sub.clientId !== clientId) return;
    this.subscriptionIndex.delete(subscriptionId);

    const stream = this.targetStreams.get(sub.targetKey);
    if (!stream) return;

    stream.subscriptions.delete(subscriptionId);
    stream.generation += 1;
    this.hooks.onClosed?.(clientId, subscriptionId, 'unsubscribed');
    await this.stopReaderIfIdle(stream);
    if (stream.subscriptions.size === 0) {
      this.targetStreams.delete(stream.targetKey);
    }
  }

  async unsubscribeClient(clientId: string): Promise<void> {
    const matching = Array.from(this.subscriptionIndex.values()).filter((s) => s.clientId === clientId);
    for (const sub of matching) {
      await this.unsubscribe(clientId, sub.subscriptionId);
    }
  }

  async revokeTarget(target: ObservationTarget): Promise<void> {
    const targetKey = observationTargetKey(target);
    const stream = this.targetStreams.get(targetKey);
    if (!stream) return;

    stream.generation += 1;
    stream.messages = [];
    stream.cursorId = undefined;
    stream.gapReason = '观察授权已撤销。';

    const subs = Array.from(stream.subscriptions.values());
    stream.subscriptions.clear();
    for (const sub of subs) {
      this.subscriptionIndex.delete(sub.subscriptionId);
      this.hooks.onClosed?.(sub.clientId, sub.subscriptionId, 'revoked');
    }

    await this.stopReaderIfIdle(stream);
    this.targetStreams.delete(targetKey);
  }

  getStreamGeneration(target: ObservationTarget): number | undefined {
    return this.targetStreams.get(observationTargetKey(target))?.generation;
  }

  /**
   * Applies an update for a target stream only if the provided generation matches
   * the stream's current generation. Stale responses from previous generations are discarded.
   */
  applyUpdate(targetKey: string, generation: number, update: ReaderReadResult): boolean {
    const stream = this.targetStreams.get(targetKey);
    if (!stream || stream.generation !== generation) {
      return false;
    }
    const hasActiveSubscriber = Array.from(stream.subscriptions.values()).some((s) => !s.paused);
    if (!hasActiveSubscriber) {
      return false;
    }

    const nowIso = new Date(this.now()).toISOString();
    stream.lastSuccessAt = nowIso;
    if (update.lastSourceWriteAt) stream.lastSourceWriteAt = update.lastSourceWriteAt;
    if (update.cursorId !== undefined) stream.cursorId = update.cursorId;
    if (update.mode) stream.mode = update.mode;
    if (update.granularity) stream.granularity = update.granularity;
    if (update.ownership) stream.ownership = update.ownership;
    if (update.stale !== undefined) stream.stale = update.stale;
    else stream.stale = false;
    if (update.gapReason !== undefined) stream.gapReason = update.gapReason;

    // statusOnly updates update metadata/timestamps without mutating or replacing message bodies.
    if (!update.statusOnly && Array.isArray(update.messages)) {
      const incoming = update.messages;
      const hasAnyMessageId = incoming.some((m) => typeof m.messageId === 'string' && m.messageId.length > 0);

      if (hasAnyMessageId) {
        // Deduplicate strictly by (messageId, revision); identical texts with distinct messageIds are preserved.
        for (const msg of incoming) {
          if (msg.messageId) {
            const idx = stream.messages.findIndex((existing) => existing.messageId === msg.messageId);
            if (idx >= 0) {
              const existing = stream.messages[idx];
              if (
                msg.revision !== undefined &&
                (existing.revision === undefined || msg.revision > existing.revision)
              ) {
                stream.messages[idx] = {
                  ...existing,
                  role: msg.role,
                  text: msg.text,
                  revision: msg.revision,
                  ...(msg.createdAt ? { createdAt: msg.createdAt } : {}),
                };
              }
              continue;
            }
          }
          stream.messages.push({
            ...(msg.messageId ? { messageId: msg.messageId } : {}),
            ...(msg.revision !== undefined ? { revision: msg.revision } : {}),
            seq: msg.seq ?? stream.nextSeq++,
            role: msg.role,
            text: msg.text,
            ...(msg.createdAt ? { createdAt: msg.createdAt } : {}),
          });
        }
        const bounded = boundMessages(stream.messages);
        stream.messages = bounded.messages;
        stream.truncated = Boolean(update.truncated || bounded.truncated);
      } else {
        // Without stable messageIds, atomically replace the bounded snapshot for this generation.
        const replaced: ObservedMessage[] = incoming.map((msg, idx) => ({
          seq: msg.seq ?? idx + 1,
          role: msg.role,
          text: msg.text,
          ...(msg.createdAt ? { createdAt: msg.createdAt } : {}),
        }));
        const bounded = boundMessages(replaced);
        stream.messages = bounded.messages;
        stream.nextSeq = (stream.messages.at(-1)?.seq ?? 0) + 1;
        stream.truncated = Boolean(update.truncated || bounded.truncated);
      }
    }

    for (const sub of stream.subscriptions.values()) {
      if (sub.paused || sub.generation !== stream.generation) continue;
      this.hooks.onDelta?.(sub.clientId, sub.subscriptionId, this.buildStateForSub(stream, sub));
    }
    return true;
  }

  getSubscriptionState(subscriptionId: string): ObservationState | undefined {
    const sub = this.subscriptionIndex.get(subscriptionId);
    if (!sub) return undefined;
    const stream = this.targetStreams.get(sub.targetKey);
    if (!stream) return undefined;
    return this.buildStateForSub(stream, sub);
  }

  async close(): Promise<void> {
    for (const cache of this.projectCaches.values()) {
      if (cache.pollTimer) {
        clearInterval(cache.pollTimer);
        cache.pollTimer = undefined;
      }
    }
    const streams = Array.from(this.targetStreams.values());
    for (const stream of streams) {
      stream.generation += 1;
      await this.stopReaderIfIdle(stream, true);
    }
    this.targetStreams.clear();
    this.subscriptionIndex.clear();
  }

  private async startStreamActivity(stream: TargetStream, pollIntervalMs?: number): Promise<void> {
    const gen = stream.generation;
    await this.readStreamOnce(stream, gen);

    if (stream.generation !== gen) return;
    if (stream.reader.subscribe && !stream.abortController) {
      const controller = new AbortController();
      stream.abortController = controller;
      try {
        await stream.reader.subscribe((update) => {
          this.applyUpdate(stream.targetKey, gen, update);
        }, controller.signal);
      } catch {
        // Fall back to bounded polling if stream subscription fails.
      }
    }

    if (pollIntervalMs && pollIntervalMs > 0 && !stream.pollTimer && stream.generation === gen) {
      stream.pollTimer = setInterval(() => {
        void this.readStreamOnce(stream, stream.generation);
      }, pollIntervalMs);
      stream.pollTimer.unref?.();
    }
  }

  private async readStreamOnce(stream: TargetStream, gen: number): Promise<void> {
    if (stream.inFlightRead) {
      return stream.inFlightRead;
    }
    const run = (async () => {
      try {
        const result = await stream.reader.read(stream.cursorId);
        // Discard late response if generation advanced while reading.
        if (result.generation !== undefined && result.generation !== gen && result.generation < gen) {
          return;
        }
        this.applyUpdate(stream.targetKey, gen, result);
      } catch (err) {
        if (stream.generation !== gen) return;
        stream.stale = true;
        stream.gapReason = err instanceof Error ? err.message : String(err);
      }
    })();
    stream.inFlightRead = run;
    try {
      await run;
    } finally {
      if (stream.inFlightRead === run) {
        stream.inFlightRead = undefined;
      }
    }
  }

  private async stopReaderIfIdle(stream: TargetStream, force = false): Promise<void> {
    const hasActive = !force && Array.from(stream.subscriptions.values()).some((s) => !s.paused);
    if (hasActive) return;

    if (stream.pollTimer) {
      clearInterval(stream.pollTimer);
      stream.pollTimer = undefined;
    }
    if (stream.abortController) {
      stream.abortController.abort();
      stream.abortController = undefined;
    }
    if (!stream.readerClosed) {
      stream.readerClosed = true;
      await Promise.resolve(stream.reader.close()).catch(() => {});
    }
  }

  private buildStateForSub(stream: TargetStream, sub: SubscriptionRecord): ObservationState {
    return {
      subscriptionId: sub.subscriptionId,
      target: { ...sub.target },
      mode: stream.mode,
      granularity: stream.granularity,
      ownership: stream.ownership,
      generation: sub.generation,
      ...(stream.cursorId !== undefined ? { cursorId: stream.cursorId } : {}),
      ...(stream.lastSuccessAt !== undefined ? { lastSuccessAt: stream.lastSuccessAt } : {}),
      ...(stream.lastSourceWriteAt !== undefined ? { lastSourceWriteAt: stream.lastSourceWriteAt } : {}),
      stale: stream.stale,
      paused: sub.paused,
      ...(stream.gapReason !== undefined ? { gapReason: stream.gapReason } : {}),
      ...(stream.truncated !== undefined ? { truncated: stream.truncated } : {}),
      messages: cloneMessages(stream.messages),
    };
  }
}

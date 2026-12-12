import crypto from 'node:crypto';
import {
  MAX_ARTIFACTS_PER_MESSAGE,
  MAX_ARTIFACT_BYTES,
  formatAddress,
  type ArtifactAttachment,
  type MailboxEndpoint,
  type MailboxMessage,
  type SendMailboxInput,
} from '@multiharness/protocol';
import type { SqliteStore } from '../store/sqliteStore.js';

export function formatEndpoint(endpoint: MailboxEndpoint): string {
  if (endpoint === 'human' || endpoint === 'broadcast') return endpoint;
  return formatAddress(endpoint);
}

function normalizeArtifacts(
  rawArtifacts: SendMailboxInput['artifacts'],
): ArtifactAttachment[] | undefined {
  if (!rawArtifacts || rawArtifacts.length === 0) return undefined;
  if (rawArtifacts.length > MAX_ARTIFACTS_PER_MESSAGE) {
    throw new Error(`单条消息最多附带 ${MAX_ARTIFACTS_PER_MESSAGE} 个轻量 Artifact。`);
  }

  return rawArtifacts.map((item, idx) => {
    const content = String(item.content ?? '');
    const sizeBytes = Buffer.byteLength(content, 'utf8');
    if (sizeBytes > MAX_ARTIFACT_BYTES) {
      throw new Error(
        `Artifact "${item.name || idx + 1}" 体积 (${sizeBytes} B) 超过 1MB 上限（${MAX_ARTIFACT_BYTES} B）；跨电脑协作仅传输轻量文本/补丁/规范文件。`,
      );
    }
    return {
      id: item.id || `art_${crypto.randomUUID().slice(0, 10)}`,
      name: (item.name || `artifact-${idx + 1}.txt`).slice(0, 120),
      kind: item.kind || 'text',
      mimeType: item.mimeType || 'text/plain; charset=utf-8',
      content,
      sizeBytes,
    };
  });
}

export class MailboxRouter {
  private readonly listeners = new Set<(msg: MailboxMessage) => void>();
  private deliveryHandler?: (msg: MailboxMessage) => Promise<boolean>;

  constructor(private readonly store: SqliteStore) {}

  setDeliveryHandler(handler: (msg: MailboxMessage) => Promise<boolean>): void {
    this.deliveryHandler = handler;
  }

  onMessage(listener: (msg: MailboxMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async send(input: SendMailboxInput): Promise<MailboxMessage> {
    const artifacts = normalizeArtifacts(input.artifacts);
    const message: MailboxMessage = {
      id: `mbx_${crypto.randomUUID().slice(0, 12)}`,
      from: input.from ?? 'human',
      to: input.to,
      topic: input.topic,
      payload: input.payload,
      diffPreview: input.diffPreview,
      artifacts,
      taskId: input.taskId,
      threadId: input.threadId,
      autoDeliver: input.autoDeliver ?? true,
      delivered: false,
      createdAt: new Date().toISOString(),
    };

    this.store.upsertMailboxMessage(message);
    for (const listener of this.listeners) {
      listener(message);
    }

    if (message.autoDeliver && message.to !== 'human' && this.deliveryHandler) {
      const ok = await this.deliveryHandler(message);
      if (ok) {
        message.delivered = true;
        this.store.upsertMailboxMessage(message);
        for (const listener of this.listeners) {
          listener(message);
        }
      }
    }

    return message;
  }

  recordExternal(message: MailboxMessage): void {
    this.store.upsertMailboxMessage(message);
    for (const listener of this.listeners) {
      listener(message);
    }
  }
}

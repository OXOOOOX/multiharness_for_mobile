import type {
  ExternalVisibility,
  ObservationGranularity,
  ObservationMode,
  SourceKind,
  WriteOwnership,
} from './capabilities.js';
import type { AssistantKind } from './jobs.js';

export interface ObservationTarget {
  hostId: string;
  accountScope?: string;
  sourceKind: SourceKind;
  harness?: AssistantKind | 'harness_remote';
  cwd: string;
  externalSessionId: string;
  sessionId?: string;
  bindingVersion?: number;
}

export interface ObservedMessage {
  messageId?: string;
  revision?: number;
  seq: number;
  role: 'user' | 'assistant' | 'system';
  text: string;
  createdAt?: string;
}

export interface ObservationState {
  subscriptionId: string;
  target: ObservationTarget;
  mode: ObservationMode;
  granularity: ObservationGranularity;
  ownership: WriteOwnership;
  generation: number;
  cursorId?: string;
  lastSuccessAt?: string;
  lastSourceWriteAt?: string;
  stale: boolean;
  paused: boolean;
  gapReason?: string;
  truncated?: boolean;
  messages: ObservedMessage[];
}

export interface NativeWriteLease {
  sessionId: string;
  externalSessionId?: string;
  tabId: string;
  leaseToken: string;
  leaseEpoch: number;
  acquiredAt: string;
  expiresAt: string;
}

export interface LocateResult {
  ok: boolean;
  method: 'deep_link' | 'cli_open' | 'manual_hint' | 'unavailable';
  hostId: string;
  cwd: string;
  externalSessionId?: string;
  surface: string;
  hint: string;
  copyText: string;
  error?: string;
}

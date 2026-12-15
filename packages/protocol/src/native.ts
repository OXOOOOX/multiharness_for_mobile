import type { AssistantKind } from './jobs.js';
import type { SessionSummary } from './harness.js';
import type { SourceCapabilityProfile, SourceKind } from './capabilities.js';
import type { LocateResult, NativeWriteLease } from './observe.js';

export interface NativeRequest {
  hostId: string;
  harness: AssistantKind;
  cwd: string;
  action: 'projects' | 'list' | 'preview' | 'create' | 'takeover' | 'release' | 'refresh' | 'locate' | 'observe_read' | 'probe_capabilities';
  externalSessionId?: string;
  sessionId?: string;
  prompt?: string;
  requestId?: string;
  sourceJobId?: string;
  cursor?: string;
  accountScope?: string;
  bindingVersion?: number;
  tabId?: string;
  leaseToken?: string;
  cursorId?: string;
  sourceKind?: SourceKind;
}

export interface NativeEntry {
  externalSessionId: string;
  title: string;
  cwd: string;
  updatedAt?: string;
  accountScope?: string;
  sourceKind?: SourceKind;
}

export interface NativeMessage {
  role: 'user' | 'assistant' | 'system';
  text: string;
  messageId?: string;
  revision?: number;
  seq?: number;
  createdAt?: string;
}

export interface NativeResponse {
  /** Directory hints only. Opening a session still requires a scoped list. */
  projectDirs?: string[];
  entries?: NativeEntry[];
  nextCursor?: string;
  messages?: NativeMessage[];
  session?: SessionSummary;
  note?: string;
  cursorId?: string;
  generation?: number;
  truncated?: boolean;
  locate?: LocateResult;
  lease?: NativeWriteLease;
  capabilities?: SourceCapabilityProfile[];
}

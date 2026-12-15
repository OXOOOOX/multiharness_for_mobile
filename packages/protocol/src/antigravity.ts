import type { ObservationGranularity, ObservationMode } from './capabilities.js';
import type { LocateResult, ObservedMessage } from './observe.js';

export type AntigravitySurface =
  | 'antigravity_desktop'
  | 'antigravity_ide'
  | 'antigravity_cli'
  | 'gemini_cli';

/** Strictly whitelisted metadata extracted from official Hooks stdin JSON. */
export interface AntigravityHookEvent {
  conversationId: string;
  workspaceCwd: string;
  eventType: string;
  surface: AntigravitySurface;
  timestamp: string;
  title?: string;
  transcriptPath?: string;
  accountScope?: string;
}

export interface AntigravityBinding {
  bindingId: string;
  hostId: string;
  accountScope: string;
  workspaceCwd: string;
  allowedTranscriptRoot: string;
  enabled: boolean;
  authorizedThreadIds: string[];
  bindingVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface AntigravityThreadState {
  bindingId: string;
  hostId: string;
  accountScope: string;
  surface: AntigravitySurface;
  conversationId: string;
  workspaceCwd: string;
  title: string;
  authorizedRead: boolean;
  observationMode: ObservationMode;
  granularity: ObservationGranularity;
  lastEventType?: string;
  lastEventAt?: string;
  lastSuccessAt?: string;
  gapReason?: string;
  isImportCopy?: boolean;
  importedFromId?: string;
  writeDisabledReason: string;
  locate?: LocateResult;
}

export interface AntigravityTranscriptSlice {
  thread: AntigravityThreadState;
  messages: ObservedMessage[];
  truncated: boolean;
  gapReason?: string;
  byteOffset: number;
}

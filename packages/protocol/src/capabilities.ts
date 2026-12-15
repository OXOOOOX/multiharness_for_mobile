import type { HarnessKind } from './identity.js';

export type SourceKind =
  | 'codex_desktop'
  | 'codex_cli'
  | 'antigravity_desktop'
  | 'antigravity_ide'
  | 'antigravity_cli'
  | 'dsh'
  | 'gemini_cli'
  | 'claude_code'
  | 'harness_remote'
  | 'orca'
  | 'simulator';

export type ObservationMode =
  | 'live_events'
  | 'snapshot_poll'
  | 'manual_preview'
  | 'index_only'
  | 'offline'
  | 'unavailable';

export type ObservationGranularity =
  | 'streaming_delta'
  | 'full_turn'
  | 'truncated_snapshot'
  | 'metadata_only'
  | 'none';

export type WriteOwnership =
  | 'native_client'
  | 'platform'
  | 'handoff_pending'
  | 'unknown';

export type ExternalVisibility =
  | 'verified_visible'
  | 'unverified'
  | 'isolated_verified'
  | 'may_leave_trace'
  | 'not_applicable';

export type SourceAvailability =
  | 'ready'
  | 'not_installed'
  | 'not_logged_in'
  | 'unauthorized'
  | 'offline'
  | 'unsupported_protocol'
  | 'unverified';

export interface SourceCapabilityProfile {
  scopeKey: string;
  hostId: string;
  accountScope: string;
  sourceKind: SourceKind;
  harness?: HarnessKind;
  version?: string;
  configHash: string;
  canDiscover: boolean;
  canReadReplay: boolean;
  canFollowReadonly: boolean;
  canContinueSameThread: boolean;
  canReleaseHandoff: boolean;
  nativeVisibility: ExternalVisibility;
  canLocateExact: boolean;
  backgroundHistoryIsolation: ExternalVisibility;
  observationMode: ObservationMode;
  granularity: ObservationGranularity;
  availability: SourceAvailability;
  failureReason?: string;
  verifiedAt: string;
  isSimulated?: boolean;
}

import type { SessionSummary } from './harness.js';
import type { NativeEntry, NativeMessage } from './native.js';

/** Discovery is metadata-only. Opening links an already discovered gateway session. */
export interface BridgeSessionsRequest {
  hostId: string;
  cwd: string;
  remoteAgentId: string;
  action: 'projects' | 'list' | 'open';
  externalSessionId?: string;
  cursor?: string;
}

export interface BridgeSessionsResponse {
  projectDirs?: string[];
  entries?: NativeEntry[];
  nextCursor?: string;
  session?: SessionSummary;
  messages?: NativeMessage[];
}

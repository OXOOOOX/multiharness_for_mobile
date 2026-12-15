export type AuthSessionKind = 'web_user' | 'orca_worker';

export interface WorkerScope {
  bindingId: string;
  hostId: string;
  cwd: string;
  allowDrafts: boolean;
}

export interface AuthSessionInfo {
  sessionId: string;
  kind: AuthSessionKind;
  scope?: WorkerScope;
  createdAt: string;
  expiresAt: string;
  revokedAt?: string;
}

export interface PairingCodeResponse {
  code: string;
  kind: AuthSessionKind;
  expiresAt: string;
  scope?: WorkerScope;
}

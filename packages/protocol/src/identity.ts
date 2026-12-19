export type HarnessKind = 'deepseek' | 'codex' | 'gemini' | 'antigravity' | 'harness_remote' | 'simulator';

export const HARNESS_LABELS: Record<HarnessKind, string> = {
  deepseek: 'DeepSeek Harness',
  codex: 'Codex CLI',
  gemini: 'Gemini CLI',
  antigravity: 'Antigravity CLI',
  harness_remote: 'Harness Remote Bridge',
  simulator: 'Simulator (Demo)',
};

export interface AgentAddress {
  hostId: string;
  harness: HarnessKind;
  sessionId: string;
}

export function formatAddress(addr: AgentAddress): string {
  return `${addr.hostId}/${addr.harness}/${addr.sessionId}`;
}

export function parseAddress(raw: string): AgentAddress | null {
  const parts = raw.trim().split('/');
  if (parts.length !== 3) return null;
  const [hostId, harness, sessionId] = parts;
  if (!hostId || !sessionId) return null;
  if (
    harness !== 'deepseek' &&
    harness !== 'codex' &&
    harness !== 'gemini' &&
    harness !== 'antigravity' &&
    harness !== 'harness_remote' &&
    harness !== 'simulator'
  ) {
    return null;
  }
  return { hostId, harness, sessionId };
}

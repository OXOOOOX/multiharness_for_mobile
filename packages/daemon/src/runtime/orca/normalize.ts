import type {
  OrcaAgentObservation,
  OrcaHostCandidate,
  OrcaProjectCandidate,
  OrcaWorktreeCandidate,
} from '@multiharness/protocol';

export const ORCA_OUTPUT_MAX_BYTES = 2 * 1024 * 1024;

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asNonEmptyString(value: unknown, maxLen = 256): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return undefined;
  return trimmed;
}

function validateSchemaVersion(obj: JsonObject): void {
  const raw = obj.schemaVersion ?? obj.apiVersion ?? obj.protocolVersion;
  if (raw === undefined) return;
  if (raw === 1 || raw === '1' || raw === 'v1' || raw === '1.0') return;
  throw new Error('Orca CLI 返回了不受支持的 schema 版本。');
}

function parseOrcaJson(raw: string): unknown {
  if (typeof raw !== 'string') {
    throw new Error('Orca CLI 输出格式无效。');
  }
  const bytes = Buffer.byteLength(raw, 'utf8');
  if (bytes === 0 || !raw.trim()) {
    throw new Error('Orca CLI 返回了空输出。');
  }
  if (bytes > ORCA_OUTPUT_MAX_BYTES) {
    throw new Error('Orca CLI 输出超过 2 MiB 上限，已拒绝解析。');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Orca CLI 返回了无效或截断的 JSON。');
  }
  if (isPlainObject(parsed)) {
    validateSchemaVersion(parsed);
  }
  return parsed;
}

function unwrapEnvelope(parsed: unknown): { payload: unknown; meta?: JsonObject } {
  if (isPlainObject(parsed) && ('result' in parsed || 'ok' in parsed)) {
    if (parsed.ok === false) {
      const errObj = isPlainObject(parsed.error) ? parsed.error : undefined;
      const errMsg = asNonEmptyString(errObj?.message ?? parsed.error, 200);
      throw new Error(errMsg ? `Orca CLI 返回错误：${errMsg}` : 'Orca CLI 返回错误状态。');
    }
    if (parsed.result !== undefined) {
      return {
        payload: parsed.result,
        meta: isPlainObject(parsed._meta) ? parsed._meta : undefined,
      };
    }
  }
  return { payload: parsed };
}

function extractList(parsed: unknown, keys: string[]): JsonObject[] {
  const { payload } = unwrapEnvelope(parsed);
  if (Array.isArray(payload)) {
    return payload.filter(isPlainObject);
  }
  if (isPlainObject(payload)) {
    for (const key of keys) {
      const candidate = payload[key];
      if (Array.isArray(candidate)) {
        return candidate.filter(isPlainObject);
      }
    }
  }
  throw new Error('Orca CLI 返回的列表结构无效。');
}

export interface OrcaStatusSummary {
  ok: boolean;
  runtimeId?: string;
  version?: string;
  hostScope?: string;
  accountScope?: string;
}

export function parseOrcaStatus(raw: string): OrcaStatusSummary {
  const parsed = parseOrcaJson(raw);
  const { payload, meta } = unwrapEnvelope(parsed);
  if (!isPlainObject(payload)) {
    throw new Error('Orca status 输出不是有效对象。');
  }
  const runtime = isPlainObject(payload.runtime) ? payload.runtime : undefined;
  const graph = isPlainObject(payload.graph) ? payload.graph : undefined;
  const metaRuntimeId = asNonEmptyString(meta?.runtimeId, 128);
  const normalizedMetaRuntimeId = metaRuntimeId && metaRuntimeId !== 'none' ? metaRuntimeId : undefined;
  const runtimeId =
    asNonEmptyString(runtime?.runtimeId ?? payload.runtimeId ?? payload.runtime_id ?? payload.instanceId, 128) ??
    normalizedMetaRuntimeId;
  const version = asNonEmptyString(runtime?.appVersion ?? payload.version ?? payload.appVersion, 64);
  const hostScope = asNonEmptyString(payload.hostScope ?? payload.hostId ?? payload.host, 128);
  const accountScope = asNonEmptyString(payload.accountScope ?? payload.accountId, 128);
  const ok = runtime
    ? runtime.state !== 'not_running' &&
      runtime.state !== 'error' &&
      runtime.reachable !== false &&
      (!graph || graph.state !== 'error') &&
      payload.ok !== false
    : payload.ok !== false && payload.running !== false && payload.status !== 'error';
  return {
    ok,
    ...(runtimeId ? { runtimeId } : {}),
    ...(version ? { version } : {}),
    ...(hostScope ? { hostScope } : {}),
    ...(accountScope ? { accountScope } : {}),
  };
}

export function parseOrcaHosts(raw: string): OrcaHostCandidate[] {
  const rows = extractList(parseOrcaJson(raw), ['hosts', 'items', 'data']);
  const result: OrcaHostCandidate[] = [];
  for (const row of rows) {
    const orcaHostId = asNonEmptyString(row.orcaHostId ?? row.hostId ?? row.id, 128);
    if (!orcaHostId) continue;
    const rawKind = asNonEmptyString(row.kind ?? row.type, 32);
    const kind: OrcaHostCandidate['kind'] =
      rawKind === 'local' || rawKind === 'ssh' || rawKind === 'wsl' || rawKind === 'remote'
        ? rawKind
        : 'remote';
    const label = asNonEmptyString(row.label ?? row.name ?? row.machineName, 120) ?? orcaHostId;
    const online =
      typeof row.online === 'boolean'
        ? row.online
        : typeof row.connected === 'boolean'
          ? row.connected
          : kind === 'local'
            ? true
            : row.status === 'online';
    result.push({ orcaHostId, label, kind, online });
  }
  return result;
}

export function parseOrcaProjects(raw: string): OrcaProjectCandidate[] {
  const rows = extractList(parseOrcaJson(raw), ['projects', 'repos', 'items', 'data']);
  const result: OrcaProjectCandidate[] = [];
  for (const row of rows) {
    const orcaProjectId = asNonEmptyString(row.orcaProjectId ?? row.projectId ?? row.id, 128);
    if (!orcaProjectId) continue;
    const name = asNonEmptyString(row.name ?? row.label ?? row.displayName, 200) ?? orcaProjectId;
    const rawRepos = Array.isArray(row.sourceRepoIds)
      ? row.sourceRepoIds
      : Array.isArray(row.repoIds)
        ? row.repoIds
        : [];
    const sourceRepoIds = rawRepos
      .map((item) => asNonEmptyString(item, 128))
      .filter((item): item is string => Boolean(item));
    const rootPath = asNonEmptyString(row.rootPath ?? row.path, 4096);
    result.push({
      orcaProjectId,
      name,
      sourceRepoIds,
      ...(rootPath ? { rootPath } : {}),
    });
  }
  return result;
}

export function parseOrcaWorktrees(raw: string): OrcaWorktreeCandidate[] {
  const rows = extractList(parseOrcaJson(raw), ['worktrees', 'items', 'data']);
  const result: OrcaWorktreeCandidate[] = [];
  for (const row of rows) {
    const worktreeId = asNonEmptyString(row.worktreeId ?? row.id, 128);
    const wtPath = asNonEmptyString(row.path ?? row.cwd, 4096);
    if (!worktreeId || !wtPath) continue;
    const orcaHostId = asNonEmptyString(row.orcaHostId ?? row.hostId, 128) ?? 'local';
    const projectId = asNonEmptyString(row.projectId, 128) ?? '';
    const repoId = asNonEmptyString(row.repoId, 128) ?? '';
    const instanceId = asNonEmptyString(row.instanceId, 128) ?? worktreeId;
    const branch = asNonEmptyString(row.branch, 240);
    result.push({
      orcaHostId,
      projectId,
      repoId,
      worktreeId,
      instanceId,
      path: wtPath,
      ...(branch ? { branch } : {}),
    });
  }
  return result;
}

export interface ParseOrcaAgentsContext {
  connectionId?: string;
  generation?: number;
  observedAt?: string;
  orcaHostId?: string;
}

/**
 * Parses and sanitizes Orca agent list output.
 * Explicitly builds a strict whitelist of OrcaAgentObservation fields and drops
 * lastAssistantMessage, CLI commands, env vars, tokens, and any unknown fields.
 */
export function parseOrcaAgents(raw: string, ctx: ParseOrcaAgentsContext = {}): OrcaAgentObservation[] {
  const rows = extractList(parseOrcaJson(raw), ['agents', 'items', 'data']);
  const connectionId = ctx.connectionId ?? 'orca-default';
  const generation = ctx.generation ?? 1;
  const observedAt = ctx.observedAt ?? new Date().toISOString();
  const result: OrcaAgentObservation[] = [];

  for (const row of rows) {
    const orcaSessionId = asNonEmptyString(row.orcaSessionId ?? row.sessionId ?? row.id, 200);
    if (!orcaSessionId) continue;
    const orcaHostId = asNonEmptyString(row.orcaHostId ?? row.hostId, 128) ?? ctx.orcaHostId ?? 'local';
    const worktreeId = asNonEmptyString(row.worktreeId ?? row.workspaceId, 128);
    const instanceId = asNonEmptyString(row.instanceId, 128);
    const agentType = asNonEmptyString(row.agentType ?? row.type ?? row.harness, 64) ?? 'unknown';
    const status = asNonEmptyString(row.status ?? row.state, 64) ?? 'unknown';
    // Never fall back to lastAssistantMessage, prompt, or command strings for displayName.
    const displayName = asNonEmptyString(row.displayName ?? row.name ?? row.label, 120) ?? `${agentType} (${orcaSessionId.slice(0, 12)})`;

    result.push({
      connectionId,
      orcaHostId,
      orcaSessionId,
      ...(worktreeId ? { worktreeId } : {}),
      ...(instanceId ? { instanceId } : {}),
      agentType,
      status,
      displayName,
      observedAt,
      generation,
      stale: false,
    });
  }
  return result;
}
